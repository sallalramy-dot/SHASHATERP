import { Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, MoveType } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import type { MappingKey } from '../finance/chart-template';
import { PostingService, type StockPostingMove } from '../finance/posting.service';

export interface MoveInput {
  moveType: MoveType;
  productId: string;
  lotId?: string | null;
  serialId?: string | null;
  /** NULL: stock enters the company. */
  fromLocationId?: string | null;
  /** NULL: stock leaves the company. */
  toLocationId?: string | null;
  quantity: Decimal.Value;
  /**
   * AED per unit. Required for stock entering the company. For stock leaving
   * it the moving average is used unless this is given (a return to the
   * supplier leaves at its receipt cost).
   */
  unitCost?: Decimal.Value | null;
  sourceType: string;
  sourceId: string;
  sourceLineId?: string | null;
  sourceNumber?: string | null;
  salesOrderId?: string | null;
  salesOrderLineId?: string | null;
  projectReference?: string | null;
  reason?: string | null;
  /**
   * Receipts: the part of the unit cost that is freight, duty and clearing
   * (credited to the landed-cost accrual instead of GRNI).
   */
  landedUnitCost?: Decimal.Value | null;
  /** Issues: post to this expense instead of cost of sales (maintenance and warranty spares). */
  expenseKey?: MappingKey | null;
}

/** Location kinds whose stock can be reserved, issued and transferred freely. */
export const AVAILABLE_KINDS = ['receiving', 'storage', 'shipping'] as const;

const OUTBOUND_SERIAL_STATUS: Partial<
  Record<MoveType, 'issued' | 'returned_to_supplier' | 'scrapped'>
> = { issue: 'issued', supplier_return: 'returned_to_supplier', adjustment: 'scrapped' };

/**
 * The stock ledger. Every quantity change goes through `post`, inside the
 * transaction of the business document that causes it. It appends
 * `stock_moves` rows (the table rejects updates and deletes), keeps the
 * cached `stock_balances` per location and lot, follows serial numbers, and
 * maintains a weighted-average cost per product (`stock_valuation`).
 *
 * Rules: stock never goes negative at a location; lot-tracked products need
 * a lot and serial-tracked products move one serial at a time; a serial is
 * either in exactly one location or outside the company.
 */
