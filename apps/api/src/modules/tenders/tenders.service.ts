import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { RequestContext } from '../../common/auth-context';
import { likePattern, normalizedName } from '../../common/columns';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { invoiceKey, orderToCash, poKey, type O2cAccess } from './order-to-cash';

export interface BidInput {
  customerId?: string | null;
  integratorName?: string | null;
  quoteNumber?: string | null;
  legacyQuoteNumber?: string | null;
  opportunityId?: string | null;
  value?: string | null;
  currency?: string | null;
  bidDate?: string | null;
  sourcePath?: string | null;
  /** Option of this integrator's quote ("1", "2", "A"...), when several were sent. */
  optionLabel?: string | null;
  isLikely?: boolean;
  /** 'budgetary': a budget price to the end client, outside value and win/loss. */
  kind?: 'bid' | 'budgetary';
  details?: Record<string, unknown>;
}

export interface TenderInput {
  title?: string;
  endClient?: string | null;
  projectRef?: string | null;
  deadline?: string | null;
  notes?: string | null;
  needsReview?: boolean;
  reviewNote?: string | null;
  probability?: number;
  masterSheetPath?: string | null;
}

/** Same integrator: same customer, else the same name ignoring case and punctuation. */
const integratorKey = (b: { customer_id: string | null; integrator_name: string }) =>
  b.customer_id ?? b.integrator_name.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, '');

/**
 * The value an inquiry counts for, once: the winning option when won, else
 * the option marked likely, else the highest.
 */
export function inquiryValue(
  all: {
    value: string | null;
    currency: string;
    outcome: string;
    is_likely: boolean;
    kind?: string;
  }[],
) {
  // Budgetary prices to the end client are not part of the pipeline.
  const bids = all.filter((b) => b.kind !== 'budgetary');
  const pick =
    bids.find((b) => b.outcome === 'won') ??
    bids
      .filter((b) => b.is_likely)
      .sort((a, b) => Number(b.value ?? 0) - Number(a.value ?? 0))[0] ??
    [...bids].sort((a, b) => Number(b.value ?? 0) - Number(a.value ?? 0))[0];
  return { value: Number(pick?.value ?? 0), currency: pick?.currency ?? 'AED' };
}

const READ = ['crm.opportunities.read', 'sales.quotations.read'];
const MANAGE = ['crm.opportunities.manage', 'sales.quotations.manage'];

/** A legacy quote counts as won when a customer PO or invoice (latest revision, not voided or cancelled) is filed under it. */
const ORDER_ON_FILE = (number: unknown) => sql<boolean>`EXISTS (
  SELECT 1 FROM legacy_documents w
   WHERE w.company_id = b.company_id AND w.project_ref = ${number}
     AND w.document_type IN ('customer_po', 'customer_invoice')
     AND (w.customer_id IS NULL OR b.customer_id IS NULL OR w.customer_id = b.customer_id)
     AND COALESCE(w.data->>'voided', '') <> 'true'
     AND COALESCE(w.data->>'cancelled', '') <> 'true'
     AND NOT EXISTS (SELECT 1 FROM legacy_documents x
                      WHERE x.company_id = w.company_id AND x.document_type = w.document_type
                        AND x.number = w.number AND x.revision > w.revision))`;

/**
 * Tenders: one project quoted to several system integrators. Each integrator's
 * quote is a bid; awarding one closes the others as lost to another integrator.
 */
