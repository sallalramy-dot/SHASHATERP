import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ORDER_REVIEW_ITEMS, type OrderReviewAnswer } from '@shashat/shared';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import type { DB } from '../../database/schema';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { likePattern, loose } from '../../common/columns';
import { AuditService, diff } from '../audit/audit.service';
import { SequencesService, dealNoFor } from '../organization/sequences.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { creditCheck } from './credit';
import { renderAcknowledgementPdf } from './order-documents-pdf';
import { quoteRef } from './quotation-pdf';
import { QuotationsService } from './quotations.service';

export interface ConvertInput {
  optionId: string;
  customerPoNumber?: string | null;
  customerPoDate?: string | null;
  requestedDelivery?: string | null;
  customerPoAmount?: string | null;
  poDifferenceReason?: string | null;
  /** Order review checklist (G3, SO-1): one answer per point. */
  review?: OrderReviewAnswer[];
  notes?: string | null;
}

/**
 * The order review checklist (SO-1): every point answered, and what differs
 * from the quote written down. Returns the record kept on the order.
 */
export function orderReview(answers: OrderReviewAnswer[] | undefined) {
  const byKey = new Map((answers ?? []).map((a) => [a.key, a]));
  const missing = ORDER_REVIEW_ITEMS.filter((i) => !byKey.has(i.key));
  if (missing.length)
    throw new UnprocessableEntityException({
      message: `Complete the order review: compare the customer's PO with the quote for ${missing.map((i) => i.label.toLowerCase()).join(', ')}.`,
      code: 'order_review',
    });
  const unexplained = ORDER_REVIEW_ITEMS.filter(
    (i) => !byKey.get(i.key)!.matches && !byKey.get(i.key)!.note?.trim(),
  );
  if (unexplained.length)
    throw new UnprocessableEntityException({
      message: `Write down how the customer's PO differs from the quote for ${unexplained.map((i) => i.label.toLowerCase()).join(', ')}.`,
      code: 'order_review',
    });
  return ORDER_REVIEW_ITEMS.map((i) => {
    const a = byKey.get(i.key)!;
    return { key: i.key, label: i.label, matches: a.matches, note: a.note?.trim() || null };
  });
}

