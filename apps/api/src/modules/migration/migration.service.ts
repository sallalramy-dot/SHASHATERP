import {
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { sql } from 'kysely';
import { APP_CONFIG, type AppConfig } from '../../config/config';
import { DATABASE, Database } from '../../database/database';
import type {
  ImportRecordStatus,
  ImportRecordType,
  LegacyDocumentType,
} from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { likePattern } from '../../common/columns';
import { SequencesService } from '../organization/sequences.service';
import { AuditService } from '../audit/audit.service';
import { CrmService } from '../crm/crm.service';
import { SuppliersService } from '../procurement/suppliers.service';
import { inquiryValue } from '../tenders/tenders.service';
import { OneDriveService } from '../onedrive/onedrive.service';

type Data = Record<string, unknown>;

export interface StagedRecord {
  recordType: ImportRecordType;
  reference?: string | null;
  data: Data;
  sourcePath: string;
  sourceLocator?: string | null;
  confidence?: number | null;
  flags?: string[];
}

/** Master data loads first, so documents can link to the parties they name. */
const LOAD_ORDER: ImportRecordType[] = [
  'customer',
  'supplier',
  'quotation',
  'customer_po',
  'customer_invoice',
  'supplier_po',
  'costing_sheet',
];
const DOCUMENT_TYPES: LegacyDocumentType[] = [
  'quotation',
  'customer_po',
  'customer_invoice',
  'supplier_po',
  'costing_sheet',
];
// Who sees legacy documents in the main screens: the readers of that kind of document.
const HISTORY_READ: Record<LegacyDocumentType, string> = {
  quotation: 'sales.quotations.read',
  customer_po: 'sales.orders.read',
  customer_invoice: 'finance.read',
  supplier_po: 'procurement.orders.read',
  // Costs and margins: only for those who may see quotation costing.
  costing_sheet: 'sales.quotations.costing',
};

// Who may edit a legacy document (saved as a new revision).
const REVISE_PERMS: Record<LegacyDocumentType, string[]> = {
  quotation: ['sales.quotations.manage'],
  costing_sheet: ['sales.quotations.manage', 'sales.quotations.costing'],
  customer_po: ['migration.load'],
  customer_invoice: ['migration.load'],
  supplier_po: ['migration.load'],
};

export interface CostingLineInput {
  model?: string | null;
  description?: string | null;
  quantity?: number | null;
  unit_cost?: number | null;
  supplier_discount?: number | null;
  shipping_pct?: number | null;
  margin?: number | null;
  discount_line?: boolean;
  /** Currency of the unit cost (and so of the line's prices); default: the tab's currency. */
  cost_currency?: string | null;
  [k: string]: unknown;
}
export interface CostingOptionInput {
  tab: string;
  usd_rate?: number | null;
  /** Rates to AED by currency, for lines priced in other currencies. */
  fx?: Record<string, number> | null;
  lines: CostingLineInput[];
  [k: string]: unknown;
}

const r4 = (v: number) => Math.round(v * 10000) / 10000;
const INPUTS = [
  'quantity',
  'unit_cost',
  'supplier_discount',
  'shipping_pct',
  'margin',
  'cost_currency',
] as const;

/**
 * The currency of a costing tab: a tab with a USD rate prices in USD (the
 * sheet's AED column is price x rate), otherwise in AED.
 */
export const tabCurrency = (o: { usd_rate?: number | null }) => (o.usd_rate ? 'USD' : 'AED');
/** Rate to AED for a currency in a tab, or null when unknown. */
export const rateToAed = (
  o: { usd_rate?: number | null; fx?: Record<string, number> | null },
  cur: string,
) => (cur === 'AED' ? 1 : (o.fx?.[cur] ?? (cur === 'USD' ? (o.usd_rate ?? null) : null)));
const nz = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Recalculate a costing tab the way SHASHAT's sheet does: discounted cost =
 * unit cost x (1 - supplier discount); price ex works = discounted cost /
 * (1 - margin); delivered = ex works x (1 + shipping %); AED = USD x rate.
 * Only lines whose inputs changed from `prev` (or new lines) are recalculated,
 * so figures typed by hand in the original workbook stay as they were; an
 * option with no changed line is kept exactly as imported.
 */
export function recalcOption(o: CostingOptionInput, prev?: CostingOptionInput) {
  const optCur = tabCurrency(o);
  const optRate = rateToAed(o, optCur) ?? 1;
  let touched =
    !prev ||
    prev.lines.length !== o.lines.length ||
    prev.usd_rate !== o.usd_rate ||
    JSON.stringify(prev.fx ?? {}) !== JSON.stringify(o.fx ?? {});
  const lines = o.lines.map((l, i) => {
    const before = prev?.lines[i];
    const same = before && INPUTS.every((k) => (before[k] ?? null) === (l[k] ?? null));
    if (same && !touched) return { ...before, ...l };
    if (
      same &&
      before &&
      prev?.usd_rate === o.usd_rate &&
      JSON.stringify(prev?.fx ?? {}) === JSON.stringify(o.fx ?? {})
    )
      return { ...before, ...l };
    touched = true;
    const q = l.quantity;
    const uc = l.unit_cost;
    if (l.discount_line || q == null || uc == null) return l;
    const margin = Math.min(Math.max(l.margin ?? 0, 0), 0.99);
    const ship = l.shipping_pct ?? 0;
    const dc = uc * (1 - (l.supplier_discount ?? 0));
    const upEx = dc / (1 - margin);
    const upDel = upEx * (1 + ship);
    const cur = (l.cost_currency ?? optCur).toUpperCase();
    const rate = rateToAed(o, cur);
    return {
      ...l,
      discounted_unit_cost: r4(dc),
      unit_price_exworks: r4(upEx),
      total_price_exworks: r4(upEx * q),
      unit_price_delivered: r4(upDel),
      total_price_delivered: r4(upDel * q),
      ...(rate
        ? {
            total_aed: r4(upEx * q * rate),
            total_aed_delivered: r4(upDel * q * rate),
            currency_issue: undefined,
          }
        : {
            total_aed: undefined,
            total_aed_delivered: undefined,
            currency_issue: `No rate to AED for ${cur}: add it to the tab's rates`,
          }),
    };
  });
  if (!touched && prev) return { ...prev, ...o, lines };
  let cost = 0;
  let costEx = 0;
  let price = 0;
  let priceEx = 0;
  for (const l of lines as CostingLineInput[]) {
    if (l.discount_line) continue;
    // Totals are in the tab's currency: lines in another currency are converted through AED.
    const f = (rateToAed(o, (l.cost_currency ?? optCur).toUpperCase()) ?? optRate) / optRate;
    const q = nz(l.quantity);
    const dc = nz(l.unit_cost) * (1 - nz(l.supplier_discount)) * f;
    costEx += dc * q;
    cost += dc * q * (1 + nz(l.shipping_pct));
    priceEx += nz(l.total_price_exworks) * f;
    price += (nz(l.total_price_delivered) || nz(l.total_price_exworks)) * f;
  }
  return {
    ...o,
    lines,
    total_cost: r4(cost),
    total_price: r4(price),
    gross_margin_exworks: priceEx ? r4(1 - costEx / priceEx) : undefined,
    gross_margin_delivered: price ? r4(1 - cost / price) : undefined,
  };
}

const CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.doc': 'application/msword',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.dwg': 'application/acad',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.msg': 'application/vnd.ms-outlook',
  '.eml': 'message/rfc822',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
  '.rtf': 'application/rtf',
};

