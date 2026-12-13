import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql, type Kysely, type Selectable } from 'kysely';
import type { RequestContext } from '../../common/auth-context';
import { DATABASE, Database } from '../../database/database';
import type { DB, QuotationsTable, QuoteSheetEditsTable } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { DocumentsService } from '../documents/documents.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  driveName,
  OneDriveService,
  type SavedWorkbook,
  type WriteRow,
} from '../onedrive/onedrive.service';
import type { SheetData } from './costing-import';
import {
  buildQuoteSheet,
  diffSheets,
  ERP_COPY_NAME,
  planToOptions,
  readQuoteSheet,
  sheetFromImport,
  sheetFromTree,
  sheetHash,
  XLSX_TYPE,
  type QuoteSheet,
  type SheetSource,
  type TreeOption,
} from './quote-sheet';
import { QuotationsService } from './quotations.service';

type Quotation = Selectable<QuotationsTable>;
type SheetEdit = Selectable<QuoteSheetEditsTable>;

/** What an import does to a quote in each status. */
function importTarget(status: string): { kind: 'this' | 'new_revision' | null; reason: string } {
  if (status === 'draft') return { kind: 'this', reason: 'The draft takes the changes.' };
  if (status === 'approved')
    return {
      kind: 'this',
      reason: 'The quote takes the changes and goes back to draft: it needs approval again.',
    };
  if (['sent', 'rejected', 'declined'].includes(status))
    return {
      kind: 'new_revision',
      reason: 'A new draft revision takes the changes; it needs approval before it is sent.',
    };
  if (status === 'pending_approval')
    return { kind: null, reason: 'The quote is waiting for approval: withdraw it, then import.' };
  if (status === 'accepted')
    return {
      kind: null,
      reason:
        'The quote is accepted and the order stands on it: record changes as a variation on the project.',
    };
  return { kind: null, reason: `A ${status.replace('_', ' ')} quotation takes no changes.` };
}

/** Old ids to new ids, between a quote and the revision copied from it (same order). */
function sameShape(before: TreeOption[], after: TreeOption[]) {
  const ids = new Map<string, string>();
  before.forEach((o, i) => {
    const a = after[i];
    if (!a) return;
    ids.set(o.id, a.id);
    const was = o.sections.flatMap((s) => s.lines);
    const now = a.sections.flatMap((s) => s.lines);
    was.forEach((l, j) => {
      if (now[j]) ids.set(l.id, now[j]!.id);
    });
  });
  return ids;
}

/**
 * The ERP wins over Excel (QUO-1, DOC-1; rules agreed with Rami on 3 Dec
 * 2026):
 *
 * - every save of a quote rewrites the ERP's copy of its costing sheet in the
 *   deal's OneDrive folder ("SHA-QT-26-735-01 Costing (ERP).xlsx"), and the
 *   PDF the customer received is saved there when the quote is sent;
 * - a sheet saved in Excel (that copy, or an old SHASHAT workbook) never
 *   changes the quote by itself: it is kept as an edit waiting for a person,
 *   who compares it with the quote and imports it (the quote then needs
 *   approval again) or dismisses it. Nothing saved in Excel is lost: an edit
 *   the ERP has not read yet is kept before the ERP writes over the file.
 */
