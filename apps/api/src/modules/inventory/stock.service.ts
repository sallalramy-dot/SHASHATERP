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
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { likePattern } from '../../common/columns';
import { AuditService } from '../audit/audit.service';
import { DocumentsService, type UploadedFile } from '../documents/documents.service';
import { renderDeliveryNotePdf } from '../sales/order-documents-pdf';
import { SequencesService, dealNoFor } from '../organization/sequences.service';
import { AVAILABLE_KINDS, LedgerService, MoveInput } from './ledger.service';
import { WarehousesService } from './warehouses.service';

export interface StockLineInput {
  productId: string;
  quantity: string;
  lotId?: string | null;
  serialIds?: string[];
}

const canValue = (ctx: RequestContext) => !!ctx.permissions?.has('inventory.valuation.read');

/**
 * Stock enquiries (balances, ledger, lots, serials, scanning) and the
 * movements that need no approval: transfers between locations,
 * reservations for sales orders and goods issues (delivery to a sales
 * order or site).
 */
@Injectable()
export class StockService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly ledger: LedgerService,
    private readonly warehouses: WarehousesService,
    private readonly documents: DocumentsService,
  ) {}

  // -------------------------------------------------------------------------
  // Enquiries
  // -------------------------------------------------------------------------

  /** On hand per product and location (and lot), non-zero only. */
  async balances(
    ctx: RequestContext,
    f: { warehouseId?: string; locationId?: string; productId?: string; search?: string },
  ) {
    let q = this.db
      .selectFrom('stock_balances as b')
      .innerJoin('products as p', 'p.id', 'b.product_id')
      .innerJoin('locations as l', 'l.id', 'b.location_id')
      .innerJoin('warehouses as w', 'w.id', 'l.warehouse_id')
      .leftJoin('lots as lot', 'lot.id', 'b.lot_id')
      .leftJoin('stock_valuation as v', (j) =>
        j.onRef('v.product_id', '=', 'b.product_id').onRef('v.company_id', '=', 'b.company_id'),
      )
      .select([
        'b.product_id',
        'b.location_id',
        'b.lot_id',
        'b.quantity',
        'p.sku',
        'p.name as product_name',
        'p.uom',
        'p.tracking',
        'l.code as location_code',
        'l.kind as location_kind',
        'w.id as warehouse_id',
        'w.code as warehouse_code',
        'lot.lot_no',
        'lot.expiry_date',
        'v.average_cost',
      ])
      .where('b.company_id', '=', ctx.companyId!)
      .where('b.quantity', '>', '0')
      .orderBy('p.sku')
      .orderBy('w.code')
      .orderBy('l.code')
      .limit(2000);
    if (f.warehouseId) q = q.where('w.id', '=', f.warehouseId);
    if (f.locationId) q = q.where('b.location_id', '=', f.locationId);
    if (f.productId) q = q.where('b.product_id', '=', f.productId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('p.sku', 'ilike', like),
          eb('p.name', 'ilike', like),
          eb('lot.lot_no', 'ilike', like),
        ]),
      );
    }
    const rows = await q.execute();
    const value = canValue(ctx);
    return rows.map(({ average_cost, ...r }) =>
      value
        ? {
            ...r,
            average_cost,
            value: new Decimal(r.quantity).times(average_cost ?? 0).toFixed(2),
          }
        : r,
    );
  }

  /**
   * Per product and warehouse: on hand, in quarantine/rejected, reserved,
   * available, on order (open POs) — the stock overview.
   */
  async summary(
    ctx: RequestContext,
    f: { warehouseId?: string; search?: string; productId?: string },
  ) {
    const companyId = ctx.companyId!;
    let q = this.db
      .selectFrom('stock_balances as b')
      .innerJoin('locations as l', 'l.id', 'b.location_id')
      .innerJoin('products as p', 'p.id', 'b.product_id')
      .select([
        'b.product_id',
        'l.warehouse_id',
        'p.sku',
        'p.name as product_name',
        'p.uom',
        sql<string>`sum(b.quantity) FILTER (WHERE l.kind IN ('receiving','storage','shipping'))`.as(
          'on_hand',
        ),
        sql<string>`sum(b.quantity) FILTER (WHERE l.kind = 'quarantine')`.as('quarantine'),
        sql<string>`sum(b.quantity) FILTER (WHERE l.kind = 'rejected')`.as('rejected'),
      ])
      .where('b.company_id', '=', companyId)
      .groupBy(['b.product_id', 'l.warehouse_id', 'p.sku', 'p.name', 'p.uom'])
      .having(sql`sum(b.quantity)`, '>', 0)
      .orderBy('p.sku');
    if (f.warehouseId) q = q.where('l.warehouse_id', '=', f.warehouseId);
    if (f.productId) q = q.where('b.product_id', '=', f.productId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) => eb.or([eb('p.sku', 'ilike', like), eb('p.name', 'ilike', like)]));
    }
    const rows = await q.execute();
    const reserved = await this.db
      .selectFrom('stock_reservations')
      .select(['product_id', 'warehouse_id', sql<string>`sum(quantity - issued_qty)`.as('q')])
      .where('company_id', '=', companyId)
      .where('status', '=', 'active')
      .groupBy(['product_id', 'warehouse_id'])
      .execute();
    const onOrder = await this.db
      .selectFrom('purchase_order_lines as pl')
      .innerJoin('purchase_orders as po', 'po.id', 'pl.purchase_order_id')
      .select([
        'pl.product_id',
        'po.warehouse_id',
        sql<string>`sum(greatest(pl.quantity - pl.received_qty, 0))`.as('q'),
      ])
      .where('po.company_id', '=', companyId)
      .where('po.status', 'in', ['approved', 'issued', 'partially_received'])
      .groupBy(['pl.product_id', 'po.warehouse_id'])
      .execute();
    const valuation = canValue(ctx)
      ? await this.db
          .selectFrom('stock_valuation')
          .select(['product_id', 'average_cost'])
          .where('company_id', '=', companyId)
          .execute()
      : [];
    const key = (p: string | null, w: string) => `${p}/${w}`;
    const res = new Map(reserved.map((r) => [key(r.product_id, r.warehouse_id), r.q]));
    const ord = new Map(onOrder.map((r) => [key(r.product_id, r.warehouse_id), r.q]));
    const avg = new Map(valuation.map((v) => [v.product_id, v.average_cost]));
    const warehouses = new Map((await this.warehouses.list(companyId)).map((w) => [w.id, w.code]));
    return rows.map((r) => {
      const onHand = new Decimal(r.on_hand ?? 0);
      const reservedQty = new Decimal(res.get(key(r.product_id, r.warehouse_id)) ?? 0);
      const quarantine = new Decimal(r.quarantine ?? 0);
      const rejected = new Decimal(r.rejected ?? 0);
      const a = avg.get(r.product_id);
      return {
        product_id: r.product_id,
        warehouse_id: r.warehouse_id,
        warehouse_code: warehouses.get(r.warehouse_id),
        sku: r.sku,
        product_name: r.product_name,
        uom: r.uom,
        on_hand: onHand.toString(),
        quarantine: quarantine.toString(),
        rejected: rejected.toString(),
        reserved: reservedQty.toString(),
        available: onHand.minus(reservedQty).toString(),
        on_order: new Decimal(ord.get(key(r.product_id, r.warehouse_id)) ?? 0).toString(),
        ...(a !== undefined && {
          average_cost: a,
          value: onHand.plus(quarantine).plus(rejected).times(a).toFixed(2),
        }),
      };
    });
  }

  /** The stock ledger, newest first. */
  async moves(
    ctx: RequestContext,
    f: {
      productId?: string;
      locationId?: string;
      warehouseId?: string;
      sourceType?: string;
      sourceId?: string;
      serialId?: string;
      lotId?: string;
      limit?: number;
    },
  ) {
    let q = this.db
      .selectFrom('stock_moves as m')
      .innerJoin('products as p', 'p.id', 'm.product_id')
      .leftJoin('locations as fl', 'fl.id', 'm.from_location_id')
      .leftJoin('locations as tl', 'tl.id', 'm.to_location_id')
      .leftJoin('warehouses as fw', 'fw.id', 'fl.warehouse_id')
      .leftJoin('warehouses as tw', 'tw.id', 'tl.warehouse_id')
      .leftJoin('lots as lot', 'lot.id', 'm.lot_id')
      .leftJoin('serials as s', 's.id', 'm.serial_id')
      .leftJoin('users as u', 'u.id', 'm.created_by')
      .selectAll('m')
      .select([
        'p.sku',
        'p.name as product_name',
        sql<string | null>`fw.code || '/' || fl.code`.as('from_location'),
        sql<string | null>`tw.code || '/' || tl.code`.as('to_location'),
        'lot.lot_no',
        's.serial_no',
        'u.display_name as created_by_name',
      ])
      .where('m.company_id', '=', ctx.companyId!)
      .orderBy('m.moved_at', 'desc')
      .orderBy('m.id')
      .limit(Math.min(f.limit ?? 200, 1000));
    if (f.productId) q = q.where('m.product_id', '=', f.productId);
    if (f.serialId) q = q.where('m.serial_id', '=', f.serialId);
    if (f.lotId) q = q.where('m.lot_id', '=', f.lotId);
    if (f.sourceType) q = q.where('m.source_type', '=', f.sourceType);
    if (f.sourceId) q = q.where('m.source_id', '=', f.sourceId);
    if (f.locationId)
      q = q.where((eb) =>
        eb.or([
          eb('m.from_location_id', '=', f.locationId!),
          eb('m.to_location_id', '=', f.locationId!),
        ]),
      );
    if (f.warehouseId)
      q = q.where((eb) =>
        eb.or([
          eb('fl.warehouse_id', '=', f.warehouseId!),
          eb('tl.warehouse_id', '=', f.warehouseId!),
        ]),
      );
    const rows = await q.execute();
    if (canValue(ctx)) return rows;
    return rows.map(({ unit_cost: _u, value: _v, ...r }) => r);
  }

  async lots(ctx: RequestContext, productId?: string) {
    let q = this.db
      .selectFrom('lots as l')
      .innerJoin('products as p', 'p.id', 'l.product_id')
      .leftJoin('suppliers as s', 's.id', 'l.supplier_id')
      .selectAll('l')
      .select(['p.sku', 's.name as supplier_name'])
      .select((eb) =>
        eb
          .selectFrom('stock_balances as b')
          .select(sql<string>`coalesce(sum(b.quantity), 0)`.as('q'))
          .whereRef('b.lot_id', '=', 'l.id')
          .as('on_hand'),
      )
      .where('l.company_id', '=', ctx.companyId!)
      .orderBy('l.created_at', 'desc')
      .limit(1000);
    if (productId) q = q.where('l.product_id', '=', productId);
    return q.execute();
  }

  async serials(ctx: RequestContext, f: { productId?: string; status?: string; search?: string }) {
    let q = this.db
      .selectFrom('serials as s')
      .innerJoin('products as p', 'p.id', 's.product_id')
      .leftJoin('locations as l', 'l.id', 's.location_id')
      .leftJoin('warehouses as w', 'w.id', 'l.warehouse_id')
      .leftJoin('lots as lot', 'lot.id', 's.lot_id')
      .leftJoin('sales_orders as so', 'so.id', 's.sales_order_id')
      .selectAll('s')
      .select([
        'p.sku',
        'p.name as product_name',
        sql<string | null>`w.code || '/' || l.code`.as('location'),
        'lot.lot_no',
        'so.number as sales_order_number',
      ])
      .where('s.company_id', '=', ctx.companyId!)
      .orderBy('p.sku')
      .orderBy('s.serial_no')
      .limit(2000);
    if (f.productId) q = q.where('s.product_id', '=', f.productId);
    if (f.status) q = q.where('s.status', '=', f.status as never);
    if (f.search) q = q.where('s.serial_no', 'ilike', likePattern(f.search));
    return q.execute();
  }

  async serial(ctx: RequestContext, id: string) {
    const [s] = await this.db
      .selectFrom('serials as s')
      .innerJoin('products as p', 'p.id', 's.product_id')
      .leftJoin('locations as l', 'l.id', 's.location_id')
      .leftJoin('warehouses as w', 'w.id', 'l.warehouse_id')
      .leftJoin('suppliers as sup', 'sup.id', 's.supplier_id')
      .leftJoin('sales_orders as so', 'so.id', 's.sales_order_id')
      .selectAll('s')
      .select([
        'p.sku',
        'p.name as product_name',
        sql<string | null>`w.code || '/' || l.code`.as('location'),
        'sup.name as supplier_name',
        'so.number as sales_order_number',
      ])
      .where('s.id', '=', id)
      .where('s.company_id', '=', ctx.companyId!)
      .execute();
    if (!s) throw new NotFoundException('Serial not found');
    return { ...s, history: await this.moves(ctx, { serialId: id }) };
  }

  /**
   * Resolve a scanned barcode or QR code: a location (LOC-WH-CODE), a
   * product (barcode or SKU), a serial number or a lot number.
   */
  async scan(ctx: RequestContext, raw: string) {
    const companyId = ctx.companyId!;
    const code = raw.trim();
    if (!code) throw new UnprocessableEntityException('Nothing scanned');
    // Our own QR payloads carry a type prefix: SKU:..., SN:sku:serial, LOT:sku:lot.
    const [kind, ...rest] = code.split(':');
    const prefixed = rest.length ? rest.join(':') : null;

    const location = await this.db
      .selectFrom('locations as l')
      .innerJoin('warehouses as w', 'w.id', 'l.warehouse_id')
      .select(['l.id', 'l.code', 'l.kind', 'l.warehouse_id', 'w.code as warehouse_code'])
      .where('l.company_id', '=', companyId)
      .where('l.barcode', '=', code.toUpperCase())
      .executeTakeFirst();
    if (location)
      return {
        type: 'location' as const,
        location,
        stock: await this.balances(ctx, { locationId: location.id }),
      };

    const findProduct = (c: string) =>
      this.db
        .selectFrom('products')
        .select(['id', 'sku', 'name', 'uom', 'tracking'])
        .where('company_id', '=', companyId)
        .where((eb) => eb.or([eb('barcode', '=', c), eb('sku', '=', c)]))
        .executeTakeFirst();

    if (kind === 'SN' && prefixed) {
      const [sku, ...sn] = prefixed.split(':');
      const p = await findProduct(sku);
      if (p) {
        const s = await this.db
          .selectFrom('serials')
          .select('id')
          .where('product_id', '=', p.id)
          .where('serial_no', '=', sn.join(':'))
          .executeTakeFirst();
        if (s) return { type: 'serial' as const, serial: await this.serial(ctx, s.id) };
      }
    }
    if (kind === 'LOT' && prefixed) {
      const [sku, ...lotNo] = prefixed.split(':');
      const p = await findProduct(sku);
      if (p) {
        const lot = await this.db
          .selectFrom('lots')
          .selectAll()
          .where('product_id', '=', p.id)
          .where('lot_no', '=', lotNo.join(':'))
          .executeTakeFirst();
        if (lot)
          return {
            type: 'lot' as const,
            lot: { ...lot, sku: p.sku },
            stock: (await this.balances(ctx, { productId: p.id })).filter(
              (b) => b.lot_id === lot.id,
            ),
          };
      }
    }
    const product = await findProduct(kind === 'SKU' && prefixed ? prefixed : code);
    if (product)
      return {
        type: 'product' as const,
        product,
        stock: await this.summary(ctx, { productId: product.id }),
      };
    const serials = await this.db
      .selectFrom('serials')
      .select('id')
      .where('company_id', '=', companyId)
      .where('serial_no', '=', code)
      .limit(2)
      .execute();
    if (serials.length === 1)
      return { type: 'serial' as const, serial: await this.serial(ctx, serials[0].id) };
    const lots = await this.db
      .selectFrom('lots as l')
      .innerJoin('products as p', 'p.id', 'l.product_id')
      .selectAll('l')
      .select('p.sku')
      .where('l.company_id', '=', companyId)
      .where('l.lot_no', '=', code)
      .limit(2)
      .execute();
    if (lots.length === 1)
      return {
        type: 'lot' as const,
        lot: lots[0],
        stock: (await this.balances(ctx, { productId: lots[0].product_id })).filter(
          (b) => b.lot_id === lots[0].id,
        ),
      };
    throw new NotFoundException(`Nothing found for "${code}"`);
  }

  // -------------------------------------------------------------------------
  // Transfers
  // -------------------------------------------------------------------------

  /**
   * Move stock between locations (put-away from receiving, re-binning,
   * staging for dispatch, between warehouses). Quarantine and rejected
   * locations are handled by inspection and returns, not by transfers.
   */
  async transfer(
    ctx: RequestContext,
    input: {
      notes?: string | null;
      lines: (StockLineInput & { fromLocationId: string; toLocationId: string })[];
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      if (!input.lines.length) throw new UnprocessableEntityException('Add at least one line');
      const number = await this.sequences.next(trx, companyId, 'stock_transfer');
      const doc = await trx
        .insertInto('stock_transfers')
        .values({
          company_id: companyId,
          number,
          notes: input.notes ?? null,
          posted_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const moves: MoveInput[] = [];
      for (const l of input.lines) {
        const from = await this.warehouses.location(trx, companyId, l.fromLocationId);
        const to = await this.warehouses.location(trx, companyId, l.toLocationId);
        for (const loc of [from, to])
          if (['quarantine', 'rejected'].includes(loc.kind))
            throw new UnprocessableEntityException(
              `${loc.code} is a ${loc.kind} location; use inspection or returns instead`,
            );
        // Leaving a warehouse must not take stock reserved there.
        if (from.warehouse_id !== to.warehouse_id) {
          const free = await this.ledger.available(trx, companyId, l.productId, from.warehouse_id);
          if (free.lt(l.quantity))
            throw new UnprocessableEntityException(
              `Only ${free} unreserved in the source warehouse; release reservations first`,
            );
        }
        moves.push(
          ...this.expand(l, {
            moveType: 'transfer',
            productId: l.productId,
            lotId: l.lotId ?? null,
            fromLocationId: from.id,
            toLocationId: to.id,
            sourceType: 'stock_transfer',
            sourceId: doc.id,
            sourceNumber: number,
          }),
        );
      }
      await this.ledger.post(trx, ctx, moves);
      await this.audit.record(trx, ctx, {
        action: 'stock_transfer.posted',
        entityType: 'stock_transfer',
        entityId: doc.id,
        after: { number, lines: input.lines.length },
      });
      await emitEvent(trx, {
        companyId,
        type: 'stock.transferred',
        aggregateType: 'stock_transfer',
        aggregateId: doc.id,
        payload: {
          number,
          lines: input.lines.map((l) => ({
            product_id: l.productId,
            quantity: l.quantity,
            from_location_id: l.fromLocationId,
            to_location_id: l.toLocationId,
          })),
        },
      });
      return { id: doc.id, number };
    });
  }

  // -------------------------------------------------------------------------
  // Reservations
  // -------------------------------------------------------------------------

  async reservations(
    ctx: RequestContext,
    f: { salesOrderId?: string; productId?: string; status?: string },
  ) {
    let q = this.db
      .selectFrom('stock_reservations as r')
      .innerJoin('products as p', 'p.id', 'r.product_id')
      .innerJoin('warehouses as w', 'w.id', 'r.warehouse_id')
      .leftJoin('sales_orders as so', 'so.id', 'r.sales_order_id')
      .selectAll('r')
      .select([
        'p.sku',
        'p.name as product_name',
        'p.uom',
        'w.code as warehouse_code',
        'so.number as sales_order_number',
      ])
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.created_at', 'desc')
      .limit(1000);
    q = q.where('r.status', '=', (f.status ?? 'active') as never);
    if (f.salesOrderId) q = q.where('r.sales_order_id', '=', f.salesOrderId);
    if (f.productId) q = q.where('r.product_id', '=', f.productId);
    return q.execute();
  }

  async reserve(
    ctx: RequestContext,
    input: {
      productId: string;
      warehouseId: string;
      quantity: string;
      salesOrderLineId?: string | null;
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute((trx) => this.reserveIn(trx, ctx, companyId, input));
  }

  /**
   * Reserve free stock for every stocked line of a sales order that is not
   * yet delivered or reserved. Lines are partly reserved when stock is short;
   * the shortfall is what a requisition from the order will ask for.
   */
  async reserveForSalesOrder(ctx: RequestContext, salesOrderId: string, warehouseId: string) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      await this.warehouses.warehouse(trx, companyId, warehouseId);
      const so = await trx
        .selectFrom('sales_orders')
        .select(['id', 'status', 'number'])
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
        .select(['l.id', 'l.line_no', 'l.product_id', 'l.quantity', 'l.delivered_qty', 'p.sku'])
        .select((eb) =>
          eb
            .selectFrom('stock_reservations as r')
            .select(sql<string>`coalesce(sum(r.quantity - r.issued_qty), 0)`.as('q'))
            .whereRef('r.sales_order_line_id', '=', 'l.id')
            .where('r.status', '=', 'active')
            .as('reserved'),
        )
        .where('l.sales_order_id', '=', salesOrderId)
        .where('p.kind', '!=', 'service')
        .orderBy('l.line_no')
        .execute();
      const result = [];
      for (const l of lines) {
        const need = new Decimal(l.quantity).minus(l.delivered_qty).minus(l.reserved ?? 0);
        if (need.lte(0)) continue;
        const free = await this.ledger.available(trx, companyId, l.product_id!, warehouseId);
        const qty = Decimal.min(need, free);
        if (qty.gt(0))
          await this.reserveIn(trx, ctx, companyId, {
            productId: l.product_id!,
            warehouseId,
            quantity: qty.toString(),
            salesOrderLineId: l.id,
          });
        result.push({
          sales_order_line_id: l.id,
          line_no: l.line_no,
          sku: l.sku,
          needed: need.toString(),
          reserved: Decimal.max(qty, 0).toString(),
          short: Decimal.max(need.minus(Decimal.max(qty, 0)), 0).toString(),
        });
      }
      return result;
    });
  }

  async release(ctx: RequestContext, id: string, notes?: string | null) {
    return this.db.transaction().execute(async (trx) => {
      const r = await trx
        .selectFrom('stock_reservations')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!r) throw new NotFoundException('Reservation not found');
      if (r.status !== 'active') throw new ConflictException(`This reservation is ${r.status}`);
      const row = await trx
        .updateTable('stock_reservations')
        .set({ status: 'released', notes: notes ?? r.notes, updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'stock_reservation.released',
        entityType: 'stock_reservation',
        entityId: id,
        before: { status: 'active', open: new Decimal(r.quantity).minus(r.issued_qty).toString() },
        after: { status: 'released' },
      });
      return row;
    });
  }

  /** Reserve inside the caller's transaction (also used by production). */
  async reserveIn(
    trx: Kysely<DB>,
    ctx: RequestContext,
    companyId: string,
    input: {
      productId: string;
      warehouseId: string;
      quantity: string;
      salesOrderLineId?: string | null;
      notes?: string | null;
    },
  ) {
    await this.warehouses.warehouse(trx, companyId, input.warehouseId);
    // Serialize reservations of one product.
    await sql`SELECT pg_advisory_xact_lock(hashtext(${input.productId}))`.execute(trx);
    let salesOrderId: string | null = null;
    if (input.salesOrderLineId) {
      const sol = await trx
        .selectFrom('sales_order_lines as l')
        .innerJoin('sales_orders as so', 'so.id', 'l.sales_order_id')
        .select([
          'l.product_id',
          'so.id as sales_order_id',
          'so.status',
          'l.quantity',
          'l.delivered_qty',
        ])
        .where('l.id', '=', input.salesOrderLineId)
        .where('so.company_id', '=', companyId)
        .executeTakeFirst();
      if (!sol) throw new UnprocessableEntityException('Unknown sales order line');
      if (sol.product_id !== input.productId)
        throw new UnprocessableEntityException('The sales order line is for another product');
      if (['completed', 'cancelled'].includes(sol.status))
        throw new ConflictException(`The sales order is ${sol.status}`);
      salesOrderId = sol.sales_order_id;
    }
    const free = await this.ledger.available(trx, companyId, input.productId, input.warehouseId);
    if (free.lt(input.quantity))
      throw new UnprocessableEntityException(`Only ${free} available to reserve`);
    const row = await trx
      .insertInto('stock_reservations')
      .values({
        company_id: companyId,
        product_id: input.productId,
        warehouse_id: input.warehouseId,
        sales_order_id: salesOrderId,
        sales_order_line_id: input.salesOrderLineId ?? null,
        quantity: input.quantity,
        notes: input.notes ?? null,
        created_by: ctx.user!.id,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(trx, ctx, {
      action: 'stock_reservation.created',
      entityType: 'stock_reservation',
      entityId: row.id,
      after: {
        product_id: input.productId,
        quantity: input.quantity,
        sales_order_id: salesOrderId,
      },
    });
    return row;
  }

  // -------------------------------------------------------------------------
  // Goods issues
  // -------------------------------------------------------------------------

  /**
   * Issue stock out of the company: delivery to a sales order (updates the
   * order line's delivered quantity and consumes its reservation) or a site
   * issue against a project reference. Stock reserved for other orders
   * cannot be issued.
   */
  async issue(
    ctx: RequestContext,
    input: {
      salesOrderId?: string | null;
      projectReference?: string | null;
      issuedTo?: string | null;
      deliveryAddress?: string | null;
      notes?: string | null;
      lines: (StockLineInput & { locationId: string; salesOrderLineId?: string | null })[];
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      if (!input.lines.length) throw new UnprocessableEntityException('Add at least one line');
      let so:
        | { id: string; number: string; status: string; project_reference: string | null }
        | undefined;
      if (input.salesOrderId) {
        so = await trx
          .selectFrom('sales_orders')
          .select(['id', 'number', 'status', 'project_reference'])
          .where('id', '=', input.salesOrderId)
          .where('company_id', '=', companyId)
          .forUpdate()
          .executeTakeFirst();
        if (!so) throw new UnprocessableEntityException('Unknown sales order');
        if (['completed', 'cancelled'].includes(so.status))
          throw new ConflictException(`The sales order is ${so.status}`);
      }
      // Goods out against a sales order go on a delivery note: SHA-DN-YY-DEAL-NNN.
      const number = so
        ? await this.sequences.next(
            trx,
            companyId,
            'delivery_note',
            new Date(),
            await dealNoFor(trx, { salesOrderId: so.id }),
          )
        : await this.sequences.next(trx, companyId, 'goods_issue');
      const doc = await trx
        .insertInto('goods_issues')
        .values({
          company_id: companyId,
          number,
          sales_order_id: so?.id ?? null,
          project_reference: input.projectReference ?? so?.project_reference ?? null,
          issued_to: input.issuedTo ?? null,
          delivery_address: input.deliveryAddress ?? null,
          notes: input.notes ?? null,
          posted_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      for (const [i, l] of input.lines.entries()) {
        const loc = await this.warehouses.location(trx, companyId, l.locationId);
        if (!(AVAILABLE_KINDS as readonly string[]).includes(loc.kind))
          throw new UnprocessableEntityException(
            `Line ${i + 1}: cannot issue from a ${loc.kind} location`,
          );
        await sql`SELECT pg_advisory_xact_lock(hashtext(${l.productId}))`.execute(trx);
        if (l.salesOrderLineId) {
          if (!so) throw new UnprocessableEntityException('Give the sales order for its lines');
          const sol = await trx
            .selectFrom('sales_order_lines')
            .select(['id', 'product_id', 'quantity', 'delivered_qty', 'line_no'])
            .where('id', '=', l.salesOrderLineId)
            .where('sales_order_id', '=', so.id)
            .forUpdate()
            .executeTakeFirst();
          if (!sol)
            throw new UnprocessableEntityException(`Line ${i + 1}: not a line of ${so.number}`);
          if (sol.product_id !== l.productId)
            throw new UnprocessableEntityException(
              `Line ${i + 1}: the order line is for another product`,
            );
          const open = new Decimal(sol.quantity).minus(sol.delivered_qty);
          if (open.lt(l.quantity))
            throw new UnprocessableEntityException(
              `Order line ${sol.line_no}: only ${open} still to deliver`,
            );
        }
        const free = await this.ledger.available(
          trx,
          companyId,
          l.productId,
          loc.warehouse_id,
          l.salesOrderLineId,
        );
        if (free.lt(l.quantity))
          throw new UnprocessableEntityException(
            `Line ${i + 1}: only ${free} can be issued; the rest is reserved for other orders`,
          );
        // Post line by line so a later line sees what earlier lines took.
        await this.ledger.post(
          trx,
          ctx,
          this.expand(l, {
            moveType: 'issue',
            productId: l.productId,
            lotId: l.lotId ?? null,
            fromLocationId: loc.id,
            toLocationId: null,
            sourceType: 'goods_issue',
            sourceId: doc.id,
            sourceNumber: number,
            salesOrderId: so?.id ?? null,
            salesOrderLineId: l.salesOrderLineId ?? null,
            projectReference: input.projectReference ?? so?.project_reference ?? null,
          }),
        );
        if (l.salesOrderLineId) {
          await trx
            .updateTable('sales_order_lines')
            .set((eb) => ({ delivered_qty: eb('delivered_qty', '+', l.quantity) }))
            .where('id', '=', l.salesOrderLineId)
            .execute();
          await this.consumeReservations(
            trx,
            l.salesOrderLineId,
            loc.warehouse_id,
            new Decimal(l.quantity),
          );
        }
      }
      if (so?.status === 'confirmed')
        await trx
          .updateTable('sales_orders')
          .set({ status: 'in_progress', updated_at: new Date() })
          .where('id', '=', so.id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'goods_issue.posted',
        entityType: 'goods_issue',
        entityId: doc.id,
        after: { number, sales_order: so?.number ?? null, lines: input.lines.length },
      });
      await emitEvent(trx, {
        companyId,
        type: 'goods_issue.posted',
        aggregateType: 'goods_issue',
        aggregateId: doc.id,
        payload: {
          number,
          sales_order_id: so?.id ?? null,
          lines: input.lines.map((l) => ({
            product_id: l.productId,
            quantity: l.quantity,
            sales_order_line_id: l.salesOrderLineId ?? null,
          })),
        },
      });
      return { id: doc.id, number };
    });
  }

  async issueDoc(ctx: RequestContext, id: string) {
    const doc = await this.db
      .selectFrom('goods_issues as g')
      .leftJoin('sales_orders as so', 'so.id', 'g.sales_order_id')
      .selectAll('g')
      .select('so.number as sales_order_number')
      .where('g.id', '=', id)
      .where('g.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!doc) throw new NotFoundException('Goods issue not found');
    return { ...doc, moves: await this.moves(ctx, { sourceType: 'goods_issue', sourceId: id }) };
  }

  /**
   * Delivery Note of a goods issue: what left the warehouse, grouped per
   * order line (or product), with serials and lots. Customer wording comes
   * from the sales order line, so it matches the quotation and the OA.
   */
  async deliveryNotePdf(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const gi = await this.db
      .selectFrom('goods_issues as g')
      .leftJoin('sales_orders as so', 'so.id', 'g.sales_order_id')
      .leftJoin('contacts as ct', 'ct.id', 'so.contact_id')
      .selectAll('g')
      .select([
        'so.number as sales_order_number',
        'so.customer_id',
        'so.customer_po_number',
        'so.project_name',
        'ct.name as contact_name',
      ])
      .where('g.id', '=', id)
      .where('g.company_id', '=', companyId)
      .executeTakeFirst();
    if (!gi) throw new NotFoundException('Goods issue not found');
    const company = await this.db
      .selectFrom('companies')
      .select(['legal_name', 'vat_trn', 'address'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const customer = gi.customer_id
      ? await this.db
          .selectFrom('customers')
          .select(['code', 'name', 'vat_trn', 'billing_address'])
          .where('id', '=', gi.customer_id)
          .executeTakeFirstOrThrow()
      : null;
    const moves = await this.db
      .selectFrom('stock_moves as m')
      .innerJoin('products as p', 'p.id', 'm.product_id')
      .leftJoin('sales_order_lines as sol', 'sol.id', 'm.sales_order_line_id')
      .leftJoin('lots as lot', 'lot.id', 'm.lot_id')
      .leftJoin('serials as s', 's.id', 'm.serial_id')
      .select([
        'm.product_id',
        'm.sales_order_line_id',
        'm.quantity',
        'm.uom',
        'p.sku',
        'p.name as product_name',
        'sol.line_no',
        'sol.model as line_model',
        'sol.description as line_description',
        'lot.lot_no',
        's.serial_no',
      ])
      .where('m.company_id', '=', companyId)
      .where('m.source_type', '=', 'goods_issue')
      .where('m.source_id', '=', id)
      .orderBy('sol.line_no')
      .orderBy('p.sku')
      .orderBy('s.serial_no')
      .execute();
    const groups = new Map<
      string,
      { model: string | null; description: string; qty: Decimal; uom: string; tags: string[] }
    >();
    for (const m of moves) {
      const key = m.sales_order_line_id ?? `p:${m.product_id}`;
      const g = groups.get(key) ?? {
        model: m.line_model ?? m.sku,
        description: m.line_description ?? m.product_name,
        qty: new Decimal(0),
        uom: m.uom,
        tags: [],
      };
      g.qty = g.qty.plus(new Decimal(m.quantity).abs());
      const tag = m.serial_no ?? (m.lot_no && `Lot ${m.lot_no}`);
      if (tag && !g.tags.includes(tag)) g.tags.push(tag);
      groups.set(key, g);
    }
    const buffer = await renderDeliveryNotePdf({
      company,
      customer,
      contactName: gi.contact_name,
      note: {
        number: gi.number,
        date: gi.posted_at,
        sales_order_number: gi.sales_order_number,
        customer_po_number: gi.customer_po_number,
        project_name: gi.project_name,
        project_reference: gi.project_reference,
        delivery_address: gi.delivery_address,
        issued_to: gi.issued_to,
        notes: gi.notes,
        received_by_name: gi.received_by_name,
        received_on: gi.received_on,
      },
      lines: [...groups.values()].map((g) => ({
        model: g.model,
        description: g.description,
        quantity: g.qty.toString(),
        uom: g.uom,
        tracking: g.tags.length ? g.tags.join(', ') : null,
      })),
    });
    return { buffer, fileName: `${gi.number}-DN.pdf` };
  }

  /**
   * File the signed delivery note (proof of delivery) with the goods issue.
   * A new upload replaces the earlier one as a new version, so nothing is lost.
   */
  async recordProofOfDelivery(
    ctx: RequestContext,
    id: string,
    file: UploadedFile | undefined,
    input: { receivedByName: string; receivedOn: string },
  ) {
    const companyId = ctx.companyId!;
    const gi = await this.db
      .selectFrom('goods_issues as g')
      .leftJoin('documents as d', 'd.id', 'g.pod_document_id')
      .select(['g.id', 'g.number', 'g.posted_at', 'd.document_key'])
      .where('g.id', '=', id)
      .where('g.company_id', '=', companyId)
      .executeTakeFirst();
    if (!gi) throw new NotFoundException('Goods issue not found');
    if (input.receivedOn < new Date(gi.posted_at).toISOString().slice(0, 10))
      throw new UnprocessableEntityException(
        'The goods cannot be received before they were issued',
      );
    const doc = await this.documents.upload(ctx, file, {
      entityType: 'goods_issue',
      entityId: id,
      category: 'proof_of_delivery',
      ...(gi.document_key && { documentKey: gi.document_key }),
    });
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('goods_issues')
        .set({
          received_by_name: input.receivedByName,
          received_on: input.receivedOn,
          pod_document_id: doc.id,
          pod_recorded_by: ctx.user!.id,
          pod_recorded_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'goods_issue.delivered',
        entityType: 'goods_issue',
        entityId: id,
        after: {
          received_by_name: input.receivedByName,
          received_on: input.receivedOn,
          document_id: doc.id,
          note: `Signed delivery note filed (received by ${input.receivedByName})`,
        },
      });
    });
    return this.issueDoc(ctx, id);
  }

  listIssues(ctx: RequestContext, f: { salesOrderId?: string } = {}) {
    let q = this.db
      .selectFrom('goods_issues as g')
      .leftJoin('sales_orders as so', 'so.id', 'g.sales_order_id')
      .leftJoin('users as u', 'u.id', 'g.posted_by')
      .selectAll('g')
      .select(['so.number as sales_order_number', 'u.display_name as posted_by_name'])
      .where('g.company_id', '=', ctx.companyId!)
      .orderBy('g.posted_at', 'desc')
      .limit(500);
    if (f.salesOrderId) q = q.where('g.sales_order_id', '=', f.salesOrderId);
    return q.execute();
  }

  listTransfers(ctx: RequestContext) {
    return this.db
      .selectFrom('stock_transfers as t')
      .leftJoin('users as u', 'u.id', 't.posted_by')
      .selectAll('t')
      .select('u.display_name as posted_by_name')
      .where('t.company_id', '=', ctx.companyId!)
      .orderBy('t.posted_at', 'desc')
      .limit(500)
      .execute();
  }

  private async consumeReservations(
    trx: Kysely<DB>,
    lineId: string,
    warehouseId: string,
    qty: Decimal,
  ) {
    let left = qty;
    const rows = await trx
      .selectFrom('stock_reservations')
      .selectAll()
      .where('sales_order_line_id', '=', lineId)
      .where('warehouse_id', '=', warehouseId)
      .where('status', '=', 'active')
      .orderBy('created_at')
      .forUpdate()
      .execute();
    for (const r of rows) {
      if (left.lte(0)) break;
      const open = new Decimal(r.quantity).minus(r.issued_qty);
      const take = Decimal.min(open, left);
      const issued = take.plus(r.issued_qty);
      await trx
        .updateTable('stock_reservations')
        .set({
          issued_qty: issued.toString(),
          status: issued.gte(r.quantity) ? 'consumed' : 'active',
          updated_at: new Date(),
        })
        .where('id', '=', r.id)
        .execute();
      left = left.minus(take);
    }
  }

  /** One move per serial for serial items, else one move for the quantity. */
  private expand(l: StockLineInput, base: Omit<MoveInput, 'quantity'>): MoveInput[] {
    if (l.serialIds?.length) {
      if (l.serialIds.length !== Number(l.quantity))
        throw new UnprocessableEntityException('Give one serial number per unit');
      return l.serialIds.map((serialId) => ({ ...base, serialId, quantity: 1 }));
    }
    return [{ ...base, quantity: l.quantity }];
  }
}
