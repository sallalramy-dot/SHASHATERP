import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, PartyType } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import {
  CHART_TEMPLATE,
  FINANCE_SEQUENCES,
  MAPPING_KEYS,
  type MappingKey,
  TAX_TEMPLATE,
} from './chart-template';

export interface PostingLine {
  /** Account id, or a mapping key such as `{ key: 'receivable' }`. */
  account: string | { key: MappingKey };
  debit?: Decimal.Value | null;
  credit?: Decimal.Value | null;
  description?: string | null;
  partyType?: PartyType | null;
  partyId?: string | null;
  projectId?: string | null;
  wbsId?: string | null;
  departmentId?: string | null;
  taxCodeId?: string | null;
  /** The VAT amount itself (not the net amount the tax code applies to). */
  isTax?: boolean;
  costCategory?: string | null;
  currency?: string | null;
  amountCurrency?: Decimal.Value | null;
  fxRate?: Decimal.Value | null;
}

export interface PostingInput {
  /** YYYY-MM-DD; today in the company time zone when omitted. */
  date?: string | null;
  sourceType: string;
  sourceId: string;
  sourceNumber?: string | null;
  description: string;
  reference?: string | null;
  kind?: 'system' | 'manual' | 'opening' | 'reversal';
  lines: PostingLine[];
  /** Post an existing draft journal (manual journals) instead of creating one. */
  journalId?: string;
  reversalOf?: string | null;
}

export interface StockPostingMove {
  moveType: string;
  sku: string;
  quantity: Decimal.Value;
  value: Decimal.Value;
  fromLocationId?: string | null;
  toLocationId?: string | null;
  landedUnitCost?: Decimal.Value | null;
  sourceType: string;
  sourceId: string;
  sourceNumber?: string | null;
  projectReference?: string | null;
  salesOrderId?: string | null;
  reason?: string | null;
  /** Issues: the expense account instead of cost of sales (spares for maintenance, warranty). */
  expenseKey?: MappingKey | null;
}

export interface PostedJournal {
  id: string;
  number: string;
  total: string;
}

