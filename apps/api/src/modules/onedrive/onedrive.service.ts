import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { sql, type Kysely } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../../config/config';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { readCostingWorkbook } from '../migration/costing-workbook';
import { DEAL_REF } from '../tenders/deal-activity';
import { DriveItem, GraphClient, GraphError } from './graph.client';

const SELECT =
  'id,name,size,cTag,webUrl,lastModifiedDateTime,file,folder,parentReference,deleted,root';
const WORKBOOK = /\.(xlsx|xlsm)$/i;
/** Inquiry workbooks, as the costing import chose them (tools/migration/costing.py). */
const SKIP_DIRS = /engineering forms|\/\d\d-[a-z]/i;
const quoteKey = (path: string) => {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const m = /SHA-QT-(\d\d)-(\d{3})/.exec(dir) ?? /QT-?(\d\d)-(\d{3})/i.exec(path);
  return m ? `SHA-QT-${m[1]}-${m[2]}` : null;
};
const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  csv: 'text/csv',
};

export interface SyncEvent {
  seq: number;
  at: string;
  company_id: string;
  kind: 'file' | 'costing';
  path: string;
  /** costing: the new revision and the document it belongs to. */
  number?: string;
  id?: string;
  previous_id?: string | null;
  revision?: number;
  message?: string;
}

type Source = {
  id: string;
  company_id: string;
  drive_id: string;
  root_item_id: string;
  delta_link: string | null;
  status: string;
  subscription_id: string | null;
  subscription_expires: Date | null;
  client_state: string;
  deals_folder: string;
};

/**
 * Live link between SHASHAT's OneDrive folder and the ERP, through Microsoft
 * Graph. The ERP keeps a mirror of the folder's file list; a delta query
 * (its link stored in the database, so nothing is missed while the ERP is
 * down) brings every change, and change notifications make it near-instant
 * when the API has a public URL. A saved costing workbook comes back as the
 * next revision of its costing sheet.
 */
export type CostingHandler = (
  companyId: string,
  number: string,
  sheet: { id: string; data: unknown; source_path: string | null },
) => Promise<string | null>;

/** Files the ERP writes to OneDrive (QUO-1, DOC-1). */
export type WriteKind = 'deal_folder' | 'costing_sheet' | 'quote_pdf';
export interface WriteRow {
  id: string;
  company_id: string;
  kind: WriteKind;
  tender_id: string | null;
  quotation_id: string | null;
  attempts: number;
  requested_by: string | null;
}
/** Writes one file; returns where it went. */
export type WriteHandler = (
  row: WriteRow,
) => Promise<{ path: string | null; web_url: string | null }>;
/** A workbook saved in OneDrive. A handler that returns true has dealt with it. */
export interface SavedWorkbook {
  companyId: string;
  itemId: string;
  path: string;
  ctag: string | null;
  modifiedAt: Date | null;
}
export type WorkbookHandler = (w: SavedWorkbook) => Promise<boolean>;
/** A file or folder as OneDrive holds it after the ERP wrote it. */
export interface DriveFile {
  item_id: string;
  name: string;
  path: string;
  web_url: string | null;
  ctag: string | null;
  etag: string | null;
}
const WRITE_ORDER = sql<number>`CASE kind WHEN 'deal_folder' THEN 0 WHEN 'costing_sheet' THEN 1 ELSE 2 END`;

