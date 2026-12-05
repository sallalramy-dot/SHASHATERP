import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { DATABASE, Database } from '../../database/database';
import { sql, type Kysely } from 'kysely';
import type { DB, InspectionStatus } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { likePattern } from '../../common/columns';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { QualityService } from '../quality/quality.service';
import { PostingService } from '../finance/posting.service';
import { PurchaseOrdersService } from '../procurement/purchase-orders.service';
import { LedgerService } from './ledger.service';
import { StockService } from './stock.service';
import { WarehousesService } from './warehouses.service';

export interface ReceiptInput {
  purchaseOrderId: string;
  receivedAt?: string | null;
  deliveryNote?: string | null;
  notes?: string | null;
  landedCosts?: { kind: string; amount: string }[];
  lines: {
    purchaseOrderLineId: string;
    quantity: string;
    locationId?: string | null;
    lotNo?: string | null;
    supplierLot?: string | null;
    expiryDate?: string | null;
    serialNos?: string[];
  }[];
}

/**
 * Goods receipts against issued purchase orders, incoming inspection and
 * returns of rejected goods.
 *
 * A receipt posts at once (it records a physical event): stock enters at
 * the PO price converted at the PO's rate, plus its share of landed costs
 * (freight, duty, clearance... allocated by value). Products marked
 * "requires inspection" go to the warehouse's quarantine location and are
 * not available until inspected; accepted quantities move to storage and
 * rejected ones to the rejected location, from where they can be returned
 * to the supplier (which reopens the PO quantity).
 *
 * ASSUMPTION: no over-receipt tolerance; at most the open PO quantity can
 * be received.
 */