/** What a project file is, from its name and folder (first rule that fits). */
const FILE_KINDS: [string, RegExp][] = [
  ['Delivery note', /(^|[^a-z])(dn|d\.n)([^a-z]|$)|deliver/],
  ['Order acknowledgement', /(^|[^a-z])oa([^a-z]|$)|acknowledg|order conf/],
  ['Proforma invoice', /proforma|p-inv/],
  ['Invoice', /(^|[^a-z])inv([^a-z]|$)|invoice/],
  ['Completion / handover', /completion|handover|hand over|(^|[^a-z])(cc|cr)-\d|taking over/],
  ['Test report (SAT / FAT)', /(^|[^a-z])(sat|fat)([^a-z]|$)|test report|testing/],
  ['Warranty', /warranty/],
  ['Supplier PO', /^p-out\//],
  ['Customer PO', /(^|[^a-z])(l?po)([^a-z]|\d|$)|purchase order/],
  ['Quotation', /(^|[^a-z])qt-|quot/],
  ['Drawing', /\.dwg$|drawing|layout|shop dr|elevation|as-built/],
  [
    'Submittal / datasheet',
    /datasheet|data sheet|submittal|submital|compliance|spec|brochure|catalog/,
  ],
  ['Tender / BOQ / RFP', /boq|rfp|rfq|tender|scope|requirement/],
  ['Email', /\.(msg|eml)$|email/],
  ['Photo', /\.(jpe?g|png|heic|gif|bmp)$/],
  ['Video', /\.(mp4|mov|avi)$/],
  ['Spreadsheet', /\.(xlsx|xlsm|xls|csv)$/],
];
const fileKind = (rel: string) => {
  const name = rel.toLowerCase().split('/').pop()!;
  for (const [kind, rx] of FILE_KINDS) {
    // The folder decides only for supplier POs; everything else by file name.
    if (kind === 'Supplier PO' ? rx.test(rel.toLowerCase()) : rx.test(name)) return kind;
  }
  return 'Other';
};

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const amount = (v: unknown) => {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).replace(/,/g, '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new BadRequestException(`'${v}' is not an amount`);
  return s;
};
const isoDate = (v: unknown) => {
  const s = str(v);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s))
    throw new BadRequestException(`'${s}' is not a YYYY-MM-DD date`);
  return s;
};

/**
 * Data migration: stage a batch of records extracted from pre-ERP files,
 * review them one by one, then load the approved ones.
 *
 * - Customers and suppliers are matched to existing ones by TRN, then by
 *   name; new ones are created through the CRM and procurement services, so
 *   they get normal codes and audit entries.
 * - Quotations, customer POs, customer invoices and supplier POs from before
 *   the ERP become read-only legacy documents linked to their party. They do
 *   not post to the GL or stock. Open balances and open documents are a later
 *   step, agreed at cut-over (see docs/data-migration.md).
 */