@Injectable()
export class TendersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
  ) {}

  private assert(ctx: RequestContext, perms: string[]) {
    const have = ctx.permissions ?? new Set<string>();
    if (!perms.some((p) => have.has(p))) throw new ForbiddenException('You may not do this');
  }

  async list(
    ctx: RequestContext,
    f: { status?: string; needsReview?: boolean; search?: string; stage?: string } = {},
  ) {
    this.assert(ctx, READ);
    let q = this.db
      .selectFrom('tenders as t')
      .leftJoin('tender_bids as w', 'w.id', 't.winner_bid_id')
      .select([
        't.id',
        't.number',
        't.title',
        't.end_client',
        't.project_ref',
        't.deadline',
        't.status',
        't.needs_review',
        't.review_note',
        't.probability',
        't.created_at',
        'w.integrator_name as winner',
        sql<number>`(SELECT count(*)::int FROM tender_bids b WHERE b.tender_id = t.id)`.as('bids'),
        sql<string | null>`(SELECT max(b.value) FROM tender_bids b WHERE b.tender_id = t.id)`.as(
          'top_value',
        ),
        sql<
          string | null
        >`(SELECT to_char(min(b.bid_date), 'YYYY-MM-DD') FROM tender_bids b WHERE b.tender_id = t.id)`.as(
          'first_bid',
        ),
        sql<string>`(SELECT string_agg(b.integrator_name, ', ' ORDER BY b.integrator_name) FROM tender_bids b WHERE b.tender_id = t.id)`.as(
          'integrators',
        ),
      ])
      .where('t.company_id', '=', ctx.companyId!);
    if (f.status) q = q.where('t.status', '=', f.status as 'open');
    if (f.needsReview !== undefined) q = q.where('t.needs_review', '=', f.needsReview);
    if (f.search) {
      const p = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('t.number', 'ilike', p),
          eb('t.title', 'ilike', p),
          eb('t.end_client', 'ilike', p),
          eb('t.project_ref', 'ilike', p),
          eb.exists(
            eb
              .selectFrom('tender_bids as s')
              .select('s.id')
              .whereRef('s.tender_id', '=', 't.id')
              .where((x) =>
                x.or([
                  x('s.integrator_name', 'ilike', p),
                  x('s.quote_number', 'ilike', p),
                  x('s.legacy_quote_number', 'ilike', p),
                ]),
              ),
          ),
        ]),
      );
    }
    const rows = await q.orderBy('t.created_at', 'desc').limit(1000).execute();
    if (!rows.length) return [];
    const bids = await this.db
      .selectFrom('tender_bids')
      .select([
        'tender_id',
        'value',
        'currency',
        'outcome',
        'is_likely',
        'kind',
        'customer_id',
        'integrator_name',
        'quote_number',
        'legacy_quote_number',
      ])
      .where(
        'tender_id',
        'in',
        rows.map((r) => r.id),
      )
      .execute();
    const o2c = await this.o2cFor(
      ctx,
      rows.map((r) => ({ id: r.id, project_ref: r.project_ref })),
      bids,
    );
    const out = rows.map((r) => {
      const mine = bids.filter((b) => b.tender_id === r.id);
      const v = inquiryValue(mine);
      const c = o2c.get(r.id);
      return {
        ...r,
        stage: c?.stage ?? 'quoted',
        ordered: c?.ordered ?? 0,
        invoiced: c?.invoiced ?? 0,
        received: c?.received ?? 0,
        outstanding: c?.outstanding ?? 0,
        to_invoice: c?.to_invoice ?? 0,
        payment_recorded: c?.payment_recorded ?? false,
        integrator_count: new Set(mine.filter((b) => b.kind !== 'budgetary').map(integratorKey))
          .size,
        budgetary: mine.filter((b) => b.kind === 'budgetary').length,
        value: v.value,
        currency: v.currency,
        weighted:
          r.status === 'won' ? v.value : r.status === 'open' ? (v.value * r.probability) / 100 : 0,
      };
    });
    return f.stage ? out.filter((r) => r.stage === f.stage) : out;
  }

  /** The tender with its bids side by side, and what is on file for each. */
  async get(ctx: RequestContext, id: string) {
    this.assert(ctx, READ);
    const t = await this.db
      .selectFrom('tenders')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!t) throw new NotFoundException('Tender not found');
    const bids = await this.bids(this.db, t.id);
    const v = inquiryValue(bids);
    const o2c = (
      await this.o2cFor(
        ctx,
        [t],
        bids.map((b) => ({ ...b, tender_id: t.id })),
      )
    ).get(t.id)!;
    return {
      ...t,
      bids,
      order_to_cash: o2c,
      value: v.value,
      currency: v.currency,
      integrator_count: new Set(bids.filter((b) => b.kind !== 'budgetary').map(integratorKey)).size,
    };
  }

  private async bids(executor: Kysely<DB>, tenderId: string) {
    return executor
      .selectFrom('tender_bids as b')
      .leftJoin('customers as c', 'c.id', 'b.customer_id')
      .leftJoin('opportunities as o', 'o.id', 'b.opportunity_id')
      .select([
        'b.id',
        'b.customer_id',
        'c.code as customer_code',
        'b.integrator_name',
        'b.quote_number',
        'b.legacy_quote_number',
        'b.opportunity_id',
        'o.number as opportunity_number',
        'o.stage as opportunity_stage',
        'b.value',
        'b.currency',
        sql<string | null>`to_char(b.bid_date, 'YYYY-MM-DD')`.as('bid_date'),
        'b.source_path',
        'b.option_label',
        'b.kind',
        'b.is_likely',
        'b.details',
        'b.outcome',
        'b.outcome_reason',
        sql<string | null>`(
          SELECT l.id FROM legacy_documents l
           WHERE l.company_id = b.company_id AND l.document_type = 'quotation'
             AND l.number = b.legacy_quote_number
           ORDER BY l.revision DESC LIMIT 1)`.as('legacy_id'),
        sql<boolean>`b.legacy_quote_number IS NOT NULL AND ${ORDER_ON_FILE(sql.ref('b.legacy_quote_number'))}`.as(
          'order_on_file',
        ),
      ])
      .where('b.tender_id', '=', tenderId)
      .orderBy('b.integrator_name')
      .orderBy('b.option_label', sql`asc nulls first`)
      .execute();
  }

  async create(ctx: RequestContext, input: TenderInput & { bids?: BidInput[] }) {
    this.assert(ctx, MANAGE);
    if (!input.title?.trim()) throw new BadRequestException('A tender needs a title');
    const id = await this.db.transaction().execute(async (trx) => {
      const number = await this.sequences.next(trx, ctx.companyId!, 'tender');
      const t = await trx
        .insertInto('tenders')
        .values({
          company_id: ctx.companyId!,
          number,
          title: input.title!.trim(),
          end_client: input.endClient ?? null,
          project_ref: input.projectRef ?? null,
          deadline: input.deadline ?? null,
          notes: input.notes ?? null,
          needs_review: input.needsReview ?? false,
          review_note: input.reviewNote ?? null,
          probability: input.probability ?? 30,
          master_sheet_path: input.masterSheetPath ?? null,
          created_by: ctx.user!.id,
        })
        .returning(['id', 'number', 'title'])
        .executeTakeFirstOrThrow();
      for (const b of input.bids ?? []) await this.insertBid(trx, ctx, t.id, b);
      await this.audit.record(trx, ctx, {
        action: 'tender.created',
        entityType: 'tender',
        entityId: t.id,
        after: { ...t, bids: (input.bids ?? []).length },
      });
      // A bid with a customer PO or invoice on file is the winner.
      const bids = await this.bids(trx, t.id);
      const evidenced = bids.filter(
        (b) => b.kind !== 'budgetary' && (b.order_on_file || b.opportunity_stage === 'won'),
      );
      const who = new Set(evidenced.map(integratorKey));
      if (who.size === 1) {
        // One integrator ordered; with several options, the likely (else highest) one.
        const pick = [...evidenced].sort(
          (a, b) =>
            Number(b.is_likely) - Number(a.is_likely) ||
            Number(b.value ?? 0) - Number(a.value ?? 0),
        )[0]!;
        await this.awardIn(trx, ctx, t.id, pick.id, 'customer PO or invoice on file');
        if (evidenced.length > 1)
          await trx
            .updateTable('tenders')
            .set({
              needs_review: true,
              review_note: [
                input.reviewNote,
                `Order on file: check which option was ordered (marked option ${pick.option_label ?? '(main)'})`,
              ]
                .filter(Boolean)
                .join(' · '),
            })
            .where('id', '=', t.id)
            .execute();
      } else if (who.size > 1)
        await trx
          .updateTable('tenders')
          .set({
            needs_review: true,
            review_note: [
              input.reviewNote,
              `${evidenced.length} bids have an order on file (${evidenced.map((b) => b.integrator_name).join(', ')}): choose the winner`,
            ]
              .filter(Boolean)
              .join(' · '),
          })
          .where('id', '=', t.id)
          .execute();
      return t.id;
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: TenderInput) {
    this.assert(ctx, MANAGE);
    const set: Record<string, unknown> = {};
    if (input.title !== undefined) set.title = input.title;
    if (input.endClient !== undefined) set.end_client = input.endClient;
    if (input.projectRef !== undefined) set.project_ref = input.projectRef;
    if (input.deadline !== undefined) set.deadline = input.deadline;
    if (input.notes !== undefined) set.notes = input.notes;
    if (input.needsReview !== undefined) set.needs_review = input.needsReview;
    if (input.reviewNote !== undefined) set.review_note = input.reviewNote;
    if (input.probability !== undefined) set.probability = input.probability;
    if (input.masterSheetPath !== undefined) set.master_sheet_path = input.masterSheetPath;
    if (!Object.keys(set).length) throw new BadRequestException('Nothing to change');
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lock(trx, ctx, id);
      await trx
        .updateTable('tenders')
        .set({ ...set, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'tender.updated',
        entityType: 'tender',
        entityId: id,
        before: Object.fromEntries(
          Object.keys(set).map((k) => [k, (before as Record<string, unknown>)[k]]),
        ),
        after: set,
      });
    });
    return this.get(ctx, id);
  }

  async addBid(ctx: RequestContext, id: string, b: BidInput) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException('The tender is closed: reopen it first');
      await this.insertBid(trx, ctx, id, b);
    });
    return this.get(ctx, id);
  }

  async removeBid(ctx: RequestContext, id: string, bidId: string) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.winner_bid_id === bidId)
        throw new ConflictException('This bid won the tender: reopen the tender first');
      const res = await trx
        .deleteFrom('tender_bids')
        .where('id', '=', bidId)
        .where('tender_id', '=', id)
        .executeTakeFirst();
      if (!Number(res.numDeletedRows)) throw new NotFoundException('Bid not found');
      await this.audit.record(trx, ctx, {
        action: 'tender.bid_removed',
        entityType: 'tender',
        entityId: id,
        before: { bidId },
      });
    });
    return this.get(ctx, id);
  }

  /** One bid wins: the others are closed as lost to another integrator. */
  async award(ctx: RequestContext, id: string, bidId: string, note?: string | null) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException('The tender is closed: reopen it first');
      await this.awardIn(trx, ctx, id, bidId, note ?? null);
    });
    return this.get(ctx, id);
  }

  private async awardIn(
    trx: Kysely<DB>,
    ctx: RequestContext,
    id: string,
    bidId: string,
    note: string | null,
  ) {
    const winner = await trx
      .selectFrom('tender_bids')
      .selectAll()
      .where('id', '=', bidId)
      .where('tender_id', '=', id)
      .executeTakeFirst();
    if (!winner) throw new NotFoundException('Bid not found');
    if (winner.kind === 'budgetary')
      throw new BadRequestException(
        "A budgetary quote doesn't win: add the integrator's or contractor's quote and award that",
      );
    const t = await trx
      .selectFrom('tenders')
      .select('number')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const reason = `Another integrator won: ${winner.integrator_name} (${t.number})`;
    await trx
      .updateTable('tender_bids')
      .set({ outcome: 'won', outcome_reason: note })
      .where('id', '=', bidId)
      .execute();
    const others = await trx
      .selectFrom('tender_bids')
      .select(['id', 'customer_id', 'integrator_name', 'opportunity_id'])
      .where('tender_id', '=', id)
      .where('id', '!=', bidId)
      .where('kind', '!=', 'budgetary')
      .execute();
    const sameIntegrator = (b: (typeof others)[number]) =>
      integratorKey(b) === integratorKey(winner);
    // The winner's other options were alternatives, not lost bids.
    const alternatives = others.filter(sameIntegrator).map((b) => b.id);
    if (alternatives.length)
      await trx
        .updateTable('tender_bids')
        .set({
          outcome: 'not_chosen',
          outcome_reason: `Alternative not chosen: option ${winner.option_label ?? '(main)'} won`,
        })
        .where('id', 'in', alternatives)
        .execute();
    const losers = others.filter((b) => !sameIntegrator(b));
    if (losers.length)
      await trx
        .updateTable('tender_bids')
        .set({ outcome: 'lost', outcome_reason: reason })
        .where(
          'id',
          'in',
          losers.map((b) => b.id),
        )
        .execute();
    await trx
      .updateTable('tenders')
      .set({
        status: 'won',
        winner_bid_id: bidId,
        close_reason: note,
        closed_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    // Pipeline opportunities follow their bids.
    const now = new Date();
    if (winner.opportunity_id)
      await trx
        .updateTable('opportunities')
        .set({ stage: 'won', probability: 100, closed_at: now, lost_reason: null, updated_at: now })
        .where('id', '=', winner.opportunity_id)
        .where('stage', 'not in', ['won', 'lost'])
        .execute();
    const lostOpps = losers
      .map((l) => l.opportunity_id)
      .filter((x): x is string => !!x && x !== winner.opportunity_id);
    if (lostOpps.length)
      await trx
        .updateTable('opportunities')
        .set({
          stage: 'lost',
          probability: 0,
          closed_at: now,
          lost_reason: reason,
          updated_at: now,
        })
        .where('id', 'in', lostOpps)
        .where('stage', 'not in', ['won', 'lost'])
        .execute();
    await this.audit.record(trx, ctx, {
      action: 'tender.awarded',
      entityType: 'tender',
      entityId: id,
      after: {
        winner: winner.integrator_name,
        option: winner.option_label,
        bidId,
        note,
        closedAsLost: losers.length,
        notChosen: alternatives.length,
      },
    });
  }

  /** No bid won (the project went elsewhere or was cancelled). */
  async close(ctx: RequestContext, id: string, outcome: 'lost' | 'cancelled', reason: string) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException('The tender is already closed');
      const why = `Tender ${outcome === 'lost' ? 'lost' : 'cancelled'}: ${reason}`;
      const bids = await trx
        .updateTable('tender_bids')
        .set({ outcome: 'lost', outcome_reason: why })
        .where('tender_id', '=', id)
        .where('kind', '!=', 'budgetary')
        .returning(['opportunity_id'])
        .execute();
      await trx
        .updateTable('tenders')
        .set({
          status: outcome,
          close_reason: reason,
          closed_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      const opps = bids.map((b) => b.opportunity_id).filter((x): x is string => !!x);
      if (opps.length)
        await trx
          .updateTable('opportunities')
          .set({ stage: 'lost', probability: 0, closed_at: new Date(), lost_reason: why })
          .where('id', 'in', opps)
          .where('stage', 'not in', ['won', 'lost'])
          .execute();
      await this.audit.record(trx, ctx, {
        action: `tender.${outcome}`,
        entityType: 'tender',
        entityId: id,
        after: { reason },
      });
    });
    return this.get(ctx, id);
  }

  /** Undo an award or close: every bid is open again (pipeline stages are left as they are). */
  async reopen(ctx: RequestContext, id: string) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status === 'open') throw new ConflictException('The tender is already open');
      await trx
        .updateTable('tender_bids')
        .set({ outcome: 'open', outcome_reason: null })
        .where('tender_id', '=', id)
        .execute();
      await trx
        .updateTable('tenders')
        .set({
          status: 'open',
          winner_bid_id: null,
          close_reason: null,
          closed_at: null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'tender.reopened',
        entityType: 'tender',
        entityId: id,
        before: { status: t.status, winner_bid_id: t.winner_bid_id },
      });
    });
    return this.get(ctx, id);
  }

  private access(ctx: RequestContext): O2cAccess {
    const p = ctx.permissions ?? new Set<string>();
    return {
      orders: p.has('migration.read') || p.has('sales.orders.read'),
      invoices: p.has('migration.read') || p.has('finance.read'),
    };
  }

  /** Order to cash of each tender: its own project ref and every bid's quote number. */
  private o2cFor(
    ctx: RequestContext,
    tenders: { id: string; project_ref: string | null }[],
    bids: { tender_id: string; quote_number: string | null; legacy_quote_number: string | null }[],
  ) {
    return orderToCash(
      this.db,
      ctx.companyId!,
      tenders.map((t) => ({
        id: t.id,
        numbers: [
          t.project_ref,
          ...bids
            .filter((b) => b.tender_id === t.id)
            .flatMap((b) => [b.quote_number, b.legacy_quote_number]),
        ].filter((n): n is string => !!n),
      })),
      this.access(ctx),
    );
  }

  /**
   * How far the inquiries are matched: how many have an order, invoices and a
   * payment record, with the totals invoiced, received and outstanding.
   */
  async coverage(ctx: RequestContext) {
    const rows = await this.list(ctx, {});
    // Payments on file that no inquiry picked up (their invoice or PO is not filed under a quote).
    let unmatched: {
      id: string;
      invoice_numbers: string[];
      po_number: string | null;
      amount: string;
      note: string | null;
    }[] = [];
    if (this.access(ctx).invoices) {
      const bids = await this.db
        .selectFrom('tender_bids')
        .select(['tender_id', 'quote_number', 'legacy_quote_number'])
        .where('company_id', '=', ctx.companyId!)
        .execute();
      const o2c = await this.o2cFor(ctx, rows, bids);
      const used = new Set([...o2c.values()].flatMap((c) => c.receipts.map((r) => r.id)));
      unmatched = (
        await this.db
          .selectFrom('legacy_receipts')
          .select(['id', 'invoice_numbers', 'po_number', 'amount', 'note'])
          .where('company_id', '=', ctx.companyId!)
          .where('voided', '=', false)
          .execute()
      ).filter((r) => !used.has(r.id));
    }
    const by = (k: string) => rows.filter((r) => r.stage === k).length;
    const sum = (f: (r: (typeof rows)[number]) => number) =>
      Math.round(rows.reduce((s, r) => s + f(r), 0) * 100) / 100;
    return {
      inquiries: rows.length,
      stages: {
        quoted: by('quoted'),
        ordered: by('ordered'),
        partly_invoiced: by('partly_invoiced'),
        invoiced: by('invoiced'),
        part_paid: by('part_paid'),
        paid: by('paid'),
        cancelled: by('cancelled'),
      },
      with_order: rows.filter((r) => r.ordered > 0).length,
      with_invoice: rows.filter((r) => r.invoiced > 0).length,
      invoiced_without_payment_record: rows.filter((r) => r.invoiced > 0 && !r.payment_recorded)
        .length,
      ordered: sum((r) => r.ordered),
      invoiced: sum((r) => r.invoiced),
      received: sum((r) => r.received),
      outstanding: sum((r) => (r.invoiced > 0 ? r.outstanding : 0)),
      to_invoice: sum((r) => r.to_invoice),
      receipts_unmatched: unmatched.map((r) => ({ ...r, amount: Number(r.amount) })),
    };
  }

  /**
   * Record a payment received on pre-ERP invoices or a customer PO (from a
   * statement of account, or by hand). The same statement line is not
   * recorded twice.
   */
  async addReceipt(
    ctx: RequestContext,
    r: {
      invoiceNumbers?: string[];
      poNumber?: string | null;
      projectRef?: string | null;
      amount: string;
      currency?: string;
      receivedOn?: string | null;
      asOf?: string | null;
      sourcePath?: string | null;
      note?: string | null;
      /**
       * The amount is everything received on the PO to date (a receivables
       * sheet): earlier figures for the same PO from other files are voided.
       */
      replacePo?: boolean;
    },
  ) {
    const p = ctx.permissions ?? new Set<string>();
    if (!p.has('finance.payments.manage') && !p.has('migration.review'))
      throw new ForbiddenException('You may not record payments');
    const invoices = [...new Set((r.invoiceNumbers ?? []).map(invoiceKey))];
    if (!invoices.length && !r.poNumber && !r.projectRef)
      throw new BadRequestException('Name the invoice(s), the PO or the quotation it pays');
    return this.db.transaction().execute(async (trx) => {
      if (r.sourcePath) {
        const dup = await trx
          .selectFrom('legacy_receipts')
          .select('id')
          .where('company_id', '=', ctx.companyId!)
          .where('voided', '=', false)
          .where('source_path', '=', r.sourcePath)
          .where('amount', '=', r.amount)
          .where(sql<boolean>`invoice_numbers = ${sql.val(invoices)}::text[]`)
          .where(sql<boolean>`po_number IS NOT DISTINCT FROM ${r.poNumber ?? null}`)
          .executeTakeFirst();
        if (dup) return { id: dup.id, duplicate: true };
      }
      if (r.replacePo && r.poNumber && poKey(r.poNumber)) {
        const older = (
          await trx
            .selectFrom('legacy_receipts')
            .select(['id', 'po_number'])
            .where('company_id', '=', ctx.companyId!)
            .where('voided', '=', false)
            .where('po_number', 'is not', null)
            .where(sql<boolean>`source_path IS DISTINCT FROM ${r.sourcePath ?? null}`)
            .execute()
        ).filter((o) => poKey(o.po_number!) === poKey(r.poNumber!));
        if (older.length)
          await trx
            .updateTable('legacy_receipts')
            .set({
              voided: true,
              note: sql`concat_ws(' · ', note, ${`Replaced by the received-to-date in ${r.sourcePath ?? 'a later entry'}${r.asOf ? ` as of ${r.asOf}` : ''}`}::text)`,
            })
            .where(
              'id',
              'in',
              older.map((o) => o.id),
            )
            .execute();
      }
      const row = await trx
        .insertInto('legacy_receipts')
        .values({
          company_id: ctx.companyId!,
          invoice_numbers: invoices,
          po_number: r.poNumber ?? null,
          project_ref: r.projectRef ?? null,
          amount: r.amount,
          currency: r.currency ?? 'AED',
          received_on: r.receivedOn ?? null,
          as_of: r.asOf ?? null,
          source_path: r.sourcePath ?? null,
          note: r.note ?? null,
          created_by: ctx.user!.id,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'legacy.receipt_recorded',
        entityType: 'legacy_receipt',
        entityId: row.id,
        after: { ...r, invoiceNumbers: invoices },
      });
      return { id: row.id, duplicate: false };
    });
  }

  async voidReceipt(ctx: RequestContext, id: string, reason: string) {
    const p = ctx.permissions ?? new Set<string>();
    if (!p.has('finance.payments.manage') && !p.has('migration.review'))
      throw new ForbiddenException('You may not change payments');
    await this.db.transaction().execute(async (trx) => {
      const res = await trx
        .updateTable('legacy_receipts')
        .set({ voided: true, note: sql`concat_ws(' · ', note, ${`Voided: ${reason}`}::text)` })
        .where('company_id', '=', ctx.companyId!)
        .where('id', '=', id)
        .where('voided', '=', false)
        .executeTakeFirst();
      if (!Number(res.numUpdatedRows)) throw new NotFoundException('Receipt not found');
      await this.audit.record(trx, ctx, {
        action: 'legacy.receipt_voided',
        entityType: 'legacy_receipt',
        entityId: id,
        after: { reason },
      });
    });
    return { ok: true };
  }

  /**
   * File a payment under the quotation it pays (a receivables line named by
   * project or by a PO that was never filed). The line is kept: it is voided
   * and recorded again with the quotation, so the change stays on record.
   */
  async linkReceipt(ctx: RequestContext, id: string, projectRef: string, note?: string | null) {
    const p = ctx.permissions ?? new Set<string>();
    if (!p.has('finance.payments.manage') && !p.has('migration.review'))
      throw new ForbiddenException('You may not change payments');
    const ref = projectRef.trim().toUpperCase();
    return this.db.transaction().execute(async (trx) => {
      const r = await trx
        .selectFrom('legacy_receipts')
        .selectAll()
        .where('company_id', '=', ctx.companyId!)
        .where('id', '=', id)
        .where('voided', '=', false)
        .forUpdate()
        .executeTakeFirst();
      if (!r) throw new NotFoundException('Receipt not found');
      if (r.project_ref?.toUpperCase() === ref) return { id: r.id, unchanged: true };
      const why = `Filed under ${ref}${note ? `: ${note}` : ''}`;
      await trx
        .updateTable('legacy_receipts')
        .set({ voided: true, note: sql`concat_ws(' · ', note, ${`Moved: ${why}`}::text)` })
        .where('id', '=', r.id)
        .execute();
      const row = await trx
        .insertInto('legacy_receipts')
        .values({
          company_id: r.company_id,
          invoice_numbers: r.invoice_numbers,
          po_number: r.po_number,
          project_ref: ref,
          amount: r.amount,
          currency: r.currency,
          received_on: r.received_on,
          as_of: r.as_of,
          source_path: r.source_path,
          note: [r.note, why].filter(Boolean).join(' · ').slice(0, 2000),
          created_by: ctx.user!.id,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'legacy.receipt_linked',
        entityType: 'legacy_receipt',
        entityId: row.id,
        before: { id: r.id, project_ref: r.project_ref },
        after: { project_ref: ref, note: note ?? null },
      });
      return { id: row.id, unchanged: false };
    });
  }

  /** Mark a quote as budgetary (to the end client) or as a real bid. */
  async setKind(ctx: RequestContext, id: string, bidId: string, kind: 'bid' | 'budgetary') {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (kind === 'budgetary' && t.winner_bid_id === bidId)
        throw new ConflictException('This quote won the inquiry: reopen it first');
      const res = await trx
        .updateTable('tender_bids')
        .set({ kind, ...(kind === 'budgetary' ? { is_likely: false } : {}) })
        .where('tender_id', '=', id)
        .where('id', '=', bidId)
        .executeTakeFirst();
      if (!Number(res.numUpdatedRows)) throw new NotFoundException('Bid not found');
      await this.audit.record(trx, ctx, {
        action: 'tender.bid_kind',
        entityType: 'tender',
        entityId: id,
        after: { bidId, kind },
      });
    });
    return this.get(ctx, id);
  }

  /** Mark the option most likely to be ordered: the inquiry counts at its value. */
  async setLikely(ctx: RequestContext, id: string, bidId: string) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      await this.lock(trx, ctx, id);
      const bid = await trx
        .selectFrom('tender_bids')
        .select('kind')
        .where('tender_id', '=', id)
        .where('id', '=', bidId)
        .executeTakeFirst();
      if (!bid) throw new NotFoundException('Bid not found');
      if (bid.kind === 'budgetary')
        throw new BadRequestException('A budgetary quote is not in the pipeline');
      const res = await trx
        .updateTable('tender_bids')
        .set({ is_likely: sql<boolean>`id = ${bidId}` })
        .where('tender_id', '=', id)
        .executeTakeFirst();
      if (!Number(res.numUpdatedRows)) throw new NotFoundException('Bid not found');
    });
    return this.get(ctx, id);
  }

  /**
   * Which integrators win: per integrator, the inquiries they were quoted on
   * (options counted once), won, lost and still open.
   */
  async integrators(ctx: RequestContext) {
    this.assert(ctx, READ);
    const bids = await this.db
      .selectFrom('tender_bids as b')
      .innerJoin('tenders as t', 't.id', 'b.tender_id')
      .leftJoin('customers as c', 'c.id', 'b.customer_id')
      .select([
        'b.tender_id',
        'b.customer_id',
        'b.integrator_name',
        'c.name as customer_name',
        'c.code as customer_code',
        'b.value',
        'b.currency',
        'b.outcome',
        'b.is_likely',
      ])
      .where('t.company_id', '=', ctx.companyId!)
      .where('b.kind', '!=', 'budgetary')
      .execute();
    const per = new Map<
      string,
      {
        integrator: string;
        customer_id: string | null;
        customer_code: string | null;
        inquiries: Set<string>;
        won: number;
        lost: number;
        open: number;
        won_value: number;
      }
    >();
    const byPair = new Map<string, typeof bids>();
    for (const b of bids) {
      const k = `${b.tender_id}|${integratorKey(b)}`;
      byPair.set(k, [...(byPair.get(k) ?? []), b]);
    }
    for (const [k, bs] of byPair) {
      const b = bs[0]!;
      const ik = k.split('|')[1]!;
      const row = per.get(ik) ?? {
        integrator: b.customer_name ?? b.integrator_name,
        customer_id: b.customer_id,
        customer_code: b.customer_code,
        inquiries: new Set<string>(),
        won: 0,
        lost: 0,
        open: 0,
        won_value: 0,
      };
      row.inquiries.add(b.tender_id);
      const win = bs.find((x) => x.outcome === 'won');
      if (win) {
        row.won++;
        if (win.currency === 'AED') row.won_value += Number(win.value ?? 0);
      } else if (bs.some((x) => x.outcome === 'open')) row.open++;
      else row.lost++;
      per.set(ik, row);
    }
    return [...per.values()]
      .map(({ inquiries, ...r }) => ({
        ...r,
        bids: inquiries.size,
        win_rate: r.won + r.lost ? Math.round((r.won / (r.won + r.lost)) * 100) : null,
      }))
      .sort((a, b) => b.won - a.won || b.bids - a.bids);
  }

  private async lock(trx: Kysely<DB>, ctx: RequestContext, id: string) {
    const t = await trx
      .selectFrom('tenders')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!t) throw new NotFoundException('Tender not found');
    return t;
  }

  private async insertBid(trx: Kysely<DB>, ctx: RequestContext, tenderId: string, b: BidInput) {
    const companyId = ctx.companyId!;
    let { customerId, integratorName, value, currency, bidDate, sourcePath, quoteNumber } = b;
    if (b.legacyQuoteNumber) {
      const other = await trx
        .selectFrom('tender_bids as x')
        .innerJoin('tenders as t', 't.id', 'x.tender_id')
        .select('t.number')
        .where('x.company_id', '=', companyId)
        .where('x.legacy_quote_number', '=', b.legacyQuoteNumber)
        .where('x.tender_id', '!=', tenderId)
        .executeTakeFirst();
      if (other)
        throw new ConflictException(
          `${b.legacyQuoteNumber} is already a bid in tender ${other.number}`,
        );
      const q = await trx
        .selectFrom('legacy_documents as l')
        .leftJoin('customers as c', 'c.id', 'l.customer_id')
        .select([
          'l.customer_id',
          sql<string | null>`COALESCE(c.name, l.party_name, l.data->>'customer')`.as('customer'),
          'l.net_amount',
          'l.total_amount',
          'l.currency',
          sql<string | null>`to_char(l.document_date, 'YYYY-MM-DD')`.as('date'),
          'l.source_path',
        ])
        .where('l.company_id', '=', companyId)
        .where('l.document_type', '=', 'quotation')
        .where('l.number', '=', b.legacyQuoteNumber)
        .orderBy('l.revision', 'desc')
        .executeTakeFirst();
      if (!q) throw new NotFoundException(`Quotation ${b.legacyQuoteNumber} is not in the archive`);
      // Explicit values win: one quote number is sometimes sent to two integrators,
      // so the archived quote's customer applies only when no other integrator is named.
      if (customerId === undefined && integratorName && q.customer && q.customer_id) {
        const same = (
          await sql<{
            same: boolean;
          }>`SELECT ${normalizedName(sql.val(integratorName))} = ${normalizedName(sql.val(q.customer))} AS same`.execute(
            trx,
          )
        ).rows[0]!;
        if (same.same) customerId = q.customer_id;
      }
      customerId =
        customerId !== undefined ? customerId : integratorName ? undefined : q.customer_id;
      integratorName = integratorName ?? q.customer;
      value = value ?? q.net_amount ?? q.total_amount;
      currency = currency ?? q.currency;
      bidDate = bidDate ?? q.date;
      sourcePath = sourcePath ?? q.source_path;
      quoteNumber = quoteNumber ?? b.legacyQuoteNumber;
    }
    if (b.opportunityId) {
      const o = await trx
        .selectFrom('opportunities as o')
        .innerJoin('customers as c', 'c.id', 'o.customer_id')
        .select([
          'o.customer_id',
          'c.name',
          'o.estimated_value',
          'o.currency',
          sql<string>`to_char(o.created_at, 'YYYY-MM-DD')`.as('date'),
        ])
        .where('o.company_id', '=', companyId)
        .where('o.id', '=', b.opportunityId)
        .executeTakeFirst();
      if (!o) throw new NotFoundException('Opportunity not found');
      customerId = customerId ?? o.customer_id;
      integratorName = integratorName ?? o.name;
      value = value ?? o.estimated_value;
      currency = currency ?? o.currency;
      bidDate = bidDate ?? o.date;
    }
    if (customerId === undefined && integratorName) {
      // Link a named integrator to its customer record when the name matches one only.
      const match = await trx
        .selectFrom('customers')
        .select('id')
        .where('company_id', '=', companyId)
        .where(normalizedName(sql.ref('name')), '=', normalizedName(sql.val(integratorName)))
        .where('status', '!=', 'inactive')
        .limit(2)
        .execute();
      if (match.length === 1) customerId = match[0]!.id;
    }
    if (customerId && !integratorName) {
      const c = await trx
        .selectFrom('customers')
        .select('name')
        .where('company_id', '=', companyId)
        .where('id', '=', customerId)
        .executeTakeFirst();
      if (!c) throw new NotFoundException('Customer not found');
      integratorName = c.name;
    }
    if (!integratorName?.trim())
      throw new BadRequestException('Name the integrator (or choose a customer) for each bid');
    await trx
      .insertInto('tender_bids')
      .values({
        company_id: companyId,
        tender_id: tenderId,
        customer_id: customerId ?? null,
        integrator_name: integratorName.trim(),
        quote_number: quoteNumber ?? null,
        legacy_quote_number: b.legacyQuoteNumber ?? null,
        opportunity_id: b.opportunityId ?? null,
        value: value ?? null,
        currency: currency ?? 'AED',
        bid_date: bidDate ?? null,
        source_path: sourcePath ?? null,
        option_label: b.optionLabel ?? null,
        kind: b.kind ?? 'bid',
        is_likely: b.kind === 'budgetary' ? false : (b.isLikely ?? false),
        details: JSON.stringify(b.details ?? {}),
        created_by: ctx.user!.id,
      })
      .execute()
      .catch((e: { code?: string }) => {
        if (e.code === '23505')
          throw new ConflictException('That opportunity is already a bid in a tender');
        throw e;
      });
  }
}
