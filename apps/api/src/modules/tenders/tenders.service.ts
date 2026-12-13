import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { RequestContext } from '../../common/auth-context';
import { likePattern, normalizedName } from '../../common/columns';
import { DATABASE, Database } from '../../database/database';
import type { DB, DealStage, LostReasonCode } from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { OneDriveService } from '../onedrive/onedrive.service';
import { SequencesService } from '../organization/sequences.service';
import { DEAL_REF, touchDeals } from './deal-activity';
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
  salesStage?: DealStage;
  dealType?: 'project' | 'rental';
  /** Moving a deal out of New is the bid decision (G1): why SHASHAT bids. */
  bidReason?: string | null;
}

/** Same integrator: same customer, else the same name ignoring case and punctuation. */
const integratorKey = (b: { customer_id: string | null; integrator_name: string }) =>
  b.customer_id ?? b.integrator_name.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]/g, '');

/**
 * The value a deal counts for, once: the winning option when won, else the
 * option marked likely, else the lowest quoted (Rami, 2026-12-03: lowest is
 * the safer forecast; integrators often go with the cheaper option).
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
    bids
      .filter((b) => Number(b.value ?? 0) > 0)
      .sort((a, b) => Number(a.value) - Number(b.value))[0];
  return { value: Number(pick?.value ?? 0), currency: pick?.currency ?? 'AED' };
}

/** Open deal stages, in order, with the default chance of winning (docs/standards.md). */
export const DEAL_STAGES: DealStage[] = ['new', 'presales', 'quoted', 'negotiation', 'on_hold'];
export const STAGE_PROBABILITY: Record<DealStage, number> = {
  new: 10,
  presales: 20,
  quoted: 40,
  negotiation: 60,
  on_hold: 10,
};
export const LOST_REASONS: LostReasonCode[] = [
  'price',
  'spec',
  'timing',
  'integrator_lost',
  'no_decision',
  'expired',
  'other',
];

/**
 * The sales pipeline, one entry per deal (never per quote or per bidder):
 * open deals by stage, plus deals won in the last 90 days. Each deal counts at
 * inquiryValue(). Values are taken as they were quoted (mostly AED), so the
 * total is indicative where a bid is in another currency.
 */
export async function dealPipeline(db: Kysely<DB>, companyId: string) {
  const deals = await db
    .selectFrom('tenders')
    .select(['id', 'status', 'sales_stage', 'probability'])
    .where('company_id', '=', companyId)
    .where((eb) =>
      eb.or([
        eb('status', '=', 'open'),
        eb.and([
          eb('status', '=', 'won'),
          eb('closed_at', '>=', sql<Date>`now() - interval '90 days'`),
        ]),
      ]),
    )
    .execute();
  const bids = deals.length
    ? await db
        .selectFrom('tender_bids')
        .select(['tender_id', 'value', 'currency', 'outcome', 'is_likely', 'kind'])
        .where(
          'tender_id',
          'in',
          deals.map((d) => d.id),
        )
        .execute()
    : [];
  const byDeal = new Map<string, typeof bids>();
  for (const b of bids) byDeal.set(b.tender_id, [...(byDeal.get(b.tender_id) ?? []), b]);
  const stages = [...DEAL_STAGES, 'won'] as const;
  const out = stages.map((stage) => ({ stage, count: 0, value: 0, weighted: 0 }));
  for (const d of deals) {
    const stage = d.status === 'won' ? 'won' : d.sales_stage;
    const row = out.find((r) => r.stage === stage)!;
    const v = inquiryValue(byDeal.get(d.id) ?? []).value;
    row.count += 1;
    row.value += v;
    row.weighted += d.status === 'won' ? v : (v * d.probability) / 100;
  }
  return out.map((r) => ({
    ...r,
    value: Math.round(r.value * 100) / 100,
    weighted: Math.round(r.weighted * 100) / 100,
  }));
}

/**
 * An open deal with no PO expires 1 year after its last activity (a new
 * quote or revision, a logged follow-up, a stage change), or on the date it
 * was extended to.
 */
const EXPIRES_ON = sql<string>`to_char(GREATEST(
  (t.last_activity_at AT TIME ZONE 'Asia/Dubai')::date + 365,
  COALESCE(t.expiry_extended_to, '0001-01-01'::date)), 'YYYY-MM-DD')`;

