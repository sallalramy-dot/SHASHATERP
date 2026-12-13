import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { EngineeringService } from '../engineering/engineering.service';
import { SequencesService, dealNoFor } from '../organization/sequences.service';

export interface VariationInput {
  title?: string;
  description?: string | null;
  /** Change to the contract price (ex VAT); negative for an omission. */
  priceChange?: string;
  /** Change to the cost budget. */
  costChange?: string;
  customerReference?: string | null;
  /** The customer's written instruction or signed VO, filed on the project. */
  customerDocumentId?: string | null;
  /**
   * PRJ-2: the items that change. With lines, price and cost are their sum
   * and the sales order changes on approval; without, it is a lump sum.
   */
  lines?: VariationLineInput[];
}

export interface VariationLineInput {
  /** An order line: a negative quantity omits from it, a positive one adds more of it. */
  salesOrderLineId?: string | null;
  /** A new item (or a description for one without a product). */
  productId?: string | null;
  model?: string | null;
  description?: string | null;
  uom?: string | null;
  quantityChange: string;
  /** Price per unit ex VAT in the order's currency; an omission is credited at the order price. */
  unitPrice?: string | null;
  unitCost?: string | null;
}

interface PreparedLine {
  line_no: number;
  sales_order_line_id: string | null;
  product_id: string | null;
  model: string | null;
  description: string;
  uom: string;
  quantity_change: string;
  unit_price: string;
  unit_cost: string;
  line_type: 'product' | 'custom' | 'bought_in' | 'service' | null;
}

/**
 * Variation orders (G9, docs/standards.md): a change after the order is
 * numbered SHA-VO-YY-DEAL-NNN, needs the customer's written instruction and
 * goes through the same approval as a quotation. Once approved it adds a WBS
 * budget line, raises the project budget and contract cap, and (for an
 * addition) adds a milestone to bill it.
 */
