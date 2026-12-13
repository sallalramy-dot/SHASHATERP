import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, RequisitionStatus } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid, likePattern } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { EngineeringService } from '../engineering/engineering.service';
import { LedgerService } from '../inventory/ledger.service';
import { WarehousesService } from '../inventory/warehouses.service';
import { SequencesService } from '../organization/sequences.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { fxToBase, SuppliersService } from './suppliers.service';

export interface RequisitionLineInput {
  productId?: string | null;
  description?: string | null;
  quantity: string;
  uom?: string | null;
  estimatedUnitCost?: string | null;
  suggestedSupplierId?: string | null;
  neededBy?: string | null;
  salesOrderLineId?: string | null;
  bomId?: string | null;
  notes?: string | null;
}

export interface RequisitionInput {
  title?: string;
  neededBy?: string | null;
  warehouseId?: string | null;
  departmentId?: string | null;
  salesOrderId?: string | null;
  projectReference?: string | null;
  notes?: string | null;
  lines?: RequisitionLineInput[];
}

const EDITABLE: RequisitionStatus[] = ['draft', 'rejected'];
const OPEN_FOR_ORDERING: RequisitionStatus[] = ['approved', 'partially_ordered'];

/**
 * Purchase requisitions: a request to buy, raised by anyone, approved under
 * the 'purchase_requisition' policy (DoA by estimated AED value), then
 * turned into RFQs or purchase orders. Ordered quantities are recomputed
 * from the purchase orders that reference each line, so a cancelled PO
 * frees the requisition again.
 *
 * Requisitions can be generated from a sales order (what is still needed
 * after deliveries, reservations and earlier requisitions, optionally
 * exploded through released BoMs) or from reorder rules.
 */