const TRANSITIONS: Record<string, string[]> = {
  confirmed: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

/**
 * Sales orders. An order is created only from an approved (or sent)
 * quotation, for the option the customer accepted. Prices, terms and the
 * full line list (hidden lines included, since they are delivered) are
 * copied, so the order matches what was approved to the fils. The approval
 * request it was accepted under is kept on the order.
 *
 * ASSUMPTION: an order made from an approved quotation needs no second
 * approval. A 'sales_order' policy can be added later for exceptions.
 */
@Injectable()
export class SalesOrdersService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly quotations: QuotationsService,
    private readonly settings: SalesSettingsService,
  ) {}

  /** Credit position of a customer, optionally with a proposed order, and open releases. */
  async credit(
    ctx: RequestContext,
    customerId: string,
    order?: { amount: string; currency: string },
  ) {
    const check = await creditCheck(
      this.db,
      this.settings,
      ctx.companyId!,
      customerId,
      order ?? null,
    );
    const releases = await this.db
      .selectFrom('credit_releases as r')
      .innerJoin('users as u', 'u.id', 'r.released_by')
      .select([
        'r.id',
        'r.max_amount',
        'r.reason',
        'r.expires_at',
        'r.released_at',
        'r.used_at',
        'r.revoked_at',
        'r.covers_overdue',
        'u.display_name as released_by_name',
      ])
      .where('r.company_id', '=', ctx.companyId!)
      .where('r.customer_id', '=', customerId)
      .orderBy('r.released_at', 'desc')
      .limit(20)
      .execute();
    return { ...check, releases };
  }

  /**
   * Finance, the Operations Director or the CEO releases credit for one order
   * (maker-checker with sales). A customer with overdue invoices needs the
   * Operations Director or the CEO (SO-2).
   */
  async releaseCredit(
    ctx: RequestContext,
    customerId: string,
    input: { maxAmount: string; reason: string; validDays: number },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const c = await trx
        .selectFrom('customers')
        .select(['id', 'name'])
        .where('id', '=', customerId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!c) throw new NotFoundException('Customer not found');
      const position = await creditCheck(trx, this.settings, companyId, customerId, null);
      const overdue = new Decimal(position.overdue_amount).gt(0);
      if (overdue && !ctx.permissions?.has('sales.credit.release_overdue'))
        throw new ForbiddenException(
          `${c.name} has ${position.base_currency} ${position.overdue_amount} of invoices more than ${position.overdue_days_allowed} days past due. The Operations Director releases orders for customers with overdue invoices.`,
        );
      const row = await trx
        .insertInto('credit_releases')
        .values({
          company_id: companyId,
          customer_id: customerId,
          max_amount: input.maxAmount,
          reason: input.reason,
          expires_at: new Date(Date.now() + input.validDays * 864e5),
          released_by: ctx.user!.id,
          covers_overdue: overdue,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'credit_release.created',
        entityType: 'credit_release',
        entityId: row.id,
        after: {
          customer_id: customerId,
          max_amount: row.max_amount,
          reason: row.reason,
          expires_at: row.expires_at,
          covers_overdue: row.covers_overdue,
        },
      });
      return row;
    });
  }

  async revokeCreditRelease(ctx: RequestContext, id: string) {
    const res = await this.db
      .updateTable('credit_releases')
      .set({ revoked_at: new Date() })
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .where('used_at', 'is', null)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (res.numUpdatedRows === 0n) throw new NotFoundException('Open credit release not found');
    await this.audit.record(this.db, ctx, {
      action: 'credit_release.revoked',
      entityType: 'credit_release',
      entityId: id,
    });
  }

  /**
   * Order review (G4): the customer's PO amount against the accepted option
   * (before VAT). A difference over the tolerance in settings needs a reason,
   * which is kept on the order. Returns the reason to store.
   */
  private async reviewPoAmount(
    trx: Kysely<DB>,
    companyId: string,
    netTotal: string,
    currency: string,
    input: ConvertInput,
  ): Promise<string | null> {
    const reason = input.poDifferenceReason?.trim() || null;
    if (input.customerPoAmount == null) return reason;
    const settings = await this.settings.get(companyId, trx);
    const net = new Decimal(netTotal);
    const diffAmt = new Decimal(input.customerPoAmount).minus(net);
    const allowed = net.abs().times(settings.po_tolerance_pct).div(100);
    if (diffAmt.abs().gt(allowed) && !reason)
      throw new UnprocessableEntityException({
        message: `The customer's PO is ${currency} ${new Decimal(input.customerPoAmount).toFixed(2)} but the accepted option is ${currency} ${net.toFixed(2)} before VAT (difference ${diffAmt.toFixed(2)}, tolerance ${new Decimal(settings.po_tolerance_pct).toFixed(2)} %). Give the reason for the difference, or revise the quote first.`,
        code: 'po_mismatch',
      });
    return reason;
  }

  async convert(ctx: RequestContext, quotationId: string, input: ConvertInput) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const {
        quotation: q,
        tree,
        approvalRequestId,
      } = await this.quotations.lockForConversion(trx, companyId, quotationId);
      const option = tree.find((o) => o.id === input.optionId);
      if (!option) throw new BadRequestException('That option is not on this quotation');
      const poReason = await this.reviewPoAmount(
        trx,
        companyId,
        option.net_total,
        q.currency,
        input,
      );
      const review = orderReview(input.review);
      const credit = await creditCheck(trx, this.settings, companyId, q.customer_id, {
        amount: option.grand_total,
        currency: q.currency,
      });
      let releaseId: string | null = null;
      if (credit.blocked) {
        const overdue = new Decimal(credit.overdue_amount).gt(0);
        let rq = trx
          .selectFrom('credit_releases')
          .select(['id'])
          .where('company_id', '=', companyId)
          .where('customer_id', '=', q.customer_id)
          .where('used_at', 'is', null)
          .where('revoked_at', 'is', null)
          .where('expires_at', '>', new Date())
          .where('max_amount', '>=', credit.order_amount)
          // Whoever released credit does not also create the order.
          .where('released_by', '!=', ctx.user!.id);
        if (overdue) rq = rq.where('covers_overdue', '=', true);
        const release = await rq.orderBy('released_at').forUpdate().executeTakeFirst();
        if (!release)
          throw new UnprocessableEntityException({
            message: `Credit check: ${credit.reasons.join(' ')} ${overdue ? 'Ask the Operations Director to release the order for this customer.' : 'Ask finance to release credit for this customer.'} A release you made yourself does not count.`,
            code: 'credit_hold',
            credit,
          });
        releaseId = release.id;
      }
      const deal = await dealNoFor(trx, { quotationId: q.id });
      const number = await this.sequences.next(trx, companyId, 'sales_order', new Date(), deal);
      const order = await trx
        .insertInto('sales_orders')
        .values({
          company_id: companyId,
          number,
          customer_id: q.customer_id,
          contact_id: q.contact_id,
          opportunity_id: q.opportunity_id,
          quotation_id: q.id,
          quotation_option_id: option.id,
          quotation_number: q.number,
          quotation_revision: q.revision,
          approval_request_id: approvalRequestId,
          project_name: q.project_name,
          project_reference: q.project_reference,
          customer_po_number: input.customerPoNumber ?? null,
          customer_po_date: input.customerPoDate ?? null,
          customer_po_amount: input.customerPoAmount ?? null,
          po_difference_reason: poReason,
          review_checklist: JSON.stringify(review),
          reviewed_by: ctx.user!.id,
          reviewed_at: new Date(),
          includes_installation: q.includes_installation,
          requested_delivery: input.requestedDelivery ?? null,
          currency: q.currency,
          vat_rate: q.vat_rate,
          incoterms: q.incoterms,
          payment_terms: q.payment_terms,
          delivery_terms: q.delivery_terms,
          warranty_terms: q.warranty_terms,
          subtotal: option.subtotal,
          discount_amount: option.discount_amount,
          net_total: option.net_total,
          vat_amount: option.vat_amount,
          grand_total: option.grand_total,
          cost_total:
            option.price_basis === 'delivered' ? option.cost_delivered : option.cost_ex_works,
          notes: input.notes ?? null,
          credit_release_id: releaseId,
          created_by: ctx.user!.id,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      const lines = option.sections.flatMap((s) => s.lines.map((l) => ({ s, l })));
      if (lines.length) {
        await trx
          .insertInto('sales_order_lines')
          .values(
            lines.map(({ s, l }, i) => ({
              sales_order_id: order.id,
              line_no: (i + 1) * 10,
              section_title: s.title,
              product_id: l.product_id,
              model: l.model,
              description: l.description,
              quantity: l.quantity,
              uom: l.uom,
              unit_price: l.unit_price,
              line_total: l.line_total,
              unit_cost:
                option.price_basis === 'delivered' ? l.unit_cost_delivered : l.unit_cost_ex_works,
              line_cost: l.line_cost,
              stand_in: l.stand_in,
              line_type: l.line_type,
              unit_cost_ex_works: l.unit_cost_ex_works,
            })),
          )
          .execute();
      }
      if (releaseId) {
        await trx
          .updateTable('credit_releases')
          .set({ used_by_order: order.id, used_at: new Date() })
          .where('id', '=', releaseId)
          .execute();
        await this.audit.record(trx, ctx, {
          action: 'credit_release.used',
          entityType: 'credit_release',
          entityId: releaseId,
          after: { order: number, reasons: credit.reasons, exposure: credit.exposure },
        });
      }
      await this.quotations.markAccepted(trx, ctx, q, option.id);
      await this.audit.record(trx, ctx, {
        action: 'sales_order.created',
        entityType: 'sales_order',
        entityId: order.id,
        after: {
          number,
          quotation: `${q.number} rev ${q.revision}`,
          option: option.name,
          grand_total: option.grand_total,
          approval_request_id: approvalRequestId,
          review: review.filter((r) => !r.matches),
        },
      });
      return order.id;
    });
    return this.get(ctx, id);
  }

  async list(ctx: RequestContext, f: { status?: string; customerId?: string; search?: string }) {
    let q = this.db
      .selectFrom('sales_orders as so')
      .innerJoin('customers as c', 'c.id', 'so.customer_id')
      .selectAll('so')
      .select('c.name as customer_name')
      .where('so.company_id', '=', ctx.companyId!)
      .orderBy('so.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('so.status', '=', f.status as never);
    if (f.customerId) q = q.where('so.customer_id', '=', f.customerId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('so.number', 'ilike', like),
          eb('so.project_name', 'ilike', like),
          eb('c.name', 'ilike', like),
          eb('so.customer_po_number', 'ilike', like),
        ]),
      );
    }
    const rows = await q.execute();
    return rows.map((r) => this.redactOrder(ctx, r));
  }

  async get(ctx: RequestContext, id: string) {
    const order = await this.db
      .selectFrom('sales_orders as so')
      .innerJoin('customers as c', 'c.id', 'so.customer_id')
      .leftJoin('contacts as ct', 'ct.id', 'so.contact_id')
      .leftJoin('quotation_options as o', 'o.id', 'so.quotation_option_id')
      .leftJoin('users as rv', 'rv.id', 'so.reviewed_by')
      .selectAll('so')
      .select([
        'c.name as customer_name',
        'c.vat_trn as customer_vat_trn',
        'ct.name as contact_name',
        'o.name as option_name',
        'rv.display_name as reviewed_by_name',
      ])
      .where('so.id', '=', id)
      .where('so.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!order) throw new NotFoundException('Sales order not found');
    const lines = await this.db
      .selectFrom('sales_order_lines')
      .selectAll()
      .where('sales_order_id', '=', id)
      .orderBy('line_no')
      .execute();
    const canCost = this.quotations.canCost(ctx);
    return {
      ...this.redactOrder(ctx, order),
      margin_pct:
        canCost && new Decimal(order.net_total).gt(0)
          ? new Decimal(order.net_total)
              .minus(order.cost_total)
              .div(order.net_total)
              .times(100)
              .toFixed(2)
          : undefined,
      lines: lines.map((l) => {
        if (canCost) return l;
        const { unit_cost: _u, line_cost: _c, ...rest } = l;
        return rest;
      }),
    };
  }

  async update(
    ctx: RequestContext,
    id: string,
    patch: {
      status?: string;
      customer_po_number?: string | null;
      customer_po_date?: string | null;
      requested_delivery?: string | null;
      notes?: string | null;
    },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('sales_orders')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!before) throw new NotFoundException('Sales order not found');
      if (patch.status && patch.status !== before.status) {
        if (!TRANSITIONS[before.status].includes(patch.status)) {
          throw new ConflictException(`A ${before.status} order cannot become ${patch.status}`);
        }
      }
      if (patch.status === 'completed' && before.status !== 'completed')
        await this.checkComplete(trx, id);
      const changes = diff(before as unknown as Record<string, unknown>, patch);
      if (!changes.changed) return;
      await trx
        .updateTable('sales_orders')
        .set(loose({ ...patch, updated_at: new Date() }))
        .where('id', '=', id)
        .execute();
      if (patch.status === 'cancelled') {
        // The quotation goes back to approved/sent so it can be converted again.
        await trx
          .updateTable('quotations')
          .set({
            status: sql`CASE WHEN sent_at IS NULL THEN 'approved' ELSE 'sent' END`,
            accepted_option_id: null,
            updated_at: new Date(),
          })
          .where('id', '=', before.quotation_id)
          .where('status', '=', 'accepted')
          .execute();
      }
      await this.audit.record(trx, ctx, {
        action:
          patch.status && patch.status !== before.status
            ? `sales_order.${patch.status}`
            : 'sales_order.updated',
        entityType: 'sales_order',
        entityId: id,
        before: changes.before,
        after: changes.after,
      });
    });
    return this.get(ctx, id);
  }

  /**
   * An order is complete only when everything was delivered (G17): every
   * stocked line fully issued, and, for an order with a project, the project
   * handed over (services such as installation are done with the project).
   */
  private async checkComplete(trx: Kysely<DB>, id: string) {
    const open = await trx
      .selectFrom('sales_order_lines')
      .select(['line_no', 'description', 'quantity', 'delivered_qty'])
      .where('sales_order_id', '=', id)
      .where('product_id', 'is not', null)
      .where(sql<boolean>`delivered_qty < quantity`)
      .orderBy('line_no')
      .execute();
    if (open.length)
      throw new ConflictException(
        `Not delivered yet: ${open
          .slice(0, 5)
          .map((l) => `line ${l.line_no} ${Number(l.delivered_qty)}/${Number(l.quantity)}`)
          .join(', ')}${open.length > 5 ? '…' : ''}`,
      );
    const project = await trx
      .selectFrom('projects')
      .select(['code', 'stage'])
      .where('sales_order_id', '=', id)
      .where('status', '!=', 'cancelled')
      .executeTakeFirst();
    if (project && project.stage < 7)
      throw new ConflictException(
        `Project ${project.code} is not handed over yet (stage ${project.stage}): installation and other services are still open`,
      );
  }

  /** Order Acknowledgement PDF: the customer's PO confirmed against the accepted option. */
  async acknowledgementPdf(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const order = await this.get(ctx, id);
    const company = await this.db
      .selectFrom('companies')
      .select(['legal_name', 'vat_trn', 'address'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const customer = await this.db
      .selectFrom('customers')
      .select(['code', 'name', 'vat_trn', 'billing_address'])
      .where('id', '=', order.customer_id)
      .executeTakeFirstOrThrow();
    const sections = await this.quotations.optionLayout(
      this.db,
      order.quotation_id,
      order.quotation_option_id,
    );
    // PRJ-2: approved variations change the order; the acknowledgement still
    // confirms the customer's original PO and names the variations since.
    const variations = await this.db
      .selectFrom('variation_orders as v')
      .innerJoin('projects as p', 'p.id', 'v.project_id')
      .select(['v.number', 'v.order_amount'])
      .where('p.sales_order_id', '=', id)
      .where('v.status', '=', 'approved')
      .where('v.order_amount', 'is not', null)
      .orderBy('v.approved_at')
      .execute();
    const changed = variations.reduce((n, v) => n.plus(v.order_amount ?? 0), new Decimal(0));
    let totals = {};
    let footer: string | null = null;
    if (variations.length) {
      const net = new Decimal(order.net_total).minus(changed);
      const vat = net.times(order.vat_rate).div(100).toDecimalPlaces(2);
      totals = {
        subtotal: new Decimal(order.subtotal).minus(changed).toFixed(2),
        net_total: net.toFixed(2),
        vat_amount: vat.toFixed(2),
        grand_total: net.plus(vat).toFixed(2),
      };
      footer = `Approved variations since this order: ${variations
        .map((v) => {
          const a = new Decimal(v.order_amount ?? 0);
          return `${v.number} (${a.gte(0) ? '+' : '−'}${order.currency} ${a.abs().toFixed(2)} ex VAT)`;
        })
        .join(', ')}. Each is confirmed by its own variation order.`;
    }
    const buffer = await renderAcknowledgementPdf({
      company,
      customer: { ...customer, vat_trn: customer.vat_trn ?? order.customer_vat_trn },
      contactName: order.contact_name,
      watermark: order.status === 'cancelled' ? 'CANCELLED' : null,
      order: {
        ...order,
        order_date: order.order_date,
        quotation_ref: quoteRef({
          number: order.quotation_number,
          revision: order.quotation_revision,
        } as never),
        option_name: order.option_name,
        ...totals,
      },
      sections,
      footer,
    });
    return { buffer, fileName: `${order.number}-OA.pdf` };
  }

  private redactOrder<T extends { cost_total?: string }>(ctx: RequestContext, row: T) {
    if (this.quotations.canCost(ctx)) return row;
    const { cost_total: _c, ...rest } = row;
    return rest;
  }
}
