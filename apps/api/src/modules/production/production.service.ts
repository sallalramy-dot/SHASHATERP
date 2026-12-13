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
import type { DB, ProductKind } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { AuditService } from '../audit/audit.service';
import { AVAILABLE_KINDS, LedgerService, type MoveInput } from '../inventory/ledger.service';
import { StockService } from '../inventory/stock.service';
import { WarehousesService } from '../inventory/warehouses.service';
import { SequencesService } from '../organization/sequences.service';
import {
  assertDrawingsApproved,
  drawingGate,
  projectForProduction,
} from '../projects/drawing-gate';

export interface ProductionOrderInput {
  productId: string;
  quantity: string;
  dueDate?: string | null;
  warehouseId?: string | null;
  salesOrderLineId?: string | null;
  notes?: string | null;
}

const BUILDABLE: ProductKind[] = ['finished_good', 'assembly'];
const OPEN = ['planned', 'released', 'in_progress'] as const;

/**
 * Production orders (G7, light and MES-ready). An order builds a quantity of
 * an own product from its released BoM:
 *
 *   planned → released → in progress (materials issued to WIP) → FAT passed
 *   → completed (finished units into stock at the cost of what was issued,
 *   serials registered and traced to their components, reserved to the
 *   customer order).
 *
 * The person who records the factory acceptance test is not the person who
 * released the order. Every step emits a domain event for the MES link.
 */