@Injectable()
export class OneDriveService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('OneDrive');
  private graph?: GraphClient;
  private timer?: NodeJS.Timeout;
  private readonly running = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private events: SyncEvent[] = [];
  private seq = 0;
  private readonly costingHandlers: CostingHandler[] = [];
  private readonly writeHandlers = new Map<WriteKind, WriteHandler>();
  private readonly workbookHandlers: WorkbookHandler[] = [];

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {
    const c = config;
    if (c.ONEDRIVE_TENANT_ID && c.ONEDRIVE_CLIENT_ID && c.ONEDRIVE_CLIENT_SECRET)
      this.graph = new GraphClient({
        tenantId: c.ONEDRIVE_TENANT_ID,
        clientId: c.ONEDRIVE_CLIENT_ID,
        clientSecret: c.ONEDRIVE_CLIENT_SECRET,
        baseUrl: c.GRAPH_BASE_URL,
        loginUrl: c.GRAPH_LOGIN_URL,
      });
  }

  get configured() {
    return !!this.graph;
  }

  private client() {
    if (!this.graph)
      throw new BadRequestException(
        'Microsoft 365 is not connected: set ONEDRIVE_TENANT_ID, ONEDRIVE_CLIENT_ID and ONEDRIVE_CLIENT_SECRET in the API settings',
      );
    return this.graph;
  }

  /** Background sync (the poll and starting writes at once): off in tests unless set. */
  private get liveSync() {
    return this.config.ONEDRIVE_SYNC_ENABLED ?? this.config.NODE_ENV !== 'test';
  }

  onApplicationBootstrap() {
    if (!this.graph || !this.liveSync) return;
    const tick = () => void this.pollAll().catch((e) => this.log.warn(String(e)));
    this.timer = setInterval(tick, this.config.ONEDRIVE_POLL_SECONDS * 1000);
    this.timer.unref();
    setTimeout(tick, 2000).unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // -------------------------------------------------------------------------
  // Connecting a folder
  // -------------------------------------------------------------------------

  async status(ctx: RequestContext) {
    const s = await this.db
      .selectFrom('onedrive_sources')
      .select([
        'id',
        'folder_url',
        'name',
        'web_url',
        'status',
        'last_sync_at',
        'last_change_at',
        'last_error',
        'subscription_expires',
        'created_at',
        'deals_folder',
      ])
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    const counts = s
      ? await this.db
          .selectFrom('onedrive_items')
          .select([
            sql<string>`count(*) FILTER (WHERE NOT is_folder)`.as('files'),
            sql<string>`count(*) FILTER (WHERE is_folder)`.as('folders'),
          ])
          .where('source_id', '=', s.id)
          .executeTakeFirstOrThrow()
      : null;
    return {
      configured: this.configured,
      live_notifications: !!this.config.ONEDRIVE_NOTIFICATION_URL,
      poll_seconds: this.config.ONEDRIVE_POLL_SECONDS,
      source: s ? { ...s, files: Number(counts!.files), folders: Number(counts!.folders) } : null,
    };
  }

  /** Connect the company's OneDrive folder from its link, then index it in the background. */
  async connect(ctx: RequestContext, folderUrl: string) {
    const g = this.client();
    let item: DriveItem;
    try {
      item = await g.shareItem(folderUrl.trim());
    } catch (e) {
      throw new BadRequestException(
        `Could not open that folder in OneDrive: ${(e as Error).message}. Paste the folder's link (Share > Copy link).`,
      );
    }
    if (!item.folder)
      throw new BadRequestException('That link is to a file: paste the folder link');
    const driveId = item.parentReference?.driveId;
    if (!driveId)
      throw new BadRequestException('OneDrive did not say which drive holds the folder');
    const row = await this.db.transaction().execute(async (trx) => {
      const old = await trx
        .selectFrom('onedrive_sources')
        .select(['id', 'subscription_id'])
        .where('company_id', '=', ctx.companyId!)
        .executeTakeFirst();
      if (old) {
        if (old.subscription_id) void this.dropSubscription(old.subscription_id);
        await trx.deleteFrom('onedrive_sources').where('id', '=', old.id).execute();
      }
      const r = await trx
        .insertInto('onedrive_sources')
        .values({
          company_id: ctx.companyId!,
          folder_url: folderUrl.trim(),
          drive_id: driveId,
          root_item_id: item.id,
          name: item.name ?? 'OneDrive folder',
          web_url: item.webUrl ?? null,
          status: 'indexing',
          created_by: ctx.user?.id ?? null,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'onedrive.folder_connected',
        entityType: 'onedrive_source',
        entityId: r.id,
        after: { name: item.name, web_url: item.webUrl },
      });
      return r;
    });
    this.schedule(row.id);
    return { id: row.id, name: item.name, web_url: item.webUrl, status: 'indexing' };
  }

  /** Check for changes now (the "Sync now" button, and change notifications). */
  async syncNow(ctx: RequestContext) {
    const s = await this.source(ctx.companyId!);
    if (!s) throw new NotFoundException('No OneDrive folder is connected');
    await this.run(s.id);
    return this.status(ctx);
  }

  private source(companyId: string) {
    return this.db
      .selectFrom('onedrive_sources')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirst();
  }

  // -------------------------------------------------------------------------
  // Sync loop
  // -------------------------------------------------------------------------

  private async pollAll() {
    const sources = await this.db
      .selectFrom('onedrive_sources')
      .select('id')
      .where('status', '<>', 'paused')
      .execute();
    for (const s of sources) this.schedule(s.id);
  }

  /** Run a sync of one source, once at a time; a request during a run queues one more. */
  private schedule(sourceId: string) {
    void this.run(sourceId).catch((e) => this.log.warn(String(e)));
  }

  run(sourceId: string): Promise<void> {
    const busy = this.running.get(sourceId);
    if (busy) {
      this.again.add(sourceId);
      return busy;
    }
    const p = (async () => {
      do {
        this.again.delete(sourceId);
        await this.syncSource(sourceId);
      } while (this.again.has(sourceId));
    })().finally(() => this.running.delete(sourceId));
    this.running.set(sourceId, p);
    return p;
  }

  private async syncSource(sourceId: string) {
    const s = (await this.db
      .selectFrom('onedrive_sources')
      .selectAll()
      .where('id', '=', sourceId)
      .executeTakeFirst()) as Source | undefined;
    if (!s || s.status === 'paused') return;
    try {
      if (!s.delta_link || s.status === 'indexing') await this.index(s);
      else await this.delta(s);
      // Writes run in the same turn as the delta, so they never race it.
      await this.processWrites(s);
      await this.ensureSubscription(s);
      await this.db
        .updateTable('onedrive_sources')
        .set({ status: 'live', last_sync_at: new Date(), last_error: null })
        .where('id', '=', s.id)
        .execute();
    } catch (e) {
      const gone = e instanceof GraphError && e.status === 410;
      this.log.warn(`OneDrive sync failed: ${(e as Error).message}`);
      await this.db
        .updateTable('onedrive_sources')
        .set({
          // A delta link that expired means a fresh index; anything else is retried.
          ...(gone ? { status: 'indexing', delta_link: null } : {}),
          last_error: (e as Error).message.slice(0, 1000),
          last_sync_at: new Date(),
        })
        .where('id', '=', s.id)
        .execute();
      if (gone) this.again.add(s.id);
    }
  }

  /**
   * First full listing of the folder. The delta link is taken before the walk,
   * so a change made during it is picked up by the next delta.
   */
  private async index(s: Source) {
    const g = this.client();
    const drive = encodeURIComponent(s.drive_id);
    let deltaLink: string | undefined;
    for await (const page of g.pages<DriveItem>(`/drives/${drive}/root/delta?token=latest`))
      deltaLink = page.deltaLink ?? deltaLink;
    const rows: {
      item_id: string;
      parent_id: string;
      is_folder: boolean;
      path: string;
      size: number | null;
      modified_at: string | null;
      ctag: string | null;
      web_url: string | null;
    }[] = [];
    const queue: { id: string; path: string }[] = [{ id: s.root_item_id, path: '' }];
    while (queue.length) {
      const dir = queue.shift()!;
      const url = `/drives/${drive}/items/${encodeURIComponent(dir.id)}/children?$select=${SELECT}&$top=999`;
      for await (const page of g.pages<DriveItem>(url))
        for (const it of page.value) {
          if (!it.name) continue;
          const path = dir.path ? `${dir.path}/${it.name}` : it.name;
          rows.push(toRow(it, dir.id, path));
          if (it.folder) queue.push({ id: it.id, path });
        }
    }
    const old = new Map(
      (
        await this.db
          .selectFrom('onedrive_items')
          .select(['item_id', 'synced_ctag'])
          .where('source_id', '=', s.id)
          .execute()
      ).map((r) => [r.item_id, r.synced_ctag]),
    );
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('onedrive_items').where('source_id', '=', s.id).execute();
      for (let i = 0; i < rows.length; i += 500)
        await trx
          .insertInto('onedrive_items')
          .values(
            rows
              .slice(i, i + 500)
              .map((r) => ({ ...r, source_id: s.id, synced_ctag: old.get(r.item_id) ?? null })),
          )
          .execute();
      await trx
        .updateTable('onedrive_sources')
        .set({ delta_link: deltaLink ?? null, status: 'live' })
        .where('id', '=', s.id)
        .execute();
    });
    this.log.log(`Indexed ${rows.length} items of the OneDrive folder`);
    // Catch up with workbooks saved since they were imported (or last read).
    const sheets = await this.db
      .selectFrom('onedrive_items as i')
      .innerJoin('legacy_documents as l', (j) =>
        j.onRef('l.source_path', '=', 'i.path').on('l.company_id', '=', s.company_id),
      )
      .select(['i.item_id'])
      .where('i.source_id', '=', s.id)
      .where('l.document_type', '=', 'costing_sheet')
      .where((eb) =>
        eb.or([
          eb('i.synced_ctag', 'is', null).and('i.modified_at', '>', eb.ref('l.created_at')),
          eb('i.synced_ctag', 'is not', null).and('i.synced_ctag', '<>', eb.ref('i.ctag')),
        ]),
      )
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('legacy_documents as n')
              .select('n.id')
              .whereRef('n.company_id', '=', 'l.company_id')
              .whereRef('n.document_type', '=', 'l.document_type')
              .whereRef('n.number', '=', 'l.number')
              .whereRef('n.revision', '>', 'l.revision'),
          ),
        ),
      )
      .execute();
    for (const r of sheets) await this.workbookChanged(s, r.item_id);
  }

  /** Apply the changes since the stored delta link. */
  private async delta(s: Source) {
    const g = this.client();
    const changed: DriveItem[] = [];
    let deltaLink: string | undefined;
    for await (const page of g.pages<DriveItem>(s.delta_link!)) {
      changed.push(...page.value);
      deltaLink = page.deltaLink ?? deltaLink;
    }
    if (!changed.length) {
      if (deltaLink && deltaLink !== s.delta_link)
        await this.db
          .updateTable('onedrive_sources')
          .set({ delta_link: deltaLink })
          .where('id', '=', s.id)
          .execute();
      return;
    }
    const known = new Map(
      (
        await this.db
          .selectFrom('onedrive_items')
          .select(['item_id', 'path', 'is_folder', 'ctag'])
          .where('source_id', '=', s.id)
          .execute()
      ).map((r) => [r.item_id, r]),
    );
    const folders = new Map<string, string>([[s.root_item_id, '']]);
    for (const [id, r] of known) if (r.is_folder) folders.set(id, r.path);
    const workbooks: string[] = [];
    const touched: string[] = [];
    await this.db.transaction().execute(async (trx) => {
      // Parents can come after their children in a delta page: repeat until settled.
      let pending = changed.filter((it) => it.id !== s.root_item_id);
      for (let progress = true; pending.length && progress;) {
        progress = false;
        const later: DriveItem[] = [];
        for (const it of pending) {
          const before = known.get(it.id);
          if (it.deleted) {
            if (before) {
              await this.remove(trx, s.id, it.id, before);
              touched.push(before.path);
              known.delete(it.id);
            }
            progress = true;
            continue;
          }
          const parent = it.parentReference?.id;
          const parentPath = parent !== undefined ? folders.get(parent) : undefined;
          if (parentPath === undefined || !it.name) {
            later.push(it);
            continue;
          }
          progress = true;
          const path = parentPath ? `${parentPath}/${it.name}` : it.name;
          if (before && before.is_folder && before.path !== path) {
            // A renamed or moved folder: its contents move with it.
            await trx
              .updateTable('onedrive_items')
              .set({
                path: sql`${path} || substr(path, ${before.path.length + 1})`,
              })
              .where('source_id', '=', s.id)
              .where('path', 'like', `${likeEscape(before.path)}/%`)
              .execute();
            for (const [fid, fp] of folders)
              if (fp.startsWith(`${before.path}/`))
                folders.set(fid, path + fp.slice(before.path.length));
          }
          const row = toRow(it, parent!, path);
          await trx
            .insertInto('onedrive_items')
            .values({ ...row, source_id: s.id })
            .onConflict((oc) =>
              oc.columns(['source_id', 'item_id']).doUpdateSet({
                parent_id: row.parent_id,
                is_folder: row.is_folder,
                path: row.path,
                size: row.size,
                modified_at: row.modified_at,
                ctag: row.ctag,
                web_url: row.web_url,
              }),
            )
            .execute();
          if (it.folder) folders.set(it.id, path);
          known.set(it.id, { item_id: it.id, path, is_folder: !!it.folder, ctag: row.ctag });
          if (before?.ctag !== row.ctag || before?.path !== path) touched.push(path);
          if (!it.folder && WORKBOOK.test(it.name) && before?.ctag !== row.ctag)
            workbooks.push(it.id);
        }
        pending = later;
      }
      // Whatever is left lives outside the folder; drop it if it was moved out.
      for (const it of pending) {
        const before = known.get(it.id);
        if (before) {
          await this.remove(trx, s.id, it.id, before);
          touched.push(before.path);
        }
      }
      await trx
        .updateTable('onedrive_sources')
        .set({
          delta_link: deltaLink ?? s.delta_link,
          ...(touched.length ? { last_change_at: new Date() } : {}),
        })
        .where('id', '=', s.id)
        .execute();
    });
    for (const p of touched) this.emit({ company_id: s.company_id, kind: 'file', path: p });
    for (const id of workbooks) await this.workbookChanged(s, id);
  }

  private async remove(
    trx: Database,
    sourceId: string,
    itemId: string,
    before: { path: string; is_folder: boolean },
  ) {
    await trx
      .deleteFrom('onedrive_items')
      .where('source_id', '=', sourceId)
      .where((eb) =>
        before.is_folder
          ? eb.or([eb('item_id', '=', itemId), eb('path', 'like', `${likeEscape(before.path)}/%`)])
          : eb('item_id', '=', itemId),
      )
      .execute();
  }

  // -------------------------------------------------------------------------
  // Costing workbooks
  // -------------------------------------------------------------------------

  /**
   * A workbook was saved. If it is the costing workbook of a quotation, read
   * it and save its tabs as the next revision of the costing sheet (the ERP's
   * archive stays append-only). A new workbook in an inquiry folder becomes the
   * costing sheet of that quote when it is the one the import would have chosen.
   */
  private async workbookChanged(s: Source, itemId: string) {
    const item = await this.db
      .selectFrom('onedrive_items')
      .selectAll()
      .where('source_id', '=', s.id)
      .where('item_id', '=', itemId)
      .executeTakeFirst();
    if (!item || item.is_folder || item.synced_ctag === item.ctag) return;
    // The ERP's own costing copies (and anything else a handler owns) first.
    for (const h of this.workbookHandlers) {
      let handled: boolean;
      try {
        handled = await h({
          companyId: s.company_id,
          itemId,
          path: item.path,
          ctag: item.ctag,
          modifiedAt: item.modified_at,
        });
      } catch (e) {
        this.emit({
          company_id: s.company_id,
          kind: 'costing',
          path: item.path,
          message: `Could not read the workbook: ${(e as Error).message}`,
        });
        return; // tried again at its next save
      }
      if (handled) {
        await this.db
          .updateTable('onedrive_items')
          .set({ synced_ctag: item.ctag })
          .where('source_id', '=', s.id)
          .where('item_id', '=', itemId)
          .execute();
        return;
      }
    }
    const latest = (q: ReturnType<typeof this.latestCosting>) => q.executeTakeFirst();
    let doc = await latest(this.latestCosting(s.company_id).where('source_path', '=', item.path));
    const key = quoteKey(item.path);
    if (!doc) {
      if (!key || !item.path.startsWith('Inquires/') || SKIP_DIRS.test(item.path)) return;
      const name = item.path.split('/').pop()!;
      doc = await latest(this.latestCosting(s.company_id).where('number', '=', key));
      if (doc) {
        // Replace the sheet's workbook only with a better pick: "Quote" in the name first, then newer.
        const cur = await this.db
          .selectFrom('onedrive_items')
          .select(['modified_at'])
          .where('source_id', '=', s.id)
          .where('path', '=', doc.source_path)
          .executeTakeFirst();
        const curQuote = /quote/i.test(doc.source_path.split('/').pop()!);
        const newQuote = /quote/i.test(name);
        if (cur && curQuote && !newQuote) return;
        if (
          cur &&
          curQuote === newQuote &&
          (cur.modified_at?.getTime() ?? 0) > (item.modified_at?.getTime() ?? 0)
        )
          return;
      } else {
        const quote = await this.db
          .selectFrom('legacy_documents')
          .select('id')
          .where('company_id', '=', s.company_id)
          .where('document_type', '=', 'quotation')
          .where('number', '=', key)
          .executeTakeFirst();
        if (!quote) return;
      }
    }
    const number = doc?.number ?? key!;
    let parsed;
    try {
      parsed = await readCostingWorkbook(await this.client().download(s.drive_id, itemId), number);
    } catch (e) {
      this.emit({
        company_id: s.company_id,
        kind: 'costing',
        path: item.path,
        number,
        message: `Could not read the workbook: ${(e as Error).message}`,
      });
      return; // tried again at its next save
    }
    const { flags, ...sheet } = parsed;
    const hash = createHash('sha256')
      .update(JSON.stringify([sheet.options, sheet.quote_tabs]))
      .digest('hex');
    const markRead = () =>
      this.db
        .updateTable('onedrive_items')
        .set({ synced_ctag: item.ctag })
        .where('source_id', '=', s.id)
        .where('item_id', '=', itemId)
        .execute();
    const prevData = (doc?.data ?? {}) as Record<string, unknown>;
    if (doc && prevData.excel_hash === hash && doc.source_path === item.path) {
      await markRead();
      return;
    }
    if (!sheet.options.length && doc) {
      // Never wipe a costing sheet because a save left the workbook without a costing tab.
      await markRead();
      this.emit({
        company_id: s.company_id,
        kind: 'costing',
        path: item.path,
        number,
        id: doc.id,
        message: 'Saved without a costing tab: the ERP kept the last costing',
      });
      return;
    }
    // Keep what only the ERP knows about each tab (rates to AED for other currencies).
    const prevOptions = (prevData.options as { tab?: string; fx?: unknown }[] | undefined) ?? [];
    const options = sheet.options.map((o) => {
      const p = prevOptions.find((x) => x?.tab === o.tab);
      return p?.fx && !o.fx ? { ...o, fx: p.fx } : o;
    });
    // An edit in the ERP sets edited_at; a revision from Excel clears it.
    const erpEdit = typeof prevData.edited_at === 'string';
    const data: Record<string, unknown> = {
      ...prevData,
      number,
      quotation: number,
      ...(sheet.title ? { title: sheet.title } : {}),
      ...(sheet.date ? { date: sheet.date } : {}),
      currency: sheet.currency,
      net: sheet.net,
      gross_margin: sheet.gross_margin,
      options,
      quote_tabs: sheet.quote_tabs,
      option_count: sheet.option_count,
      line_count: sheet.line_count,
      excel_hash: hash,
      excel_saved_at: item.modified_at?.toISOString() ?? new Date().toISOString(),
      excel_flags: flags,
      edited_by: null,
      edited_at: null,
      edit_note: !erpEdit
        ? 'Saved in Excel'
        : sameInputs(prevOptions, options)
          ? `Saved in Excel, with the ERP edit of revision ${doc!.revision}`
          : `Saved in Excel; replaces the ERP edit of revision ${doc!.revision}`,
    };
    const row = await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`legacy:${s.company_id}:costing_sheet:${number}`}))`.execute(
        trx,
      );
      const last = await trx
        .selectFrom('legacy_documents')
        .select((eb) => eb.fn.max('revision').as('rev'))
        .where('company_id', '=', s.company_id)
        .where('document_type', '=', 'costing_sheet')
        .where('number', '=', number)
        .executeTakeFirst();
      const revision = last?.rev === null || last?.rev === undefined ? 0 : Number(last.rev) + 1;
      const r = await trx
        .insertInto('legacy_documents')
        .values({
          company_id: s.company_id,
          document_type: 'costing_sheet',
          number,
          document_date: sheet.date ?? doc?.document_date ?? null,
          customer_id: doc?.customer_id ?? null,
          supplier_id: null,
          party_name: doc?.party_name ?? null,
          project_ref: doc?.project_ref ?? number,
          currency: sheet.currency,
          net_amount: sheet.net,
          vat_amount: null,
          total_amount: doc?.total_amount ?? null,
          data: JSON.stringify(data),
          source_path: item.path,
          import_record_id: null,
          created_by: null,
          revision,
        })
        .returning(['id', 'revision'])
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('onedrive_items')
        .set({ synced_ctag: item.ctag })
        .where('source_id', '=', s.id)
        .where('item_id', '=', itemId)
        .execute();
      await this.audit.record(trx, null, {
        action: 'onedrive.costing_sheet_synced',
        entityType: 'legacy_document',
        entityId: r.id,
        before: doc ? { revision: doc.revision, id: doc.id } : null,
        after: { revision: r.revision, source_path: item.path, lines: sheet.line_count },
      });
      return r;
    });
    this.emit({
      company_id: s.company_id,
      kind: 'costing',
      path: item.path,
      number,
      id: row.id,
      previous_id: doc?.id ?? null,
      revision: row.revision,
    });
    for (const h of this.costingHandlers) {
      try {
        const message = await h(s.company_id, number, {
          id: row.id,
          data,
          source_path: item.path,
        });
        if (message)
          this.emit({
            company_id: s.company_id,
            kind: 'costing',
            path: item.path,
            number,
            message,
          });
      } catch (e) {
        this.emit({
          company_id: s.company_id,
          kind: 'costing',
          path: item.path,
          number,
          message: `The quotation was not updated from Excel: ${(e as Error).message}`,
        });
      }
    }
  }

  private latestCosting(companyId: string) {
    return this.db
      .selectFrom('legacy_documents as l')
      .selectAll('l')
      .where('l.company_id', '=', companyId)
      .where('l.document_type', '=', 'costing_sheet')
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('legacy_documents as n')
              .select('n.id')
              .whereRef('n.company_id', '=', 'l.company_id')
              .whereRef('n.document_type', '=', 'l.document_type')
              .whereRef('n.number', '=', 'l.number')
              .whereRef('n.revision', '>', 'l.revision'),
          ),
        ),
      )
      .orderBy('l.revision', 'desc');
  }

  // -------------------------------------------------------------------------
  // Change notifications (when the API has a public URL)
  // -------------------------------------------------------------------------

  private async ensureSubscription(s: Source) {
    const base = this.config.ONEDRIVE_NOTIFICATION_URL;
    if (!base) return;
    const soon = Date.now() + 2 * 24 * 3600 * 1000;
    if (s.subscription_id && (s.subscription_expires?.getTime() ?? 0) > soon) return;
    const expires = new Date(Date.now() + 28 * 24 * 3600 * 1000).toISOString();
    const g = this.client();
    let sub: { id: string; expirationDateTime: string } | undefined;
    if (s.subscription_id) {
      sub = await g
        .json<{ id: string; expirationDateTime: string }>(
          `/subscriptions/${encodeURIComponent(s.subscription_id)}`,
          { method: 'PATCH', body: JSON.stringify({ expirationDateTime: expires }) },
        )
        .catch(() => undefined);
    }
    sub ??= await g.json<{ id: string; expirationDateTime: string }>('/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        changeType: 'updated',
        notificationUrl: `${base.replace(/\/$/, '')}/api/v1/onedrive/notifications`,
        resource: `/drives/${s.drive_id}/root`,
        expirationDateTime: expires,
        clientState: s.client_state,
      }),
    });
    await this.db
      .updateTable('onedrive_sources')
      .set({ subscription_id: sub.id, subscription_expires: sub.expirationDateTime })
      .where('id', '=', s.id)
      .execute();
  }

  private async dropSubscription(id: string) {
    await this.graph
      ?.request(`/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' })
      .catch(() => undefined);
  }

  /** Microsoft says something changed: check the drives it names (by their secret). */
  async notified(body: { value?: { clientState?: string; subscriptionId?: string }[] }) {
    const states = [...new Set((body.value ?? []).map((v) => v.clientState).filter(Boolean))];
    if (!states.length) return;
    const sources = await this.db
      .selectFrom('onedrive_sources')
      .select('id')
      .where('client_state', 'in', states as string[])
      .execute();
    for (const s of sources) this.schedule(s.id);
  }

  // -------------------------------------------------------------------------
  // Writing to OneDrive (QUO-1, DOC-1): the deal's folder, the ERP's costing
  // copy of each quote and the PDF the customer received. Writes wait in
  // onedrive_writes and run in the source's sync turn, so a save in the ERP
  // never waits for Microsoft and a failure is retried with a growing pause.
  // The app registration needs the Files.ReadWrite.All application
  // permission for these writes (reading needs only Files.Read.All).
  // -------------------------------------------------------------------------

  /** Writes a kind of file (the sales module registers the costing sheet and the PDF). */
  onWrite(kind: Exclude<WriteKind, 'deal_folder'>, h: WriteHandler) {
    this.writeHandlers.set(kind, h);
  }

  /** Called first for every saved workbook; a handler that returns true has dealt with it. */
  onWorkbookSaved(h: WorkbookHandler) {
    this.workbookHandlers.push(h);
  }

  /**
   * Ask for a file to be written, in the caller's transaction (a save that
   * rolls back asks for nothing). Nothing is asked for when the company has
   * no OneDrive folder connected. Returns whether a write is waiting.
   */
  async requestWrite(
    trx: Kysely<DB>,
    w: {
      companyId: string;
      kind: WriteKind;
      tenderId?: string | null;
      quotationId?: string | null;
      requestedBy?: string | null;
    },
  ) {
    const source = await trx
      .selectFrom('onedrive_sources')
      .select('id')
      .where('company_id', '=', w.companyId)
      .executeTakeFirst();
    if (!source) return false;
    const insert = trx.insertInto('onedrive_writes').values({
      company_id: w.companyId,
      kind: w.kind,
      tender_id: w.tenderId ?? null,
      quotation_id: w.kind === 'deal_folder' ? null : (w.quotationId ?? null),
      requested_by: w.requestedBy ?? null,
    });
    // Asked again while one waits: it runs once, now, with the latest figures.
    const again = {
      next_attempt_at: new Date(),
      requests: sql<number>`onedrive_writes.requests + 1`,
    };
    await (
      w.kind === 'deal_folder'
        ? insert.onConflict((oc) =>
            oc
              .column('tender_id')
              .where('status', '=', 'pending')
              .where('kind', '=', 'deal_folder')
              .doUpdateSet(again),
          )
        : insert.onConflict((oc) =>
            oc
              .columns(['quotation_id', 'kind'])
              .where('status', '=', 'pending')
              .where('quotation_id', 'is not', null)
              .doUpdateSet(again),
          )
    ).execute();
    return true;
  }

  /** Start waiting writes now, in the background (after the asking transaction committed). */
  kick(companyId: string) {
    if (!this.graph || !this.liveSync) return;
    void this.source(companyId)
      .then((s) => s && this.schedule(s.id))
      .catch(() => undefined);
  }

  /** Run the company's sync turn now (delta and waiting writes) and wait for it. */
  async flush(companyId: string) {
    const s = await this.source(companyId);
    if (s && this.graph) await this.run(s.id);
  }

  /** Make a company's waiting writes due now (a person pressed "Write now"). */
  async retryWrites(trx: Kysely<DB>, companyId: string, quotationId: string) {
    await trx
      .updateTable('onedrive_writes')
      .set({ next_attempt_at: new Date() })
      .where('company_id', '=', companyId)
      .where('quotation_id', '=', quotationId)
      .where('status', '=', 'pending')
      .execute();
  }

  private async processWrites(s: Source) {
    const due = await this.db
      .selectFrom('onedrive_writes')
      .selectAll()
      .where('company_id', '=', s.company_id)
      .where('status', '=', 'pending')
      .where('next_attempt_at', '<=', new Date())
      .orderBy(WRITE_ORDER)
      .orderBy('created_at')
      .limit(50)
      .execute();
    for (const w of due) {
      try {
        const out =
          w.kind === 'deal_folder'
            ? await this.dealFolder(w.company_id, w.tender_id!)
            : await this.writer(w.kind)(w);
        const done = await this.db
          .updateTable('onedrive_writes')
          .set({
            status: 'done',
            done_at: new Date(),
            attempts: w.attempts + 1,
            last_error: null,
            path: out.path,
            web_url: out.web_url,
          })
          .where('id', '=', w.id)
          .where('requests', '=', w.requests)
          .executeTakeFirst();
        // Asked again while it ran: it stays waiting and runs once more.
        if (!Number(done.numUpdatedRows)) this.again.add(s.id);
      } catch (e) {
        const attempts = w.attempts + 1;
        const wait = Math.min(30 * 2 ** (attempts - 1), 3600);
        await this.db
          .updateTable('onedrive_writes')
          .set({
            attempts,
            last_error: writeError(e).slice(0, 1000),
            next_attempt_at: new Date(Date.now() + wait * 1000),
          })
          .where('id', '=', w.id)
          .execute();
        this.log.warn(`OneDrive ${w.kind} write failed: ${(e as Error).message}`);
      }
    }
  }

  private writer(kind: WriteKind) {
    const h = this.writeHandlers.get(kind);
    if (!h) throw new Error(`Nothing writes ${kind} files`);
    return h;
  }

  private async sourceOrFail(companyId: string) {
    const s = (await this.source(companyId)) as Source | undefined;
    if (!s) throw new NotFoundException('No OneDrive folder is connected');
    return s;
  }

  /**
   * The deal's folder in OneDrive: the one recorded on the deal (wherever it
   * was moved or renamed), else an existing folder named after the deal in
   * the deals folder (deals from before the ERP), else a new one named like
   * SHASHAT's folders: "SHA-QT-26-735 <deal title>".
   */
  async dealFolder(companyId: string, tenderId: string): Promise<DriveFile> {
    const s = await this.sourceOrFail(companyId);
    const deal = await this.db
      .selectFrom('tenders as t')
      .select(['t.id', 't.deal_no', 't.title', 't.folder_item_id', DEAL_REF.as('ref')])
      .where('t.id', '=', tenderId)
      .where('t.company_id', '=', companyId)
      .executeTakeFirst();
    if (!deal) throw new NotFoundException('Deal not found');
    const record = async (f: DriveFile) => {
      await this.db
        .updateTable('tenders')
        .set({ folder_item_id: f.item_id, folder_path: f.path })
        .where('id', '=', deal.id)
        .execute();
      return f;
    };
    if (deal.folder_item_id) {
      const known = await this.itemRow(s.id, deal.folder_item_id);
      if (known?.is_folder) return record(fileOf(known));
      const live = await this.graphItem(s, deal.folder_item_id);
      if (live?.folder) {
        const parent = live.parentReference?.id ?? s.root_item_id;
        const parentPath = (await this.itemRow(s.id, parent))?.path ?? '';
        return record(
          await this.upsertItem(s, live, parent, joinPath(parentPath, live.name ?? deal.deal_no)),
        );
      }
    }
    const parentPath = s.deals_folder.replace(/^\/+|\/+$/g, '');
    const found = await this.findDealFolder(s, parentPath, deal.deal_no);
    if (found) return record(found);
    const parent = await this.ensureFolder(s, parentPath);
    const year = /^SHA-(\d\d)-/.exec(deal.ref)?.[1] ?? String(new Date().getFullYear()).slice(2);
    const name = driveName(`SHA-QT-${year}-${deal.deal_no} ${deal.title}`, 120);
    const item = await this.createFolder(s, parent.id, name);
    return record(await this.upsertItem(s, item, parent.id, joinPath(parent.path, item.name!)));
  }

  /** A folder directly in the deals folder whose name starts with the deal's quote number. */
  private async findDealFolder(s: Source, parentPath: string, dealNo: string) {
    if (!/^\d+$/.test(dealNo)) return null;
    const prefix = parentPath ? `${likeEscape(parentPath)}/` : '';
    const rows = await this.db
      .selectFrom('onedrive_items')
      .selectAll()
      .where('source_id', '=', s.id)
      .where('is_folder', '=', true)
      .where('path', 'like', `${prefix}%`)
      .where('path', 'not like', `${prefix}%/%`)
      .orderBy('path')
      .execute();
    const named = new RegExp(`^SHA-QT-\\d\\d-0*${Number(dealNo)}(?!\\d)`, 'i');
    const row = rows.find((r) => named.test(r.path.split('/').pop()!));
    return row ? fileOf(row) : null;
  }

  /** The folder at a path in the connected folder, made where missing. */
  private async ensureFolder(s: Source, relPath: string) {
    let parent = { id: s.root_item_id, path: '' };
    for (const seg of relPath.split('/').filter(Boolean)) {
      const path = joinPath(parent.path, seg);
      const known = await this.db
        .selectFrom('onedrive_items')
        .select('item_id')
        .where('source_id', '=', s.id)
        .where('path', '=', path)
        .where('is_folder', '=', true)
        .executeTakeFirst();
      if (known) {
        parent = { id: known.item_id, path };
        continue;
      }
      const item =
        (await this.childByName(s, parent.id, seg)) ?? (await this.createFolder(s, parent.id, seg));
      await this.upsertItem(s, item, parent.id, path);
      parent = { id: item.id, path };
    }
    return parent;
  }

  private async childByName(s: Source, parentId: string, name: string) {
    try {
      return await this.client().json<DriveItem>(
        `/drives/${encodeURIComponent(s.drive_id)}/items/${encodeURIComponent(parentId)}:/${encodeURIComponent(name)}`,
      );
    } catch (e) {
      if (e instanceof GraphError && e.status === 404) return null;
      throw e;
    }
  }

  private async createFolder(s: Source, parentId: string, name: string) {
    try {
      return await this.client().json<DriveItem>(
        `/drives/${encodeURIComponent(s.drive_id)}/items/${encodeURIComponent(parentId)}/children`,
        {
          method: 'POST',
          body: JSON.stringify({
            name,
            folder: {},
            '@microsoft.graph.conflictBehavior': 'fail',
          }),
        },
      );
    } catch (e) {
      // Someone made it meanwhile: use theirs.
      if (e instanceof GraphError && e.status === 409) {
        const existing = await this.childByName(s, parentId, name);
        if (existing) return existing;
      }
      throw e;
    }
  }

  /**
   * Write a file into a folder by name, or over an existing file by its id
   * (which keeps the file where a person moved or renamed it). With
   * `ifMatch`, OneDrive refuses the write when the file changed since that
   * version (HTTP 412), so a save in Excel is never overwritten unseen.
   */
  async uploadFile(
    companyId: string,
    target: { folderId: string; folderPath: string; name: string } | { itemId: string },
    content: Buffer,
    opts: { contentType: string; ifMatch?: string | null },
  ): Promise<DriveFile> {
    const s = await this.sourceOrFail(companyId);
    const drive = encodeURIComponent(s.drive_id);
    const url =
      'itemId' in target
        ? `/drives/${drive}/items/${encodeURIComponent(target.itemId)}/content`
        : `/drives/${drive}/items/${encodeURIComponent(target.folderId)}:/${encodeURIComponent(target.name)}:/content`;
    const res = await this.client().request(url, {
      method: 'PUT',
      body: new Uint8Array(content),
      headers: {
        'content-type': opts.contentType,
        ...(opts.ifMatch ? { 'if-match': opts.ifMatch } : {}),
      },
    });
    const item = (await res.json()) as DriveItem;
    const parentId =
      item.parentReference?.id ?? ('folderId' in target ? target.folderId : s.root_item_id);
    const folderPath =
      'folderId' in target && parentId === target.folderId
        ? target.folderPath
        : ((await this.itemRow(s.id, parentId))?.path ?? '');
    return this.upsertItem(s, item, parentId, joinPath(folderPath, item.name ?? ''), true);
  }

  /** A file as OneDrive holds it now (its content tag tells whether it changed), or null. */
  async fileInfo(companyId: string, itemId: string) {
    const s = await this.sourceOrFail(companyId);
    return this.graphItem(s, itemId);
  }

  /** A file's content, by its id. */
  async downloadItem(companyId: string, itemId: string) {
    const s = await this.sourceOrFail(companyId);
    return this.client().download(s.drive_id, itemId);
  }

  /** Tell open pages about something that happened to a file. */
  announce(e: Omit<SyncEvent, 'seq' | 'at'>) {
    this.emit(e);
  }

  private async graphItem(s: Source, itemId: string) {
    try {
      return await this.client().json<DriveItem>(
        `/drives/${encodeURIComponent(s.drive_id)}/items/${encodeURIComponent(itemId)}`,
      );
    } catch (e) {
      if (e instanceof GraphError && e.status === 404) return null;
      throw e;
    }
  }

  private itemRow(sourceId: string, itemId: string) {
    return this.db
      .selectFrom('onedrive_items')
      .selectAll()
      .where('source_id', '=', sourceId)
      .where('item_id', '=', itemId)
      .executeTakeFirst();
  }

  /** Keep the mirror up to date with an item the ERP wrote (its own write is not a change). */
  private async upsertItem(
    s: Source,
    item: DriveItem,
    parentId: string,
    path: string,
    written = false,
  ): Promise<DriveFile> {
    const row = toRow(item, parentId, path);
    await this.db
      .insertInto('onedrive_items')
      .values({ ...row, source_id: s.id, synced_ctag: written ? row.ctag : null })
      .onConflict((oc) =>
        oc.columns(['source_id', 'item_id']).doUpdateSet({
          parent_id: row.parent_id,
          is_folder: row.is_folder,
          path: row.path,
          size: row.size,
          modified_at: row.modified_at,
          ctag: row.ctag,
          web_url: row.web_url,
          ...(written ? { synced_ctag: row.ctag } : {}),
        }),
      )
      .execute();
    return {
      item_id: item.id,
      name: item.name ?? path.split('/').pop()!,
      path,
      web_url: item.webUrl ?? null,
      ctag: item.cTag ?? null,
      etag: item.eTag ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // What the rest of the ERP reads
  // -------------------------------------------------------------------------

  /** Called after a saved workbook became a new costing-sheet revision (the live quote follows it). */
  onCostingSaved(h: CostingHandler) {
    this.costingHandlers.push(h);
  }

  private emit(e: Omit<SyncEvent, 'seq' | 'at'>) {
    this.events.push({ ...e, seq: ++this.seq, at: new Date().toISOString() });
    if (this.events.length > 500) this.events = this.events.slice(-500);
  }

  /** Changes since `since` (for open pages to refresh themselves). */
  changes(companyId: string, since?: number) {
    if (since === undefined || since > this.seq) return { seq: this.seq, events: [] };
    return {
      seq: this.seq,
      events: this.events.filter((e) => e.seq > since && e.company_id === companyId),
    };
  }

  /** Whether this company's files come from OneDrive (rather than a local folder). */
  async hasSource(companyId: string) {
    const s = await this.db
      .selectFrom('onedrive_sources')
      .select('id')
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    return !!s;
  }

  /** The folder's file list, in the shape of the local-folder index. */
  async files(companyId: string) {
    const rows = await this.db
      .selectFrom('onedrive_items as i')
      .innerJoin('onedrive_sources as s', 's.id', 'i.source_id')
      .select(['i.path', 'i.size', 'i.modified_at', 'i.web_url'])
      .where('s.company_id', '=', companyId)
      .where('i.is_folder', '=', false)
      .execute();
    return rows
      .filter((r) => {
        const name = r.path.split('/').pop()!;
        return !name.startsWith('~$') && name !== 'desktop.ini' && !name.startsWith('.');
      })
      .map((r) => ({
        path: r.path,
        size: Number(r.size ?? 0),
        modified: r.modified_at ? r.modified_at.toISOString().slice(0, 10) : '',
        web_url: r.web_url,
      }));
  }

  /** Web addresses (open in Excel online) of some files of the folder. */
  async webUrls(companyId: string, paths: string[]) {
    if (!paths.length) return new Map<string, string>();
    const rows = await this.db
      .selectFrom('onedrive_items as i')
      .innerJoin('onedrive_sources as s', 's.id', 'i.source_id')
      .select(['i.path', 'i.web_url'])
      .where('s.company_id', '=', companyId)
      .where('i.path', 'in', paths)
      .execute();
    return new Map(rows.filter((r) => r.web_url).map((r) => [r.path, r.web_url!]));
  }

  /**
   * The OneDrive item behind a file of the folder, for editing it in the ERP's
   * spreadsheet: the browser writes to it through Excel with the person's own
   * Microsoft sign-in, so the app registration's ids go with it (not secret).
   */
  async item(companyId: string, path: string) {
    const row = await this.db
      .selectFrom('onedrive_items as i')
      .innerJoin('onedrive_sources as s', 's.id', 'i.source_id')
      .select(['i.item_id', 's.drive_id', 'i.web_url', 'i.ctag', 'i.modified_at', 'i.size'])
      .where('s.company_id', '=', companyId)
      .where('i.path', '=', path)
      .where('i.is_folder', '=', false)
      .executeTakeFirst();
    if (!row)
      throw new NotFoundException(`The file is not in the connected OneDrive folder: ${path}`);
    // The ERP's own costing copy of a quote: read-only here (QUO-1).
    const copy = await this.db
      .selectFrom('quote_sheets')
      .select(['quotation_id', 'number'])
      .where('company_id', '=', companyId)
      .where('item_id', '=', row.item_id)
      .executeTakeFirst();
    return {
      path,
      name: path.split('/').pop()!,
      drive_id: row.drive_id,
      item_id: row.item_id,
      web_url: row.web_url,
      ctag: row.ctag,
      modified_at: row.modified_at,
      size: Number(row.size ?? 0),
      erp_copy: copy ?? null,
      microsoft: this.config.ONEDRIVE_CLIENT_ID
        ? { tenant_id: this.config.ONEDRIVE_TENANT_ID!, client_id: this.config.ONEDRIVE_CLIENT_ID }
        : null,
    };
  }

  /** One file's content from OneDrive. */
  async open(companyId: string, path: string) {
    const row = await this.db
      .selectFrom('onedrive_items as i')
      .innerJoin('onedrive_sources as s', 's.id', 'i.source_id')
      .select(['i.item_id', 's.drive_id', 'i.size'])
      .where('s.company_id', '=', companyId)
      .where('i.path', '=', path)
      .where('i.is_folder', '=', false)
      .executeTakeFirst();
    if (!row) throw new NotFoundException(`The file is no longer in OneDrive: ${path}`);
    const buf = await this.client().download(row.drive_id, row.item_id);
    const ext = path.split('.').pop()!.toLowerCase();
    return {
      stream: Readable.from(buf),
      type: CONTENT_TYPES[ext] ?? 'application/octet-stream',
      size: buf.length,
      name: path.split('/').pop()!,
    };
  }
}

/** Whether the workbook now holds the inputs of an ERP edit (it was written back into Excel). */
function sameInputs(before: unknown[], after: unknown[]) {
  const keys = ['model', 'quantity', 'unit_cost', 'supplier_discount', 'shipping_pct', 'margin'];
  const pick = (opts: unknown[]) =>
    JSON.stringify(
      (opts as { tab?: string; lines?: Record<string, unknown>[] }[]).map((o) => [
        o.tab,
        (o.lines ?? []).map((l) =>
          keys.map((k) =>
            typeof l[k] === 'number' ? Math.round(Number(l[k]) * 1e4) : (l[k] ?? null),
          ),
        ),
      ]),
    );
  return pick(before) === pick(after);
}

function toRow(it: DriveItem, parentId: string, path: string) {
  return {
    item_id: it.id,
    parent_id: parentId,
    is_folder: !!it.folder,
    path,
    size: it.folder ? null : (it.size ?? null),
    modified_at: it.lastModifiedDateTime ?? null,
    ctag: it.cTag ?? null,
    web_url: it.webUrl ?? null,
  };
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

const fileOf = (r: {
  item_id: string;
  path: string;
  web_url: string | null;
  ctag: string | null;
}) => ({
  item_id: r.item_id,
  name: r.path.split('/').pop()!,
  path: r.path,
  web_url: r.web_url,
  ctag: r.ctag,
  etag: null,
});

/**
 * A name OneDrive accepts: none of " * : < > ? / \ |, no leading or trailing
 * spaces or dots, at most `max` characters.
 */
export function driveName(name: string, max = 200) {
  const clean = [...name]
    .map((ch) => (ch.charCodeAt(0) < 32 || '"*:<>?/\\|'.includes(ch) ? ' ' : ch))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/[\s.]+$/, '')
    .replace(/^[\s.]+/, '');
  return clean || 'Untitled';
}

/** What a failed write tells the people waiting for it. */
function writeError(e: unknown) {
  const msg = (e as Error).message ?? String(e);
  if (e instanceof GraphError) {
    if (e.status === 403 || e.status === 401)
      return `Microsoft refused the write (${msg}). The ERP's app registration needs the Files.ReadWrite.All application permission, with admin consent, to write to OneDrive.`;
    if (e.status === 423) return 'The file is locked (open in Excel); the ERP tries again shortly.';
    if (e.status === 412)
      return 'The file changed in OneDrive while the ERP wrote it; the ERP reads the change and tries again.';
    if (e.status === 507) return 'The OneDrive is full.';
  }
  if (e instanceof BadRequestException) return msg;
  return msg;
}
