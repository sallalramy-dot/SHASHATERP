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
import type { AdjustmentStatus, DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { isUuid } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { LedgerService, MoveInput } from './ledger.service';
import { WarehousesService } from './warehouses.service';

export interface AdjustmentLineInput {
  productId: string;
  locationId: string;
  lotNo?: string | null;
  serialNo?: string | null;
  quantityChange: string;
  unitCost?: string | null;
  notes?: string | null;
}

type Adjustment = Awaited<ReturnType<AdjustmentsService['lock']>>;

/**
 * Stock adjustments (write-offs, damage, found stock, count differences)
 * and count sessions.
 *
 * An adjustment is a draft until it is approved under the
 * 'stock_adjustment' policy (DoA on the absolute AED value, starter rule:
 * manager, Operations Director from 5,000, CEO from 25,000). Posting checks
 * the approval still matches and writes the stock moves. Negative lines
 * leave at the moving average; positive lines come in at the given unit cost
 * or the moving average.
 *
 * A count session snapshots what the system expects in a warehouse (or one
 * location); counters record what they find; completing the count turns the
 * differences into an adjustment and submits it for approval.
 * ASSUMPTION: locations being counted are not moved meanwhile.
 */
@Injectable()
export class AdjustmentsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly ledger: LedgerService,
    private readonly warehouses: WarehousesService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('stock_adjustment', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const a = await trx
        .selectFrom('stock_adjustments')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!a || a.status !== 'pending_approval' || a.approval_round !== outcome.revision) return;
      const status: AdjustmentStatus =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('stock_adjustments')
        .set({ status, updated_at: new Date() })
        .where('id', '=', a.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `stock_adjustment.${outcome.status}`,
        entityType: 'stock_adjustment',
        entityId: a.id,
        before: { status: a.status },
        after: { status, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Adjustments
  // -------------------------------------------------------------------------

  list(ctx: RequestContext, f: { status?: string }) {
    let q = this.db
      .selectFrom('stock_adjustments as a')
      .innerJoin('warehouses as w', 'w.id', 'a.warehouse_id')
      .leftJoin('users as u', 'u.id', 'a.created_by')
      .selectAll('a')
      .select(['w.code as warehouse_code', 'u.display_name as created_by_name'])
      .where('a.company_id', '=', ctx.companyId!)
      .orderBy('a.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('a.status', '=', f.status as never);
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const a = await this.db
      .selectFrom('stock_adjustments as a')
      .innerJoin('warehouses as w', 'w.id', 'a.warehouse_id')
      .leftJoin('count_sessions as c', 'c.id', 'a.count_session_id')
      .selectAll('a')
      .select(['w.code as warehouse_code', 'c.number as count_number'])
      .where('a.id', '=', id)
      .where('a.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!a) throw new NotFoundException('Adjustment not found');
    const lines = await this.db
      .selectFrom('stock_adjustment_lines as l')
      .innerJoin('products as p', 'p.id', 'l.product_id')
      .innerJoin('locations as loc', 'loc.id', 'l.location_id')
      .leftJoin('lots as lot', 'lot.id', 'l.lot_id')
      .leftJoin('serials as s', 's.id', 'l.serial_id')
      .selectAll('l')
      .select([
        'p.sku',
        'p.name as product_name',
        'p.uom',
        'loc.code as location_code',
        'lot.lot_no',
        's.serial_no',
      ])
      .where('l.adjustment_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    return {
      ...a,
      lines,
      approval: await this.approvals.summary(ctx.companyId!, a.approval_request_id),
    };
  }

  async create(
    ctx: RequestContext,
    input: { warehouseId: string; reason: string; lines: AdjustmentLineInput[] },
    countSessionId: string | null = null,
    executor?: Kysely<DB>,
  ) {
    const companyId = ctx.companyId!;
    const run = async (trx: Kysely<DB>) => {
      await this.warehouses.warehouse(trx, companyId, input.warehouseId);
      const number = await this.sequences.next(trx, companyId, 'stock_adjustment');
      const row = await trx
        .insertInto('stock_adjustments')
        .values({
          company_id: companyId,
          number,
          warehouse_id: input.warehouseId,
          reason: input.reason,
          count_session_id: countSessionId,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.writeLines(trx, companyId, row.id, input.warehouseId, input.lines);
      await this.audit.record(trx, ctx, {
        action: 'stock_adjustment.created',
        entityType: 'stock_adjustment',
        entityId: row.id,
        after: { number, reason: input.reason, lines: input.lines.length },
      });
      return row.id;
    };
    const id = executor ? await run(executor) : await this.db.transaction().execute(run);
    return executor ? id : this.get(ctx, id);
  }

  async update(
    ctx: RequestContext,
    id: string,
    input: { reason?: string; lines?: AdjustmentLineInput[] },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected', 'approved'].includes(a.status))
        throw new ConflictException(`A ${a.status.replace('_', ' ')} adjustment cannot be edited`);
      await trx
        .updateTable('stock_adjustments')
        .set({
          ...(input.reason !== undefined && { reason: input.reason }),
          status: 'draft',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (input.lines) {
        await trx.deleteFrom('stock_adjustment_lines').where('adjustment_id', '=', id).execute();
        await this.writeLines(trx, companyId, id, a.warehouse_id, input.lines);
      }
      await this.audit.record(trx, ctx, {
        action: 'stock_adjustment.updated',
        entityType: 'stock_adjustment',
        entityId: id,
        before: { status: a.status },
        after: { reason: input.reason, lines: input.lines?.length, status: 'draft' },
      });
    });
    return this.get(ctx, id);
  }

  async submit(ctx: RequestContext, id: string, executor?: Kysely<DB>) {
    const companyId = ctx.companyId!;
    const run = async (trx: Kysely<DB>) => {
      const a = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected'].includes(a.status))
        throw new ConflictException(`This adjustment is ${a.status.replace('_', ' ')}`);
      const lines = await this.lines(trx, id);
      if (!lines.length) throw new UnprocessableEntityException('Add at least one line first');
      // Value at today's average cost; this is what the approvers see.
      let change = new Decimal(0);
      let absolute = new Decimal(0);
      for (const l of lines) {
        const avg = await this.ledger.averageCost(trx, companyId, l.product_id);
        const q = new Decimal(l.quantity_change);
        const unit = q.gt(0) && l.unit_cost ? new Decimal(l.unit_cost) : avg;
        const v = q.times(unit).toDecimalPlaces(2);
        change = change.plus(v);
        absolute = absolute.plus(v.abs());
      }
      const round = a.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'stock_adjustment',
          documentId: id,
          documentNumber: a.number,
          revision: round,
          title: `${a.number}: ${a.reason}`,
          amount: absolute.toFixed(2),
          currency: 'AED',
          materialFields: this.materialFields(a, lines),
        },
        trx,
      );
      await trx
        .updateTable('stock_adjustments')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          value_change: change.toFixed(2),
          approval_amount: absolute.toFixed(2),
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'stock_adjustment.submitted',
        entityType: 'stock_adjustment',
        entityId: id,
        after: { round, request_id: request.id, amount: absolute.toFixed(2) },
      });
    };
    if (executor) return run(executor);
    await this.db.transaction().execute(run);
    return this.get(ctx, id);
  }

  async withdraw(ctx: RequestContext, id: string) {
    const a = await this.lock(this.db, ctx.companyId!, id);
    if (a.status !== 'pending_approval')
      throw new ConflictException('Only an adjustment waiting for approval can be withdrawn');
    if (a.approval_request_id)
      await this.approvals.cancel(ctx, a.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  async post(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, companyId, id);
      if (a.status !== 'approved')
        throw new ConflictException('Only an approved adjustment can be posted');
      const lines = await this.lines(trx, id);
      const check = await this.approvals.check(
        companyId,
        'stock_adjustment',
        id,
        this.materialFields(a, lines),
        trx,
      );
      if (!check.approved)
        throw new ConflictException(`The approval no longer matches (${check.reason})`);
      const moves: MoveInput[] = [];
      for (const l of lines) {
        const q = new Decimal(l.quantity_change);
        let serialId = l.serial_id;
        if (q.gt(0) && !serialId && l.serial_no_pending) {
          [serialId] = await this.ledger.incomingSerials(trx, companyId, l.product_id, [
            l.serial_no_pending,
          ]);
        }
        let unitCost: Decimal | null = null;
        if (q.gt(0)) {
          unitCost = l.unit_cost
            ? new Decimal(l.unit_cost)
            : await this.ledger.averageCost(trx, companyId, l.product_id);
          if (unitCost.lte(0))
            throw new UnprocessableEntityException(
              `Line ${l.line_no}: the product has no cost history; enter a unit cost`,
            );
        }
        moves.push({
          moveType: 'adjustment',
          productId: l.product_id,
          lotId: l.lot_id,
          serialId,
          fromLocationId: q.lt(0) ? l.location_id : null,
          toLocationId: q.gt(0) ? l.location_id : null,
          quantity: q.abs(),
          unitCost,
          sourceType: 'stock_adjustment',
          sourceId: a.id,
          sourceLineId: l.id,
          sourceNumber: a.number,
          reason: l.notes ?? a.reason,
        });
      }
      const posted = await this.ledger.post(trx, ctx, moves);
      const value = moves.reduce(
        (s, m, i) => s.plus(m.toLocationId ? posted[i].value : new Decimal(posted[i].value).neg()),
        new Decimal(0),
      );
      await trx
        .updateTable('stock_adjustments')
        .set({
          status: 'posted',
          posted_at: new Date(),
          posted_by: ctx.user!.id,
          value_change: value.toFixed(2),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'stock_adjustment.posted',
        entityType: 'stock_adjustment',
        entityId: id,
        after: { value_change: value.toFixed(2), approval_request_id: check.requestId },
      });
      await emitEvent(trx, {
        companyId,
        type: 'stock_adjustment.posted',
        aggregateType: 'stock_adjustment',
        aggregateId: id,
        payload: {
          number: a.number,
          warehouse_id: a.warehouse_id,
          value_change: value.toFixed(2),
          reason: a.reason,
        },
      });
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lock(trx, ctx.companyId!, id);
      if (['posted', 'cancelled'].includes(a.status))
        throw new ConflictException(`This adjustment is ${a.status}`);
      if (a.status === 'pending_approval')
        throw new ConflictException('Withdraw it from approval first');
      await trx
        .updateTable('stock_adjustments')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'stock_adjustment.cancelled',
        entityType: 'stock_adjustment',
        entityId: id,
        before: { status: a.status },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Count sessions
  // -------------------------------------------------------------------------

  listCounts(ctx: RequestContext) {
    return this.db
      .selectFrom('count_sessions as c')
      .innerJoin('warehouses as w', 'w.id', 'c.warehouse_id')
      .leftJoin('locations as l', 'l.id', 'c.location_id')
      .leftJoin('stock_adjustments as a', 'a.id', 'c.adjustment_id')
      .selectAll('c')
      .select([
        'w.code as warehouse_code',
        'l.code as location_code',
        'a.number as adjustment_number',
      ])
      .where('c.company_id', '=', ctx.companyId!)
      .orderBy('c.created_at', 'desc')
      .limit(200)
      .execute();
  }

  async getCount(ctx: RequestContext, id: string) {
    const c = await this.db
      .selectFrom('count_sessions as c')
      .innerJoin('warehouses as w', 'w.id', 'c.warehouse_id')
      .leftJoin('locations as l', 'l.id', 'c.location_id')
      .leftJoin('stock_adjustments as a', 'a.id', 'c.adjustment_id')
      .selectAll('c')
      .select([
        'w.code as warehouse_code',
        'l.code as location_code',
        'a.number as adjustment_number',
        'a.status as adjustment_status',
      ])
      .where('c.id', '=', id)
      .where('c.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!c) throw new NotFoundException('Count not found');
    const lines = await this.db
      .selectFrom('count_lines as cl')
      .innerJoin('products as p', 'p.id', 'cl.product_id')
      .innerJoin('locations as l', 'l.id', 'cl.location_id')
      .leftJoin('lots as lot', 'lot.id', 'cl.lot_id')
      .selectAll('cl')
      .select(['p.sku', 'p.name as product_name', 'p.uom', 'l.code as location_code', 'lot.lot_no'])
      .where('cl.count_session_id', '=', id)
      .orderBy('l.code')
      .orderBy('p.sku')
      .execute();
    return { ...c, lines };
  }

  /** Start a count: snapshot the expected quantities in storage-type locations. */
  async startCount(
    ctx: RequestContext,
    input: { warehouseId: string; locationId?: string | null; notes?: string | null },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      await this.warehouses.warehouse(trx, companyId, input.warehouseId);
      if (input.locationId)
        await this.warehouses.location(trx, companyId, input.locationId, input.warehouseId);
      const number = await this.sequences.next(trx, companyId, 'count_session');
      const c = await trx
        .insertInto('count_sessions')
        .values({
          company_id: companyId,
          number,
          warehouse_id: input.warehouseId,
          location_id: input.locationId ?? null,
          notes: input.notes ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      let q = trx
        .selectFrom('stock_balances as b')
        .innerJoin('locations as l', 'l.id', 'b.location_id')
        .select(['b.product_id', 'b.location_id', 'b.lot_id', 'b.quantity'])
        .where('l.warehouse_id', '=', input.warehouseId)
        .where('l.kind', 'in', ['receiving', 'storage', 'shipping'])
        .where('b.quantity', '>', '0');
      if (input.locationId) q = q.where('b.location_id', '=', input.locationId);
      const balances = await q.execute();
      if (balances.length)
        await trx
          .insertInto('count_lines')
          .values(
            balances.map((b) => ({
              count_session_id: c.id,
              product_id: b.product_id,
              location_id: b.location_id,
              lot_id: b.lot_id,
              system_qty: b.quantity,
            })),
          )
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'count_session.started',
        entityType: 'count_session',
        entityId: c.id,
        after: { number, lines: balances.length },
      });
      return c.id;
    });
    return this.getCount(ctx, id);
  }

  /** Record counted quantities; products found where none were expected are added. */
  async recordCount(
    ctx: RequestContext,
    id: string,
    lines: { productId: string; locationId: string; lotNo?: string | null; countedQty: string }[],
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCount(trx, companyId, id);
      if (c.status !== 'open') throw new ConflictException(`This count is ${c.status}`);
      for (const l of lines) {
        const loc = await this.warehouses.location(trx, companyId, l.locationId, c.warehouse_id);
        if (c.location_id && loc.id !== c.location_id)
          throw new UnprocessableEntityException(`This count covers one location only`);
        let lotId: string | null = null;
        if (l.lotNo) {
          const lot = await trx
            .selectFrom('lots')
            .select('id')
            .where('product_id', '=', l.productId)
            .where('lot_no', '=', l.lotNo)
            .executeTakeFirst();
          lotId = lot?.id ?? (await this.ledger.lot(trx, companyId, l.productId, l.lotNo));
        }
        const product = await trx
          .selectFrom('products')
          .select(['id', 'tracking'])
          .where('id', '=', l.productId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!product) throw new UnprocessableEntityException('Unknown product');
        if (product.tracking === 'serial')
          throw new UnprocessableEntityException(
            'Serial items are counted by scanning serials; adjust them individually',
          );
        await trx
          .insertInto('count_lines')
          .values({
            count_session_id: id,
            product_id: l.productId,
            location_id: loc.id,
            lot_id: lotId,
            system_qty: '0',
            counted_qty: l.countedQty,
            counted_by: ctx.user!.id,
            counted_at: new Date(),
          })
          .onConflict((oc) =>
            oc.columns(['count_session_id', 'product_id', 'location_id', 'lot_id']).doUpdateSet({
              counted_qty: l.countedQty,
              counted_by: ctx.user!.id,
              counted_at: new Date(),
            }),
          )
          .execute();
      }
    });
    return this.getCount(ctx, id);
  }

  /**
   * Close the count. Lines never counted are left out (no change assumed);
   * differences become an adjustment submitted for approval.
   */
  async completeCount(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCount(trx, companyId, id);
      if (c.status !== 'open') throw new ConflictException(`This count is ${c.status}`);
      const lines = await trx
        .selectFrom('count_lines as cl')
        .leftJoin('lots as lot', 'lot.id', 'cl.lot_id')
        .select([
          'cl.product_id',
          'cl.location_id',
          'cl.system_qty',
          'cl.counted_qty',
          'lot.lot_no',
        ])
        .where('cl.count_session_id', '=', id)
        .where('cl.counted_qty', 'is not', null)
        .execute();
      const diffs = lines
        .map((l) => ({ ...l, diff: new Decimal(l.counted_qty!).minus(l.system_qty) }))
        .filter((l) => !l.diff.eq(0));
      let adjustmentId: string | null = null;
      if (diffs.length) {
        adjustmentId = (await this.create(
          ctx,
          {
            warehouseId: c.warehouse_id,
            reason: `Stock count ${c.number}`,
            lines: diffs.map((d) => ({
              productId: d.product_id,
              locationId: d.location_id,
              lotNo: d.lot_no,
              quantityChange: d.diff.toString(),
              notes: `Counted ${new Decimal(d.counted_qty!)} vs ${new Decimal(d.system_qty)} expected`,
            })),
          },
          id,
          trx,
        )) as string;
        await this.submit(ctx, adjustmentId, trx);
      }
      await trx
        .updateTable('count_sessions')
        .set({ status: 'completed', completed_at: new Date(), adjustment_id: adjustmentId })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'count_session.completed',
        entityType: 'count_session',
        entityId: id,
        after: { differences: diffs.length, adjustment_id: adjustmentId },
      });
    });
    return this.getCount(ctx, id);
  }

  async cancelCount(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCount(trx, ctx.companyId!, id);
      if (c.status !== 'open') throw new ConflictException(`This count is ${c.status}`);
      await trx
        .updateTable('count_sessions')
        .set({ status: 'cancelled' })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'count_session.cancelled',
        entityType: 'count_session',
        entityId: id,
      });
    });
    return this.getCount(ctx, id);
  }

  // -------------------------------------------------------------------------

  private async writeLines(
    trx: Kysely<DB>,
    companyId: string,
    adjustmentId: string,
    warehouseId: string,
    lines: AdjustmentLineInput[],
  ) {
    const rows = [];
    for (const [i, l] of lines.entries()) {
      const p = await trx
        .selectFrom('products')
        .select(['id', 'sku', 'tracking', 'kind'])
        .where('id', '=', l.productId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!p) throw new UnprocessableEntityException(`Line ${i + 1}: unknown product`);
      if (p.kind === 'service') throw new UnprocessableEntityException(`${p.sku} is a service`);
      const loc = await this.warehouses.location(trx, companyId, l.locationId, warehouseId);
      const q = new Decimal(l.quantityChange);
      if (q.eq(0))
        throw new UnprocessableEntityException(`Line ${i + 1}: the change cannot be zero`);
      let lotId: string | null = null;
      if (p.tracking === 'lot') {
        if (!l.lotNo)
          throw new UnprocessableEntityException(`${p.sku} is lot-tracked: give the lot`);
        lotId = await this.ledger.lot(trx, companyId, p.id, l.lotNo);
      }
      let serialId: string | null = null;
      let pendingSerial: string | null = null;
      if (p.tracking === 'serial') {
        if (!l.serialNo || !q.abs().eq(1))
          throw new UnprocessableEntityException(
            `${p.sku}: adjust one serial number per line (+1 or −1)`,
          );
        const s = await trx
          .selectFrom('serials')
          .select(['id', 'location_id'])
          .where('product_id', '=', p.id)
          .where('serial_no', '=', l.serialNo)
          .executeTakeFirst();
        if (q.lt(0)) {
          if (!s || s.location_id !== loc.id)
            throw new UnprocessableEntityException(`Serial ${l.serialNo} is not in ${loc.code}`);
          serialId = s.id;
        } else if (s) {
          if (s.location_id)
            throw new UnprocessableEntityException(`Serial ${l.serialNo} is already in stock`);
          serialId = s.id;
        } else pendingSerial = l.serialNo;
      }
      rows.push({
        adjustment_id: adjustmentId,
        line_no: (i + 1) * 10,
        product_id: p.id,
        location_id: loc.id,
        lot_id: lotId,
        serial_id: serialId,
        quantity_change: q.toString(),
        unit_cost: l.unitCost ?? null,
        notes: pendingSerial
          ? `${l.notes ? `${l.notes} · ` : ''}serial:${pendingSerial}`
          : (l.notes ?? null),
      });
    }
    if (rows.length) await trx.insertInto('stock_adjustment_lines').values(rows).execute();
  }

  private async lines(executor: Kysely<DB>, id: string) {
    const rows = await executor
      .selectFrom('stock_adjustment_lines')
      .selectAll()
      .where('adjustment_id', '=', id)
      .orderBy('line_no')
      .execute();
    // A serial found during a count that the system never knew is kept in
    // the notes until posting registers it.
    return rows.map((r) => {
      const m = r.notes?.match(/serial:(\S+)$/);
      return { ...r, serial_no_pending: !r.serial_id && m ? m[1] : null };
    });
  }

  private materialFields(a: Adjustment, lines: Awaited<ReturnType<AdjustmentsService['lines']>>) {
    return {
      warehouse_id: a.warehouse_id,
      reason: a.reason,
      lines: lines.map((l) => ({
        product_id: l.product_id,
        location_id: l.location_id,
        lot_id: l.lot_id,
        serial: l.serial_id ?? l.serial_no_pending,
        quantity_change: new Decimal(l.quantity_change).toString(),
        unit_cost: l.unit_cost ? new Decimal(l.unit_cost).toString() : null,
      })),
    };
  }

  private async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const a = await executor
      .selectFrom('stock_adjustments')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!a) throw new NotFoundException('Adjustment not found');
    return a;
  }

  private async lockCount(executor: Kysely<DB>, companyId: string, id: string) {
    const c = await executor
      .selectFrom('count_sessions')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new NotFoundException('Count not found');
    return c;
  }
}