export const LOST_REASON_LABEL: Record<LostReasonCode, string> = {
  price: 'Price',
  spec: 'Specification',
  timing: 'Timing',
  integrator_lost: 'Integrator lost the main contract',
  no_decision: 'No decision / project dropped',
  expired: 'Expired: no PO within a year of the last activity',
  no_bid: 'No bid (gate G1)',
  other: 'Other',
};

/** Stages that mean pre-sales work or quoting has started: they need a "bid" decision (G1). */
const BID_STAGES: DealStage[] = ['presales', 'quoted', 'negotiation'];
const DECIDE_BID = 'crm.deals.decide_bid';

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

/** No customer PO yet: no sales order from its quotes and no PO or invoice on file for its bids. */
const NO_ORDER = sql<boolean>`NOT EXISTS (
    SELECT 1 FROM quotations q JOIN sales_orders so ON so.quotation_id = q.id
     WHERE q.tender_id = t.id AND so.status <> 'cancelled')
  AND NOT EXISTS (
    SELECT 1 FROM tender_bids b
     WHERE b.tender_id = t.id AND b.legacy_quote_number IS NOT NULL
       AND ${ORDER_ON_FILE(sql.ref('b.legacy_quote_number'))})`;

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
    @Optional() private readonly onedrive?: OneDriveService,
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
        't.deal_no',
        't.sales_stage',
        't.deal_type',
        't.lost_reason_code',
        't.close_reason',
        't.last_activity_at',
        't.expiry_extended_to',
        't.bid_decision',
        EXPIRES_ON.as('expires_on'),
        DEAL_REF.as('deal_ref'),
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
          eb(sql`t.deal_no::text`, 'ilike', p),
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
      .selectFrom('tenders as t')
      .leftJoin('users as bd', 'bd.id', 't.bid_decided_by')
      .selectAll('t')
      .select([
        EXPIRES_ON.as('expires_on'),
        DEAL_REF.as('deal_ref'),
        'bd.display_name as bid_decided_by_name',
      ])
      .where('t.company_id', '=', ctx.companyId!)
      .where('t.id', '=', id)
      .executeTakeFirst();
    if (!t) throw new NotFoundException('Deal not found');
    const quotations = await this.db
      .selectFrom('quotations as q')
      .innerJoin('customers as c', 'c.id', 'q.customer_id')
      .select([
        'q.id',
        'q.number',
        'q.revision',
        'q.status',
        'q.customer_id',
        'c.name as customer_name',
        'q.project_name',
        sql<string>`to_char(q.quote_date, 'YYYY-MM-DD')`.as('quote_date'),
        'q.approval_amount',
      ])
      .where('q.tender_id', '=', t.id)
      .orderBy('q.number')
      .orderBy('q.revision', 'desc')
      .execute();
    const bids = await this.bids(this.db, t.id);
    const v = inquiryValue(bids);
    // The deal's OneDrive folder (DOC-1), to open it from the deal.
    const folderUrl =
      t.folder_path && this.onedrive
        ? ((await this.onedrive.webUrls(ctx.companyId!, [t.folder_path])).get(t.folder_path) ??
          null)
        : null;
    const o2c = (
      await this.o2cFor(
        ctx,
        [t],
        bids.map((b) => ({ ...b, tender_id: t.id })),
      )
    ).get(t.id)!;
    return {
      ...t,
      folder_web_url: folderUrl,
      bids,
      quotations,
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
      const dealNo = await this.allocateDealNo(trx, ctx.companyId!, input.bids ?? []);
      const number = String(dealNo);
      const t = await trx
        .insertInto('tenders')
        .values({
          company_id: ctx.companyId!,
          number,
          deal_no: number,
          // A fresh inquiry starts at New and waits for the bid decision (G1);
          // one recorded with its bids (an imported tender) has been quoted.
          sales_stage: input.salesStage ?? (input.bids?.length ? 'quoted' : 'new'),
          ...(input.dealType && { deal_type: input.dealType }),
          title: input.title!.trim(),
          end_client: input.endClient ?? null,
          project_ref: input.projectRef ?? null,
          deadline: input.deadline ?? null,
          notes: input.notes ?? null,
          needs_review: input.needsReview ?? false,
          review_note: input.reviewNote ?? null,
          probability:
            input.probability ??
            (input.salesStage || input.bids?.length ? 30 : STAGE_PROBABILITY.new),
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
      // A new inquiry gets its folder in OneDrive (DOC-1); one recorded with
      // its bids (an imported tender) already has one from before the ERP.
      if (!input.bids?.length)
        await this.onedrive?.requestWrite(trx, {
          companyId: ctx.companyId!,
          kind: 'deal_folder',
          tenderId: t.id,
          requestedBy: ctx.user!.id,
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
    this.onedrive?.kick(ctx.companyId!);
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
    if (input.dealType !== undefined) set.deal_type = input.dealType;
    if (input.salesStage !== undefined) {
      if (!DEAL_STAGES.includes(input.salesStage))
        throw new BadRequestException(`Unknown stage '${input.salesStage}'`);
      set.sales_stage = input.salesStage;
      // The stage sets the chance unless one was given.
      if (input.probability === undefined) set.probability = STAGE_PROBABILITY[input.salesStage];
    }
    if (!Object.keys(set).length) throw new BadRequestException('Nothing to change');
    set.last_activity_at = new Date();
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lock(trx, ctx, id);
      const decided =
        !!input.salesStage &&
        BID_STAGES.includes(input.salesStage) &&
        before.bid_decision !== 'bid';
      // Leaving New is the bid decision (G1): the Sales Manager's, with a reason.
      if (decided)
        Object.assign(set, this.bidDecision(ctx, 'bid', input.bidReason, before.deal_no));
      if (decided)
        await this.audit.record(trx, ctx, {
          action: 'tender.bid_decided',
          entityType: 'tender',
          entityId: id,
          before: { bid_decision: before.bid_decision, sales_stage: before.sales_stage },
          after: { bid_decision: 'bid', reason: set.bid_decision_reason },
        });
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

  /**
   * Gate G1: the Sales Manager decides bid or no-bid, with the reason. A bid
   * moves a new deal to Pre-sales; a no-bid closes it as lost (no_bid). The
   * decision is the deal's approval record; quotes under the deal go for
   * approval only after a bid.
   */
  async decideBid(ctx: RequestContext, id: string, decision: 'bid' | 'no_bid', reason: string) {
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException(`Deal ${t.deal_no} is ${t.status}`);
      if (t.bid_decision === 'bid' && decision === 'bid')
        throw new ConflictException(`Deal ${t.deal_no} already has a bid decision`);
      const set: Record<string, unknown> = this.bidDecision(ctx, decision, reason, t.deal_no);
      if (decision === 'bid' && t.sales_stage === 'new') {
        set.sales_stage = 'presales';
        set.probability = STAGE_PROBABILITY.presales;
      }
      const now = new Date();
      if (decision === 'no_bid') {
        const why = `Deal lost: ${LOST_REASON_LABEL.no_bid}: ${reason.trim()}`;
        const bids = await trx
          .updateTable('tender_bids')
          .set({ outcome: 'lost', outcome_reason: why })
          .where('tender_id', '=', id)
          .where('kind', '!=', 'budgetary')
          .returning(['opportunity_id'])
          .execute();
        const opps = bids.map((b) => b.opportunity_id).filter((x): x is string => !!x);
        if (opps.length)
          await trx
            .updateTable('opportunities')
            .set({ stage: 'lost', probability: 0, closed_at: now, lost_reason: why })
            .where('id', 'in', opps)
            .where('stage', 'not in', ['won', 'lost'])
            .execute();
        Object.assign(set, {
          status: 'lost',
          probability: 0,
          lost_reason_code: 'no_bid',
          close_reason: `${LOST_REASON_LABEL.no_bid}: ${reason.trim()}`,
          closed_at: now,
        });
      }
      await trx
        .updateTable('tenders')
        .set({ ...set, last_activity_at: now, updated_at: now })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'tender.bid_decided',
        entityType: 'tender',
        entityId: id,
        before: { bid_decision: t.bid_decision, sales_stage: t.sales_stage, status: t.status },
        after: { bid_decision: decision, reason: reason.trim() },
      });
    });
    return this.get(ctx, id);
  }

  /** The columns of a G1 decision, after checking who decides and that a reason is given. */
  private bidDecision(
    ctx: RequestContext,
    decision: 'bid' | 'no_bid',
    reason: string | null | undefined,
    dealNo: string,
  ) {
    if (!ctx.permissions?.has(DECIDE_BID))
      throw new ForbiddenException(
        `Deal ${dealNo} needs the bid/no-bid decision (gate G1) before pre-sales work or a quote: the Sales Manager decides it, with the reason.`,
      );
    if (!reason?.trim() || reason.trim().length < 3)
      throw new UnprocessableEntityException({
        code: 'bid_reason',
        message:
          decision === 'bid'
            ? 'Say why SHASHAT bids on this deal (gate G1): customer, fit, value, chance.'
            : 'Say why SHASHAT does not bid on this deal (gate G1).',
      });
    return {
      bid_decision: decision,
      bid_decision_reason: reason.trim(),
      bid_decided_by: ctx.user!.id,
      bid_decided_at: new Date(),
    };
  }

  async addBid(ctx: RequestContext, id: string, b: BidInput) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException('The deal is closed: reopen it first');
      await this.insertBid(trx, ctx, id, b);
      await touchDeals(trx, { tenderId: id });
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
  pipeline(ctx: RequestContext) {
    this.assert(ctx, READ);
    return dealPipeline(this.db, ctx.companyId!);
  }

  async award(ctx: RequestContext, id: string, bidId: string, note?: string | null) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException('The tender is closed: reopen it first');
      await this.awardIn(trx, ctx, id, bidId, note ?? null);
    });
    return this.get(ctx, id);
  }

  /**
   * A quotation under the deal became a sales order: its bid wins the deal
   * (the deal's other quotes are lost or alternatives). Nothing happens when
   * the deal is already closed or the quote has no bid.
   */
  async awardQuote(trx: Kysely<DB>, ctx: RequestContext, tenderId: string, quoteNumber: string) {
    const t = await trx
      .selectFrom('tenders')
      .select(['status'])
      .where('id', '=', tenderId)
      .where('company_id', '=', ctx.companyId!)
      .forUpdate()
      .executeTakeFirst();
    if (!t || t.status !== 'open') return;
    const bid = await trx
      .selectFrom('tender_bids')
      .select('id')
      .where('tender_id', '=', tenderId)
      .where('quote_number', '=', quoteNumber)
      .where('kind', '=', 'bid')
      .orderBy('created_at')
      .executeTakeFirst();
    if (bid) await this.awardIn(trx, ctx, tenderId, bid.id, `Order received on ${quoteNumber}`);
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
        probability: 100,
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
  async close(
    ctx: RequestContext,
    id: string,
    outcome: 'lost' | 'cancelled',
    reason: string,
    reasonCode?: LostReasonCode,
  ) {
    this.assert(ctx, MANAGE);
    if (outcome === 'lost' && !reasonCode)
      throw new BadRequestException('Choose why the deal was lost');
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException('The deal is already closed');
      const label = reasonCode ? LOST_REASON_LABEL[reasonCode] : null;
      const text = [label, reason.trim()].filter(Boolean).join(': ');
      const why = `Deal ${outcome === 'lost' ? 'lost' : 'cancelled'}: ${text}`;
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
          probability: 0,
          close_reason: text,
          lost_reason_code: outcome === 'lost' ? reasonCode! : null,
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
        after: { reason: text, reasonCode: reasonCode ?? null },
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
          // Back to the stage's usual chance (won set 100, lost 0).
          probability: sql<number>`CASE sales_stage ${sql.join(
            Object.entries(STAGE_PROBABILITY).map(([k, v]) => sql`WHEN ${k} THEN ${v}`),
            sql` `,
          )} ELSE 30 END`,
          winner_bid_id: null,
          close_reason: null,
          lost_reason_code: null,
          closed_at: null,
          last_activity_at: new Date(),
          updated_at: new Date(),
          // A deal reopened after a no-bid needs a new bid decision (G1).
          ...(t.bid_decision === 'no_bid' && {
            sales_stage: 'new' as const,
            probability: STAGE_PROBABILITY.new,
            bid_decision: null,
            bid_decision_reason: null,
            bid_decided_by: null,
            bid_decided_at: null,
          }),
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

  /** Keep a long-running deal open: the expiry moves to `until`. */
  async extendExpiry(ctx: RequestContext, id: string, until: string, reason: string) {
    this.assert(ctx, MANAGE);
    await this.db.transaction().execute(async (trx) => {
      const t = await this.lock(trx, ctx, id);
      if (t.status !== 'open') throw new ConflictException('Only an open deal can be extended');
      if (until <= new Date().toISOString().slice(0, 10))
        throw new BadRequestException('Extend to a date in the future');
      await trx
        .updateTable('tenders')
        .set({
          expiry_extended_to: until,
          expiry_extension_reason: reason,
          expiry_warned_at: null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'tender.extended',
        entityType: 'tender',
        entityId: id,
        before: { expiry_extended_to: t.expiry_extended_to },
        after: { expiry_extended_to: until, reason },
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Deal ID of a new deal: an archived quote's running number when the deal
   * is made from one (SHA-QT-26-690 → 690) and no deal has it yet, else the
   * next number from the deal counter.
   */
  private async allocateDealNo(trx: Kysely<DB>, companyId: string, bids: BidInput[]) {
    const fromQuotes = bids
      .map((b) => /^SHA-QT-\d{2}-(\d+)$/.exec(b.legacyQuoteNumber ?? b.quoteNumber ?? '')?.[1])
      .filter((x): x is string => !!x)
      .map(Number)
      .sort((a, b) => a - b);
    for (const n of fromQuotes) {
      const taken = await trx
        .selectFrom('tenders')
        .select('id')
        .where('company_id', '=', companyId)
        .where('deal_no', '=', String(n))
        .executeTakeFirst();
      if (taken) continue;
      await this.sequences.advanceDealPast(trx, companyId, n);
      return n;
    }
    return this.sequences.nextDealNo(trx, companyId);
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

/**
 * Daily: open deals past their expiry (1 year after the last activity, or
 * the date they were extended to) close as lost, reason expired; owners of
 * deals expiring within 30 days are listed for a warning.
 */
export async function expireDeals(trx: Kysely<DB>, companyId: string, today = new Date()) {
  const day = today.toISOString().slice(0, 10);
  const expired = await trx
    .selectFrom('tenders as t')
    .select(['t.id', 't.deal_no', 't.title'])
    .where('t.company_id', '=', companyId)
    .where('t.status', '=', 'open')
    .where(sql<boolean>`${EXPIRES_ON} < ${day}`)
    .where(NO_ORDER)
    .execute();
  for (const t of expired) {
    const why = `Deal lost: ${LOST_REASON_LABEL.expired}`;
    const bids = await trx
      .updateTable('tender_bids')
      .set({ outcome: 'lost', outcome_reason: why })
      .where('tender_id', '=', t.id)
      .where('kind', '!=', 'budgetary')
      .where('outcome', '=', 'open')
      .returning(['opportunity_id'])
      .execute();
    await trx
      .updateTable('tenders')
      .set({
        status: 'lost',
        probability: 0,
        lost_reason_code: 'expired',
        close_reason: LOST_REASON_LABEL.expired,
        closed_at: today,
        updated_at: today,
      })
      .where('id', '=', t.id)
      .execute();
    const opps = bids.map((b) => b.opportunity_id).filter((x): x is string => !!x);
    if (opps.length)
      await trx
        .updateTable('opportunities')
        .set({ stage: 'lost', probability: 0, closed_at: today, lost_reason: why })
        .where('id', 'in', opps)
        .where('stage', 'not in', ['won', 'lost'])
        .execute();
  }
  const soon = new Date(today.getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
  const warn = await trx
    .updateTable('tenders as t')
    .set({ expiry_warned_at: today })
    .where('t.company_id', '=', companyId)
    .where('t.status', '=', 'open')
    .where('t.expiry_warned_at', 'is', null)
    .where(sql<boolean>`${EXPIRES_ON} <= ${soon}`)
    .where(NO_ORDER)
    .returning(['t.id', 't.deal_no', 't.title', 't.created_by', EXPIRES_ON.as('expires_on')])
    .execute();
  return { expired, warn };
}