@Injectable()
export class QuoteSheetsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly quotations: QuotationsService,
    private readonly documents: DocumentsService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly onedrive?: OneDriveService,
  ) {}

  onModuleInit() {
    const od = this.onedrive;
    if (!od) return;
    od.onWrite('costing_sheet', (w) => this.writeSheet(w));
    od.onWrite('quote_pdf', (w) => this.writePdf(w));
    od.onWorkbookSaved((w) => this.copySaved(w));
    od.onCostingSaved((companyId, number, sheet) => this.workbookSaved(companyId, number, sheet));
  }

  // -------------------------------------------------------------------------
  // Writing (in the OneDrive sync turn)
  // -------------------------------------------------------------------------

  /** Write the ERP's copy of the costing sheet: the latest live revision of the number. */
  private async writeSheet(w: WriteRow) {
    const od = this.onedrive!;
    const asked = await this.db
      .selectFrom('quotations')
      .select('number')
      .where('id', '=', w.quotation_id!)
      .executeTakeFirstOrThrow();
    const q = await this.liveQuote(this.db, w.company_id, asked.number);
    if (!q?.tender_id) return { path: null, web_url: null }; // cancelled, or no deal folder
    const copy = await this.copyOf(this.db, w.company_id, q.number);
    const live = copy ? await od.fileInfo(w.company_id, copy.item_id) : null;
    if (copy && live && live.cTag !== copy.ctag)
      // Saved in Excel since the ERP's last write, not read yet: keep it first.
      await this.copySaved({
        companyId: w.company_id,
        itemId: copy.item_id,
        path: copy.path,
        ctag: live.cTag ?? null,
        modifiedAt: live.lastModifiedDateTime ? new Date(live.lastModifiedDateTime) : null,
      });
    const source = await this.sheetSource(q);
    const hash = sheetHash(source);
    if (
      copy &&
      live &&
      live.cTag === copy.written_ctag &&
      copy.content_hash === hash &&
      copy.quotation_id === q.id
    )
      return { path: copy.path, web_url: copy.web_url }; // the file holds this already
    const buffer = await buildQuoteSheet(source);
    const file =
      copy && live
        ? await od.uploadFile(w.company_id, { itemId: copy.item_id }, buffer, {
            contentType: XLSX_TYPE,
            ifMatch: live.eTag,
          })
        : await this.toDealFolder(
            w.company_id,
            q.tender_id,
            driveName(`${q.number} Costing (ERP).xlsx`),
            buffer,
            XLSX_TYPE,
          );
    const row = {
      quotation_id: q.id,
      revision: q.revision,
      item_id: file.item_id,
      path: file.path,
      web_url: file.web_url,
      ctag: file.ctag,
      written_ctag: file.ctag,
      content_hash: hash,
      written_at: new Date(),
    };
    await this.db
      .insertInto('quote_sheets')
      .values({ company_id: w.company_id, number: q.number, ...row })
      .onConflict((oc) => oc.columns(['company_id', 'number']).doUpdateSet(row))
      .execute();
    od.announce({ company_id: w.company_id, kind: 'file', path: file.path });
    return { path: file.path, web_url: file.web_url };
  }

  /** Save the PDF the customer received in the deal's folder. */
  private async writePdf(w: WriteRow) {
    const q = await this.db
      .selectFrom('quotations')
      .select(['company_id', 'tender_id', 'sent_document_id'])
      .where('id', '=', w.quotation_id!)
      .executeTakeFirstOrThrow();
    if (!q.tender_id || !q.sent_document_id) return { path: null, web_url: null };
    const { doc, buffer } = await this.documents.content(q.company_id, q.sent_document_id);
    const file = await this.toDealFolder(
      q.company_id,
      q.tender_id,
      driveName(doc.file_name),
      buffer,
      'application/pdf',
    );
    this.onedrive!.announce({ company_id: q.company_id, kind: 'file', path: file.path });
    return { path: file.path, web_url: file.web_url };
  }

  private async toDealFolder(
    companyId: string,
    tenderId: string,
    name: string,
    buffer: Buffer,
    contentType: string,
  ) {
    const od = this.onedrive!;
    const folder = await od.dealFolder(companyId, tenderId);
    return od.uploadFile(
      companyId,
      { folderId: folder.item_id, folderPath: folder.path, name },
      buffer,
      { contentType },
    );
  }

  /** The quote as the sheet shows it, with the ERP's costing for the computed columns. */
  private async sheetSource(q: Quotation): Promise<SheetSource> {
    const tree = await this.quotations.tree(this.db, q.id);
    const customer = await this.db
      .selectFrom('customers')
      .select('name')
      .where('id', '=', q.customer_id)
      .executeTakeFirst();
    const company = await this.db
      .selectFrom('companies')
      .select('timezone')
      .where('id', '=', q.company_id)
      .executeTakeFirstOrThrow();
    const rates = { ...(q.fx_rates as Record<string, string>) };
    return {
      quotationId: q.id,
      number: q.number,
      revision: q.revision,
      status: q.status,
      projectName: q.project_name,
      customer: customer?.name ?? '',
      currency: q.currency,
      writtenAt: new Date(),
      timeZone: company.timezone,
      fxRates: rates,
      protect: true,
      options: tree.map((o) => ({
        id: o.id,
        name: o.name,
        tab: o.name,
        priceBasis: o.price_basis,
        discountPct: o.discount_pct,
        subtotal: o.subtotal,
        discountAmount: o.discount_amount,
        netTotal: o.net_total,
        cost: o.price_basis === 'delivered' ? o.cost_delivered : o.cost_ex_works,
        marginPct: o.margin_pct,
        lines: o.sections.flatMap((s) =>
          s.lines.map((l) => {
            const percent = l.cost_method === 'percent_of_cogs';
            return {
              id: l.id,
              section: s.title,
              model: l.model,
              description: l.description,
              quantity: l.quantity,
              uom: l.uom,
              costCurrency: l.cost_currency,
              unitCost: percent ? null : l.unit_cost,
              supplierDiscountPct: l.supplier_discount_pct,
              shippingPct: l.shipping_pct,
              marginPct: l.margin_pct,
              costPercent: percent ? (l.cost_percent ?? '0') : null,
              unitPriceOverride: l.unit_price_override,
              rate:
                percent || l.cost_currency === q.currency || Number(l.unit_cost) === 0
                  ? '1'
                  : (rates[l.cost_currency] ?? '0'),
              unitCostExWorks: l.unit_cost_ex_works,
              unitCostDelivered: l.unit_cost_delivered,
              unitPrice: l.unit_price,
              lineTotal: l.line_total,
              lineCost: l.line_cost,
            };
          }),
        ),
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Sheets saved in Excel
  // -------------------------------------------------------------------------

  /**
   * An ERP copy was saved in OneDrive: the ERP's own write, a save without
   * changes, or an edit to keep for a person. Never read as an old workbook.
   */
  async copySaved(w: SavedWorkbook): Promise<boolean> {
    const copy = await this.db
      .selectFrom('quote_sheets')
      .selectAll()
      .where('company_id', '=', w.companyId)
      .where('item_id', '=', w.itemId)
      .executeTakeFirst();
    if (!copy) return ERP_COPY_NAME.test(w.path);
    if (w.ctag && w.ctag === copy.ctag) return true;
    const sheet = await readQuoteSheet(await this.onedrive!.downloadItem(w.companyId, w.itemId));
    const found = await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('quote_sheets')
        .set({ ctag: w.ctag })
        .where('id', '=', copy.id)
        .execute();
      if (!sheet) return null;
      if (sheetHash(sheet) === copy.content_hash) {
        // Back to the figures the ERP wrote: nothing waits any more.
        await trx
          .updateTable('quote_sheet_edits')
          .set({ status: 'superseded' })
          .where('company_id', '=', w.companyId)
          .where('number', '=', copy.number)
          .where('source', '=', 'erp_copy')
          .where('status', '=', 'pending')
          .execute();
        return null;
      }
      return this.recordEdit(trx, {
        companyId: w.companyId,
        number: copy.number,
        source: 'erp_copy',
        data: sheet,
        legacyDocumentId: null,
        path: w.path,
        savedAt: w.modifiedAt,
      });
    });
    const message = !sheet
      ? `${copy.number}: the ERP's costing copy was saved without its option tabs; the next save in the ERP writes it again`
      : found;
    if (message)
      this.onedrive!.announce({
        company_id: w.companyId,
        kind: 'costing',
        path: w.path,
        number: copy.number,
        message,
      });
    return true;
  }

  /**
   * An old SHASHAT costing workbook was saved in Excel and read into the
   * archive as a new costing-sheet revision. Its live quote stays as it is;
   * the save waits for a person to compare and import it.
   */
  async workbookSaved(
    companyId: string,
    number: string,
    sheet: { id: string; data: unknown; source_path: string | null },
  ) {
    return this.db.transaction().execute(async (trx) => {
      const q = await trx
        .selectFrom('quotations')
        .selectAll()
        .where('company_id', '=', companyId)
        .where((eb) =>
          eb.or([
            eb('number', '=', number),
            ...(sheet.source_path ? [eb('workbook_path', '=', sheet.source_path)] : []),
          ]),
        )
        .where('status', 'not in', ['superseded', 'cancelled'])
        .orderBy('revision', 'desc')
        .executeTakeFirst();
      if (!q) return null; // archive only
      const data = (sheet.data ?? {}) as { excel_hash?: unknown; excel_saved_at?: unknown };
      if (typeof data.excel_hash === 'string' && data.excel_hash === q.costing_hash) return null;
      return this.recordEdit(trx, {
        companyId,
        number: q.number,
        source: 'workbook',
        data: null,
        legacyDocumentId: sheet.id,
        path: sheet.source_path,
        savedAt: typeof data.excel_saved_at === 'string' ? data.excel_saved_at : null,
      });
    });
  }

  /** Keep a sheet saved in Excel for a person (a newer save replaces one still waiting). */
  private async recordEdit(
    trx: Kysely<DB>,
    e: {
      companyId: string;
      number: string;
      source: 'erp_copy' | 'workbook';
      data: QuoteSheet | null;
      legacyDocumentId: string | null;
      path: string | null;
      savedAt: Date | string | null;
    },
  ) {
    const replaced = await trx
      .updateTable('quote_sheet_edits')
      .set({ status: 'superseded' })
      .where('company_id', '=', e.companyId)
      .where('number', '=', e.number)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    const row = await trx
      .insertInto('quote_sheet_edits')
      .values({
        company_id: e.companyId,
        number: e.number,
        source: e.source,
        data: e.data ? JSON.stringify(e.data) : null,
        legacy_document_id: e.legacyDocumentId,
        path: e.path,
        saved_at: e.savedAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const q = await this.liveQuote(trx, e.companyId, e.number);
    // Excel saves as people type: one notice for a run of saves still waiting.
    if (q && !Number(replaced.numUpdatedRows))
      await this.notifications.notify(trx, {
        userIds: [q.created_by, q.salesperson_id].filter((x): x is string => !!x),
        companyId: e.companyId,
        type: 'quotation.sheet_edited',
        title: `${q.number}: costing sheet changed in Excel`,
        body: "The quote keeps the ERP's figures. Open it to compare the sheet with the quote, then import the changes or dismiss them.",
        link: `/quotations/${q.id}`,
      });
    await this.audit.record(trx, null, {
      action: 'quotation.sheet_edit_found',
      entityType: 'quotation',
      entityId: q?.id ?? row.id,
      after: { edit: row.id, source: e.source, path: e.path },
    });
    return `${e.number}: the costing sheet was saved in Excel. The quote keeps the ERP's figures; open it to compare and import, or dismiss.`;
  }

  // -------------------------------------------------------------------------
  // What people see and do on the quote
  // -------------------------------------------------------------------------

  /** The ERP's copy in OneDrive, its last writes, and a sheet saved in Excel waiting for a person. */
  async state(ctx: RequestContext, id: string) {
    const q = await this.quote(ctx, id);
    const connected = this.onedrive ? await this.onedrive.hasSource(q.company_id) : false;
    const copy = await this.copyOf(this.db, q.company_id, q.number);
    const writes = await this.db
      .selectFrom('onedrive_writes as w')
      .innerJoin('quotations as q', 'q.id', 'w.quotation_id')
      .select([
        'w.kind',
        'w.status',
        'w.attempts',
        'w.last_error',
        'w.next_attempt_at',
        'w.path',
        'w.web_url',
        'w.done_at',
        'w.created_at',
        'q.revision',
      ])
      .where('q.company_id', '=', q.company_id)
      .where('q.number', '=', q.number)
      .orderBy('w.created_at', 'desc')
      .limit(20)
      .execute();
    const latest = new Map<string, (typeof writes)[number]>();
    for (const w of writes) if (!latest.has(w.kind)) latest.set(w.kind, w);
    const edit = await this.pendingEdit(this.db, q.company_id, q.number);
    const folder = q.tender_id
      ? await this.db
          .selectFrom('tenders')
          .select(['folder_path', 'folder_item_id'])
          .where('id', '=', q.tender_id)
          .executeTakeFirst()
      : null;
    const paths = [q.workbook_path, folder?.folder_path].filter((p): p is string => !!p);
    const urls =
      this.onedrive && paths.length ? await this.onedrive.webUrls(q.company_id, paths) : null;
    return {
      connected,
      copy: copy
        ? {
            path: copy.path,
            web_url: copy.web_url,
            written_at: copy.written_at,
            revision: copy.revision,
            current: copy.quotation_id === q.id,
          }
        : null,
      writes: [...latest.values()],
      edit: edit
        ? {
            id: edit.id,
            source: edit.source,
            path: edit.path,
            saved_at: edit.saved_at,
            found_at: edit.found_at,
          }
        : null,
      workbook: q.workbook_path
        ? { path: q.workbook_path, web_url: urls?.get(q.workbook_path) ?? null }
        : null,
      deal_folder: folder?.folder_path
        ? { path: folder.folder_path, web_url: urls?.get(folder.folder_path) ?? null }
        : null,
    };
  }

  /** What importing the waiting sheet would change in the quote (its latest live revision). */
  async editDiff(ctx: RequestContext, id: string) {
    this.needCosting(ctx);
    const asked = await this.quote(ctx, id);
    const edit = await this.pendingEdit(this.db, asked.company_id, asked.number);
    if (!edit) throw new NotFoundException('No sheet saved in Excel is waiting for this quote');
    const q = await this.liveQuote(this.db, asked.company_id, asked.number);
    if (!q) throw new NotFoundException('This quotation has no live revision');
    const { diff, held } = await this.compare(this.db, q, edit);
    const target = importTarget(q.status);
    return {
      edit: {
        id: edit.id,
        source: edit.source,
        path: edit.path,
        saved_at: edit.saved_at,
        found_at: edit.found_at,
      },
      quote: { id: q.id, number: q.number, revision: q.revision, status: q.status },
      target,
      held,
      ...diff,
    };
  }

  /** Import the waiting sheet: the quote follows it and needs approval again. */
  async importEdit(ctx: RequestContext, id: string, editId: string) {
    this.needCosting(ctx);
    const companyId = ctx.companyId!;
    const asked = await this.quote(ctx, id);
    const targetId = await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`quote-sheet:${companyId}:${asked.number}`}))`.execute(
        trx,
      );
      const q = await this.liveQuote(trx, companyId, asked.number);
      if (!q) throw new NotFoundException('This quotation has no live revision');
      const edit = await this.editFor(trx, companyId, q.number, editId);
      const how = importTarget(q.status);
      if (!how.kind) throw new ConflictException(how.reason);
      const { diff, plan, held } = await this.compare(trx, q, edit);
      if (held) throw new UnprocessableEntityException(`The workbook cannot be imported: ${held}`);
      const errors = diff.options.filter((o) => o.error).map((o) => `${o.name}: ${o.error}`);
      if (errors.length)
        throw new UnprocessableEntityException(`Correct the sheet first: ${errors.join('; ')}`);
      if (!diff.changed)
        throw new ConflictException(
          'The sheet has the same figures as the quote: dismiss it instead',
        );
      let target = q.id;
      let ids = new Map<string, string>();
      if (how.kind === 'new_revision') {
        const before = (await this.quotations.tree(trx, q.id)) as unknown as TreeOption[];
        target = await this.quotations.reviseIn(
          trx,
          ctx,
          companyId,
          q.id,
          'Imported from the costing sheet saved in Excel',
        );
        ids = sameShape(
          before,
          (await this.quotations.tree(trx, target)) as unknown as TreeOption[],
        );
      }
      if (edit.source === 'erp_copy') {
        const tree = (await this.quotations.tree(trx, target)) as unknown as TreeOption[];
        await this.quotations.updateIn(trx, ctx, target, {
          options: planToOptions(plan, tree, ids),
          fxRates: plan.fxRates,
          confirmReset: true,
        });
      } else {
        const doc = await this.legacySheet(trx, edit);
        const r = await this.quotations.applyCosting(
          trx,
          target,
          { id: doc.id, data: doc.data, source_path: doc.source_path },
          q.workbook_path ? 'sync' : 'match',
        );
        if (!r.applied)
          throw new UnprocessableEntityException(`The workbook cannot be imported: ${r.held}`);
        if (target === q.id && q.status === 'approved') {
          await trx
            .updateTable('quotations')
            .set({ status: 'draft', updated_at: new Date() })
            .where('id', '=', target)
            .execute();
          await this.audit.record(trx, ctx, {
            action: 'quotation.approval_invalidated',
            entityType: 'quotation',
            entityId: target,
            after: { fields: ['options'], reason: 'Imported from the costing workbook' },
          });
        }
        await this.quotations.requestFile(trx, ctx, target);
      }
      await trx
        .updateTable('quote_sheet_edits')
        .set({
          status: 'imported',
          quotation_id: target,
          decided_by: ctx.user!.id,
          decided_at: new Date(),
        })
        .where('id', '=', edit.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quotation.sheet_imported',
        entityType: 'quotation',
        entityId: target,
        after: {
          edit: edit.id,
          source: edit.source,
          from: q.id,
          new_revision: how.kind === 'new_revision',
          options: diff.options.map((o) => ({
            name: o.name,
            before: o.before_net,
            after: o.after_net,
          })),
        },
      });
      return target;
    });
    this.onedrive?.kick(companyId);
    return this.quotations.get(ctx, targetId);
  }

  /** Keep the quote's figures; the sheet is written again from the quote (the ERP wins). */
  async dismissEdit(ctx: RequestContext, id: string, editId: string, note: string) {
    this.needCosting(ctx);
    const companyId = ctx.companyId!;
    const asked = await this.quote(ctx, id);
    await this.db.transaction().execute(async (trx) => {
      const edit = await this.editFor(trx, companyId, asked.number, editId);
      await trx
        .updateTable('quote_sheet_edits')
        .set({ status: 'dismissed', decided_by: ctx.user!.id, decided_at: new Date(), note })
        .where('id', '=', edit.id)
        .execute();
      const q = await this.liveQuote(trx, companyId, asked.number);
      if (q) await this.quotations.requestFile(trx, ctx, q.id);
      await this.audit.record(trx, ctx, {
        action: 'quotation.sheet_edit_dismissed',
        entityType: 'quotation',
        entityId: q?.id ?? asked.id,
        after: { edit: edit.id, source: edit.source, note },
      });
    });
    this.onedrive?.kick(companyId);
    return this.state(ctx, id);
  }

  /** Write the ERP's copy now (and retry any write of this quote that is waiting). */
  async writeNow(ctx: RequestContext, id: string) {
    const q = await this.quote(ctx, id);
    if (!this.onedrive || !(await this.onedrive.hasSource(q.company_id)))
      throw new ConflictException(
        'No OneDrive folder is connected (Administration > Data migration > OneDrive)',
      );
    if (!q.tender_id) throw new ConflictException('This quotation has no deal, so no deal folder');
    await this.db.transaction().execute(async (trx) => {
      await this.quotations.requestFile(trx, ctx, q.id);
      await this.onedrive!.retryWrites(trx, q.company_id, q.id);
    });
    await this.onedrive.flush(q.company_id);
    return this.state(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private needCosting(ctx: RequestContext) {
    if (!this.quotations.canCost(ctx))
      throw new ForbiddenException('The costing sheet shows costs: you may not see them');
  }

  private async quote(ctx: RequestContext, id: string) {
    const q = await this.db
      .selectFrom('quotations')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!q) throw new NotFoundException('Quotation not found');
    return q;
  }

  /** The latest live revision of a quote number. */
  private liveQuote(executor: Kysely<DB>, companyId: string, number: string) {
    return executor
      .selectFrom('quotations')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('number', '=', number)
      .where('status', 'not in', ['superseded', 'cancelled'])
      .orderBy('revision', 'desc')
      .executeTakeFirst();
  }

  private copyOf(executor: Kysely<DB>, companyId: string, number: string) {
    return executor
      .selectFrom('quote_sheets')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('number', '=', number)
      .executeTakeFirst();
  }

  private pendingEdit(executor: Kysely<DB>, companyId: string, number: string) {
    return executor
      .selectFrom('quote_sheet_edits')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('number', '=', number)
      .where('status', '=', 'pending')
      .executeTakeFirst();
  }

  private async editFor(trx: Kysely<DB>, companyId: string, number: string, editId: string) {
    const edit = await trx
      .selectFrom('quote_sheet_edits')
      .selectAll()
      .where('id', '=', editId)
      .where('company_id', '=', companyId)
      .where('number', '=', number)
      .forUpdate()
      .executeTakeFirst();
    if (!edit) throw new NotFoundException('Sheet edit not found');
    if (edit.status !== 'pending')
      throw new ConflictException(`This sheet edit was already ${edit.status}`);
    return edit;
  }

  private async legacySheet(executor: Kysely<DB>, edit: SheetEdit) {
    return executor
      .selectFrom('legacy_documents')
      .select(['id', 'data', 'source_path'])
      .where('id', '=', edit.legacy_document_id!)
      .executeTakeFirstOrThrow();
  }

  /** The quote against the waiting sheet. */
  private async compare(executor: Kysely<DB>, q: Quotation, edit: SheetEdit) {
    const tree = (await this.quotations.tree(executor, q.id)) as unknown as TreeOption[];
    const rates = q.fx_rates as Record<string, string>;
    const current = sheetFromTree({ ...q, fx_rates: rates }, tree);
    let sheet: QuoteSheet;
    let held: string | null = null;
    if (edit.source === 'erp_copy') sheet = edit.data as unknown as QuoteSheet;
    else {
      const doc = await this.legacySheet(executor, edit);
      const { imp } = await this.quotations.readCosting(
        executor,
        q.id,
        (doc.data ?? {}) as SheetData,
        q.workbook_path ? 'sync' : 'match',
      );
      held = imp.held;
      sheet = held
        ? { ...current, options: [], notes: [] }
        : sheetFromImport({ ...q, fx_rates: rates }, tree, imp);
    }
    const { diff, plan } = diffSheets(
      current,
      sheet,
      { currency: q.currency, vatRate: q.vat_rate },
      new Map(tree.map((o) => [o.id, o.net_total])),
    );
    return { diff, plan, held };
  }
}