@Injectable()
export class RequisitionsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly settings: SalesSettingsService,
    private readonly suppliers: SuppliersService,
    private readonly engineering: EngineeringService,
    private readonly ledger: LedgerService,
    private readonly warehouses: WarehousesService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('purchase_requisition', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const pr = await trx
        .selectFrom('purchase_requisitions')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!pr || pr.status !== 'pending_approval' || pr.approval_round !== outcome.revision) return;
      const status: RequisitionStatus =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('purchase_requisitions')
        .set({ status, updated_at: new Date() })
        .where('id', '=', pr.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `purchase_requisition.${outcome.status}`,
        entityType: 'purchase_requisition',
        entityId: pr.id,
        before: { status: pr.status },
        after: { status, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async list(ctx: RequestContext, f: { status?: string; search?: string; salesOrderId?: string }) {
    let q = this.db
      .selectFrom('purchase_requisitions as r')
      .innerJoin('users as u', 'u.id', 'r.requested_by')
      .leftJoin('sales_orders as so', 'so.id', 'r.sales_order_id')
      .selectAll('r')
      .select(['u.display_name as requested_by_name', 'so.number as sales_order_number'])
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('r.status', '=', f.status as never);
    if (f.salesOrderId) q = q.where('r.sales_order_id', '=', f.salesOrderId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('r.number', 'ilike', like),
          eb('r.title', 'ilike', like),
          eb('r.project_reference', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const r = await this.db
      .selectFrom('purchase_requisitions as r')
      .innerJoin('users as u', 'u.id', 'r.requested_by')
      .leftJoin('sales_orders as so', 'so.id', 'r.sales_order_id')
      .leftJoin('warehouses as w', 'w.id', 'r.warehouse_id')
      .leftJoin('departments as d', 'd.id', 'r.department_id')
      .selectAll('r')
      .select([
        'u.display_name as requested_by_name',
        'so.number as sales_order_number',
        'w.code as warehouse_code',
        'd.name as department_name',
      ])
      .where('r.id', '=', id)
      .where('r.company_id', '=', companyId)
      .executeTakeFirst();
    if (!r) throw new NotFoundException('Requisition not found');
    const lines = await this.db
      .selectFrom('purchase_requisition_lines as l')
      .leftJoin('products as p', 'p.id', 'l.product_id')
      .leftJoin('suppliers as s', 's.id', 'l.suggested_supplier_id')
      .leftJoin('boms as b', 'b.id', 'l.bom_id')
      .selectAll('l')
      .select(['p.sku', 's.name as suggested_supplier_name', 'b.revision as bom_revision'])
      .where('l.requisition_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const orders = await this.db
      .selectFrom('purchase_orders as po')
      .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
      .select([
        'po.id',
        'po.number',
        'po.revision',
        'po.status',
        'po.total',
        'po.currency',
        's.name as supplier_name',
      ])
      .where('po.requisition_id', '=', id)
      .orderBy('po.created_at')
      .execute();
    const rfqs = await this.db
      .selectFrom('rfqs')
      .select(['id', 'number', 'status', 'title'])
      .where('requisition_id', '=', id)
      .orderBy('created_at')
      .execute();
    return {
      ...r,
      lines,
      orders,
      rfqs,
      approval: await this.approvals.summary(companyId, r.approval_request_id),
    };
  }

  // -------------------------------------------------------------------------
  // Write
  // -------------------------------------------------------------------------

  async create(
    ctx: RequestContext,
    input: RequisitionInput & { title: string },
    source: 'manual' | 'sales_order' | 'reorder' = 'manual',
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      await this.checkHeader(trx, companyId, input);
      const number = await this.sequences.next(trx, companyId, 'purchase_requisition');
      const row = await trx
        .insertInto('purchase_requisitions')
        .values({
          company_id: companyId,
          number,
          title: input.title,
          requested_by: ctx.user!.id,
          department_id: input.departmentId ?? null,
          needed_by: input.neededBy ?? null,
          warehouse_id: input.warehouseId ?? null,
          sales_order_id: input.salesOrderId ?? null,
          project_reference: input.projectReference ?? null,
          notes: input.notes ?? null,
          source,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.writeLines(trx, companyId, row.id, input.lines ?? []);
      await this.audit.record(trx, ctx, {
        action: 'purchase_requisition.created',
        entityType: 'purchase_requisition',
        entityId: row.id,
        after: { number, title: input.title, source, lines: input.lines?.length ?? 0 },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: RequisitionInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const pr = await this.lock(trx, companyId, id);
      if (!EDITABLE.includes(pr.status))
        throw new ConflictException(
          `A ${pr.status.replace('_', ' ')} requisition cannot be edited`,
        );
      await this.checkHeader(trx, companyId, input);
      const header = {
        ...(input.title !== undefined && { title: input.title }),
        ...(input.neededBy !== undefined && { needed_by: input.neededBy }),
        ...(input.warehouseId !== undefined && { warehouse_id: input.warehouseId }),
        ...(input.departmentId !== undefined && { department_id: input.departmentId }),
        ...(input.salesOrderId !== undefined && { sales_order_id: input.salesOrderId }),
        ...(input.projectReference !== undefined && { project_reference: input.projectReference }),
        ...(input.notes !== undefined && { notes: input.notes }),
      };
      await trx
        .updateTable('purchase_requisitions')
        .set({ ...header, status: 'draft', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      if (input.lines) {
        await trx
          .deleteFrom('purchase_requisition_lines')
          .where('requisition_id', '=', id)
          .execute();
        await this.writeLines(trx, companyId, id, input.lines);
      }
      await this.audit.record(trx, ctx, {
        action: 'purchase_requisition.updated',
        entityType: 'purchase_requisition',
        entityId: id,
        after: { ...header, ...(input.lines && { lines: input.lines.length }) },
      });
    });
    return this.get(ctx, id);
  }

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const pr = await this.lock(trx, companyId, id);
      if (!EDITABLE.includes(pr.status))
        throw new ConflictException(`This requisition is ${pr.status.replace('_', ' ')}`);
      const lines = await this.lines(trx, id);
      if (!lines.length) throw new UnprocessableEntityException('Add at least one line first');
      await this.assertCharged(trx, companyId, pr);
      const round = pr.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'purchase_requisition',
          documentId: id,
          documentNumber: pr.number,
          revision: round,
          title: `${pr.number}: ${pr.title}`,
          amount: new Decimal(pr.estimated_total).toFixed(2),
          currency: 'AED',
          materialFields: this.materialFields(pr, lines),
        },
        trx,
      );
      await trx
        .updateTable('purchase_requisitions')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'purchase_requisition.submitted',
        entityType: 'purchase_requisition',
        entityId: id,
        after: { round, request_id: request.id, amount: pr.estimated_total },
      });
    });
    return this.get(ctx, id);
  }

  async withdraw(ctx: RequestContext, id: string) {
    const pr = await this.lock(this.db, ctx.companyId!, id);
    if (pr.status !== 'pending_approval')
      throw new ConflictException('Only a requisition waiting for approval can be withdrawn');
    if (pr.approval_request_id)
      await this.approvals.cancel(ctx, pr.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const pr = await this.lock(trx, ctx.companyId!, id);
      if (['cancelled', 'ordered'].includes(pr.status))
        throw new ConflictException(`This requisition is already ${pr.status}`);
      if (pr.status === 'pending_approval')
        throw new ConflictException('Withdraw it from approval first');
      const ordered = await trx
        .selectFrom('purchase_requisition_lines')
        .select('id')
        .where('requisition_id', '=', id)
        .where('ordered_qty', '>', '0')
        .executeTakeFirst();
      if (ordered)
        throw new ConflictException('Lines are already on purchase orders; cancel those first');
      await trx
        .updateTable('purchase_requisitions')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'purchase_requisition.cancelled',
        entityType: 'purchase_requisition',
        entityId: id,
        before: { status: pr.status },
        after: { status: 'cancelled', reason: reason ?? null },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Generated requisitions
  // -------------------------------------------------------------------------

  /**
   * What a sales order still needs bought: per stocked line, the order
   * quantity less what was delivered, what is reserved for it and what is
   * already on open requisitions. With `explodeBoms`, a manufactured product
   * with a released BoM is replaced by its purchased leaf components.
   */
  async salesOrderDemand(
    companyId: string,
    salesOrderId: string,
    explodeBoms: boolean,
    executor: Kysely<DB> = this.db,
  ) {
    const so = await executor
      .selectFrom('sales_orders')
      .select(['id', 'number', 'status', 'project_name', 'project_reference'])
      .where('id', '=', salesOrderId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!so) throw new NotFoundException('Sales order not found');
    if (['completed', 'cancelled'].includes(so.status))
      throw new ConflictException(`The sales order is ${so.status}`);
    const lines = await executor
      .selectFrom('sales_order_lines as l')
      .innerJoin('products as p', 'p.id', 'l.product_id')
      .select([
        'l.id',
        'l.product_id',
        'l.quantity',
        'l.delivered_qty',
        'l.description',
        'p.sku',
        'p.name',
        'p.uom',
        'p.kind',
        'p.is_manufactured',
      ])
      .select((eb) => [
        eb
          .selectFrom('stock_reservations as r')
          .select(sql<string>`coalesce(sum(r.quantity - r.issued_qty), 0)`.as('q'))
          .whereRef('r.sales_order_line_id', '=', 'l.id')
          .where('r.status', '=', 'active')
          .as('reserved'),
        eb
          .selectFrom('purchase_requisition_lines as rl')
          .innerJoin('purchase_requisitions as pr', 'pr.id', 'rl.requisition_id')
          .select(sql<string>`coalesce(sum(rl.quantity), 0)`.as('q'))
          .whereRef('rl.sales_order_line_id', '=', 'l.id')
          .where('pr.status', 'not in', ['cancelled', 'rejected'])
          .where('rl.bom_id', 'is', null)
          .as('requested'),
      ])
      .where('l.sales_order_id', '=', salesOrderId)
      .where('p.kind', '!=', 'service')
      .orderBy('l.line_no')
      .execute();

    const out: (RequisitionLineInput & { sku: string })[] = [];
    for (const l of lines) {
      const open = new Decimal(l.quantity)
        .minus(l.delivered_qty)
        .minus(l.reserved ?? 0)
        .minus(l.requested ?? 0);
      if (open.lte(0)) continue;
      const bom =
        explodeBoms && l.is_manufactured
          ? await executor
              .selectFrom('boms')
              .select(['id', 'revision'])
              .where('product_id', '=', l.product_id!)
              .where('status', '=', 'released')
              .executeTakeFirst()
          : undefined;
      if (bom) {
        // Leave out components already requested for this line and BoM.
        const already = await executor
          .selectFrom('purchase_requisition_lines as rl')
          .innerJoin('purchase_requisitions as pr', 'pr.id', 'rl.requisition_id')
          .select(['rl.product_id', sql<string>`sum(rl.quantity)`.as('q')])
          .where('rl.sales_order_line_id', '=', l.id)
          .where('rl.bom_id', '=', bom.id)
          .where('pr.status', 'not in', ['cancelled', 'rejected'])
          .groupBy('rl.product_id')
          .execute();
        const done = new Map(already.map((a) => [a.product_id, new Decimal(a.q)]));
        const exploded = await this.engineering.explode(companyId, bom.id);
        const leaves = new Map<string, { sku: string; name: string; uom: string; qty: Decimal }>();
        for (const e of exploded) {
          if (e.released_revision !== null) continue; // has its own structure below
          const prev = leaves.get(e.product_id);
          const qty = new Decimal(e.extended_quantity).times(open);
          leaves.set(e.product_id, {
            sku: e.sku,
            name: e.name,
            uom: e.uom,
            qty: prev ? prev.qty.plus(qty) : qty,
          });
        }
        for (const [productId, leaf] of leaves) {
          const need = leaf.qty
            .minus(done.get(productId) ?? 0)
            .toDecimalPlaces(4, Decimal.ROUND_UP);
          if (need.lte(0)) continue;
          out.push({
            productId,
            sku: leaf.sku,
            description: `${leaf.name} (for ${l.sku})`,
            quantity: need.toString(),
            uom: leaf.uom,
            salesOrderLineId: l.id,
            bomId: bom.id,
          });
        }
      } else {
        out.push({
          productId: l.product_id,
          sku: l.sku,
          description: l.name,
          quantity: open.toString(),
          uom: l.uom,
          salesOrderLineId: l.id,
        });
      }
    }
    return { salesOrder: so, lines: out };
  }

  async fromSalesOrder(
    ctx: RequestContext,
    salesOrderId: string,
    opts: { warehouseId?: string | null; neededBy?: string | null; explodeBoms?: boolean },
  ) {
    const { salesOrder: so, lines } = await this.salesOrderDemand(
      ctx.companyId!,
      salesOrderId,
      opts.explodeBoms ?? true,
    );
    if (!lines.length)
      throw new UnprocessableEntityException(
        'Nothing left to requisition: the order is covered by deliveries, reservations or earlier requisitions',
      );
    return this.create(
      ctx,
      {
        title: `Materials for ${so.number}: ${so.project_name}`,
        salesOrderId,
        projectReference: so.project_reference,
        warehouseId: opts.warehouseId ?? null,
        neededBy: opts.neededBy ?? null,
        lines: lines.map(({ sku: _s, ...l }) => ({ ...l, neededBy: opts.neededBy ?? null })),
      },
      'sales_order',
    );
  }

  /** Products at or below their reorder point (on hand + on order − reserved). */
  async reorderSuggestions(companyId: string, warehouseId?: string) {
    let q = this.db
      .selectFrom('reorder_rules as r')
      .innerJoin('products as p', 'p.id', 'r.product_id')
      .innerJoin('warehouses as w', 'w.id', 'r.warehouse_id')
      .select([
        'r.id',
        'r.product_id',
        'r.warehouse_id',
        'r.min_qty',
        'r.reorder_qty',
        'p.sku',
        'p.name',
        'p.uom',
        'w.code as warehouse_code',
      ])
      .select((eb) => [
        eb
          .selectFrom('purchase_order_lines as pl')
          .innerJoin('purchase_orders as po', 'po.id', 'pl.purchase_order_id')
          .select(sql<string>`coalesce(sum(greatest(pl.quantity - pl.received_qty, 0)), 0)`.as('q'))
          .whereRef('pl.product_id', '=', 'r.product_id')
          .whereRef('po.warehouse_id', '=', 'r.warehouse_id')
          .where('po.status', 'not in', ['cancelled', 'rejected', 'closed', 'received'])
          .as('on_order'),
        eb
          .selectFrom('purchase_requisition_lines as rl')
          .innerJoin('purchase_requisitions as pr', 'pr.id', 'rl.requisition_id')
          .select(sql<string>`coalesce(sum(greatest(rl.quantity - rl.ordered_qty, 0)), 0)`.as('q'))
          .whereRef('rl.product_id', '=', 'r.product_id')
          .whereRef('pr.warehouse_id', '=', 'r.warehouse_id')
          .where('pr.status', 'in', ['draft', 'pending_approval', 'approved', 'partially_ordered'])
          .as('requested'),
      ])
      .where('r.company_id', '=', companyId)
      .where('r.is_active', '=', true);
    if (warehouseId) q = q.where('r.warehouse_id', '=', warehouseId);
    const rules = await q.execute();
    const out = [];
    for (const r of rules) {
      const available = await this.ledger.available(
        this.db,
        companyId,
        r.product_id,
        r.warehouse_id,
      );
      const projected = available.plus(r.on_order ?? 0).plus(r.requested ?? 0);
      if (projected.gt(r.min_qty)) continue;
      // Order enough to get back above the minimum, in reorder-quantity steps.
      const gap = new Decimal(r.min_qty).minus(projected);
      const steps = Decimal.max(1, gap.div(r.reorder_qty).ceil());
      out.push({
        ...r,
        available: available.toString(),
        projected: projected.toString(),
        suggested_qty: steps.times(r.reorder_qty).toString(),
      });
    }
    return out;
  }

  async fromReorder(ctx: RequestContext, warehouseId: string) {
    const suggestions = await this.reorderSuggestions(ctx.companyId!, warehouseId);
    if (!suggestions.length)
      throw new UnprocessableEntityException('No product is below its reorder point');
    return this.create(
      ctx,
      {
        title: `Replenishment ${suggestions[0].warehouse_code}`,
        warehouseId,
        lines: suggestions.map((s) => ({
          productId: s.product_id,
          description: s.name,
          quantity: s.suggested_qty,
          uom: s.uom,
        })),
      },
      'reorder',
    );
  }

  // -------------------------------------------------------------------------
  // Used by purchase orders and RFQs
  // -------------------------------------------------------------------------

  /** Lines of an approved requisition, with what is still to order. */
  async openLines(executor: Kysely<DB>, companyId: string, id: string) {
    const pr = await this.lock(executor, companyId, id);
    if (!OPEN_FOR_ORDERING.includes(pr.status))
      throw new ConflictException(
        `Requisition ${pr.number} is ${pr.status.replace('_', ' ')}; only approved requisitions can be ordered`,
      );
    const lines = await this.lines(executor, id);
    return {
      requisition: pr,
      lines: lines
        .map((l) => ({ ...l, open_qty: new Decimal(l.quantity).minus(l.ordered_qty) }))
        .filter((l) => l.open_qty.gt(0)),
    };
  }

  /**
   * Recompute ordered quantities from live purchase orders and move the
   * requisitions between approved, partially ordered and ordered.
   */
  async refreshOrdered(trx: Kysely<DB>, lineIds: (string | null)[]) {
    const ids = [...new Set(lineIds.filter((x): x is string => !!x))];
    if (!ids.length) return;
    const lines = await trx
      .selectFrom('purchase_requisition_lines as l')
      .select(['l.id', 'l.requisition_id', 'l.quantity'])
      .select((eb) =>
        eb
          .selectFrom('purchase_order_lines as pl')
          .innerJoin('purchase_orders as po', 'po.id', 'pl.purchase_order_id')
          .select(sql<string>`coalesce(sum(pl.quantity), 0)`.as('q'))
          .whereRef('pl.requisition_line_id', '=', 'l.id')
          .where('po.status', 'not in', ['cancelled'])
          .as('ordered'),
      )
      .where('l.id', 'in', ids)
      .execute();
    for (const l of lines) {
      const ordered = new Decimal(l.ordered ?? 0);
      if (ordered.gt(l.quantity))
        throw new UnprocessableEntityException(
          'Purchase orders would exceed the requisitioned quantity',
        );
      await trx
        .updateTable('purchase_requisition_lines')
        .set({ ordered_qty: ordered.toString() })
        .where('id', '=', l.id)
        .execute();
    }
    for (const reqId of new Set(lines.map((l) => l.requisition_id))) {
      const pr = await trx
        .selectFrom('purchase_requisitions')
        .select(['status'])
        .where('id', '=', reqId)
        .executeTakeFirstOrThrow();
      if (!['approved', 'partially_ordered', 'ordered'].includes(pr.status)) continue;
      const all = await this.lines(trx, reqId);
      const full = all.every((x) => new Decimal(x.ordered_qty).gte(x.quantity));
      const any = all.some((x) => new Decimal(x.ordered_qty).gt(0));
      const status: RequisitionStatus = full ? 'ordered' : any ? 'partially_ordered' : 'approved';
      if (status !== pr.status)
        await trx
          .updateTable('purchase_requisitions')
          .set({ status, updated_at: new Date() })
          .where('id', '=', reqId)
          .execute();
    }
  }

  // -------------------------------------------------------------------------

  /**
   * PUR-1: every requisition is charged to a deal (its sales order, or a
   * project or deal reference that exists) or to a cost centre, never
   * neither. Replenishment raised from reorder rules is stock for its
   * warehouse, so it carries neither.
   */
  private async assertCharged(
    executor: Kysely<DB>,
    companyId: string,
    pr: {
      sales_order_id: string | null;
      department_id: string | null;
      project_reference: string | null;
      source: string;
      warehouse_id: string | null;
    },
  ) {
    if (pr.sales_order_id || pr.department_id) return;
    const ref = pr.project_reference?.trim();
    if (ref) {
      const project = await executor
        .selectFrom('projects')
        .select('id')
        .where('company_id', '=', companyId)
        .where('code', '=', ref)
        .where('status', '!=', 'cancelled')
        .executeTakeFirst();
      const deal =
        project ??
        (await executor
          .selectFrom('tenders')
          .select('id')
          .where('company_id', '=', companyId)
          .where((eb) =>
            // The deal number is a bigint: compare it only with digits.
            /^\d{1,18}$/.test(ref)
              ? eb.or([eb('deal_no', '=', ref), eb('number', '=', ref)])
              : eb('number', '=', ref),
          )
          .executeTakeFirst());
      if (deal) return;
      throw new UnprocessableEntityException(
        `"${ref}" is not a project or deal in the ERP. Use the project code (SHA-YY-DEAL) or the deal number, or charge the requisition to a cost centre.`,
      );
    }
    if (pr.source === 'reorder' && pr.warehouse_id) return;
    throw new UnprocessableEntityException(
      'Charge this requisition to a deal (sales order or project) or to a cost centre before submitting it: every purchase belongs to one of them.',
    );
  }

  private async checkHeader(executor: Kysely<DB>, companyId: string, input: RequisitionInput) {
    if (input.warehouseId) await this.warehouses.warehouse(executor, companyId, input.warehouseId);
    if (input.salesOrderId) {
      const so = await executor
        .selectFrom('sales_orders')
        .select('id')
        .where('id', '=', input.salesOrderId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!so) throw new UnprocessableEntityException('Unknown sales order');
    }
    if (input.departmentId) {
      const d = await executor
        .selectFrom('departments')
        .select('id')
        .where('id', '=', input.departmentId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!d) throw new UnprocessableEntityException('Unknown department');
    }
  }

  private async writeLines(
    trx: Kysely<DB>,
    companyId: string,
    requisitionId: string,
    lines: RequisitionLineInput[],
  ) {
    let total = new Decimal(0);
    const rows = [];
    for (const [i, l] of lines.entries()) {
      let description = l.description ?? null;
      let uom = l.uom ?? null;
      let estimate = l.estimatedUnitCost ? new Decimal(l.estimatedUnitCost) : null;
      let supplierId = l.suggestedSupplierId ?? null;
      if (l.productId) {
        const p = await trx
          .selectFrom('products')
          .select([
            'name',
            'uom',
            'purchase_price',
            'standard_cost',
            'cost_currency',
            'supplier_discount_pct',
            'status',
          ])
          .where('id', '=', l.productId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!p) throw new UnprocessableEntityException(`Line ${i + 1}: unknown product`);
        description ??= p.name;
        uom ??= p.uom;
        if (!estimate) {
          const price = await this.suppliers.priceFor(trx, l.productId, supplierId);
          if (price) {
            supplierId ??= price.supplier_id;
            estimate = new Decimal(price.unit_price).times(
              await fxToBase(this.settings, trx, companyId, price.currency),
            );
          } else if (p.purchase_price) {
            estimate = new Decimal(p.purchase_price)
              .times(new Decimal(1).minus(new Decimal(p.supplier_discount_pct).div(100)))
              .times(await fxToBase(this.settings, trx, companyId, p.cost_currency));
          } else if (p.standard_cost) {
            estimate = new Decimal(p.standard_cost); // company currency
          }
        }
      }
      if (!description) throw new UnprocessableEntityException(`Line ${i + 1}: describe the item`);
      if (supplierId) {
        const s = await trx
          .selectFrom('suppliers')
          .select('id')
          .where('id', '=', supplierId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!s) throw new UnprocessableEntityException(`Line ${i + 1}: unknown supplier`);
      }
      if (l.salesOrderLineId) {
        const sol = await trx
          .selectFrom('sales_order_lines as l')
          .innerJoin('sales_orders as so', 'so.id', 'l.sales_order_id')
          .select('l.id')
          .where('l.id', '=', l.salesOrderLineId)
          .where('so.company_id', '=', companyId)
          .executeTakeFirst();
        if (!sol) throw new UnprocessableEntityException(`Line ${i + 1}: unknown sales order line`);
      }
      const unit = (estimate ?? new Decimal(0)).toDecimalPlaces(6);
      total = total.plus(unit.times(l.quantity).toDecimalPlaces(2));
      rows.push({
        requisition_id: requisitionId,
        line_no: (i + 1) * 10,
        product_id: l.productId ?? null,
        description,
        quantity: l.quantity,
        uom: uom ?? 'EA',
        estimated_unit_cost: unit.toString(),
        suggested_supplier_id: supplierId,
        needed_by: l.neededBy ?? null,
        sales_order_line_id: l.salesOrderLineId ?? null,
        bom_id: l.bomId ?? null,
        notes: l.notes ?? null,
      });
    }
    if (rows.length) await trx.insertInto('purchase_requisition_lines').values(rows).execute();
    await trx
      .updateTable('purchase_requisitions')
      .set({ estimated_total: total.toFixed(2) })
      .where('id', '=', requisitionId)
      .execute();
  }

  private lines(executor: Kysely<DB>, id: string) {
    return executor
      .selectFrom('purchase_requisition_lines')
      .selectAll()
      .where('requisition_id', '=', id)
      .orderBy('line_no')
      .execute();
  }

  private async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const pr = await executor
      .selectFrom('purchase_requisitions')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!pr) throw new NotFoundException('Requisition not found');
    return pr;
  }

  private materialFields(
    pr: { title: string; needed_by: string | null; estimated_total: string },
    lines: {
      product_id: string | null;
      description: string;
      quantity: string;
      estimated_unit_cost: string;
    }[],
  ) {
    return {
      title: pr.title,
      needed_by: pr.needed_by,
      estimated_total: new Decimal(pr.estimated_total).toFixed(2),
      lines: lines.map((l) => ({
        product_id: l.product_id,
        description: l.description,
        quantity: new Decimal(l.quantity).toString(),
        estimated_unit_cost: new Decimal(l.estimated_unit_cost).toString(),
      })),
    };
  }
}
