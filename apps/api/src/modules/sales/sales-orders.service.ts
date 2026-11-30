import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { likePattern, loose } from '../../common/columns';
import { AuditService, diff } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { QuotationsService } from './quotations.service';

export interface ConvertInput {
  optionId: string;
  customerPoNumber?: string | null;
  customerPoDate?: string | null;
  requestedDelivery?: string | null;
  notes?: string | null;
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
  ) {}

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
      const number = await this.sequences.next(trx, companyId, 'sales_order');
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
            })),
          )
          .execute();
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
      .selectAll('so')
      .select([
        'c.name as customer_name',
        'c.vat_trn as customer_vat_trn',
        'ct.name as contact_name',
        'o.name as option_name',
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

  private redactOrder<T extends { cost_total?: string }>(ctx: RequestContext, row: T) {
    if (this.quotations.canCost(ctx)) return row;
    const { cost_total: _c, ...rest } = row;
    return rest;
  }
}