@Injectable()
export class LedgerService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly posting: PostingService,
  ) {}

  /**
   * Post moves to the stock ledger and their value to the general ledger
   * (one journal per source document and transaction).
   */
  async post(trx: Kysely<DB>, ctx: RequestContext, moves: MoveInput[]) {
    const companyId = ctx.companyId!;
    const products = new Map<
      string,
      { sku: string; uom: string; tracking: string; kind: string }
    >();
    const locations = new Map<string, { code: string; warehouse_code: string }>();
    const posted: { id: string; unit_cost: string; value: string }[] = [];
    const valued: StockPostingMove[] = [];

    // Lock valuation rows in a stable order to avoid deadlocks between
    // concurrent documents touching the same products.
    const productIds = [...new Set(moves.map((m) => m.productId))].sort();
    for (const pid of productIds) {
      const p = await trx
        .selectFrom('products')
        .select(['sku', 'uom', 'tracking', 'kind'])
        .where('id', '=', pid)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!p) throw new UnprocessableEntityException('Unknown product on a stock movement');
      if (p.kind === 'service')
        throw new UnprocessableEntityException(`${p.sku} is a service and has no stock`);
      products.set(pid, p);
      await trx
        .insertInto('stock_valuation')
        .values({ company_id: companyId, product_id: pid })
        .onConflict((oc) => oc.columns(['company_id', 'product_id']).doNothing())
        .execute();
      await sql`SELECT 1 FROM stock_valuation WHERE company_id = ${companyId} AND product_id = ${pid} FOR UPDATE`.execute(
        trx,
      );
    }

    const loc = async (id: string) => {
      if (!locations.has(id)) {
        const l = await trx
          .selectFrom('locations as l')
          .innerJoin('warehouses as w', 'w.id', 'l.warehouse_id')
          .select(['l.code', 'w.code as warehouse_code', 'l.is_active'])
          .where('l.id', '=', id)
          .where('l.company_id', '=', companyId)
          .executeTakeFirst();
        if (!l) throw new UnprocessableEntityException('Unknown location on a stock movement');
        locations.set(id, l);
      }
      return locations.get(id)!;
    };

    for (const m of moves) {
      const p = products.get(m.productId)!;
      const qty = new Decimal(m.quantity);
      if (qty.lte(0)) throw new UnprocessableEntityException('Quantities must be above zero');
      const from = m.fromLocationId ?? null;
      const to = m.toLocationId ?? null;
      if (!from && !to) throw new UnprocessableEntityException('A move needs a location');
      if (from && to && from === to)
        throw new UnprocessableEntityException('From and to locations are the same');
      if (p.tracking !== 'none' && !m.lotId && p.tracking === 'lot')
        throw new UnprocessableEntityException(`${p.sku} is lot-tracked: give a lot number`);
      if (p.tracking === 'serial') {
        if (!m.serialId)
          throw new UnprocessableEntityException(`${p.sku} is serial-tracked: give serial numbers`);
        if (!qty.eq(1))
          throw new UnprocessableEntityException('Serial-tracked items move one at a time');
      }
      if (p.tracking !== 'serial' && m.serialId)
        throw new UnprocessableEntityException(`${p.sku} is not serial-tracked`);

      // Serial numbers
      if (m.serialId) {
        const serial = await trx
          .selectFrom('serials')
          .select(['id', 'serial_no', 'location_id', 'product_id', 'lot_id'])
          .where('id', '=', m.serialId)
          .forUpdate()
          .executeTakeFirst();
        if (!serial || serial.product_id !== m.productId)
          throw new UnprocessableEntityException('Serial number does not belong to this product');
        if ((serial.lot_id ?? null) !== (m.lotId ?? null) && serial.lot_id)
          throw new UnprocessableEntityException(`Serial ${serial.serial_no} is in another lot`);
        if (from && serial.location_id !== from)
          throw new UnprocessableEntityException(
            `Serial ${serial.serial_no} is not in ${(await loc(from)).code}`,
          );
        if (!from && serial.location_id)
          throw new UnprocessableEntityException(`Serial ${serial.serial_no} is already in stock`);
        await trx
          .updateTable('serials')
          .set({
            location_id: to,
            status: to ? 'in_stock' : (OUTBOUND_SERIAL_STATUS[m.moveType] ?? 'issued'),
            ...(m.moveType === 'issue' && { sales_order_id: m.salesOrderId ?? null }),
            updated_at: new Date(),
          })
          .where('id', '=', serial.id)
          .execute();
      }

      // Balances
      if (from) {
        const l = await loc(from);
        const updated = await trx
          .updateTable('stock_balances')
          .set({ quantity: sql`quantity - ${qty.toString()}`, updated_at: new Date() })
          .where('product_id', '=', m.productId)
          .where('location_id', '=', from)
          .where(sql<boolean>`lot_id IS NOT DISTINCT FROM ${m.lotId ?? null}::uuid`)
          .where('quantity', '>=', qty.toString())
          .returning('id')
          .executeTakeFirst();
        if (!updated) {
          const have = await trx
            .selectFrom('stock_balances')
            .select('quantity')
            .where('product_id', '=', m.productId)
            .where('location_id', '=', from)
            .where(sql<boolean>`lot_id IS NOT DISTINCT FROM ${m.lotId ?? null}::uuid`)
            .executeTakeFirst();
          throw new UnprocessableEntityException(
            `Not enough ${p.sku} in ${l.warehouse_code}/${l.code}${m.lotId ? ' for that lot' : ''}: ` +
              `${new Decimal(have?.quantity ?? 0).toString()} on hand, ${qty.toString()} needed`,
          );
        }
      }
      if (to) {
        await loc(to);
        await trx
          .insertInto('stock_balances')
          .values({
            company_id: companyId,
            product_id: m.productId,
            location_id: to,
            lot_id: m.lotId ?? null,
            quantity: qty.toString(),
          })
          .onConflict((oc) =>
            oc.columns(['product_id', 'location_id', 'lot_id']).doUpdateSet({
              quantity: sql`stock_balances.quantity + excluded.quantity`,
              updated_at: new Date(),
            }),
          )
          .execute();
      }

      // Valuation (weighted average, company-wide)
      const val = await trx
        .selectFrom('stock_valuation')
        .select(['quantity', 'value', 'average_cost'])
        .where('company_id', '=', companyId)
        .where('product_id', '=', m.productId)
        .executeTakeFirstOrThrow();
      let vQty = new Decimal(val.quantity);
      let vValue = new Decimal(val.value);
      let unitCost: Decimal;
      if (!from) {
        if (m.unitCost === undefined || m.unitCost === null)
          throw new UnprocessableEntityException(`A unit cost is needed to bring ${p.sku} in`);
        unitCost = new Decimal(m.unitCost);
        vQty = vQty.plus(qty);
        vValue = vValue.plus(qty.times(unitCost).toDecimalPlaces(2));
      } else if (!to) {
        unitCost =
          m.unitCost !== undefined && m.unitCost !== null
            ? new Decimal(m.unitCost)
            : new Decimal(val.average_cost);
        vQty = vQty.minus(qty);
        vValue = vQty.lte(0)
          ? new Decimal(0)
          : Decimal.max(0, vValue.minus(qty.times(unitCost).toDecimalPlaces(2)));
        if (vQty.lt(0)) vQty = new Decimal(0);
      } else {
        unitCost = new Decimal(val.average_cost);
      }
      const average = vQty.gt(0)
        ? vValue.div(vQty)
        : !from
          ? unitCost
          : new Decimal(val.average_cost);
      await trx
        .updateTable('stock_valuation')
        .set({
          quantity: vQty.toString(),
          value: vValue.toFixed(2),
          average_cost: average.toDecimalPlaces(6).toString(),
          updated_at: new Date(),
        })
        .where('company_id', '=', companyId)
        .where('product_id', '=', m.productId)
        .execute();

      const row = await trx
        .insertInto('stock_moves')
        .values({
          company_id: companyId,
          move_type: m.moveType,
          product_id: m.productId,
          lot_id: m.lotId ?? null,
          serial_id: m.serialId ?? null,
          from_location_id: from,
          to_location_id: to,
          quantity: qty.toString(),
          uom: p.uom,
          unit_cost: unitCost.toDecimalPlaces(6).toString(),
          value: qty.times(unitCost).toFixed(2),
          source_type: m.sourceType,
          source_id: m.sourceId,
          source_line_id: m.sourceLineId ?? null,
          source_number: m.sourceNumber ?? null,
          sales_order_id: m.salesOrderId ?? null,
          sales_order_line_id: m.salesOrderLineId ?? null,
          project_reference: m.projectReference ?? null,
          reason: m.reason ?? null,
          created_by: ctx.user?.id ?? null,
        })
        .returning(['id', 'unit_cost', 'value'])
        .executeTakeFirstOrThrow();
      posted.push(row);
      valued.push({
        moveType: m.moveType,
        sku: p.sku,
        quantity: qty.toString(),
        value: row.value,
        fromLocationId: from,
        toLocationId: to,
        landedUnitCost: m.landedUnitCost ?? null,
        sourceType: m.sourceType,
        sourceId: m.sourceId,
        sourceNumber: m.sourceNumber ?? null,
        projectReference: m.projectReference ?? null,
        salesOrderId: m.salesOrderId ?? null,
        reason: m.reason ?? null,
        expenseKey: m.expenseKey ?? null,
      });
    }
    await this.posting.postStock(trx, ctx, valued);
    return posted;
  }

  /** Current weighted-average unit cost (AED) of a product. */
  async averageCost(executor: Kysely<DB>, companyId: string, productId: string) {
    const v = await executor
      .selectFrom('stock_valuation')
      .select('average_cost')
      .where('company_id', '=', companyId)
      .where('product_id', '=', productId)
      .executeTakeFirst();
    return new Decimal(v?.average_cost ?? 0);
  }

  /**
   * Free stock of a product in a warehouse: on hand in receiving, storage
   * and shipping locations (not quarantine or rejected) less active
   * reservations. `exceptReservationsOf` leaves out one sales order line's
   * own reservations, so it can consume them.
   */
  async available(
    executor: Kysely<DB>,
    companyId: string,
    productId: string,
    warehouseId: string,
    exceptReservationsOfLine?: string | null,
  ) {
    const onHand = await executor
      .selectFrom('stock_balances as b')
      .innerJoin('locations as l', 'l.id', 'b.location_id')
      .select(sql<string>`coalesce(sum(b.quantity), 0)`.as('qty'))
      .where('b.company_id', '=', companyId)
      .where('b.product_id', '=', productId)
      .where('l.warehouse_id', '=', warehouseId)
      .where('l.kind', 'in', [...AVAILABLE_KINDS])
      .executeTakeFirstOrThrow();
    let reserved = executor
      .selectFrom('stock_reservations')
      .select(sql<string>`coalesce(sum(quantity - issued_qty), 0)`.as('qty'))
      .where('company_id', '=', companyId)
      .where('product_id', '=', productId)
      .where('warehouse_id', '=', warehouseId)
      .where('status', '=', 'active');
    if (exceptReservationsOfLine)
      reserved = reserved.where((eb) =>
        eb.or([
          eb('sales_order_line_id', 'is', null),
          eb('sales_order_line_id', '!=', exceptReservationsOfLine),
        ]),
      );
    const r = await reserved.executeTakeFirstOrThrow();
    return new Decimal(onHand.qty).minus(r.qty);
  }

  /** Find a lot by number, creating it on first receipt. */
  async lot(
    trx: Kysely<DB>,
    companyId: string,
    productId: string,
    lotNo: string,
    extra: {
      expiryDate?: string | null;
      supplierLot?: string | null;
      supplierId?: string | null;
    } = {},
  ) {
    const existing = await trx
      .selectFrom('lots')
      .select(['id', 'expiry_date'])
      .where('product_id', '=', productId)
      .where('lot_no', '=', lotNo)
      .executeTakeFirst();
    if (existing) return existing.id;
    const row = await trx
      .insertInto('lots')
      .values({
        company_id: companyId,
        product_id: productId,
        lot_no: lotNo,
        expiry_date: extra.expiryDate ?? null,
        supplier_lot: extra.supplierLot ?? null,
        supplier_id: extra.supplierId ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /**
   * Register serial numbers arriving into the company. A number that left
   * earlier (returned, issued and coming back) is reused.
   */
  async incomingSerials(
    trx: Kysely<DB>,
    companyId: string,
    productId: string,
    serialNos: string[],
    extra: { lotId?: string | null; supplierId?: string | null } = {},
  ) {
    const clean = serialNos.map((s) => s.trim()).filter(Boolean);
    if (new Set(clean).size !== clean.length)
      throw new UnprocessableEntityException('Serial numbers are repeated');
    const ids: string[] = [];
    for (const no of clean) {
      const existing = await trx
        .selectFrom('serials')
        .select(['id', 'location_id'])
        .where('product_id', '=', productId)
        .where('serial_no', '=', no)
        .forUpdate()
        .executeTakeFirst();
      if (existing) {
        if (existing.location_id)
          throw new UnprocessableEntityException(`Serial ${no} is already in stock`);
        ids.push(existing.id);
        continue;
      }
      const row = await trx
        .insertInto('serials')
        .values({
          company_id: companyId,
          product_id: productId,
          serial_no: no,
          lot_id: extra.lotId ?? null,
          supplier_id: extra.supplierId ?? null,
          location_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      ids.push(row.id);
    }
    return ids;
  }

  get database() {
    return this.db;
  }
}