const ZERO = new Decimal(0);
const money = (v: Decimal.Value | null | undefined) =>
  new Decimal(v ?? 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/**
 * The posting service: the only writer of the general ledger. Every
 * invoice, bill, payment, stock valuation and manual journal ends up here,
 * inside the transaction of the document that causes it.
 *
 * It checks that accounts exist and accept postings, that the date falls in
 * an open fiscal period after the lock date (and outside a filed VAT
 * return for tax lines), rounds to fils, refuses unbalanced journals and
 * appends `gl_entries` (the table rejects updates and deletes; a deferred
 * trigger re-checks the balance at commit). Corrections are reversals.
 *
 * Several postings for the same source document in one transaction (a
 * goods receipt posts line by line) are appended to one journal.
 */
@Injectable()
export class PostingService {
  private readyCompanies = new Set<string>();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
  ) {}

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  /**
   * Install the starter chart of accounts, account mappings, VAT codes,
   * finance settings and numbering for a company that has none yet.
   * Idempotent and safe under concurrency.
   */
  async ensureSetup(executor: Kysely<DB>, companyId: string) {
    if (this.readyCompanies.has(companyId)) return;
    // Installed when every mapping key exists; a company set up by an
    // earlier version gets the accounts and mappings added since.
    const has = await executor
      .selectFrom('account_mappings')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('company_id', '=', companyId)
      .where('key', 'in', Object.keys(MAPPING_KEYS))
      .executeTakeFirstOrThrow();
    if (Number(has.n) === Object.keys(MAPPING_KEYS).length) {
      this.readyCompanies.add(companyId);
      return;
    }
    {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`finance-setup:${companyId}`}))`.execute(
        executor,
      );
      const ids = new Map<string, string>();
      for (const a of CHART_TEMPLATE) {
        const row = await executor
          .insertInto('accounts')
          .values({
            company_id: companyId,
            code: a.code,
            name: a.name,
            type: a.type,
            subtype: a.subtype,
            parent_id: a.parent ? (ids.get(a.parent) ?? null) : null,
            is_postable: !a.header,
          })
          .onConflict((oc) => oc.columns(['company_id', 'code']).doUpdateSet({ code: a.code }))
          .returning('id')
          .executeTakeFirstOrThrow();
        ids.set(a.code, row.id);
      }
      for (const [key, m] of Object.entries(MAPPING_KEYS)) {
        const accountId = ids.get(m.code);
        if (!accountId) continue;
        await executor
          .insertInto('account_mappings')
          .values({ company_id: companyId, key, account_id: accountId })
          .onConflict((oc) => oc.columns(['company_id', 'key']).doNothing())
          .execute();
      }
      for (const t of TAX_TEMPLATE)
        await executor
          .insertInto('tax_codes')
          .values({ company_id: companyId, ...t })
          .onConflict((oc) => oc.columns(['company_id', 'code']).doNothing())
          .execute();
      await executor
        .insertInto('finance_settings')
        .values({ company_id: companyId })
        .onConflict((oc) => oc.column('company_id').doNothing())
        .execute();
    }
    for (const sq of FINANCE_SEQUENCES)
      await executor
        .insertInto('document_sequences')
        .values({
          company_id: companyId,
          document_type: sq.type,
          prefix: sq.prefix,
          padding: sq.padding ?? 6,
          reset_yearly: sq.resetYearly ?? true,
          show_year: sq.resetYearly ?? true,
          year_digits: sq.yearDigits ?? 4,
        })
        .onConflict((oc) => oc.columns(['company_id', 'document_type']).doNothing())
        .execute();
  }

  /** Account behind a mapping key (installs the starter chart if needed). */
  async mapping(executor: Kysely<DB>, companyId: string, key: MappingKey): Promise<string> {
    await this.ensureSetup(executor, companyId);
    const find = () =>
      executor
        .selectFrom('account_mappings')
        .select('account_id')
        .where('company_id', '=', companyId)
        .where('key', '=', key)
        .executeTakeFirst();
    let m = await find();
    if (!m && this.readyCompanies.delete(companyId)) {
      await this.ensureSetup(executor, companyId);
      m = await find();
    }
    if (!m)
      throw new UnprocessableEntityException(
        `No account is set for "${MAPPING_KEYS[key].label}"; set it under Finance settings`,
      );
    return m.account_id;
  }

  async settings(executor: Kysely<DB>, companyId: string) {
    await this.ensureSetup(executor, companyId);
    return executor
      .selectFrom('finance_settings')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirstOrThrow();
  }

  async taxCode(executor: Kysely<DB>, companyId: string, idOrCode: string) {
    await this.ensureSetup(executor, companyId);
    const t = await executor
      .selectFrom('tax_codes')
      .selectAll()
      .where('company_id', '=', companyId)
      .where((eb) =>
        /^[0-9a-f-]{36}$/i.test(idOrCode) ? eb('id', '=', idOrCode) : eb('code', '=', idOrCode),
      )
      .executeTakeFirst();
    if (!t) throw new UnprocessableEntityException(`Unknown tax code ${idOrCode}`);
    return t;
  }

  // -------------------------------------------------------------------------
  // Dates and periods
  // -------------------------------------------------------------------------

  /** Today's date (YYYY-MM-DD) in the company's time zone. */
  async today(executor: Kysely<DB>, companyId: string): Promise<string> {
    const c = await executor
      .selectFrom('companies')
      .select(['timezone'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    return new Intl.DateTimeFormat('en-CA', { timeZone: c.timezone }).format(new Date());
  }

  /** Create the twelve periods of the fiscal year containing `date` if missing. */
  async ensureYear(executor: Kysely<DB>, companyId: string, date: string) {
    const c = await executor
      .selectFrom('companies')
      .select('fiscal_year_start_month')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const start = c.fiscal_year_start_month;
    const [y, m] = date.split('-').map(Number);
    const fy = m >= start ? y : y - 1;
    const iso = (yy: number, mm: number, dd: number) =>
      `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    for (let i = 0; i < 12; i++) {
      const month0 = start - 1 + i;
      const yy = fy + Math.floor(month0 / 12);
      const mm = (month0 % 12) + 1;
      const last = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
      await executor
        .insertInto('fiscal_periods')
        .values({
          company_id: companyId,
          fiscal_year: fy,
          period_no: i + 1,
          start_date: iso(yy, mm, 1),
          end_date: iso(yy, mm, last),
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    return fy;
  }

  async periodFor(executor: Kysely<DB>, companyId: string, date: string) {
    const find = () =>
      executor
        .selectFrom('fiscal_periods')
        .selectAll()
        .where('company_id', '=', companyId)
        .where('start_date', '<=', date)
        .where('end_date', '>=', date)
        .executeTakeFirst();
    let p = await find();
    if (!p) {
      await this.ensureYear(executor, companyId, date);
      p = await find();
    }
    if (!p) throw new UnprocessableEntityException(`No fiscal period for ${date}`);
    return p;
  }

  /** Refuse a posting date that is locked, in a closed period or (for VAT lines) filed. */
  async assertOpen(executor: Kysely<DB>, companyId: string, date: string, hasTax = false) {
    const settings = await this.settings(executor, companyId);
    if (settings.lock_date && date <= settings.lock_date)
      throw new ConflictException(
        `The books are locked up to ${settings.lock_date}; choose a later date`,
      );
    const period = await this.periodFor(executor, companyId, date);
    if (period.status === 'closed')
      throw new ConflictException(
        `Period ${period.fiscal_year}/${String(period.period_no).padStart(2, '0')} is closed`,
      );
    if (hasTax) {
      const filed = await executor
        .selectFrom('vat_returns')
        .select(['period_start', 'period_end'])
        .where('company_id', '=', companyId)
        .where('status', '=', 'filed')
        .where('period_start', '<=', date)
        .where('period_end', '>=', date)
        .executeTakeFirst();
      if (filed)
        throw new ConflictException(
          `The VAT return for ${filed.period_start} to ${filed.period_end} is filed; ` +
            'post VAT corrections in a later period',
        );
    }
    return period;
  }

  // -------------------------------------------------------------------------
  // Posting
  // -------------------------------------------------------------------------

  /**
   * Post a balanced journal. Returns null when every line is zero (nothing
   * to post, e.g. a stock move valued at zero).
   */
  async post(
    trx: Kysely<DB>,
    ctx: RequestContext,
    input: PostingInput,
  ): Promise<PostedJournal | null> {
    const companyId = ctx.companyId!;
    await this.ensureSetup(trx, companyId);
    const date = input.date ?? (await this.today(trx, companyId));

    // Resolve accounts and normalise amounts.
    const accountCache = new Map<string, { id: string; code: string }>();
    const resolve = async (a: PostingLine['account']) => {
      const id = typeof a === 'string' ? a : await this.mapping(trx, companyId, a.key);
      if (!accountCache.has(id)) {
        const acc = await trx
          .selectFrom('accounts')
          .select(['id', 'code', 'name', 'is_postable', 'is_active'])
          .where('id', '=', id)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!acc) throw new UnprocessableEntityException('Unknown account on a journal line');
        if (!acc.is_postable)
          throw new UnprocessableEntityException(
            `${acc.code} ${acc.name} is a header account; post to an account under it`,
          );
        if (!acc.is_active)
          throw new UnprocessableEntityException(`${acc.code} ${acc.name} is inactive`);
        accountCache.set(id, acc);
      }
      return accountCache.get(id)!;
    };
    const lines: (PostingLine & { accountId: string; dr: Decimal; cr: Decimal })[] = [];
    for (const l of input.lines) {
      let dr = money(l.debit);
      let cr = money(l.credit);
      if (dr.lt(0)) [dr, cr] = [ZERO, cr.plus(dr.neg())];
      if (cr.lt(0)) [dr, cr] = [dr.plus(cr.neg()), ZERO];
      const net = dr.minus(cr);
      if (net.isZero()) continue;
      const acc = await resolve(l.account);
      lines.push({
        ...l,
        accountId: acc.id,
        dr: net.gt(0) ? net : ZERO,
        cr: net.lt(0) ? net.neg() : ZERO,
      });
    }
    if (!lines.length) return null;
    const totalDr = lines.reduce((s, l) => s.plus(l.dr), ZERO);
    const totalCr = lines.reduce((s, l) => s.plus(l.cr), ZERO);
    if (!totalDr.eq(totalCr))
      throw new UnprocessableEntityException(
        `The journal does not balance: debits ${totalDr.toFixed(2)}, credits ${totalCr.toFixed(2)}`,
      );
    const period = await this.assertOpen(
      trx,
      companyId,
      date,
      lines.some((l) => l.taxCodeId),
    );
    const { rows } = await sql<{ txid: string }>`SELECT txid_current()::text AS txid`.execute(trx);
    const txid = rows[0].txid;

    // Find or create the journal header.
    let journal: { id: string; number: string; total: string } | undefined;
    let startLine = 1;
    if (input.journalId) {
      journal = await trx
        .selectFrom('journals')
        .select(['id', 'number', 'total'])
        .where('id', '=', input.journalId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!journal) throw new NotFoundException('Journal not found');
      await trx
        .updateTable('journals')
        .set({
          status: 'posted',
          journal_date: date,
          period_id: period.id,
          total: totalDr.toFixed(2),
          posted_at: new Date(),
          posted_by: ctx.user?.id ?? null,
          updated_at: new Date(),
        })
        .where('id', '=', journal.id)
        .execute();
    } else {
      journal = await trx
        .selectFrom('journals')
        .select(['id', 'number', 'total'])
        .where('company_id', '=', companyId)
        .where('source_type', '=', input.sourceType)
        .where('source_id', '=', input.sourceId)
        .where('txid', '=', txid)
        .where('journal_date', '=', date)
        .forUpdate()
        .executeTakeFirst();
      if (journal) {
        const last = await trx
          .selectFrom('gl_entries')
          .select((eb) => eb.fn.max('line_no').as('n'))
          .where('journal_id', '=', journal.id)
          .executeTakeFirst();
        startLine = Number(last?.n ?? 0) + 1;
        const total = new Decimal(journal.total).plus(totalDr).toFixed(2);
        await trx
          .updateTable('journals')
          .set({ total, updated_at: new Date() })
          .where('id', '=', journal.id)
          .execute();
        journal = { ...journal, total };
      } else {
        const number = await this.sequences.next(trx, companyId, 'journal_entry');
        journal = await trx
          .insertInto('journals')
          .values({
            company_id: companyId,
            number,
            journal_date: date,
            period_id: period.id,
            kind: input.kind ?? 'system',
            status: 'posted',
            source_type: input.sourceType,
            source_id: input.sourceId,
            source_number: input.sourceNumber ?? null,
            description: input.description,
            reference: input.reference ?? null,
            total: totalDr.toFixed(2),
            txid,
            reversal_of: input.reversalOf ?? null,
            posted_at: new Date(),
            posted_by: ctx.user?.id ?? null,
            created_by: ctx.user?.id ?? null,
          })
          .returning(['id', 'number', 'total'])
          .executeTakeFirstOrThrow();
      }
    }

    await trx
      .insertInto('gl_entries')
      .values(
        lines.map((l, i) => ({
          company_id: companyId,
          journal_id: journal!.id,
          line_no: startLine + i,
          posting_date: date,
          period_id: period.id,
          account_id: l.accountId,
          debit: l.dr.toFixed(2),
          credit: l.cr.toFixed(2),
          description: l.description ?? null,
          currency: l.currency ?? 'AED',
          amount_currency:
            l.amountCurrency !== undefined && l.amountCurrency !== null
              ? money(l.amountCurrency).toFixed(2)
              : null,
          fx_rate: new Decimal(l.fxRate ?? 1).toString(),
          party_type: l.partyType ?? null,
          party_id: l.partyId ?? null,
          project_id: l.projectId ?? null,
          wbs_id: l.wbsId ?? null,
          department_id: l.departmentId ?? null,
          tax_code_id: l.taxCodeId ?? null,
          is_tax: l.isTax ?? false,
          cost_category: l.costCategory ?? null,
          source_type: input.sourceType,
          source_id: input.sourceId,
        })),
      )
      .execute();
    await emitEvent(trx, {
      companyId,
      type: 'journal.posted',
      aggregateType: 'journal',
      aggregateId: journal.id,
      payload: {
        number: journal.number,
        date,
        source_type: input.sourceType,
        source_id: input.sourceId,
        total: totalDr.toFixed(2),
      },
    });
    return journal;
  }

  /**
   * Reverse a posted journal with a mirror journal (debits ↔ credits) on
   * `date` (default today). The original stays in the ledger.
   */
  async reverse(
    trx: Kysely<DB>,
    ctx: RequestContext,
    journalId: string,
    opts: { date?: string | null; reason?: string | null } = {},
  ): Promise<PostedJournal> {
    const companyId = ctx.companyId!;
    const j = await trx
      .selectFrom('journals')
      .selectAll()
      .where('id', '=', journalId)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!j) throw new NotFoundException('Journal not found');
    if (j.status !== 'posted') throw new ConflictException('Only a posted journal can be reversed');
    if (j.reversed_by) throw new ConflictException(`${j.number} is already reversed`);
    if (j.reversal_of) throw new ConflictException(`${j.number} is itself a reversal`);
    const entries = await trx
      .selectFrom('gl_entries')
      .selectAll()
      .where('journal_id', '=', journalId)
      .orderBy('line_no')
      .execute();
    const reversal = await this.post(trx, ctx, {
      date: opts.date,
      sourceType: j.source_type ?? 'journal',
      sourceId: j.source_id ?? j.id,
      sourceNumber: j.source_number,
      description: `Reversal of ${j.number}${opts.reason ? `: ${opts.reason}` : ''}`,
      reference: j.number,
      kind: 'reversal',
      reversalOf: j.id,
      lines: entries.map((e) => ({
        account: e.account_id,
        debit: e.credit,
        credit: e.debit,
        description: e.description,
        partyType: e.party_type,
        partyId: e.party_id,
        projectId: e.project_id,
        wbsId: e.wbs_id,
        departmentId: e.department_id,
        taxCodeId: e.tax_code_id,
        isTax: e.is_tax,
        costCategory: e.cost_category,
        currency: e.currency,
        amountCurrency: e.amount_currency ? new Decimal(e.amount_currency).neg() : null,
        fxRate: e.fx_rate,
      })),
    });
    if (!reversal) throw new UnprocessableEntityException('Nothing to reverse');
    await trx
      .updateTable('journals')
      .set({ reversed_by: reversal.id, updated_at: new Date() })
      .where('id', '=', journalId)
      .execute();
    await this.audit.record(trx, ctx, {
      action: 'journal.reversed',
      entityType: 'journal',
      entityId: journalId,
      after: { reversal: reversal.number, reason: opts.reason ?? null },
    });
    return reversal;
  }

  // -------------------------------------------------------------------------
  // Stock valuation
  // -------------------------------------------------------------------------

  /**
   * Post the value of stock moves (called by the stock ledger in the same
   * transaction). Receipts: Dr inventory, Cr goods received not invoiced
   * (and the landed-cost accrual for freight and duty). Issues: Dr cost of
   * goods sold, or project materials tagged with the project. Adjustments:
   * the write-off account. Returns to supplier: back against GRNI.
   * Transfers and inspection stay inside inventory and post nothing.
   */
  async postStock(trx: Kysely<DB>, ctx: RequestContext, moves: StockPostingMove[]) {
    const companyId = ctx.companyId!;
    const groups = new Map<string, StockPostingMove[]>();
    for (const m of moves) {
      if (new Decimal(m.value).isZero()) continue;
      const k = `${m.sourceType}:${m.sourceId}`;
      groups.set(k, [...(groups.get(k) ?? []), m]);
    }
    for (const group of groups.values()) {
      const first = group[0];
      const lines: PostingLine[] = [];
      for (const m of group) {
        const value = money(m.value);
        const label = `${m.sku} × ${new Decimal(m.quantity).toString()}`;
        const inbound = !m.fromLocationId && !!m.toLocationId;
        const outbound = !!m.fromLocationId && !m.toLocationId;
        if (!inbound && !outbound) continue;
        if (m.moveType === 'receipt' && inbound) {
          const landed = Decimal.min(
            value,
            money(new Decimal(m.quantity).times(m.landedUnitCost ?? 0)),
          );
          lines.push({ account: { key: 'inventory' }, debit: value, description: label });
          lines.push({ account: { key: 'grni' }, credit: value.minus(landed), description: label });
          if (landed.gt(0))
            lines.push({
              account: { key: 'landed_accrual' },
              credit: landed,
              description: `Landed costs: ${label}`,
            });
        } else if (m.moveType === 'issue' && outbound) {
          const projectId = await this.projectFor(trx, companyId, m);
          lines.push({
            account: { key: m.expenseKey ?? (projectId ? 'project_materials' : 'cogs') },
            debit: value,
            description: label,
            projectId,
            costCategory: projectId ? 'materials' : null,
          });
          lines.push({ account: { key: 'inventory' }, credit: value, description: label });
        } else if (m.moveType === 'production_issue' && outbound) {
          lines.push({
            account: { key: 'wip' },
            debit: value,
            description: `To production: ${label}`,
          });
          lines.push({ account: { key: 'inventory' }, credit: value, description: label });
        } else if (m.moveType === 'production_receipt' && inbound) {
          lines.push({ account: { key: 'inventory' }, debit: value, description: label });
          lines.push({ account: { key: 'wip' }, credit: value, description: `Built: ${label}` });
        } else if (m.moveType === 'supplier_return' && outbound) {
          lines.push({ account: { key: 'grni' }, debit: value, description: `Return: ${label}` });
          lines.push({ account: { key: 'inventory' }, credit: value, description: label });
        } else if (m.moveType === 'adjustment' || m.moveType === 'receipt') {
          const projectId = outbound ? await this.projectFor(trx, companyId, m) : null;
          lines.push({
            account: { key: 'inventory' },
            [inbound ? 'debit' : 'credit']: value,
            description: label,
          });
          lines.push({
            account: { key: 'stock_adjustment' },
            [inbound ? 'credit' : 'debit']: value,
            description: m.reason ?? label,
            projectId,
          });
        } else {
          // Any other move that enters or leaves the company: value against
          // the adjustment account so the ledger always follows the stock.
          lines.push({
            account: { key: 'inventory' },
            [inbound ? 'debit' : 'credit']: value,
            description: label,
          });
          lines.push({
            account: { key: 'stock_adjustment' },
            [inbound ? 'credit' : 'debit']: value,
            description: label,
          });
        }
      }
      await this.post(trx, ctx, {
        sourceType: first.sourceType,
        sourceId: first.sourceId,
        sourceNumber: first.sourceNumber ?? null,
        description: `Stock valuation: ${first.sourceNumber ?? first.sourceType}`,
        lines,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  /**
   * The project a transaction belongs to: by its project reference (the
   * project code) or by the sales order the project was opened for.
   */
  async projectFor(
    executor: Kysely<DB>,
    companyId: string,
    ref: { projectReference?: string | null; salesOrderId?: string | null },
  ): Promise<string | null> {
    if (ref.projectReference) {
      const p = await executor
        .selectFrom('projects')
        .select('id')
        .where('company_id', '=', companyId)
        .where('code', '=', ref.projectReference)
        .executeTakeFirst();
      if (p) return p.id;
    }
    if (ref.salesOrderId) {
      const p = await executor
        .selectFrom('projects')
        .select('id')
        .where('company_id', '=', companyId)
        .where('sales_order_id', '=', ref.salesOrderId)
        .where('status', '!=', 'cancelled')
        .executeTakeFirst();
      if (p) return p.id;
    }
    return null;
  }
}