@Injectable()
export class ReceiptsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly ledger: LedgerService,
    private readonly warehouses: WarehousesService,
    private readonly orders: PurchaseOrdersService,
    private readonly posting: PostingService,
    private readonly quality: QualityService,
    private readonly stock: StockService,
  ) {}

  /** Incoming inspection rules (G18): per item, per item category, customer goods. */
  async inspectionRules(executor: Kysely<DB>, companyId: string) {
    const row = await executor
      .selectFrom('inventory_settings')
      .select(['inspect_categories', 'inspect_project_goods'])
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    return {
      inspect_categories: row?.inspect_categories ?? [],
      inspect_project_goods: row?.inspect_project_goods ?? true,
    };
  }

  async updateInspectionRules(
    ctx: RequestContext,
    input: { inspectCategories?: string[]; inspectProjectGoods?: boolean },
  ) {
    const before = await this.inspectionRules(this.db, ctx.companyId!);
    const after = {
      inspect_categories: input.inspectCategories ?? before.inspect_categories,
      inspect_project_goods: input.inspectProjectGoods ?? before.inspect_project_goods,
    };
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('inventory_settings')
        .values({ company_id: ctx.companyId!, ...after, updated_by: ctx.user!.id })
        .onConflict((oc) =>
          oc.column('company_id').doUpdateSet({
            ...after,
            updated_by: ctx.user!.id,
            updated_at: new Date(),
          }),
        )
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'inventory_settings.updated',
        entityType: 'inventory_settings',
        entityId: ctx.companyId!,
        before,
        after,
      });
    });
    return after;
  }

  /**
   * Goods for a customer order that are now free in stock: reserve them to
   * the order line (up to what the line still needs), so they are not
   * issued to another job.
   */
  private async reserveForOrder(
    trx: Kysely<DB>,
    ctx: RequestContext,
    warehouseId: string,
    productId: string,
    salesOrderLineId: string | null,
    qty: Decimal,
  ) {
    if (!salesOrderLineId || qty.lte(0)) return;
    const line = await trx
      .selectFrom('sales_order_lines as l')
      .innerJoin('sales_orders as so', 'so.id', 'l.sales_order_id')
      .select(['l.product_id', 'l.quantity', 'l.delivered_qty', 'so.status'])
      .select((eb) =>
        eb
          .selectFrom('stock_reservations as r')
          .select(sql<string>`coalesce(sum(r.quantity - r.issued_qty), 0)`.as('q'))
          .whereRef('r.sales_order_line_id', '=', 'l.id')
          .where('r.status', '=', 'active')
          .as('reserved'),
      )
      .where('l.id', '=', salesOrderLineId)
      .executeTakeFirst();
    if (!line || line.product_id !== productId || ['completed', 'cancelled'].includes(line.status))
      return;
    const need = new Decimal(line.quantity).minus(line.delivered_qty).minus(line.reserved ?? 0);
    const free = await this.ledger.available(trx, ctx.companyId!, productId, warehouseId);
    const take = Decimal.min(need, qty, free);
    if (take.gt(0))
      await this.stock.reserveIn(trx, ctx, ctx.companyId!, {
        productId,
        warehouseId,
        quantity: take.toString(),
        salesOrderLineId,
        notes: 'Reserved on receipt',
      });
  }

  list(
    ctx: RequestContext,
    f: { search?: string; purchaseOrderId?: string; pendingInspection?: boolean },
  ) {
    let q = this.db
      .selectFrom('goods_receipts as g')
      .innerJoin('purchase_orders as po', 'po.id', 'g.purchase_order_id')
      .innerJoin('suppliers as s', 's.id', 'g.supplier_id')
      .innerJoin('warehouses as w', 'w.id', 'g.warehouse_id')
      .selectAll('g')
      .select([
        'po.number as purchase_order_number',
        's.name as supplier_name',
        'w.code as warehouse_code',
      ])
      .select((eb) =>
        eb
          .selectFrom('goods_receipt_lines as l')
          .select(eb.fn.countAll<number>().as('n'))
          .whereRef('l.goods_receipt_id', '=', 'g.id')
          .where('l.inspection_status', '=', 'pending')
          .as('pending_inspection'),
      )
      .where('g.company_id', '=', ctx.companyId!)
      .orderBy('g.received_at', 'desc')
      .limit(500);
    if (f.purchaseOrderId) q = q.where('g.purchase_order_id', '=', f.purchaseOrderId);
    if (f.pendingInspection)
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('goods_receipt_lines as l')
            .select('l.id')
            .whereRef('l.goods_receipt_id', '=', 'g.id')
            .where('l.inspection_status', '=', 'pending'),
        ),
      );
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('g.number', 'ilike', like),
          eb('po.number', 'ilike', like),
          eb('s.name', 'ilike', like),
          eb('g.delivery_note', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const g = await this.db
      .selectFrom('goods_receipts as g')
      .innerJoin('purchase_orders as po', 'po.id', 'g.purchase_order_id')
      .innerJoin('suppliers as s', 's.id', 'g.supplier_id')
      .innerJoin('warehouses as w', 'w.id', 'g.warehouse_id')
      .leftJoin('users as u', 'u.id', 'g.received_by')
      .selectAll('g')
      .select([
        'po.number as purchase_order_number',
        'po.revision as purchase_order_revision',
        'po.currency as purchase_order_currency',
        's.name as supplier_name',
        'w.code as warehouse_code',
        'u.display_name as received_by_name',
      ])
      .where('g.id', '=', id)
      .where('g.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!g) throw new NotFoundException('Goods receipt not found');
    const lines = await this.db
      .selectFrom('goods_receipt_lines as l')
      .innerJoin('products as p', 'p.id', 'l.product_id')
      .leftJoin('locations as loc', 'loc.id', 'l.location_id')
      .leftJoin('lots as lot', 'lot.id', 'l.lot_id')
      .leftJoin('users as i', 'i.id', 'l.inspected_by')
      .selectAll('l')
      .select([
        'p.sku',
        'p.name as product_name',
        'p.tracking',
        'loc.code as location_code',
        'lot.lot_no',
        'i.display_name as inspected_by_name',
      ])
      .where('l.goods_receipt_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const serialIds = lines.flatMap((l) => l.serial_ids);
    const serials = serialIds.length
      ? await this.db
          .selectFrom('serials as s')
          .leftJoin('locations as l', 'l.id', 's.location_id')
          .select(['s.id', 's.serial_no', 's.status', 'l.code as location_code'])
          .where('s.id', 'in', serialIds)
          .execute()
      : [];
    const canCost = ctx.permissions?.has('inventory.valuation.read');
    return {
      ...g,
      ...(canCost ? {} : { landed_costs: undefined, landed_cost_total: undefined }),
      lines: lines.map((l) => {
        const row = { ...l, serials: serials.filter((s) => l.serial_ids.includes(s.id)) };
        if (canCost) return row;
        const { unit_cost: _u, landed_cost: _l, ...rest } = row;
        return rest;
      }),
    };
  }

  async create(ctx: RequestContext, input: ReceiptInput) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const { po, lines: poLines } = await this.orders.lockForReceipt(
        trx,
        companyId,
        input.purchaseOrderId,
      );
      if (!input.lines.length) throw new UnprocessableEntityException('Receive at least one line');
      const fx = new Decimal(po.fx_rate);
      const receiving = await this.warehouses.locationOfKind(trx, po.warehouse_id, 'receiving');
      const quarantine = await this.warehouses.locationOfKind(trx, po.warehouse_id, 'quarantine');
      const rules = await this.inspectionRules(trx, companyId);
      const forCustomer = !!(po.sales_order_id || po.project_reference);

      const prepared: {
        input: ReceiptInput['lines'][number];
        pol: (typeof poLines)[number];
        product: {
          id: string;
          sku: string;
          kind: string;
          tracking: string;
          requires_inspection: boolean;
          uom: string;
          category: string | null;
        };
        qty: Decimal;
        location: { id: string } | null;
        base: Decimal;
      }[] = [];
      for (const [i, l] of input.lines.entries()) {
        const pol = poLines.find((x) => x.id === l.purchaseOrderLineId);
        if (!pol) throw new UnprocessableEntityException(`Line ${i + 1}: not a line of this PO`);
        if (!pol.product_id)
          throw new UnprocessableEntityException(
            `PO line ${pol.line_no} has no product to receive`,
          );
        const qty = new Decimal(l.quantity);
        const open = new Decimal(pol.quantity).minus(pol.received_qty);
        if (qty.gt(open))
          throw new UnprocessableEntityException(
            `PO line ${pol.line_no}: ${qty} received but only ${open} still open`,
          );
        if (prepared.some((p) => p.pol.id === pol.id))
          throw new UnprocessableEntityException(`PO line ${pol.line_no} is listed twice`);
        const product = await trx
          .selectFrom('products')
          .select(['id', 'sku', 'kind', 'tracking', 'requires_inspection', 'uom', 'category'])
          .where('id', '=', pol.product_id)
          .executeTakeFirstOrThrow()
          .then((p) => ({
            ...p,
            // G18: the item's own flag, its category, or goods for a customer order.
            requires_inspection:
              p.requires_inspection ||
              (!!p.category && rules.inspect_categories.includes(p.category)) ||
              (rules.inspect_project_goods && forCustomer),
          }));
        const stocked = product.kind !== 'service';
        let location = null as null | { id: string };
        if (stocked) {
          if (product.requires_inspection) location = quarantine;
          else if (l.locationId)
            location = await this.warehouses.location(
              trx,
              companyId,
              l.locationId,
              po.warehouse_id,
            );
          else location = receiving;
          if (product.requires_inspection && l.locationId && l.locationId !== quarantine.id)
            throw new UnprocessableEntityException(
              `${product.sku} needs inspection and is received into quarantine`,
            );
        }
        if (product.tracking === 'lot' && !l.lotNo?.trim())
          throw new UnprocessableEntityException(
            `${product.sku} is lot-tracked: give a lot number`,
          );
        if (product.tracking === 'serial') {
          if (!qty.isInteger())
            throw new UnprocessableEntityException(
              `${product.sku}: serial items come in whole units`,
            );
          if ((l.serialNos?.length ?? 0) !== qty.toNumber())
            throw new UnprocessableEntityException(
              `${product.sku}: give ${qty} serial number(s), one per unit`,
            );
        }
        prepared.push({
          input: l,
          pol,
          product,
          qty,
          location,
          base: qty.times(pol.unit_price).times(fx),
        });
      }

      // Landed costs, allocated over stocked lines by value; the last line
      // takes the rounding remainder so the allocation adds up exactly.
      const landedTotal = (input.landedCosts ?? []).reduce(
        (s, c) => s.plus(c.amount),
        new Decimal(0),
      );
      const stockedLines = prepared.filter((p) => p.location);
      const valueTotal = stockedLines.reduce((s, p) => s.plus(p.base), new Decimal(0));
      if (landedTotal.gt(0) && valueTotal.lte(0))
        throw new UnprocessableEntityException(
          'Landed costs need at least one stocked line with value',
        );
      let allocated = new Decimal(0);
      const shares = new Map<string, Decimal>();
      stockedLines.forEach((p, idx) => {
        const share =
          idx === stockedLines.length - 1
            ? landedTotal.minus(allocated)
            : landedTotal.times(p.base).div(valueTotal).toDecimalPlaces(2);
        allocated = allocated.plus(share);
        shares.set(p.pol.id, share);
      });

      const number = await this.sequences.next(trx, companyId, 'goods_receipt');
      const receipt = await trx
        .insertInto('goods_receipts')
        .values({
          company_id: companyId,
          number,
          purchase_order_id: po.id,
          supplier_id: po.supplier_id,
          warehouse_id: po.warehouse_id,
          ...(input.receivedAt && { received_at: input.receivedAt }),
          delivery_note: input.deliveryNote ?? null,
          landed_costs: JSON.stringify(input.landedCosts ?? []),
          landed_cost_total: landedTotal.toFixed(2),
          notes: input.notes ?? null,
          received_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      for (const [i, p] of prepared.entries()) {
        const landed = shares.get(p.pol.id) ?? new Decimal(0);
        const unitCost = p.base.plus(landed).div(p.qty).toDecimalPlaces(6);
        const lotId =
          p.product.tracking === 'lot'
            ? await this.ledger.lot(trx, companyId, p.product.id, p.input.lotNo!.trim(), {
                expiryDate: p.input.expiryDate,
                supplierLot: p.input.supplierLot,
                supplierId: po.supplier_id,
              })
            : null;
        const serialIds =
          p.product.tracking === 'serial'
            ? await this.ledger.incomingSerials(trx, companyId, p.product.id, p.input.serialNos!, {
                lotId,
                supplierId: po.supplier_id,
              })
            : [];
        const inspection: InspectionStatus = !p.location
          ? 'not_required'
          : p.product.requires_inspection
            ? 'pending'
            : 'not_required';
        const line = await trx
          .insertInto('goods_receipt_lines')
          .values({
            goods_receipt_id: receipt.id,
            line_no: (i + 1) * 10,
            purchase_order_line_id: p.pol.id,
            product_id: p.product.id,
            quantity: p.qty.toString(),
            uom: p.pol.uom,
            location_id: p.location?.id ?? null,
            lot_id: lotId,
            serial_ids: serialIds,
            unit_cost: unitCost.toString(),
            landed_cost: landed.toFixed(2),
            inspection_status: inspection,
            accepted_qty: inspection === 'pending' ? '0' : p.qty.toString(),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (p.location) {
          const common = {
            moveType: 'receipt' as const,
            productId: p.product.id,
            lotId,
            toLocationId: p.location.id,
            unitCost,
            sourceType: 'goods_receipt',
            sourceId: receipt.id,
            sourceLineId: line.id,
            sourceNumber: number,
            salesOrderId: po.sales_order_id,
            salesOrderLineId: p.pol.sales_order_line_id,
            projectReference: po.project_reference,
            landedUnitCost: landed.div(p.qty),
          };
          await this.ledger.post(
            trx,
            ctx,
            serialIds.length
              ? serialIds.map((serialId) => ({ ...common, serialId, quantity: 1 }))
              : [{ ...common, quantity: p.qty }],
          );
          if (inspection === 'not_required')
            await this.reserveForOrder(
              trx,
              ctx,
              po.warehouse_id,
              p.product.id,
              p.pol.sales_order_line_id,
              p.qty,
            );
        } else {
          // Services and non-stock items: the cost is incurred on receipt.
          const value = p.base.plus(landed).toDecimalPlaces(2);
          const projectId = await this.posting.projectFor(trx, companyId, {
            projectReference: po.project_reference,
            salesOrderId: po.sales_order_id,
          });
          await this.posting.post(trx, ctx, {
            sourceType: 'goods_receipt',
            sourceId: receipt.id,
            sourceNumber: number,
            description: `Services received: ${number}`,
            lines: [
              {
                account: { key: projectId ? 'project_services' : 'default_expense' },
                debit: value,
                description: p.pol.description,
                projectId,
                costCategory: projectId ? 'subcontract' : null,
              },
              { account: { key: 'grni' }, credit: value.minus(landed.toDecimalPlaces(2)) },
              { account: { key: 'landed_accrual' }, credit: landed.toDecimalPlaces(2) },
            ],
          });
        }
        await this.orders.applyReceipt(trx, po.id, p.pol.id, p.qty);
      }
      await this.audit.record(trx, ctx, {
        action: 'goods_receipt.posted',
        entityType: 'goods_receipt',
        entityId: receipt.id,
        after: {
          number,
          purchase_order: po.number,
          lines: prepared.map((p) => ({ line: p.pol.line_no, quantity: p.qty.toString() })),
          landed_cost_total: landedTotal.toFixed(2),
        },
      });
      await emitEvent(trx, {
        companyId,
        type: 'goods_receipt.posted',
        aggregateType: 'goods_receipt',
        aggregateId: receipt.id,
        payload: {
          number,
          purchase_order_id: po.id,
          supplier_id: po.supplier_id,
          warehouse_id: po.warehouse_id,
          landed_cost_total: landedTotal.toFixed(2),
          lines: prepared.map((p) => ({
            purchase_order_line_id: p.pol.id,
            product_id: p.product.id,
            quantity: p.qty.toString(),
            value_base: p.base.plus(shares.get(p.pol.id) ?? 0).toFixed(2),
            inspection: p.product.requires_inspection,
          })),
        },
      });
      return receipt.id;
    });
    return this.get(ctx, id);
  }

  /**
   * Record inspection of a quarantined line. Accepted units move to storage
   * (or the given location); rejected units move to the rejected location.
   * For serial items, name the rejected serials; the rest of the quantity
   * inspected is accepted.
   */
  async inspect(
    ctx: RequestContext,
    receiptId: string,
    lineId: string,
    input: {
      acceptedQty: string;
      rejectedQty: string;
      rejectedSerialNos?: string[];
      toLocationId?: string | null;
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const g = await trx
        .selectFrom('goods_receipts')
        .selectAll()
        .where('id', '=', receiptId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!g) throw new NotFoundException('Goods receipt not found');
      const line = await trx
        .selectFrom('goods_receipt_lines')
        .selectAll()
        .where('id', '=', lineId)
        .where('goods_receipt_id', '=', receiptId)
        .forUpdate()
        .executeTakeFirst();
      if (!line) throw new NotFoundException('Receipt line not found');
      if (line.inspection_status !== 'pending')
        throw new ConflictException('This line is not waiting for inspection');
      const accepted = new Decimal(input.acceptedQty);
      const rejected = new Decimal(input.rejectedQty);
      if (accepted.plus(rejected).lte(0))
        throw new UnprocessableEntityException('Enter the accepted or rejected quantity');
      const remaining = new Decimal(line.quantity)
        .minus(line.accepted_qty)
        .minus(line.rejected_qty);
      if (accepted.plus(rejected).gt(remaining))
        throw new UnprocessableEntityException(`Only ${remaining} left to inspect on this line`);
      const target = input.toLocationId
        ? await this.warehouses.location(trx, companyId, input.toLocationId, g.warehouse_id)
        : await this.warehouses.locationOfKind(trx, g.warehouse_id, 'storage');
      if (['quarantine', 'rejected'].includes(target.kind))
        throw new UnprocessableEntityException('Accepted goods go to a storage location');
      const rejectLoc = await this.warehouses.locationOfKind(trx, g.warehouse_id, 'rejected');
      const base = {
        moveType: 'inspection' as const,
        productId: line.product_id,
        lotId: line.lot_id,
        fromLocationId: line.location_id,
        sourceType: 'goods_receipt',
        sourceId: g.id,
        sourceLineId: line.id,
        sourceNumber: g.number,
      };
      const moves = [];
      if (line.serial_ids.length) {
        const pending = await trx
          .selectFrom('serials')
          .select(['id', 'serial_no'])
          .where('id', 'in', line.serial_ids)
          .where('location_id', '=', line.location_id)
          .orderBy('serial_no')
          .execute();
        const rejectNos = input.rejectedSerialNos ?? [];
        if (rejectNos.length !== rejected.toNumber())
          throw new UnprocessableEntityException('Name each rejected serial number');
        const rejectSet = pending.filter((s) => rejectNos.includes(s.serial_no));
        if (rejectSet.length !== rejectNos.length)
          throw new UnprocessableEntityException('A rejected serial is not waiting on this line');
        const acceptSet = pending
          .filter((s) => !rejectNos.includes(s.serial_no))
          .slice(0, accepted.toNumber());
        if (acceptSet.length !== accepted.toNumber())
          throw new UnprocessableEntityException('Not enough serials left to accept');
        for (const s of acceptSet)
          moves.push({
            ...base,
            serialId: s.id,
            quantity: 1,
            toLocationId: target.id,
            reason: 'Inspection passed',
          });
        for (const s of rejectSet)
          moves.push({
            ...base,
            serialId: s.id,
            quantity: 1,
            toLocationId: rejectLoc.id,
            reason: 'Inspection failed',
          });
      } else {
        if (accepted.gt(0))
          moves.push({
            ...base,
            quantity: accepted,
            toLocationId: target.id,
            reason: 'Inspection passed',
          });
        if (rejected.gt(0))
          moves.push({
            ...base,
            quantity: rejected,
            toLocationId: rejectLoc.id,
            reason: 'Inspection failed',
          });
      }
      await this.ledger.post(trx, ctx, moves);
      if (accepted.gt(0) && line.purchase_order_line_id) {
        const pol = await trx
          .selectFrom('purchase_order_lines')
          .select('sales_order_line_id')
          .where('id', '=', line.purchase_order_line_id)
          .executeTakeFirst();
        await this.reserveForOrder(
          trx,
          ctx,
          g.warehouse_id,
          line.product_id,
          pol?.sales_order_line_id ?? null,
          accepted,
        );
      }
      const totalAccepted = accepted.plus(line.accepted_qty);
      const totalRejected = rejected.plus(line.rejected_qty);
      const done = totalAccepted.plus(totalRejected).gte(line.quantity);
      const status: InspectionStatus = !done
        ? 'pending'
        : totalRejected.eq(0)
          ? 'passed'
          : totalAccepted.eq(0)
            ? 'failed'
            : 'partial';
      const notes = [line.inspection_notes, input.notes].filter(Boolean).join('\n') || null;
      await trx
        .updateTable('goods_receipt_lines')
        .set({
          accepted_qty: totalAccepted.toString(),
          rejected_qty: totalRejected.toString(),
          inspection_status: status,
          inspection_notes: notes,
          inspected_by: ctx.user!.id,
          inspected_at: new Date(),
        })
        .where('id', '=', line.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'goods_receipt.inspected',
        entityType: 'goods_receipt',
        entityId: g.id,
        after: {
          line: line.line_no,
          accepted: accepted.toString(),
          rejected: rejected.toString(),
          status,
          notes: input.notes ?? null,
        },
      });
      // ISO 9001 8.7: rejected goods are a nonconformance; open (or add to) its NCR.
      if (rejected.gt(0))
        await this.quality.incomingRejection(trx, ctx, {
          goodsReceiptId: g.id,
          grnNumber: g.number,
          productId: line.product_id,
          quantity: rejected.toString(),
          notes: input.notes ?? null,
          serialNos: input.rejectedSerialNos ?? [],
        });
    });
    return this.get(ctx, receiptId);
  }

  /**
   * Put away (G18): move what this receipt left in the receiving area to a
   * storage location (the warehouse's default storage unless given).
   */
  async putAway(ctx: RequestContext, receiptId: string, toLocationId?: string | null) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const g = await trx
        .selectFrom('goods_receipts')
        .selectAll()
        .where('id', '=', receiptId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!g) throw new NotFoundException('Goods receipt not found');
      const target = toLocationId
        ? await this.warehouses.location(trx, companyId, toLocationId, g.warehouse_id)
        : await this.warehouses.locationOfKind(trx, g.warehouse_id, 'storage');
      if (target.kind !== 'storage')
        throw new UnprocessableEntityException('Put away into a storage location');
      const lines = await trx
        .selectFrom('goods_receipt_lines as l')
        .innerJoin('locations as loc', 'loc.id', 'l.location_id')
        .select([
          'l.id',
          'l.product_id',
          'l.lot_id',
          'l.serial_ids',
          'l.location_id',
          'l.accepted_qty',
          'l.put_away_qty',
        ])
        .where('l.goods_receipt_id', '=', g.id)
        .where('loc.kind', '=', 'receiving')
        .execute();
      const base = {
        moveType: 'transfer' as const,
        toLocationId: target.id,
        sourceType: 'goods_receipt',
        sourceId: g.id,
        sourceNumber: g.number,
        reason: 'Put away',
      };
      const moves = [];
      const done = new Map<string, Decimal>();
      for (const l of lines) {
        if (l.serial_ids.length) {
          const here = await trx
            .selectFrom('serials')
            .select('id')
            .where('id', 'in', l.serial_ids)
            .where('location_id', '=', l.location_id)
            .execute();
          for (const sr of here)
            moves.push({
              ...base,
              productId: l.product_id,
              lotId: l.lot_id,
              serialId: sr.id,
              fromLocationId: l.location_id,
              sourceLineId: l.id,
              quantity: 1,
            });
          if (here.length) done.set(l.id, new Decimal(here.length));
          continue;
        }
        const bal = await trx
          .selectFrom('stock_balances')
          .select('quantity')
          .where('product_id', '=', l.product_id)
          .where('location_id', '=', l.location_id!)
          .where(sql<boolean>`lot_id IS NOT DISTINCT FROM ${l.lot_id}::uuid`)
          .executeTakeFirst();
        const qty = Decimal.min(
          new Decimal(bal?.quantity ?? 0),
          new Decimal(l.accepted_qty).minus(l.put_away_qty),
        );
        if (qty.gt(0)) done.set(l.id, qty);
        if (qty.gt(0))
          moves.push({
            ...base,
            productId: l.product_id,
            lotId: l.lot_id,
            fromLocationId: l.location_id,
            sourceLineId: l.id,
            quantity: qty,
          });
      }
      if (!moves.length) throw new ConflictException('Nothing of this receipt is left to put away');
      await this.ledger.post(trx, ctx, moves);
      for (const [lineId, q] of done)
        await trx
          .updateTable('goods_receipt_lines')
          .set({ put_away_qty: sql`put_away_qty + ${q.toString()}` })
          .where('id', '=', lineId)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'goods_receipt.put_away',
        entityType: 'goods_receipt',
        entityId: g.id,
        after: { to: target.code, moves: moves.length },
      });
    });
    return this.get(ctx, receiptId);
  }

  /**
   * Send rejected goods back to the supplier. The PO line's received
   * quantity goes down by the same amount, so a replacement can be received.
   */
  async returnToSupplier(
    ctx: RequestContext,
    receiptId: string,
    lineId: string,
    input: { quantity: string; serialNos?: string[]; reason?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const g = await trx
        .selectFrom('goods_receipts')
        .selectAll()
        .where('id', '=', receiptId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!g) throw new NotFoundException('Goods receipt not found');
      const line = await trx
        .selectFrom('goods_receipt_lines')
        .selectAll()
        .where('id', '=', lineId)
        .where('goods_receipt_id', '=', receiptId)
        .forUpdate()
        .executeTakeFirst();
      if (!line) throw new NotFoundException('Receipt line not found');
      const qty = new Decimal(input.quantity);
      const returnable = new Decimal(line.rejected_qty).minus(line.returned_qty);
      if (qty.lte(0) || qty.gt(returnable))
        throw new UnprocessableEntityException(
          `Up to ${returnable} rejected unit(s) can be returned`,
        );
      const rejectLoc = await this.warehouses.locationOfKind(trx, g.warehouse_id, 'rejected');
      const base = {
        moveType: 'supplier_return' as const,
        productId: line.product_id,
        lotId: line.lot_id,
        fromLocationId: rejectLoc.id,
        unitCost: line.unit_cost,
        sourceType: 'goods_receipt',
        sourceId: g.id,
        sourceLineId: line.id,
        sourceNumber: g.number,
        reason: input.reason ?? 'Returned to supplier',
      };
      if (line.serial_ids.length) {
        const nos = input.serialNos ?? [];
        if (nos.length !== qty.toNumber())
          throw new UnprocessableEntityException('Name each serial number being returned');
        const serials = await trx
          .selectFrom('serials')
          .select(['id', 'serial_no'])
          .where('id', 'in', line.serial_ids)
          .where('serial_no', 'in', nos)
          .where('location_id', '=', rejectLoc.id)
          .execute();
        if (serials.length !== nos.length)
          throw new UnprocessableEntityException('A serial is not in the rejected location');
        await this.ledger.post(
          trx,
          ctx,
          serials.map((s) => ({ ...base, serialId: s.id, quantity: 1 })),
        );
      } else {
        await this.ledger.post(trx, ctx, [{ ...base, quantity: qty }]);
      }
      await trx
        .updateTable('goods_receipt_lines')
        .set({ returned_qty: qty.plus(line.returned_qty).toString() })
        .where('id', '=', line.id)
        .execute();
      await trx
        .selectFrom('purchase_orders')
        .select('id')
        .where('id', '=', g.purchase_order_id)
        .forUpdate()
        .execute();
      await this.orders.applyReceipt(
        trx,
        g.purchase_order_id,
        line.purchase_order_line_id,
        qty.neg(),
      );
      await this.audit.record(trx, ctx, {
        action: 'goods_receipt.returned_to_supplier',
        entityType: 'goods_receipt',
        entityId: g.id,
        after: { line: line.line_no, quantity: qty.toString(), reason: input.reason ?? null },
      });
      await emitEvent(trx, {
        companyId,
        type: 'goods_receipt.returned',
        aggregateType: 'goods_receipt',
        aggregateId: g.id,
        payload: {
          purchase_order_id: g.purchase_order_id,
          purchase_order_line_id: line.purchase_order_line_id,
          product_id: line.product_id,
          quantity: qty.toString(),
          value_base: qty.times(line.unit_cost).toFixed(2),
        },
      });
    });
    return this.get(ctx, receiptId);
  }
}