@Injectable()
export class ProductionService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly ledger: LedgerService,
    private readonly warehouses: WarehousesService,
    private readonly sequences: SequencesService,
    private readonly stock: StockService,
  ) {}

  async list(ctx: RequestContext, f: { status?: string; salesOrderId?: string }) {
    let q = this.db
      .selectFrom('production_orders as o')
      .innerJoin('products as p', 'p.id', 'o.product_id')
      .leftJoin('sales_orders as so', 'so.id', 'o.sales_order_id')
      .selectAll('o')
      .select(['p.sku', 'p.name as product_name', 'p.uom', 'so.number as sales_order_number'])
      .where('o.company_id', '=', ctx.companyId!)
      .orderBy('o.created_at', 'desc')
      .limit(500);
    if (f.status === 'open') q = q.where('o.status', 'in', [...OPEN]);
    else if (f.status) q = q.where('o.status', '=', f.status as never);
    if (f.salesOrderId) q = q.where('o.sales_order_id', '=', f.salesOrderId);
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const o = await this.db
      .selectFrom('production_orders as o')
      .innerJoin('products as p', 'p.id', 'o.product_id')
      .leftJoin('sales_orders as so', 'so.id', 'o.sales_order_id')
      .leftJoin('warehouses as w', 'w.id', 'o.warehouse_id')
      .leftJoin('boms as b', 'b.id', 'o.bom_id')
      .leftJoin('users as rb', 'rb.id', 'o.released_by')
      .leftJoin('users as fb', 'fb.id', 'o.fat_by')
      .leftJoin('documents as d', 'd.id', 'o.fat_document_id')
      .selectAll('o')
      .select([
        'p.sku',
        'p.name as product_name',
        'p.uom',
        'p.tracking',
        'so.number as sales_order_number',
        'w.code as warehouse_code',
        'b.revision as bom_revision',
        'rb.display_name as released_by_name',
        'fb.display_name as fat_by_name',
        'd.file_name as fat_document_name',
      ])
      .where('o.id', '=', id)
      .where('o.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!o) throw new NotFoundException('Production order not found');
    const components = await this.db
      .selectFrom('production_order_components as c')
      .innerJoin('products as p', 'p.id', 'c.product_id')
      .selectAll('c')
      .select(['p.sku', 'p.name', 'p.uom', 'p.tracking'])
      .where('c.production_order_id', '=', id)
      .orderBy('p.sku')
      .execute();
    const withStock = [];
    for (const c of components)
      withStock.push({
        ...c,
        available: o.warehouse_id
          ? (
              await this.ledger.available(this.db, ctx.companyId!, c.product_id, o.warehouse_id)
            ).toString()
          : null,
      });
    const serials = await this.db
      .selectFrom('stock_moves as m')
      .innerJoin('serials as s', 's.id', 'm.serial_id')
      .select(['s.id', 's.serial_no'])
      .where('m.source_type', '=', 'production_order')
      .where('m.source_id', '=', id)
      .where('m.move_type', '=', 'production_receipt')
      .orderBy('s.serial_no')
      .execute();
    // MFG-4: whether the project's drawings let the order be released.
    const project = await projectForProduction(this.db, ctx.companyId!, o);
    const drawings = project
      ? {
          project_id: project.id,
          project_code: project.code,
          ...(await drawingGate(this.db, project.id, o.product_id)),
        }
      : null;
    return { ...o, components: withStock, serials, drawings };
  }

  async create(ctx: RequestContext, input: ProductionOrderInput) {
    const id = await this.db.transaction().execute((trx) => this.createIn(trx, ctx, input));
    return this.get(ctx, id);
  }

  /**
   * Plan production for a sales order: one order per line whose product is
   * built in house (released BoM), for the quantity not yet delivered or
   * already planned.
   */
  async planForSalesOrder(ctx: RequestContext, salesOrderId: string, warehouseId?: string | null) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const so = await trx
        .selectFrom('sales_orders')
        .select(['id', 'status', 'requested_delivery'])
        .where('id', '=', salesOrderId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!so) throw new NotFoundException('Sales order not found');
      if (['completed', 'cancelled'].includes(so.status))
        throw new ConflictException(`The sales order is ${so.status}`);
      const lines = await trx
        .selectFrom('sales_order_lines as l')
        .innerJoin('products as p', 'p.id', 'l.product_id')
        .innerJoin('boms as b', (j) =>
          j.onRef('b.product_id', '=', 'p.id').on('b.status', '=', 'released'),
        )
        .select(['l.id', 'l.product_id', 'l.quantity', 'l.delivered_qty'])
        .select((eb) =>
          eb
            .selectFrom('production_orders as o')
            .select(sql<string>`coalesce(sum(o.quantity), 0)`.as('q'))
            .whereRef('o.sales_order_line_id', '=', 'l.id')
            .where('o.status', '!=', 'cancelled')
            .as('planned'),
        )
        .where('l.sales_order_id', '=', so.id)
        .where('p.kind', 'in', BUILDABLE)
        .orderBy('l.line_no')
        .execute();
      const created: string[] = [];
      for (const l of lines) {
        const need = new Decimal(l.quantity).minus(l.delivered_qty).minus(l.planned ?? 0);
        if (need.lte(0)) continue;
        created.push(
          await this.createIn(trx, ctx, {
            productId: l.product_id!,
            quantity: need.toString(),
            salesOrderLineId: l.id,
            warehouseId,
            dueDate: so.requested_delivery,
          }),
        );
      }
      return { created };
    });
  }

  private async createIn(trx: Kysely<DB>, ctx: RequestContext, input: ProductionOrderInput) {
    const companyId = ctx.companyId!;
    const product = await trx
      .selectFrom('products')
      .select(['id', 'sku', 'kind'])
      .where('id', '=', input.productId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!product) throw new UnprocessableEntityException('Unknown product');
    if (!BUILDABLE.includes(product.kind as ProductKind))
      throw new UnprocessableEntityException(
        `${product.sku} is bought in, not built: only finished goods and assemblies are produced`,
      );
    const bom = await trx
      .selectFrom('boms')
      .select(['id', 'base_quantity'])
      .where('product_id', '=', product.id)
      .where('status', '=', 'released')
      .executeTakeFirst();
    if (!bom)
      throw new UnprocessableEntityException(
        `${product.sku} has no released BoM: engineering releases one before production`,
      );
    const qty = new Decimal(input.quantity);
    if (qty.lte(0)) throw new UnprocessableEntityException('Quantity must be above zero');
    let so: { id: string; project_reference: string | null } | null = null;
    if (input.salesOrderLineId) {
      const l = await trx
        .selectFrom('sales_order_lines as l')
        .innerJoin('sales_orders as s', 's.id', 'l.sales_order_id')
        .select(['s.id', 's.project_reference', 'l.product_id'])
        .where('l.id', '=', input.salesOrderLineId)
        .where('s.company_id', '=', companyId)
        .executeTakeFirst();
      if (!l) throw new UnprocessableEntityException('Unknown sales order line');
      if (l.product_id !== product.id)
        throw new UnprocessableEntityException('The sales order line is for another product');
      so = l;
    }
    const warehouseId =
      input.warehouseId ??
      (
        await trx
          .selectFrom('warehouses')
          .select('id')
          .where('company_id', '=', companyId)
          .orderBy('code')
          .executeTakeFirst()
      )?.id;
    if (!warehouseId) throw new UnprocessableEntityException('Set up a warehouse first');
    await this.warehouses.warehouse(trx, companyId, warehouseId);
    const number = await this.sequences.next(trx, companyId, 'production_order');
    const row = await trx
      .insertInto('production_orders')
      .values({
        company_id: companyId,
        number,
        product_id: product.id,
        bom_id: bom.id,
        quantity: qty.toString(),
        due_date: input.dueDate ?? null,
        warehouse_id: warehouseId,
        sales_order_id: so?.id ?? null,
        sales_order_line_id: input.salesOrderLineId ?? null,
        project_reference: so?.project_reference ?? null,
        notes: input.notes ?? null,
        created_by: ctx.user!.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    // Materials from the released BoM's own lines (sub-assemblies are built
    // on their own orders and issued from stock like any component).
    const lines = await trx
      .selectFrom('bom_lines')
      .select(['component_product_id', 'quantity', 'scrap_pct'])
      .where('bom_id', '=', bom.id)
      .execute();
    if (!lines.length) throw new UnprocessableEntityException('The released BoM has no lines');
    const needs = new Map<string, Decimal>();
    for (const l of lines) {
      const per = new Decimal(l.quantity)
        .times(new Decimal(1).plus(new Decimal(l.scrap_pct).div(100)))
        .div(bom.base_quantity);
      needs.set(
        l.component_product_id,
        (needs.get(l.component_product_id) ?? new Decimal(0)).plus(per.times(qty)),
      );
    }
    await trx
      .insertInto('production_order_components')
      .values(
        [...needs].map(([productId, q]) => ({
          production_order_id: row.id,
          product_id: productId,
          quantity_required: q.toDecimalPlaces(4, Decimal.ROUND_UP).toString(),
        })),
      )
      .execute();
    await this.audit.record(trx, ctx, {
      action: 'production_order.created',
      entityType: 'production_order',
      entityId: row.id,
      after: { number, sku: product.sku, quantity: qty.toString(), sales_order_id: so?.id ?? null },
    });
    return row.id;
  }

  async release(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const o = await this.lock(trx, ctx.companyId!, id);
      if (o.status !== 'planned') throw new ConflictException(`The order is ${o.status}`);
      // MFG-4: nothing is built for a project before the customer approves its drawings.
      const project = await projectForProduction(trx, ctx.companyId!, o);
      if (project)
        await assertDrawingsApproved(
          trx,
          project.id,
          `Releasing ${o.number} to production`,
          o.product_id,
        );
      await trx
        .updateTable('production_orders')
        .set({
          status: 'released',
          released_at: new Date(),
          released_by: ctx.user!.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.event(trx, ctx, o, 'released');
    });
    return this.get(ctx, id);
  }

  /**
   * Issue every outstanding component to the order (into work in progress).
   * All or nothing: when stock is short nothing is issued and the shortfall
   * is listed, so a requisition can follow.
   */
  async issueMaterials(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const o = await this.lock(trx, companyId, id);
      if (!['released', 'in_progress'].includes(o.status))
        throw new ConflictException(
          o.status === 'planned' ? 'Release the order first' : `The order is ${o.status}`,
        );
      const comps = await trx
        .selectFrom('production_order_components as c')
        .innerJoin('products as p', 'p.id', 'c.product_id')
        .select([
          'c.id',
          'c.product_id',
          'c.quantity_required',
          'c.quantity_issued',
          'p.sku',
          'p.tracking',
        ])
        .where('c.production_order_id', '=', id)
        .orderBy('c.product_id')
        .execute();
      const short: string[] = [];
      const plan: { c: (typeof comps)[number]; qty: Decimal }[] = [];
      for (const c of comps) {
        const qty = new Decimal(c.quantity_required).minus(c.quantity_issued);
        if (qty.lte(0)) continue;
        if (c.tracking === 'serial' && !qty.isInteger())
          throw new UnprocessableEntityException(
            `${c.sku}: serial items are issued in whole units`,
          );
        await sql`SELECT pg_advisory_xact_lock(hashtext(${c.product_id}))`.execute(trx);
        const free = await this.ledger.available(trx, companyId, c.product_id, o.warehouse_id!);
        if (free.lt(qty)) short.push(`${c.sku} ${qty.minus(free).toString()} short`);
        plan.push({ c, qty });
      }
      if (!plan.length) throw new ConflictException('All materials are already issued');
      if (short.length)
        throw new UnprocessableEntityException({
          message: `Not enough free stock to issue: ${short.join(', ')}. Nothing was issued.`,
          code: 'materials_short',
        });
      const moves: MoveInput[] = [];
      for (const { c, qty } of plan) moves.push(...(await this.pick(trx, o, c, qty)));
      const posted = await this.ledger.post(trx, ctx, moves);
      const value = posted.reduce((s, m) => s.plus(m.value), new Decimal(0));
      for (const { c, qty } of plan)
        await trx
          .updateTable('production_order_components')
          .set({ quantity_issued: sql`quantity_issued + ${qty.toString()}` })
          .where('id', '=', c.id)
          .execute();
      await trx
        .updateTable('production_orders')
        .set({
          status: 'in_progress',
          material_cost: sql`material_cost + ${value.toFixed(2)}`,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.event(trx, ctx, o, 'materials_issued', { value: value.toFixed(2) });
    });
    return this.get(ctx, id);
  }

  /** Stock locations (and lots or serials) to take a component from. */
  private async pick(
    trx: Kysely<DB>,
    o: {
      id: string;
      number: string;
      warehouse_id: string | null;
      sales_order_id: string | null;
      project_reference: string | null;
    },
    c: { id: string; product_id: string; sku: string; tracking: string },
    qty: Decimal,
  ): Promise<MoveInput[]> {
    const base = {
      moveType: 'production_issue' as const,
      productId: c.product_id,
      sourceType: 'production_order',
      sourceId: o.id,
      sourceLineId: c.id,
      sourceNumber: o.number,
      projectReference: o.project_reference,
      reason: `Issued to ${o.number}`,
    };
    if (c.tracking === 'serial') {
      const serials = await trx
        .selectFrom('serials as s')
        .innerJoin('locations as l', 'l.id', 's.location_id')
        .select(['s.id', 's.location_id', 's.lot_id'])
        .where('s.product_id', '=', c.product_id)
        .where('l.warehouse_id', '=', o.warehouse_id!)
        .where('l.kind', 'in', [...AVAILABLE_KINDS])
        .where('s.status', '=', 'in_stock')
        .orderBy('s.created_at')
        .limit(qty.toNumber())
        .execute();
      if (serials.length < qty.toNumber())
        throw new UnprocessableEntityException(`Not enough ${c.sku} serials in stock`);
      return serials.map((s) => ({
        ...base,
        serialId: s.id,
        lotId: s.lot_id,
        fromLocationId: s.location_id,
        quantity: 1,
      }));
    }
    const rows = await trx
      .selectFrom('stock_balances as b')
      .innerJoin('locations as l', 'l.id', 'b.location_id')
      .leftJoin('lots as lt', 'lt.id', 'b.lot_id')
      .select(['b.location_id', 'b.lot_id', 'b.quantity'])
      .where('b.product_id', '=', c.product_id)
      .where('l.warehouse_id', '=', o.warehouse_id!)
      .where('l.kind', 'in', [...AVAILABLE_KINDS])
      .where('b.quantity', '>', '0')
      .orderBy(sql`CASE l.kind WHEN 'storage' THEN 0 ELSE 1 END`)
      .orderBy(sql`lt.created_at NULLS FIRST`)
      .execute();
    const moves: MoveInput[] = [];
    let left = qty;
    for (const r of rows) {
      if (left.lte(0)) break;
      const take = Decimal.min(left, r.quantity);
      moves.push({ ...base, lotId: r.lot_id, fromLocationId: r.location_id, quantity: take });
      left = left.minus(take);
    }
    if (left.gt(0)) throw new UnprocessableEntityException(`Not enough ${c.sku} in stock`);
    return moves;
  }

  /**
   * Factory acceptance test. Needs every material issued and a test report
   * filed on the order; recorded by someone other than who released it.
   */
  async recordFat(
    ctx: RequestContext,
    id: string,
    input: { result: 'passed' | 'failed'; documentId: string; notes?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const o = await this.lock(trx, companyId, id);
      if (o.status !== 'in_progress')
        throw new ConflictException('Issue the materials before the factory acceptance test');
      if (o.released_by === ctx.user!.id)
        throw new UnprocessableEntityException(
          'The factory acceptance test is recorded by someone other than who released the order',
        );
      const open = await trx
        .selectFrom('production_order_components')
        .select('id')
        .where('production_order_id', '=', id)
        .where(sql<boolean>`quantity_issued < quantity_required`)
        .executeTakeFirst();
      if (open) throw new ConflictException('Not every material is issued yet');
      const doc = await trx
        .selectFrom('documents')
        .select(['id', 'category'])
        .where('id', '=', input.documentId)
        .where('company_id', '=', companyId)
        .where('entity_type', '=', 'production_order')
        .where('entity_id', '=', id)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (!doc || doc.category !== 'fat_report')
        throw new UnprocessableEntityException(
          'Attach the FAT report to this production order (category "FAT report") first',
        );
      if (input.result === 'failed' && !input.notes?.trim())
        throw new UnprocessableEntityException('Say what failed');
      await trx
        .updateTable('production_orders')
        .set({
          fat_result: input.result,
          fat_at: new Date(),
          fat_by: ctx.user!.id,
          fat_document_id: doc.id,
          fat_notes: input.notes ?? null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.event(trx, ctx, o, `fat_${input.result}`);
    });
    return this.get(ctx, id);
  }

  /**
   * Finish the order after a passed FAT: the units enter stock at the cost
   * of the materials issued, serials are registered with their component
   * genealogy, and the units are reserved to the customer's order line.
   */
  async complete(ctx: RequestContext, id: string, input: { serialNos?: string[] } = {}) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const o = await this.lock(trx, companyId, id);
      if (o.status !== 'in_progress') throw new ConflictException(`The order is ${o.status}`);
      if (o.fat_result !== 'passed')
        throw new ConflictException('The factory acceptance test has not passed');
      const product = await trx
        .selectFrom('products')
        .select(['id', 'sku', 'tracking'])
        .where('id', '=', o.product_id)
        .executeTakeFirstOrThrow();
      const qty = new Decimal(o.quantity);
      // Unrounded, so one move carries exactly the materials' cost out of WIP
      // (serial units may leave a cent of rounding there).
      const unitCost = new Decimal(o.material_cost).div(qty);
      const storage = await this.warehouses.locationOfKind(trx, o.warehouse_id!, 'storage');
      const lotId =
        product.tracking === 'lot'
          ? await this.ledger.lot(trx, companyId, product.id, o.number)
          : null;
      let serialIds: string[] = [];
      if (product.tracking === 'serial') {
        if (!qty.isInteger() || (input.serialNos?.length ?? 0) !== qty.toNumber())
          throw new UnprocessableEntityException(
            `${product.sku}: give ${qty} serial number(s), one per unit built`,
          );
        serialIds = await this.ledger.incomingSerials(
          trx,
          companyId,
          product.id,
          input.serialNos!,
          {
            lotId,
          },
        );
      }
      const base = {
        moveType: 'production_receipt' as const,
        productId: product.id,
        lotId,
        toLocationId: storage.id,
        unitCost,
        sourceType: 'production_order',
        sourceId: o.id,
        sourceNumber: o.number,
        salesOrderId: o.sales_order_id,
        salesOrderLineId: o.sales_order_line_id,
        projectReference: o.project_reference,
        reason: `Built on ${o.number}`,
      };
      await this.ledger.post(
        trx,
        ctx,
        serialIds.length
          ? serialIds.map((serialId) => ({ ...base, serialId, quantity: 1 }))
          : [{ ...base, quantity: qty }],
      );
      if (serialIds.length) await this.genealogy(trx, companyId, o, serialIds);
      await trx
        .updateTable('production_orders')
        .set({
          status: 'completed',
          quantity_done: qty.toString(),
          unit_cost: unitCost.toDecimalPlaces(6).toString(),
          completed_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (o.sales_order_line_id) {
        const free = await this.ledger.available(trx, companyId, product.id, o.warehouse_id!);
        const reserve = Decimal.min(free, qty);
        if (reserve.gt(0))
          await this.stock.reserveIn(trx, ctx, companyId, {
            productId: product.id,
            warehouseId: o.warehouse_id!,
            quantity: reserve.toString(),
            salesOrderLineId: o.sales_order_line_id,
            notes: `Built on ${o.number}`,
          });
      }
      await this.event(trx, ctx, o, 'completed', {
        unit_cost: unitCost.toDecimalPlaces(6).toString(),
        serials: input.serialNos ?? [],
      });
    });
    return this.get(ctx, id);
  }

  private async genealogy(
    trx: Kysely<DB>,
    companyId: string,
    o: { id: string; quantity: string },
    parents: string[],
  ) {
    const issued = await trx
      .selectFrom('stock_moves')
      .select(['product_id', 'lot_id', 'serial_id', 'quantity'])
      .where('source_type', '=', 'production_order')
      .where('source_id', '=', o.id)
      .where('move_type', '=', 'production_issue')
      .orderBy('id')
      .execute();
    const units = parents.length;
    const serialPool = new Map<string, string[]>();
    for (const m of issued)
      if (m.serial_id)
        serialPool.set(m.product_id, [...(serialPool.get(m.product_id) ?? []), m.serial_id]);
    const rows = [];
    for (const [i, parent] of parents.entries()) {
      for (const m of issued) {
        if (m.serial_id) continue;
        rows.push({
          company_id: companyId,
          parent_serial_id: parent,
          component_product_id: m.product_id,
          component_lot_id: m.lot_id,
          component_serial_id: null,
          quantity: new Decimal(m.quantity).div(units).toDecimalPlaces(4).toString(),
          production_order_id: o.id,
        });
      }
      for (const [productId, pool] of serialPool) {
        const per = Math.floor(pool.length / units);
        for (const s of pool.slice(i * per, (i + 1) * per))
          rows.push({
            company_id: companyId,
            parent_serial_id: parent,
            component_product_id: productId,
            component_lot_id: null,
            component_serial_id: s,
            quantity: '1',
            production_order_id: o.id,
          });
      }
    }
    if (rows.length) await trx.insertInto('serial_genealogy').values(rows).execute();
  }

  async cancel(ctx: RequestContext, id: string, reason: string) {
    await this.db.transaction().execute(async (trx) => {
      const o = await this.lock(trx, ctx.companyId!, id);
      if (!['planned', 'released'].includes(o.status))
        throw new ConflictException(
          o.status === 'in_progress'
            ? 'Materials are issued: finish the order or return them by stock adjustment first'
            : `The order is ${o.status}`,
        );
      await trx
        .updateTable('production_orders')
        .set({ status: 'cancelled', notes: reason, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.event(trx, ctx, o, 'cancelled', { reason });
    });
    return this.get(ctx, id);
  }

  /** Open production for a sales order (used by the project's stage gates). */
  static async openFor(executor: Kysely<DB>, salesOrderId: string) {
    return executor
      .selectFrom('production_orders')
      .select(['number', 'status'])
      .where('sales_order_id', '=', salesOrderId)
      .where('status', 'in', [...OPEN])
      .execute();
  }

  private async lock(trx: Kysely<DB>, companyId: string, id: string) {
    const o = await trx
      .selectFrom('production_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!o) throw new NotFoundException('Production order not found');
    return o;
  }

  private async event(
    trx: Kysely<DB>,
    ctx: RequestContext,
    o: {
      id: string;
      number: string;
      product_id: string;
      quantity: string;
      sales_order_id: string | null;
    },
    what: string,
    extra: Record<string, unknown> = {},
  ) {
    await this.audit.record(trx, ctx, {
      action: `production_order.${what}`,
      entityType: 'production_order',
      entityId: o.id,
      after: { number: o.number, ...extra },
    });
    await emitEvent(trx, {
      companyId: ctx.companyId!,
      type: `production_order.${what}`,
      aggregateType: 'production_order',
      aggregateId: o.id,
      payload: {
        number: o.number,
        product_id: o.product_id,
        quantity: o.quantity,
        sales_order_id: o.sales_order_id,
        ...extra,
      },
    });
  }
}