@Injectable()
export class MigrationService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly crm: CrmService,
    private readonly suppliers: SuppliersService,
    private readonly sequences: SequencesService,
    private readonly onedrive: OneDriveService,
  ) {}

  // -------------------------------------------------------------------------
  // Batches
  // -------------------------------------------------------------------------

  async createBatch(
    ctx: RequestContext,
    input: { name: string; source: string; extractor?: string | null; records: StagedRecord[] },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const batch = await trx
        .insertInto('import_batches')
        .values({
          company_id: companyId,
          name: input.name,
          source: input.source,
          extractor: input.extractor ?? null,
          created_by: ctx.user!.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      for (let i = 0; i < input.records.length; i += 500) {
        await trx
          .insertInto('import_records')
          .values(
            input.records.slice(i, i + 500).map((r) => ({
              batch_id: batch.id,
              company_id: companyId,
              record_type: r.recordType,
              reference: r.reference ?? null,
              data: JSON.stringify(r.data),
              source_path: r.sourcePath,
              source_locator: r.sourceLocator ?? null,
              confidence: r.confidence ?? null,
              flags: JSON.stringify(r.flags ?? []),
            })),
          )
          .execute();
      }
      await this.audit.record(trx, ctx, {
        action: 'migration.batch_staged',
        entityType: 'import_batch',
        entityId: batch.id,
        after: { name: batch.name, source: batch.source, records: input.records.length },
      });
      return { ...batch, records: input.records.length };
    });
  }

  async listBatches(companyId: string) {
    const batches = await this.db
      .selectFrom('import_batches as b')
      .leftJoin('users as u', 'u.id', 'b.created_by')
      .selectAll('b')
      .select('u.display_name as created_by_name')
      .where('b.company_id', '=', companyId)
      .orderBy('b.created_at', 'desc')
      .execute();
    const counts = await this.counts(companyId);
    return batches.map((b) => ({ ...b, counts: counts.get(b.id) ?? {} }));
  }

  async getBatch(companyId: string, id: string) {
    const batch = await this.db
      .selectFrom('import_batches as b')
      .leftJoin('users as u', 'u.id', 'b.created_by')
      .selectAll('b')
      .select('u.display_name as created_by_name')
      .where('b.id', '=', id)
      .where('b.company_id', '=', companyId)
      .executeTakeFirst();
    if (!batch) throw new NotFoundException('Import batch not found');
    const byType = await this.db
      .selectFrom('import_records')
      .select(['record_type', 'status', sql<string>`count(*)`.as('n')])
      .where('batch_id', '=', id)
      .groupBy(['record_type', 'status'])
      .execute();
    const summary: Record<string, Record<string, number>> = {};
    for (const r of byType) (summary[r.record_type] ??= {})[r.status] = Number(r.n);
    return { ...batch, counts: (await this.counts(companyId, id)).get(id) ?? {}, summary };
  }

  private async counts(companyId: string, batchId?: string) {
    let q = this.db
      .selectFrom('import_records')
      .select(['batch_id', 'status', sql<string>`count(*)`.as('n')])
      .where('company_id', '=', companyId)
      .groupBy(['batch_id', 'status']);
    if (batchId) q = q.where('batch_id', '=', batchId);
    const out = new Map<string, Record<string, number>>();
    for (const r of await q.execute()) {
      const c = out.get(r.batch_id) ?? {};
      c[r.status] = Number(r.n);
      out.set(r.batch_id, c);
    }
    return out;
  }

  listRecords(
    companyId: string,
    batchId: string,
    f: { status?: string; type?: string; flagged?: boolean; search?: string },
  ) {
    let q = this.db
      .selectFrom('import_records as r')
      .leftJoin('users as u', 'u.id', 'r.reviewed_by')
      .selectAll('r')
      .select('u.display_name as reviewed_by_name')
      .where('r.company_id', '=', companyId)
      .where('r.batch_id', '=', batchId)
      .orderBy('r.record_type')
      .orderBy('r.reference')
      .limit(2000);
    if (f.status) q = q.where('r.status', '=', f.status as ImportRecordStatus);
    if (f.type) q = q.where('r.record_type', '=', f.type as ImportRecordType);
    if (f.flagged) q = q.where(sql<boolean>`jsonb_array_length(r.flags) > 0`);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([eb('r.reference', 'ilike', like), eb('r.source_path', 'ilike', like)]),
      );
    }
    return q.execute();
  }

  async discardBatch(ctx: RequestContext, id: string) {
    return this.db.transaction().execute(async (trx) => {
      const batch = await trx
        .selectFrom('import_batches')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!batch) throw new NotFoundException('Import batch not found');
      const loaded = await trx
        .selectFrom('import_records')
        .select(sql<string>`count(*)`.as('n'))
        .where('batch_id', '=', id)
        .where('status', '=', 'loaded')
        .executeTakeFirstOrThrow();
      if (Number(loaded.n) > 0)
        throw new ConflictException(
          'Records from this batch are already loaded; it cannot be discarded',
        );
      await trx
        .updateTable('import_batches')
        .set({ status: 'discarded' })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'migration.batch_discarded',
        entityType: 'import_batch',
        entityId: id,
        before: { status: batch.status },
        after: { status: 'discarded' },
      });
      return { id, status: 'discarded' };
    });
  }

  // -------------------------------------------------------------------------
  // Review
  // -------------------------------------------------------------------------

  /**
   * Approve, reject or correct one staged record. Approving a record that
   * carries review flags needs a note saying why it is fine.
   */
  async review(
    ctx: RequestContext,
    id: string,
    input: { decision: 'approve' | 'reject'; note?: string | null; data?: Data },
  ) {
    return this.db.transaction().execute(async (trx) => {
      const rec = await trx
        .selectFrom('import_records as r')
        .innerJoin('import_batches as b', 'b.id', 'r.batch_id')
        .selectAll('r')
        .select('b.status as batch_status')
        .where('r.id', '=', id)
        .where('r.company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!rec) throw new NotFoundException('Import record not found');
      if (rec.batch_status === 'discarded') throw new ConflictException('The batch was discarded');
      if (rec.status === 'loaded') throw new ConflictException('The record is already loaded');
      const note = str(input.note);
      if (input.decision === 'approve' && (rec.flags as string[]).length > 0 && !note)
        throw new BadRequestException(
          'This record has review flags: add a note saying why it is fine',
        );
      if (input.decision === 'reject' && !note)
        throw new BadRequestException('Say why the record is rejected');
      const data = input.data ? { ...(rec.data as Data), ...input.data } : (rec.data as Data);
      const status: ImportRecordStatus = input.decision === 'approve' ? 'approved' : 'rejected';
      const row = await trx
        .updateTable('import_records')
        .set({
          status,
          review_note: note,
          reviewed_by: ctx.user!.id,
          reviewed_at: new Date(),
          data: JSON.stringify(data),
          load_error: null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: `migration.record_${status}`,
        entityType: 'import_record',
        entityId: id,
        before: { status: rec.status, data: rec.data },
        after: { status, data, note },
      });
      return row;
    });
  }

  // -------------------------------------------------------------------------
  // Load
  // -------------------------------------------------------------------------

  /**
   * Load every approved record in the batch, master data first. Each record
   * loads in its own transaction: one failure marks that record as failed
   * with the reason and the rest carry on. Loading again retries failures
   * that were re-approved.
   */
  async loadBatch(ctx: RequestContext, batchId: string) {
    const batch = await this.getBatch(ctx.companyId!, batchId);
    if (batch.status === 'discarded') throw new ConflictException('The batch was discarded');
    const approved = await this.db
      .selectFrom('import_records')
      .selectAll()
      .where('batch_id', '=', batchId)
      .where('status', '=', 'approved')
      .execute();
    approved.sort((a, b) => LOAD_ORDER.indexOf(a.record_type) - LOAD_ORDER.indexOf(b.record_type));
    const result = {
      loaded: 0,
      linked: 0,
      failed: 0,
      errors: [] as { id: string; error: string }[],
    };
    for (const rec of approved) {
      try {
        const out = await this.loadRecord(ctx, rec);
        if (out.linked) result.linked++;
        else result.loaded++;
      } catch (e) {
        const error = (e as Error).message;
        result.failed++;
        result.errors.push({ id: rec.id, error });
        await this.db
          .updateTable('import_records')
          .set({ status: 'failed', load_error: error, updated_at: new Date() })
          .where('id', '=', rec.id)
          .execute();
      }
    }
    const left = await this.db
      .selectFrom('import_records')
      .select(sql<string>`count(*)`.as('n'))
      .where('batch_id', '=', batchId)
      .where('status', 'in', ['pending', 'approved', 'failed'])
      .executeTakeFirstOrThrow();
    await this.db.transaction().execute(async (trx) => {
      if (Number(left.n) === 0)
        await trx
          .updateTable('import_batches')
          .set({ status: 'loaded', loaded_by: ctx.user!.id, loaded_at: new Date() })
          .where('id', '=', batchId)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'migration.batch_loaded',
        entityType: 'import_batch',
        entityId: batchId,
        after: { loaded: result.loaded, linked: result.linked, failed: result.failed },
      });
    });
    return result;
  }

  private async loadRecord(
    ctx: RequestContext,
    rec: {
      id: string;
      record_type: ImportRecordType;
      reference: string | null;
      data: unknown;
      source_path: string;
    },
  ): Promise<{ linked: boolean }> {
    const d = rec.data as Data;
    const companyId = ctx.companyId!;
    let targetType: string;
    let targetId: string;
    let linked = false;

    if (rec.record_type === 'customer' || rec.record_type === 'supplier') {
      const name = str(d.name) ?? str(rec.reference);
      if (!name) throw new BadRequestException('Name is missing');
      const trn = str(d.trn);
      const service = rec.record_type === 'customer' ? this.crm : this.suppliers;
      const existing = await service.findByTrnOrName(companyId, trn, name);
      targetType = rec.record_type;
      if (existing) {
        targetId = existing.id;
        linked = true;
      } else if (rec.record_type === 'customer') {
        const row = await this.crm.createCustomer(ctx, {
          name,
          vat_trn: trn,
          status: 'active',
          kind: d.kind === 'government' ? 'government' : 'company',
          email: str(d.email),
          phone: str(d.phone),
          billing_address: str(d.address) ? { line1: str(d.address) } : {},
          notes: `Migrated from ${rec.source_path}`,
        });
        targetId = row.id;
      } else {
        const row = await this.suppliers.create(ctx, {
          name,
          vat_trn: trn,
          country: str(d.country),
          email: str(d.email),
          contact_name: str(d.contact),
          address: str(d.address) ? { line1: str(d.address) } : {},
          currency: str(d.currency) ?? 'USD',
          notes: `Migrated from ${rec.source_path}`,
        });
        targetId = (row as { id: string }).id;
      }
    } else if ((DOCUMENT_TYPES as string[]).includes(rec.record_type)) {
      const number = str(d.number) ?? str(rec.reference);
      if (!number) throw new BadRequestException('Document number is missing');
      const supplierSide = rec.record_type === 'supplier_po';
      const partyName = str(supplierSide ? d.supplier : d.customer);
      const partyTrn = str(supplierSide ? d.supplier_trn : d.customer_trn);
      const party = partyName
        ? await (supplierSide ? this.suppliers : this.crm).findByTrnOrName(
            companyId,
            partyTrn,
            partyName,
          )
        : undefined;
      const row = await this.db.transaction().execute(async (trx) => {
        // A revised source file (extractor sets `supersedes`) is archived as the
        // next revision of the number; anything else with a known number is refused.
        let revision = 0;
        if (d.supersedes === true) {
          const last = await trx
            .selectFrom('legacy_documents')
            .select((eb) => eb.fn.max('revision').as('rev'))
            .where('company_id', '=', companyId)
            .where('document_type', '=', rec.record_type as LegacyDocumentType)
            .where('number', '=', number)
            .executeTakeFirst();
          if (last?.rev !== null && last?.rev !== undefined) revision = Number(last.rev) + 1;
        }
        const doc = await trx
          .insertInto('legacy_documents')
          .values({
            company_id: companyId,
            document_type: rec.record_type as LegacyDocumentType,
            number,
            document_date: isoDate(d.date),
            customer_id: supplierSide ? null : (party?.id ?? null),
            supplier_id: supplierSide ? (party?.id ?? null) : null,
            party_name: partyName,
            // The project key is the quotation number: a quote is its own project, and its
            // POs and invoices carry the quote they were linked to on review.
            project_ref:
              rec.record_type === 'quotation' ? number : (str(d.quotation) ?? str(d.project_id)),
            currency: str(d.currency) ?? 'AED',
            net_amount: amount(d.net),
            vat_amount: amount(d.vat),
            total_amount: amount(d.total),
            data: JSON.stringify(d),
            source_path: rec.source_path,
            import_record_id: rec.id,
            created_by: ctx.user!.id,
            revision,
          })
          .returning(['id'])
          .executeTakeFirstOrThrow()
          .catch((e: { code?: string }) => {
            if (e.code === '23505')
              throw new ConflictException(`${number} is already in the legacy archive`);
            throw e;
          });
        // SHASHAT's quote counter never restarts, so new quotes continue after
        // the highest pre-ERP number instead of repeating one.
        if (rec.record_type === 'quotation')
          await this.sequences.advancePast(trx, companyId, 'quotation', number);
        await this.audit.record(trx, ctx, {
          action:
            revision > 0 ? 'migration.legacy_document_revised' : 'migration.legacy_document_loaded',
          entityType: 'legacy_document',
          entityId: doc.id,
          after: { type: rec.record_type, number, revision, source: rec.source_path },
        });
        return doc;
      });
      targetType = 'legacy_document';
      targetId = row.id;
    } else {
      throw new BadRequestException(`Unknown record type ${rec.record_type}`);
    }

    await this.db
      .updateTable('import_records')
      .set({
        status: 'loaded',
        target_type: targetType,
        target_id: targetId,
        load_error: null,
        updated_at: new Date(),
      })
      .where('id', '=', rec.id)
      .execute();
    return { linked };
  }

  // -------------------------------------------------------------------------
  // Legacy archive
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Original files
  // -------------------------------------------------------------------------

  /** The original PDF or spreadsheet of an archived legacy document. */
  async legacyFile(ctx: RequestContext, id: string) {
    const doc = await this.db
      .selectFrom('legacy_documents')
      .select(['document_type', 'source_path'])
      .where('company_id', '=', ctx.companyId!)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!doc) throw new NotFoundException('Legacy document not found');
    const perms = ctx.permissions ?? new Set<string>();
    if (!perms.has('migration.read') && !perms.has(HISTORY_READ[doc.document_type]))
      throw new ForbiddenException('You may not view this document');
    return this.sourceFile(ctx.companyId!, doc.source_path);
  }

  /** The original file of a staged import record (review screen). */
  async recordFile(companyId: string, id: string) {
    const rec = await this.db
      .selectFrom('import_records as r')
      .innerJoin('import_batches as b', 'b.id', 'r.batch_id')
      .select('r.source_path')
      .where('b.company_id', '=', companyId)
      .where('r.id', '=', id)
      .executeTakeFirst();
    if (!rec) throw new NotFoundException('Record not found');
    return this.sourceFile(companyId, rec.source_path);
  }

  private async sourceFile(companyId: string, sourcePath: string) {
    // Connected to OneDrive through Microsoft 365: the file comes from there.
    if (await this.onedrive.hasSource(companyId)) return this.onedrive.open(companyId, sourcePath);
    const root = this.config.MIGRATION_SOURCE_ROOT;
    if (!root)
      throw new NotFoundException(
        'Original files are not connected: set MIGRATION_SOURCE_ROOT to the OneDrive folder',
      );
    const base = resolve(root);
    const full = resolve(base, sourcePath);
    // Never serve anything outside the source folder.
    if (!full.startsWith(base + sep)) throw new BadRequestException('Invalid file path');
    const info = await stat(full).catch(() => null);
    if (!info?.isFile())
      throw new NotFoundException(`The file is no longer in the source folder: ${sourcePath}`);
    const type = CONTENT_TYPES[extname(full).toLowerCase()] ?? 'application/octet-stream';
    return {
      stream: createReadStream(full),
      type,
      size: info.size,
      name: sourcePath.split('/').pop()!,
    };
  }

  // -------------------------------------------------------------------------
  // Project files: everything in OneDrive about one inquiry / project
  // -------------------------------------------------------------------------

  private fileIndex?: {
    at: number;
    root: string;
    files: { path: string; size: number; modified: string; web_url?: string | null }[];
  };

  /**
   * Every file under the source folder: the OneDrive mirror when Microsoft 365
   * is connected (always current), else the local synced folder (cached for
   * ten minutes).
   */
  private async sourceIndex(
    companyId: string,
  ): Promise<{ path: string; size: number; modified: string; web_url?: string | null }[]> {
    if (await this.onedrive.hasSource(companyId)) return this.onedrive.files(companyId);
    const root = this.config.MIGRATION_SOURCE_ROOT;
    if (!root)
      throw new NotFoundException(
        'Original files are not connected: set MIGRATION_SOURCE_ROOT to the OneDrive folder',
      );
    if (this.fileIndex && this.fileIndex.root === root && Date.now() - this.fileIndex.at < 600_000)
      return this.fileIndex.files;
    const base = resolve(root);
    const files: { path: string; size: number; modified: string }[] = [];
    const walk = async (dir: string, rel: string) => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (e.name.startsWith('~$') || e.name === 'desktop.ini' || e.name.startsWith('.')) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(join(dir, e.name), r);
        else if (e.isFile()) {
          const s = await stat(join(dir, e.name)).catch(() => null);
          if (s)
            files.push({ path: r, size: s.size, modified: s.mtime.toISOString().slice(0, 10) });
        }
      }
    };
    await walk(base, '');
    this.fileIndex = { at: Date.now(), root, files };
    return files;
  }

  /**
   * All files of the project a legacy document belongs to: its inquiry folder
   * (Inquires/…SHA-QT-YY-NNN…), any file named after the quote (delivery notes,
   * completion certificates…), and the archived POs and invoices filed under
   * it. Each with its kind; the inquiry workbook is the master sheet.
   */
  async projectFiles(ctx: RequestContext, id: string) {
    const types = this.readableTypes(ctx);
    const doc = await this.db
      .selectFrom('legacy_documents')
      .select(['document_type', 'number', 'project_ref', 'source_path', 'company_id'])
      .where('company_id', '=', ctx.companyId!)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!doc) throw new NotFoundException('Legacy document not found');
    if (!types.includes(doc.document_type))
      throw new ForbiddenException('You may not view this document');
    const number =
      doc.document_type === 'quotation' || doc.document_type === 'costing_sheet'
        ? doc.number
        : doc.project_ref;
    return this.filesOf(ctx, number);
  }

  /** The files of an inquiry by its quote number (SHA-QT-YY-NNN), for the inquiry page. */
  async inquiryFiles(ctx: RequestContext, number: string) {
    if (!this.readableTypes(ctx).includes('quotation'))
      throw new ForbiddenException('You may not view these documents');
    return this.filesOf(ctx, number);
  }

  private async filesOf(ctx: RequestContext, number: string | null) {
    const types = this.readableTypes(ctx);
    const m = /QT-(\d\d)-0*(\d{1,4})/i.exec(number ?? '');
    const files = await this.sourceIndex(ctx.companyId!);
    const archived = number
      ? await this.db
          .selectFrom('legacy_documents as l')
          .select(['l.id', 'l.document_type', 'l.number', 'l.source_path'])
          .where('l.company_id', '=', ctx.companyId!)
          .where((eb) => eb.or([eb('l.project_ref', '=', number), eb('l.number', '=', number)]))
          .where('l.document_type', 'in', types)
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
          .execute()
      : [];
    let folder: string | null = null;
    const keyRx = m ? new RegExp(`QT-${m[1]}-0*${m[2]}(?!\\d)`, 'i') : null;
    if (keyRx) {
      // The inquiry folder: the path segment carrying the quote number.
      const fromPath = (p: string) => {
        const parts = p.split('/');
        const i = parts.findIndex((s, j) => j < parts.length - 1 && keyRx.test(s));
        return i >= 0 ? parts.slice(0, i + 1).join('/') : null;
      };
      const exists = (dir: string | null) =>
        !!dir && files.some((f) => f.path.startsWith(`${dir}/`));
      folder =
        archived.map((a) => fromPath(a.source_path)).find(exists) ??
        files
          .map((f) => (f.path.startsWith('Inquires/') ? fromPath(f.path) : null))
          .find(Boolean) ??
        null;
    }
    const named = m ? new RegExp(`(SHA|QT)[^/]*?(20)?${m[1]}[-_ ]0*${m[2]}(?![0-9])`, 'i') : null;
    const legacyBy = new Map(archived.map((a) => [a.source_path, a]));
    const picked = files.filter(
      (f) =>
        (folder && f.path.startsWith(`${folder}/`)) ||
        legacyBy.has(f.path) ||
        (named && !f.path.startsWith('Inquires/') && named.test(f.path.split('/').pop()!)),
    );
    const out = picked.map((f) => {
      const a = legacyBy.get(f.path);
      return {
        ...f,
        name: f.path.split('/').pop()!,
        folder: f.path.slice(0, f.path.lastIndexOf('/')),
        kind: a
          ? ({
              quotation: 'Quotation',
              customer_po: 'Customer PO',
              customer_invoice: 'Invoice',
              supplier_po: 'Supplier PO',
              costing_sheet: 'Master sheet (costing)',
            }[a.document_type] ?? fileKind(f.path))
          : fileKind(f.path),
        legacy_id: a?.id ?? null,
        legacy_number: a?.number ?? null,
      };
    });
    // The master sheet: the archived costing workbook, else the latest QT workbook in the folder.
    const sheet =
      out.find((f) => f.kind === 'Master sheet (costing)') ??
      out
        .filter((f) => /\.(xlsx|xlsm|xls)$/i.test(f.name) && keyRx?.test(f.name))
        .sort((a, b) => b.modified.localeCompare(a.modified))[0] ??
      out
        .filter((f) => /\.(xlsx|xlsm)$/i.test(f.name) && /qt-?\d/i.test(f.name))
        .sort((a, b) => b.modified.localeCompare(a.modified))[0];
    if (sheet) sheet.kind = 'Master sheet (costing)';
    return {
      number,
      folder,
      master_sheet: sheet?.path ?? null,
      files: out.sort(
        (a, b) => a.kind.localeCompare(b.kind) || b.modified.localeCompare(a.modified),
      ),
    };
  }

  /** Open one file of a project (any file in the source folder, for those who may read quotes). */
  async projectFile(ctx: RequestContext, path: string) {
    const perms = ctx.permissions ?? new Set<string>();
    if (!perms.has('migration.read') && !perms.has(HISTORY_READ.quotation))
      throw new ForbiddenException('You may not open project files');
    const files = await this.sourceIndex(ctx.companyId!);
    if (!files.some((f) => f.path === path)) throw new NotFoundException('File not found');
    return this.sourceFile(ctx.companyId!, path);
  }

  private readableTypes(ctx: RequestContext) {
    const perms = ctx.permissions ?? new Set<string>();
    return (Object.keys(HISTORY_READ) as LegacyDocumentType[]).filter(
      (t) => perms.has('migration.read') || perms.has(HISTORY_READ[t]),
    );
  }

  /**
   * One legacy document with everything else archived under the same project
   * (its quote, costing sheet, customer POs, invoices and supplier POs).
   */
  async historyDocument(ctx: RequestContext, id: string) {
    const types = this.readableTypes(ctx);
    const doc = await this.db
      .selectFrom('legacy_documents as l')
      .leftJoin('customers as c', 'c.id', 'l.customer_id')
      .leftJoin('suppliers as s', 's.id', 'l.supplier_id')
      .selectAll('l')
      .select(['c.name as customer_name', 's.name as supplier_name'])
      .where('l.company_id', '=', ctx.companyId!)
      .where('l.id', '=', id)
      .executeTakeFirst();
    if (!doc) throw new NotFoundException('Legacy document not found');
    if (!types.includes(doc.document_type))
      throw new ForbiddenException('You may not view this document');
    const related = doc.project_ref
      ? (await this.listLegacy(ctx.companyId!, { types, projectRef: doc.project_ref })).filter(
          (r) => r.id !== doc.id,
        )
      : [];
    // Its file in Excel online / OneDrive, when Microsoft 365 is connected.
    const urls = await this.onedrive.webUrls(
      ctx.companyId!,
      [doc.source_path, ...related.map((r) => r.source_path)].filter(Boolean),
    );
    const withUrl = <T extends { source_path: string }>(r: T) => ({
      ...r,
      source_web_url: urls.get(r.source_path) ?? null,
    });
    Object.assign(doc, { source_web_url: urls.get(doc.source_path) ?? null });
    related.splice(0, related.length, ...related.map(withUrl));
    if (doc.document_type !== 'quotation') return { ...doc, related };
    // Same rule as the leads view: set by hand, else won with a PO or invoice, else by age.
    const set = (doc.data as Record<string, unknown>).outcome;
    // Orders count even if the reader may not open them.
    const order = await this.db
      .selectFrom('legacy_documents')
      .select('id')
      .where('company_id', '=', doc.company_id)
      .where('project_ref', '=', doc.number)
      .where('document_type', 'in', ['customer_po', 'customer_invoice'])
      .where(sql<boolean>`COALESCE(data->>'voided', '') <> 'true'`)
      .where(sql<boolean>`COALESCE(data->>'cancelled', '') <> 'true'`)
      .executeTakeFirst();
    const stale =
      !!doc.document_date &&
      new Date(doc.document_date).getTime() < Date.now() - 365 * 24 * 3600 * 1000;
    const outcome =
      set === 'won' || set === 'lost' || set === 'active'
        ? set
        : order
          ? 'won'
          : stale
            ? 'lost'
            : 'active';
    return { ...doc, related, outcome, outcome_set: typeof set === 'string' };
  }

  /**
   * Pre-ERP sales and purchasing by year: quoted, ordered (customer POs),
   * invoiced and bought. Reporting only: none of it is in the ledger.
   */
  async historySummary(ctx: RequestContext) {
    const types = this.readableTypes(ctx);
    if (!types.length) throw new ForbiddenException('You may not view these documents');
    // Invoices count net of VAT, like revenue; other documents at their printed total.
    const amount = sql<string>`COALESCE(
      CASE WHEN l.document_type = 'customer_invoice' AND l.data->>'net' ~ '^-?[0-9.]+$'
           THEN (l.data->>'net')::numeric END,
      CASE WHEN l.document_type = 'costing_sheet' AND l.data->>'net' ~ '^-?[0-9.]+$'
           THEN (l.data->>'net')::numeric END,
      l.total_amount, 0)`;
    const rows = await this.db
      .selectFrom('legacy_documents as l')
      .select([
        'l.document_type',
        sql<string>`to_char(l.document_date, 'YYYY')`.as('year'),
        sql<string>`count(*)`.as('count'),
        sql<string>`sum(${amount}) FILTER (WHERE l.currency = 'AED')`.as('amount'),
        sql<string>`count(*) FILTER (WHERE l.currency <> 'AED')`.as('other_currency'),
      ])
      .where('l.company_id', '=', ctx.companyId!)
      .where('l.document_type', 'in', types)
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
      .where(sql<boolean>`COALESCE(l.data->>'voided', '') <> 'true'`)
      .where(sql<boolean>`COALESCE(l.data->>'cancelled', '') <> 'true'`)
      .groupBy(['l.document_type', sql`to_char(l.document_date, 'YYYY')`])
      .orderBy(sql`to_char(l.document_date, 'YYYY')`)
      .execute();
    return rows.map((r) => ({
      type: r.document_type,
      year: r.year,
      count: Number(r.count),
      amount: Number(r.amount ?? 0),
      otherCurrency: Number(r.other_currency),
    }));
  }

  /**
   * Every lead with its year and outcome: pre-ERP quotations (a quote was the
   * lead before the ERP) and CRM opportunities. A legacy quote is won when a
   * customer PO or invoice is on file for it, lost when it is over a year
   * old without one, otherwise still active; a user can set the outcome.
   */
  async leads(ctx: RequestContext) {
    const perms = ctx.permissions ?? new Set<string>();
    const out: {
      source: 'legacy' | 'crm' | 'tender';
      id: string;
      number: string;
      date: string | null;
      customer: string | null;
      title: string | null;
      value: number;
      currency: string;
      outcome: 'won' | 'active' | 'lost';
      basis: string;
      bids?: number;
    }[] = [];
    if (perms.has('migration.read') || perms.has(HISTORY_READ.quotation)) {
      const rows = await this.db
        .selectFrom('legacy_documents as l')
        .leftJoin('customers as c', 'c.id', 'l.customer_id')
        .select([
          'l.id',
          'l.number',
          sql<string | null>`to_char(l.document_date, 'YYYY-MM-DD')`.as('date'),
          sql<string | null>`COALESCE(c.name, l.party_name, l.data->>'customer')`.as('customer'),
          sql<string | null>`COALESCE(l.data->>'title', l.data->>'project')`.as('title'),
          sql<string>`COALESCE(l.net_amount, l.total_amount, 0)`.as('value'),
          'l.currency',
          sql<string | null>`l.data->>'outcome'`.as('set_outcome'),
          sql<boolean>`EXISTS (
            SELECT 1 FROM legacy_documents w
             WHERE w.company_id = l.company_id AND w.project_ref = l.number
               AND w.document_type IN ('customer_po', 'customer_invoice')
               AND COALESCE(w.data->>'voided', '') <> 'true'
               AND COALESCE(w.data->>'cancelled', '') <> 'true'
               AND NOT EXISTS (SELECT 1 FROM legacy_documents x
                                WHERE x.company_id = w.company_id AND x.document_type = w.document_type
                                  AND x.number = w.number AND x.revision > w.revision))`.as(
            'has_order',
          ),
          sql<boolean>`l.document_date < current_date - interval '1 year'`.as('stale'),
        ])
        .where('l.company_id', '=', ctx.companyId!)
        .where('l.document_type', '=', 'quotation')
        .where(sql<boolean>`COALESCE(l.data->>'voided', '') <> 'true'`)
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
      for (const r of rows) {
        const set = ['won', 'active', 'lost'].includes(r.set_outcome ?? '')
          ? (r.set_outcome as 'won' | 'active' | 'lost')
          : null;
        out.push({
          source: 'legacy',
          id: r.id,
          number: r.number,
          date: r.date,
          customer: r.customer,
          title: r.title,
          value: Number(r.value),
          currency: r.currency,
          outcome: set ?? (r.has_order ? 'won' : r.stale ? 'lost' : 'active'),
          basis: set
            ? 'set by hand'
            : r.has_order
              ? 'customer PO or invoice on file'
              : r.stale
                ? 'no PO within a year'
                : 'recent quote',
        });
      }
    }
    if (perms.has('crm.opportunities.read')) {
      const opps = await this.db
        .selectFrom('opportunities as o')
        .innerJoin('customers as c', 'c.id', 'o.customer_id')
        .select([
          'o.id',
          'o.number',
          sql<string>`to_char(o.created_at, 'YYYY-MM-DD')`.as('date'),
          'c.name as customer',
          'o.title',
          sql<string>`COALESCE(o.estimated_value, 0)`.as('value'),
          'o.currency',
          'o.stage',
        ])
        .where('o.company_id', '=', ctx.companyId!)
        .execute();
      for (const o of opps)
        out.push({
          source: 'crm',
          id: o.id,
          number: o.number,
          date: o.date,
          customer: o.customer,
          title: o.title,
          value: Number(o.value),
          currency: o.currency,
          outcome: o.stage === 'won' ? 'won' : o.stage === 'lost' ? 'lost' : 'active',
          basis: `pipeline stage: ${o.stage}`,
        });
    }
    if (!out.length && !perms.has('crm.opportunities.read') && !perms.has(HISTORY_READ.quotation))
      throw new ForbiddenException('You may not view leads');
    return (await this.countTendersOnce(ctx, out)).sort((a, b) =>
      (b.date ?? '').localeCompare(a.date ?? ''),
    );
  }

  /**
   * Quotes to several integrators for one project are one lead: replace the
   * bids of each tender by the tender, valued at its highest bid. A tender is
   * won when a bid won, lost when it was closed or every bid is lost, else
   * still active.
   */
  private async countTendersOnce<
    L extends {
      source: 'legacy' | 'crm' | 'tender';
      id: string;
      number: string;
      date: string | null;
      customer: string | null;
      title: string | null;
      value: number;
      currency: string;
      outcome: 'won' | 'active' | 'lost';
      basis: string;
      bids?: number;
    },
  >(ctx: RequestContext, leads: L[]): Promise<L[]> {
    const bids = await this.db
      .selectFrom('tender_bids as b')
      .innerJoin('tenders as t', 't.id', 'b.tender_id')
      .select([
        't.id as tender_id',
        't.number',
        't.title',
        't.end_client',
        't.status',
        sql<string>`to_char(t.created_at, 'YYYY-MM-DD')`.as('created'),
        'b.integrator_name',
        'b.legacy_quote_number',
        'b.opportunity_id',
        'b.value',
        'b.currency',
        sql<string | null>`to_char(b.bid_date, 'YYYY-MM-DD')`.as('bid_date'),
        'b.outcome',
        'b.is_likely',
        'b.kind',
      ])
      .where('t.company_id', '=', ctx.companyId!)
      .execute();
    if (!bids.length) return leads;
    const byTender = new Map<string, typeof bids>();
    for (const b of bids) byTender.set(b.tender_id, [...(byTender.get(b.tender_id) ?? []), b]);
    const member = new Map<string, string>(); // lead key -> tender id
    const budgetary = new Set<string>(); // budget prices to the end client: no win or loss
    for (const b of bids) {
      const keys = [
        b.legacy_quote_number && `legacy:${b.legacy_quote_number}`,
        b.opportunity_id && `crm:${b.opportunity_id}`,
      ].filter((k): k is string => !!k);
      for (const k of keys) {
        member.set(k, b.tender_id);
        if (b.kind === 'budgetary') budgetary.add(k);
      }
    }
    const keyOf = (l: L) => (l.source === 'legacy' ? `legacy:${l.number}` : `crm:${l.id}`);
    const members = new Map<string, L[]>();
    const rest: L[] = [];
    for (const l of leads) {
      const t = member.get(keyOf(l));
      if (t) members.set(t, [...(members.get(t) ?? []), l]);
      else rest.push(l);
    }
    for (const [tid, tb] of byTender) {
      const t = tb[0]!;
      const all = members.get(tid) ?? [];
      const ms = all.filter((m) => !budgetary.has(keyOf(m)));
      const winner = tb.find((b) => b.outcome === 'won');
      const memberWon = ms.find((m) => m.outcome === 'won');
      const outcome: L['outcome'] =
        t.status === 'won' || winner || memberWon
          ? 'won'
          : t.status === 'lost' || t.status === 'cancelled'
            ? 'lost'
            : ms.length &&
                ms.every((m) => m.outcome === 'lost') &&
                tb.every(
                  (b) =>
                    b.kind === 'budgetary' ||
                    b.outcome !== 'open' ||
                    !!b.legacy_quote_number ||
                    !!b.opportunity_id,
                )
              ? 'lost'
              : 'active';
      // Options and integrators count once: the winning value, else likely, else highest.
      const top = inquiryValue(tb);
      const dates = [...tb.map((b) => b.bid_date), ...all.map((m) => m.date)].filter(
        (d): d is string => !!d,
      );
      rest.push({
        source: 'tender',
        id: tid,
        number: t.number,
        date: dates.sort()[0] ?? t.created,
        customer: t.end_client ?? `${tb.length} integrators`,
        title: t.title,
        value: top.value,
        currency: top.currency,
        outcome,
        basis:
          outcome === 'won'
            ? `tender, ${tb.length} bids: won by ${(winner ?? tb.find((b) => b.legacy_quote_number === memberWon?.number))?.integrator_name ?? memberWon?.customer ?? 'an integrator'}`
            : `tender, ${tb.length} bids${t.status === 'open' ? '' : `: ${t.status}`}`,
        bids: tb.length,
      } as L);
    }
    return rest;
  }

  /**
   * Edit a legacy document in the ERP. The archive stays append-only: the edit
   * is saved as the next revision of the document (the latest one is shown),
   * so the imported original and every change remain on record.
   */
  async revise(
    ctx: RequestContext,
    id: string,
    b: {
      outcome?: 'won' | 'active' | 'lost' | null;
      cancelled?: boolean;
      /** Link the document to an existing customer (customer-side documents). */
      customerId?: string | null;
      voided?: boolean;
      /** Correct the document date (e.g. a file date read instead of the printed one). */
      date?: string;
      outcomeNote?: string | null;
      title?: string | null;
      /** File a customer PO or invoice under the quotation it belongs to. */
      quotation?: string | null;
      options?: CostingOptionInput[];
      note?: string | null;
    },
  ) {
    const perms = ctx.permissions ?? new Set<string>();
    return this.db.transaction().execute(async (trx) => {
      const doc = await trx
        .selectFrom('legacy_documents')
        .selectAll()
        .where('company_id', '=', ctx.companyId!)
        .where('id', '=', id)
        .executeTakeFirst();
      if (!doc) throw new NotFoundException('Legacy document not found');
      const need = REVISE_PERMS[doc.document_type];
      if (!need.every((p) => perms.has(p)))
        throw new ForbiddenException('You may not edit this document');
      // Serialise edits of one document; the edit must start from its latest revision.
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`legacy:${doc.company_id}:${doc.document_type}:${doc.number}`}))`.execute(
        trx,
      );
      const latest = await trx
        .selectFrom('legacy_documents')
        .select((eb) => eb.fn.max('revision').as('rev'))
        .where('company_id', '=', doc.company_id)
        .where('document_type', '=', doc.document_type)
        .where('number', '=', doc.number)
        .executeTakeFirstOrThrow();
      if (Number(latest.rev) !== doc.revision)
        throw new ConflictException('Someone changed this document meanwhile: reload it first');

      const data = { ...(doc.data as Record<string, unknown>) };
      const changed: string[] = [];
      if (b.outcome !== undefined) {
        if (doc.document_type !== 'quotation')
          throw new BadRequestException('Only a quotation has an outcome');
        if (b.outcome === null) delete data.outcome;
        else data.outcome = b.outcome;
        data.outcome_note = b.outcomeNote ?? null;
        changed.push('outcome');
      }
      let customerId = doc.customer_id;
      let partyName = doc.party_name;
      if (b.customerId !== undefined) {
        if (doc.document_type === 'supplier_po')
          throw new BadRequestException('A supplier PO has a supplier, not a customer');
        if (b.customerId) {
          const c = await trx
            .selectFrom('customers')
            .select(['id', 'name'])
            .where('company_id', '=', doc.company_id)
            .where('id', '=', b.customerId)
            .executeTakeFirst();
          if (!c) throw new NotFoundException('Customer not found');
          partyName = c.name;
          data.customer_as_read = data.customer_as_read ?? data.customer ?? null;
          data.customer = c.name;
        }
        customerId = b.customerId;
        changed.push('customer');
      }
      if (b.cancelled !== undefined) {
        data.cancelled = b.cancelled;
        changed.push('cancelled');
      }
      if (b.voided !== undefined) {
        // A wrong or duplicate record: hidden from the main screens and totals, kept on record.
        data.voided = b.voided;
        changed.push('voided');
      }
      let documentDate = doc.document_date;
      if (b.date !== undefined) {
        data.date_as_read = data.date_as_read ?? data.date ?? doc.document_date ?? null;
        data.date = b.date;
        documentDate = b.date;
        changed.push('date');
      }
      if (b.title !== undefined) {
        data.title = b.title;
        changed.push('title');
      }
      let projectRef = doc.project_ref;
      if (b.quotation !== undefined) {
        if (doc.document_type !== 'customer_po' && doc.document_type !== 'customer_invoice')
          throw new BadRequestException('Only a customer PO or invoice is filed under a quotation');
        if (!('quotation_as_read' in data)) data.quotation_as_read = data.quotation ?? null;
        if (!('project_ref_as_read' in data)) data.project_ref_as_read = doc.project_ref;
        data.quotation = b.quotation ? b.quotation.toUpperCase() : null;
        projectRef = data.quotation as string | null;
        changed.push('quotation');
      }
      if (b.options !== undefined) {
        if (doc.document_type !== 'costing_sheet')
          throw new BadRequestException('Only a costing sheet has costing lines');
        const prev = ((data.options as CostingOptionInput[] | undefined) ?? []).filter(Boolean);
        const options = b.options.map((o, i) =>
          recalcOption(o, prev.find((p) => p.tab === o.tab) ?? prev[i]),
        );
        data.options = options;
        data.option_count = options.length;
        data.line_count = options.reduce((n, o) => n + o.lines.length, 0);
        const first = options[0] as
          | (CostingOptionInput & { total_price?: number; gross_margin_exworks?: number })
          | undefined;
        const aed = first
          ? first.lines.reduce((n, l) => n + (l.discount_line ? 0 : Number(l.total_aed ?? 0)), 0)
          : 0;
        data.net = aed
          ? aed.toFixed(2)
          : first?.total_price
            ? Number(first.total_price).toFixed(2)
            : null;
        data.gross_margin = first?.gross_margin_exworks ?? null;
        changed.push('costing');
      }
      if (!changed.length) throw new BadRequestException('Nothing to change');
      data.edited_by = ctx.user!.id;
      data.edited_at = new Date().toISOString();
      data.edit_note = b.note ?? null;
      const row = await trx
        .insertInto('legacy_documents')
        .values({
          company_id: doc.company_id,
          document_type: doc.document_type,
          number: doc.number,
          document_date: documentDate,
          customer_id: customerId,
          supplier_id: doc.supplier_id,
          party_name: partyName,
          project_ref: projectRef,
          currency: doc.currency,
          net_amount: doc.document_type === 'costing_sheet' ? amount(data.net) : doc.net_amount,
          vat_amount: doc.vat_amount,
          total_amount: doc.total_amount,
          data: JSON.stringify(data),
          source_path: doc.source_path,
          import_record_id: null,
          created_by: ctx.user!.id,
          revision: doc.revision + 1,
        })
        .returning(['id', 'revision'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'migration.legacy_document_edited',
        entityType: 'legacy_document',
        entityId: row.id,
        before: { revision: doc.revision, outcome: (doc.data as Record<string, unknown>).outcome },
        after: { revision: row.revision, changed, note: b.note ?? null, outcome: data.outcome },
      });
      return row;
    });
  }

  /** Legacy documents limited to the types the user may read in the ERP. */
  async history(
    ctx: RequestContext,
    f: { type?: string; search?: string; customerId?: string; supplierId?: string },
  ) {
    const allowed = this.readableTypes(ctx);
    const wanted = f.type ? f.type.split(',') : null; // e.g. "quotation,costing_sheet"
    const types = wanted ? allowed.filter((t) => wanted.includes(t)) : allowed;
    if (!types.length) throw new ForbiddenException('You may not view these documents');
    return this.listLegacy(ctx.companyId!, { ...f, type: undefined, types });
  }

  listLegacy(
    companyId: string,
    f: {
      type?: string;
      types?: LegacyDocumentType[];
      search?: string;
      customerId?: string;
      supplierId?: string;
      projectRef?: string;
      /** The archive screen shows removed documents too; the main screens do not. */
      includeVoided?: boolean;
    },
  ) {
    let q = this.db
      .selectFrom('legacy_documents as l')
      .leftJoin('customers as c', 'c.id', 'l.customer_id')
      .leftJoin('suppliers as s', 's.id', 'l.supplier_id')
      .selectAll('l')
      .select(['c.name as customer_name', 's.name as supplier_name'])
      // Converted to a live document at go-live: the live lists show that one instead.
      .select(
        sql<string | null>`(SELECT p.target_id FROM migration_promotions p
           WHERE p.company_id = l.company_id AND p.source_type = 'legacy_document'
             AND p.source_id = ANY (SELECT x.id FROM legacy_documents x
                                     WHERE x.company_id = l.company_id
                                       AND x.document_type = l.document_type AND x.number = l.number)
           LIMIT 1)`.as('promoted_id'),
      )
      .where('l.company_id', '=', companyId)
      // Only the latest revision of each number.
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
      .orderBy('l.document_date', 'desc')
      .orderBy('l.number', 'desc')
      .limit(5000);
    if (!f.includeVoided) q = q.where(sql<boolean>`COALESCE(l.data->>'voided', '') <> 'true'`);
    if (f.projectRef) q = q.where('l.project_ref', '=', f.projectRef);
    if (f.type) q = q.where('l.document_type', '=', f.type as LegacyDocumentType);
    if (f.types) q = q.where('l.document_type', 'in', f.types);
    if (f.customerId) q = q.where('l.customer_id', '=', f.customerId);
    if (f.supplierId) q = q.where('l.supplier_id', '=', f.supplierId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('l.number', 'ilike', like),
          eb('l.party_name', 'ilike', like),
          eb('l.project_ref', 'ilike', like),
          eb(sql<string>`l.data->>'quotation'`, 'ilike', like),
          eb(sql<string>`l.data->>'linked_project'`, 'ilike', like),
          eb(sql<string>`l.data->>'project_id'`, 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }
}