@Injectable()
export class VariationsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly engineering: EngineeringService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('variation_order', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const vo = await trx
        .selectFrom('variation_orders')
        .selectAll()
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!vo || vo.approval_round !== outcome.revision || vo.status !== 'pending_approval') return;
      if (outcome.status !== 'approved') {
        await trx
          .updateTable('variation_orders')
          .set({
            status: outcome.status === 'rejected' ? 'rejected' : 'draft',
            updated_at: new Date(),
          })
          .where('id', '=', vo.id)
          .execute();
        return;
      }
      await this.apply(trx, ctx, vo);
    });
  }

  async list(ctx: RequestContext, projectId: string) {
    const rows = await this.db
      .selectFrom('variation_orders as v')
      .leftJoin('documents as d', 'd.id', 'v.customer_document_id')
      .selectAll('v')
      .select('d.file_name as customer_document_name')
      .where('v.company_id', '=', ctx.companyId!)
      .where('v.project_id', '=', projectId)
      .orderBy('v.created_at')
      .execute();
    const lines = await VariationsService.linesOf(
      this.db,
      rows.map((r) => r.id),
    );
    return rows.map((r) =>
      this.redact(ctx, { ...r, lines: lines.filter((l) => l.variation_order_id === r.id) }),
    );
  }

  /** Costs only for those who may see project costs. */
  private redact<T extends { cost_change: string; lines: { unit_cost: string }[] }>(
    ctx: RequestContext,
    vo: T,
  ) {
    if (ctx.permissions?.has('projects.costs.read')) return vo;
    return {
      ...vo,
      cost_change: null,
      lines: vo.lines.map((l) => ({ ...l, unit_cost: null })),
    };
  }

  /** The item lines of these variations, with the order line they change. */
  static async linesOf(executor: Kysely<DB>, ids: string[]) {
    if (!ids.length) return [];
    return executor
      .selectFrom('variation_order_lines as l')
      .leftJoin('sales_order_lines as sl', 'sl.id', 'l.sales_order_line_id')
      .leftJoin('products as p', 'p.id', 'l.product_id')
      .selectAll('l')
      .select(['sl.line_no as order_line_no', 'p.sku as product_sku'])
      .where('l.variation_order_id', 'in', ids)
      .orderBy('l.line_no')
      .execute();
  }

  async create(ctx: RequestContext, projectId: string, input: VariationInput & { title: string }) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const p = await trx
        .selectFrom('projects')
        .select(['id', 'status', 'code', 'sales_order_id'])
        .where('id', '=', projectId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!p) throw new NotFoundException('Project not found');
      if (!['active', 'on_hold'].includes(p.status))
        throw new ConflictException('Variations are raised on an active project');
      if (input.customerDocumentId)
        await this.checkDocument(trx, companyId, projectId, input.customerDocumentId);
      const lines = input.lines?.length
        ? await this.prepareLines(trx, companyId, p, input.lines)
        : null;
      if (!lines && input.priceChange === undefined)
        throw new UnprocessableEntityException(
          'Give the price change, or list the items that change',
        );
      const totals = lines
        ? VariationsService.totals(lines)
        : { price: input.priceChange!, cost: input.costChange ?? '0' };
      const deal = await dealNoFor(trx, { projectId });
      const number = await this.sequences.next(trx, companyId, 'variation_order', new Date(), deal);
      const row = await trx
        .insertInto('variation_orders')
        .values({
          company_id: companyId,
          project_id: projectId,
          number,
          title: input.title,
          description: input.description ?? null,
          price_change: totals.price,
          cost_change: totals.cost,
          customer_reference: input.customerReference ?? null,
          customer_document_id: input.customerDocumentId ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (lines) await this.saveLines(trx, row.id, lines);
      await this.audit.record(trx, ctx, {
        action: 'variation.created',
        entityType: 'project',
        entityId: projectId,
        after: {
          number,
          title: input.title,
          price: totals.price,
          cost: totals.cost,
          lines: lines?.length ?? 0,
        },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: VariationInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const vo = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected'].includes(vo.status))
        throw new ConflictException(`A ${vo.status.replace('_', ' ')} variation cannot be changed`);
      if (input.customerDocumentId)
        await this.checkDocument(trx, companyId, vo.project_id, input.customerDocumentId);
      // Lines replace the old ones; with lines, price and cost follow them.
      let totals: { price: string; cost: string } | null = null;
      if (input.lines !== undefined) {
        const p = await trx
          .selectFrom('projects')
          .select(['id', 'sales_order_id'])
          .where('id', '=', vo.project_id)
          .executeTakeFirstOrThrow();
        const lines = input.lines.length
          ? await this.prepareLines(trx, companyId, p, input.lines)
          : [];
        await trx
          .deleteFrom('variation_order_lines')
          .where('variation_order_id', '=', id)
          .execute();
        if (lines.length) {
          await this.saveLines(trx, id, lines);
          totals = VariationsService.totals(lines);
        }
      } else if (
        (input.priceChange !== undefined || input.costChange !== undefined) &&
        (await VariationsService.linesOf(trx, [id])).length
      )
        throw new UnprocessableEntityException(
          'This variation lists items: its price and cost follow the lines',
        );
      await trx
        .updateTable('variation_orders')
        .set({
          ...(input.title !== undefined && { title: input.title }),
          ...(input.description !== undefined && { description: input.description }),
          ...(totals
            ? { price_change: totals.price, cost_change: totals.cost }
            : {
                ...(input.priceChange !== undefined && { price_change: input.priceChange }),
                ...(input.costChange !== undefined && { cost_change: input.costChange }),
              }),
          ...(input.customerReference !== undefined && {
            customer_reference: input.customerReference,
          }),
          ...(input.customerDocumentId !== undefined && {
            customer_document_id: input.customerDocumentId,
          }),
          status: 'draft',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
    });
    return this.get(ctx, id);
  }

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const vo = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected'].includes(vo.status))
        throw new ConflictException(`This variation is ${vo.status.replace('_', ' ')}`);
      if (!vo.customer_document_id)
        throw new UnprocessableEntityException(
          "Attach the customer's written instruction or signed variation (filed on the project) first",
        );
      if (new Decimal(vo.price_change).isZero() && new Decimal(vo.cost_change).isZero())
        throw new UnprocessableEntityException('The variation changes neither price nor cost');
      // The order may have moved on since the draft (deliveries, production).
      await this.checkOrderLines(trx, await VariationsService.linesOf(trx, [id]));
      const project = await trx
        .selectFrom('projects')
        .select(['code', 'name'])
        .where('id', '=', vo.project_id)
        .executeTakeFirstOrThrow();
      await this.ensurePolicy(trx, companyId);
      const round = vo.approval_round + 1;
      const price = new Decimal(vo.price_change);
      const cost = new Decimal(vo.cost_change);
      // Same approval as a quotation: by value and by the margin it earns.
      const marginPct = price.gt(0) ? price.minus(cost).div(price).times(100).toFixed(4) : null;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'variation_order',
          documentId: id,
          documentNumber: vo.number,
          revision: round,
          title: `${vo.number}: ${vo.title} (${project.code})`,
          amount: price.abs().toFixed(2),
          currency: 'AED',
          marginPct,
          materialFields: {
            price_change: price.toFixed(2),
            cost_change: cost.toFixed(2),
            customer_document_id: vo.customer_document_id,
          },
        },
        trx,
      );
      await trx
        .updateTable('variation_orders')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (request.status === 'approved') await this.apply(trx, ctx, vo);
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const vo = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'rejected'].includes(vo.status))
        throw new ConflictException(
          `A ${vo.status.replace('_', ' ')} variation cannot be cancelled`,
        );
      await trx
        .updateTable('variation_orders')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
    });
    return this.get(ctx, id);
  }

  async get(ctx: RequestContext, id: string) {
    const vo = await this.db
      .selectFrom('variation_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!vo) throw new NotFoundException('Variation not found');
    return this.redact(ctx, { ...vo, lines: await VariationsService.linesOf(this.db, [id]) });
  }

  /** Net contract change from approved variations. */
  static async approvedPrice(trx: Kysely<DB>, projectId: string) {
    const r = await trx
      .selectFrom('variation_orders')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('price_change'), eb.val('0')).as('total'))
      .where('project_id', '=', projectId)
      .where('status', '=', 'approved')
      .executeTakeFirst();
    return new Decimal(r?.total ?? 0);
  }

  // -------------------------------------------------------------------------

  private async apply(
    trx: Kysely<DB>,
    ctx: RequestContext | null,
    vo: {
      id: string;
      project_id: string;
      number: string;
      title: string;
      price_change: string;
      cost_change: string;
    },
  ) {
    const p = await trx
      .selectFrom('projects')
      .select(['id', 'budget_cost', 'approved_budget_cost'])
      .where('id', '=', vo.project_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const cost = new Decimal(vo.cost_change);
    const price = new Decimal(vo.price_change);
    let wbsId: string | null = null;
    if (!cost.isZero()) {
      const order = await trx
        .selectFrom('project_wbs')
        .select((eb) => eb.fn.coalesce(eb.fn.max('sort_order'), eb.val(0)).as('max'))
        .where('project_id', '=', p.id)
        .executeTakeFirst();
      const wbs = await trx
        .insertInto('project_wbs')
        .values({
          project_id: p.id,
          code: vo.number.slice(-40),
          name: `Variation: ${vo.title}`.slice(0, 300),
          category: 'other',
          budget_cost: cost.toFixed(2),
          approved_budget_cost: cost.toFixed(2),
          sort_order: Number(order?.max ?? 0) + 1,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      wbsId = wbs.id;
      await trx
        .updateTable('projects')
        .set({
          budget_cost: new Decimal(p.budget_cost).plus(cost).toFixed(2),
          approved_budget_cost: new Decimal(p.approved_budget_cost ?? p.budget_cost)
            .plus(cost)
            .toFixed(2),
          updated_at: new Date(),
        })
        .where('id', '=', p.id)
        .execute();
    }
    let milestoneId: string | null = null;
    if (price.gt(0)) {
      const order = await trx
        .selectFrom('project_milestones')
        .select((eb) => eb.fn.coalesce(eb.fn.max('sort_order'), eb.val(0)).as('max'))
        .where('project_id', '=', p.id)
        .executeTakeFirst();
      const m = await trx
        .insertInto('project_milestones')
        .values({
          project_id: p.id,
          wbs_id: wbsId,
          name: `Variation ${vo.number}`,
          amount: price.toFixed(2),
          stage: null,
          proof_kind: 'contract',
          sort_order: Number(order?.max ?? 0) + 1,
          notes: vo.title.slice(0, 1000),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      milestoneId = m.id;
    }
    await trx
      .updateTable('variation_orders')
      .set({
        status: 'approved',
        approved_at: new Date(),
        wbs_id: wbsId,
        milestone_id: milestoneId,
        updated_at: new Date(),
      })
      .where('id', '=', vo.id)
      .execute();
    const changed = await this.applyToOrder(trx, vo);
    if (ctx) {
      await this.audit.record(trx, ctx, {
        action: 'variation.approved',
        entityType: 'project',
        entityId: p.id,
        after: { number: vo.number, price: price.toFixed(2), cost: cost.toFixed(2) },
      });
      if (changed)
        await this.audit.record(trx, ctx, {
          action: 'sales_order.changed_by_variation',
          entityType: 'sales_order',
          entityId: changed.salesOrderId,
          before: changed.before,
          after: { ...changed.after, variation: vo.number, lines: changed.lines },
        });
    }
  }

  /**
   * PRJ-2: an approved variation's items change the sales order. An omission
   * lowers the order line's quantity (never below what was delivered,
   * invoiced or put into production); an addition becomes a new order line
   * marked with the variation. The order's totals move by the same amounts.
   */
  private async applyToOrder(trx: Kysely<DB>, vo: { id: string; number: string; title: string }) {
    const lines = await VariationsService.linesOf(trx, [vo.id]);
    if (!lines.length) return null;
    const p = await trx
      .selectFrom('variation_orders as v')
      .innerJoin('projects as p', 'p.id', 'v.project_id')
      .select(['p.sales_order_id'])
      .where('v.id', '=', vo.id)
      .executeTakeFirstOrThrow();
    if (!p.sales_order_id)
      throw new ConflictException('The variation lists items but the project has no sales order');
    const so = await trx
      .selectFrom('sales_orders')
      .selectAll()
      .where('id', '=', p.sales_order_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (['completed', 'cancelled'].includes(so.status))
      throw new ConflictException(`Sales order ${so.number} is ${so.status}`);
    await this.checkOrderLines(trx, lines);
    let next =
      Number(
        (
          await trx
            .selectFrom('sales_order_lines')
            .select((eb) => eb.fn.max('line_no').as('max'))
            .where('sales_order_id', '=', so.id)
            .executeTakeFirst()
        )?.max ?? 0,
      ) + 10;
    let amount = new Decimal(0);
    let costAmount = new Decimal(0);
    const done: string[] = [];
    for (const l of lines) {
      const qty = new Decimal(l.quantity_change);
      if (l.sales_order_line_id && qty.lt(0)) {
        const ol = await trx
          .selectFrom('sales_order_lines')
          .selectAll()
          .where('id', '=', l.sales_order_line_id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const newQty = new Decimal(ol.quantity).plus(qty);
        const newTotal = newQty.times(ol.unit_price).toDecimalPlaces(2);
        const newCost = newQty.times(ol.unit_cost).toDecimalPlaces(2);
        amount = amount.plus(newTotal.minus(ol.line_total));
        costAmount = costAmount.plus(newCost.minus(ol.line_cost));
        await trx
          .updateTable('sales_order_lines')
          .set({
            quantity: newQty.toString(),
            line_total: newTotal.toFixed(2),
            line_cost: newCost.toFixed(2),
          })
          .where('id', '=', ol.id)
          .execute();
        await trx
          .updateTable('variation_order_lines')
          .set({ applied_sales_order_line_id: ol.id })
          .where('id', '=', l.id)
          .execute();
        done.push(`line ${ol.line_no}: ${qty.toString()} ${l.uom}`);
        continue;
      }
      const total = qty.times(l.unit_price).toDecimalPlaces(2);
      const lineCost = qty.times(l.unit_cost).toDecimalPlaces(2);
      amount = amount.plus(total);
      costAmount = costAmount.plus(lineCost);
      const row = await trx
        .insertInto('sales_order_lines')
        .values({
          sales_order_id: so.id,
          line_no: next,
          section_title: `Variation ${vo.number}`.slice(0, 300),
          product_id: l.product_id,
          model: l.model,
          description: l.description,
          quantity: qty.toString(),
          uom: l.uom,
          unit_price: l.unit_price,
          line_total: total.toFixed(2),
          unit_cost: l.unit_cost,
          line_cost: lineCost.toFixed(2),
          line_type: l.line_type,
          variation_order_id: vo.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('variation_order_lines')
        .set({ applied_sales_order_line_id: row.id })
        .where('id', '=', l.id)
        .execute();
      done.push(`line ${next}: +${qty.toString()} ${l.uom} ${l.model ?? l.description}`);
      next += 10;
    }
    const subtotal = new Decimal(so.subtotal).plus(amount);
    const net = new Decimal(so.net_total).plus(amount);
    const vat = net.times(so.vat_rate).div(100).toDecimalPlaces(2);
    const after = {
      subtotal: subtotal.toFixed(2),
      net_total: net.toFixed(2),
      vat_amount: vat.toFixed(2),
      grand_total: net.plus(vat).toFixed(2),
      cost_total: new Decimal(so.cost_total).plus(costAmount).toFixed(2),
    };
    await trx
      .updateTable('sales_orders')
      .set({ ...after, updated_at: new Date() })
      .where('id', '=', so.id)
      .execute();
    await trx
      .updateTable('variation_orders')
      .set({ order_amount: amount.toFixed(2) })
      .where('id', '=', vo.id)
      .execute();
    return {
      salesOrderId: so.id,
      before: {
        subtotal: so.subtotal,
        net_total: so.net_total,
        vat_amount: so.vat_amount,
        grand_total: so.grand_total,
        cost_total: so.cost_total,
      },
      after,
      lines: done,
    };
  }

  /** Validate and fill in the item lines of a draft variation. */
  private async prepareLines(
    trx: Kysely<DB>,
    companyId: string,
    project: { id: string; sales_order_id: string | null },
    input: VariationLineInput[],
  ): Promise<PreparedLine[]> {
    if (!project.sales_order_id)
      throw new UnprocessableEntityException(
        'Item changes need the project to have a sales order; give a lump sum instead',
      );
    const seen = new Set<string>();
    const out: PreparedLine[] = [];
    for (const [i, l] of input.entries()) {
      const qty = new Decimal(l.quantityChange);
      const at = `Line ${i + 1}`;
      if (qty.isZero())
        throw new UnprocessableEntityException(`${at}: the quantity changes by zero`);
      if (l.salesOrderLineId) {
        if (seen.has(l.salesOrderLineId))
          throw new UnprocessableEntityException(`${at}: that order line is listed twice`);
        seen.add(l.salesOrderLineId);
        const ol = await trx
          .selectFrom('sales_order_lines')
          .selectAll()
          .where('id', '=', l.salesOrderLineId)
          .where('sales_order_id', '=', project.sales_order_id)
          .executeTakeFirst();
        if (!ol)
          throw new UnprocessableEntityException(`${at}: not a line of the project's sales order`);
        if (qty.lt(0) && l.unitPrice != null && !new Decimal(l.unitPrice).eq(ol.unit_price))
          throw new UnprocessableEntityException(
            `${at}: an omission is credited at the order price (${ol.unit_price}); agree any other credit as a separate lump-sum variation`,
          );
        out.push({
          line_no: i + 1,
          sales_order_line_id: ol.id,
          product_id: ol.product_id,
          model: ol.model,
          description: ol.description,
          uom: ol.uom,
          quantity_change: qty.toString(),
          unit_price: qty.lt(0) ? ol.unit_price : (l.unitPrice ?? ol.unit_price),
          unit_cost: qty.lt(0) ? ol.unit_cost : (l.unitCost ?? ol.unit_cost),
          line_type: ol.line_type,
        });
        continue;
      }
      if (qty.lt(0))
        throw new UnprocessableEntityException(
          `${at}: only an order line can be reduced; a new item is added with a positive quantity`,
        );
      if (l.unitPrice == null)
        throw new UnprocessableEntityException(`${at}: give the price per unit`);
      let product: {
        id: string;
        sku: string;
        name: string;
        uom: string;
        kind: string;
        is_manufactured: boolean;
      } | null = null;
      if (l.productId) {
        product =
          (await trx
            .selectFrom('products')
            .select(['id', 'sku', 'name', 'uom', 'kind', 'is_manufactured'])
            .where('id', '=', l.productId)
            .where('company_id', '=', companyId)
            .executeTakeFirst()) ?? null;
        if (!product) throw new UnprocessableEntityException(`${at}: unknown product`);
      }
      const description = l.description?.trim() || product?.name;
      if (!description)
        throw new UnprocessableEntityException(`${at}: choose a product or describe the item`);
      let unitCost = l.unitCost ?? null;
      if (unitCost == null && product) {
        const rolled = await this.engineering.rolledCost(companyId, product.id);
        unitCost = rolled.unitCost;
      }
      if (unitCost == null)
        throw new UnprocessableEntityException(
          `${at}: give the cost per unit${product ? ` (${product.sku} has no cost on record)` : ''}`,
        );
      out.push({
        line_no: i + 1,
        sales_order_line_id: null,
        product_id: product?.id ?? null,
        model: l.model?.trim() || product?.sku || null,
        description,
        uom: l.uom?.trim() || product?.uom || 'pcs',
        quantity_change: qty.toString(),
        unit_price: l.unitPrice,
        unit_cost: unitCost,
        line_type: product
          ? product.kind === 'service'
            ? 'service'
            : product.is_manufactured
              ? 'product'
              : 'bought_in'
          : 'custom',
      });
    }
    await this.checkOrderLines(trx, out);
    return out;
  }

  /**
   * An omission leaves at least what was already delivered, invoiced or put
   * into production on the order line.
   */
  private async checkOrderLines(
    trx: Kysely<DB>,
    lines: { sales_order_line_id: string | null; quantity_change: string }[],
  ) {
    for (const l of lines) {
      if (!l.sales_order_line_id || new Decimal(l.quantity_change).gte(0)) continue;
      const ol = await trx
        .selectFrom('sales_order_lines')
        .select([
          'line_no',
          'quantity',
          'delivered_qty',
          'invoiced_qty',
          'uom',
          'model',
          'description',
        ])
        .where('id', '=', l.sales_order_line_id)
        .executeTakeFirstOrThrow();
      const left = new Decimal(ol.quantity).plus(l.quantity_change);
      const name = `Order line ${ol.line_no} (${ol.model ?? ol.description})`;
      if (left.lt(0))
        throw new UnprocessableEntityException(
          `${name}: only ${new Decimal(ol.quantity).toString()} ${ol.uom} on the order`,
        );
      if (left.lt(ol.delivered_qty))
        throw new UnprocessableEntityException(
          `${name}: ${new Decimal(ol.delivered_qty).toString()} ${ol.uom} already delivered`,
        );
      if (left.lt(ol.invoiced_qty))
        throw new UnprocessableEntityException(
          `${name}: ${new Decimal(ol.invoiced_qty).toString()} ${ol.uom} already invoiced`,
        );
      const production = await trx
        .selectFrom('production_orders')
        .select(['number', 'quantity'])
        .where('sales_order_line_id', '=', l.sales_order_line_id)
        .where('status', '!=', 'cancelled')
        .execute();
      const building = production.reduce((n, o) => n.plus(o.quantity), new Decimal(0));
      if (left.lt(building))
        throw new UnprocessableEntityException(
          `${name}: ${production.map((o) => o.number).join(', ')} build ${building.toString()} ${ol.uom}; cancel or reduce production first`,
        );
    }
  }

  private async saveLines(trx: Kysely<DB>, voId: string, lines: PreparedLine[]) {
    await trx
      .insertInto('variation_order_lines')
      .values(lines.map((l) => ({ ...l, variation_order_id: voId })))
      .execute();
  }

  /** Price and cost of a variation from its lines. */
  static totals(lines: { quantity_change: string; unit_price: string; unit_cost: string }[]) {
    let price = new Decimal(0);
    let cost = new Decimal(0);
    for (const l of lines) {
      price = price.plus(new Decimal(l.quantity_change).times(l.unit_price).toDecimalPlaces(2));
      cost = cost.plus(new Decimal(l.quantity_change).times(l.unit_cost).toDecimalPlaces(2));
    }
    return { price: price.toFixed(2), cost: cost.toFixed(2) };
  }

  /** No variation policy yet: start from a copy of the quotation policy. */
  private async ensurePolicy(trx: Kysely<DB>, companyId: string) {
    const has = await trx
      .selectFrom('approval_policies')
      .select('id')
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'variation_order')
      .where('is_active', '=', true)
      .executeTakeFirst();
    if (has) return;
    const quote = await trx
      .selectFrom('approval_policies')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('document_type', '=', 'quotation')
      .where('is_active', '=', true)
      .orderBy('version', 'desc')
      .executeTakeFirst();
    if (!quote) return; // submit() then explains that no policy exists
    const policy = await trx
      .insertInto('approval_policies')
      .values({
        company_id: companyId,
        document_type: 'variation_order',
        name: 'Variation order approval (same as quotations)',
        distinct_approvers: quote.distinct_approvers,
        created_by: quote.created_by,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const steps = await trx
      .selectFrom('approval_policy_steps')
      .selectAll()
      .where('policy_id', '=', quote.id)
      .execute();
    if (steps.length)
      await trx
        .insertInto('approval_policy_steps')
        .values(steps.map(({ id: _id, policy_id: _p, ...s }) => ({ ...s, policy_id: policy.id })))
        .execute();
  }

  private async checkDocument(
    trx: Kysely<DB>,
    companyId: string,
    projectId: string,
    documentId: string,
  ) {
    const doc = await trx
      .selectFrom('documents')
      .select('id')
      .where('id', '=', documentId)
      .where('company_id', '=', companyId)
      .where('entity_type', '=', 'project')
      .where('entity_id', '=', projectId)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (!doc) throw new UnprocessableEntityException('File the document on this project first');
  }

  private async lock(trx: Kysely<DB>, companyId: string, id: string) {
    const vo = await trx
      .selectFrom('variation_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!vo) throw new NotFoundException('Variation not found');
    return vo;
  }
}
