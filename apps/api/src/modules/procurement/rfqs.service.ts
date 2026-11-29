import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { likePattern } from '../../common/columns';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { PurchaseOrdersService } from './purchase-orders.service';
import { RequisitionsService } from './requisitions.service';
import { fxToBase } from './suppliers.service';

export interface RfqLineInput {
  productId?: string | null;
  description?: string | null;
  quantity: string;
  uom?: string | null;
  requisitionLineId?: string | null;
}

export interface QuoteInput {
  quoteReference?: string | null;
  quoteDate?: string | null;
  validUntil?: string | null;
  currency: string;
  fxRate?: string | null;
  leadTimeDays?: number | null;
  paymentTerms?: string | null;
  incoterms?: string | null;
  notes?: string | null;
  lines: {
    rfqLineId: string;
    unitPrice: string;
    leadTimeDays?: number | null;
    notes?: string | null;
  }[];
}

/**
 * Requests for quotation. An RFQ lists what is needed (often copied from an
 * approved requisition) and the suppliers invited. Each supplier's quote is
 * recorded against the lines; the bid comparison converts every price to
 * AED at the quote's rate and marks the cheapest per line and overall.
 * Awarding creates one draft purchase order per winning supplier, linked
 * back to the RFQ and requisition lines.
 *
 * Sending the RFQ to suppliers by email comes with the outbound email
 * integration; for now "sent" is recorded by the buyer.
 */
@Injectable()
export class RfqsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly settings: SalesSettingsService,
    private readonly requisitions: RequisitionsService,
    private readonly orders: PurchaseOrdersService,
  ) {}

  list(ctx: RequestContext, f: { status?: string; search?: string }) {
    let q = this.db
      .selectFrom('rfqs as r')
      .leftJoin('purchase_requisitions as pr', 'pr.id', 'r.requisition_id')
      .selectAll('r')
      .select('pr.number as requisition_number')
      .select((eb) => [
        eb
          .selectFrom('rfq_suppliers as s')
          .select(eb.fn.countAll<number>().as('n'))
          .whereRef('s.rfq_id', '=', 'r.id')
          .as('invited'),
        eb
          .selectFrom('rfq_suppliers as s')
          .select(eb.fn.countAll<number>().as('n'))
          .whereRef('s.rfq_id', '=', 'r.id')
          .where('s.status', 'in', ['quoted', 'awarded', 'not_awarded'])
          .as('quoted'),
      ])
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('r.status', '=', f.status as never);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) => eb.or([eb('r.number', 'ilike', like), eb('r.title', 'ilike', like)]));
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const rfq = await this.db
      .selectFrom('rfqs as r')
      .leftJoin('purchase_requisitions as pr', 'pr.id', 'r.requisition_id')
      .selectAll('r')
      .select('pr.number as requisition_number')
      .where('r.id', '=', id)
      .where('r.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!rfq) throw new NotFoundException('RFQ not found');
    const lines = await this.db
      .selectFrom('rfq_lines as l')
      .leftJoin('products as p', 'p.id', 'l.product_id')
      .selectAll('l')
      .select('p.sku')
      .where('l.rfq_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const suppliers = await this.db
      .selectFrom('rfq_suppliers as rs')
      .innerJoin('suppliers as s', 's.id', 'rs.supplier_id')
      .selectAll('rs')
      .select(['s.name as supplier_name', 's.code as supplier_code', 's.status as supplier_status'])
      .where('rs.rfq_id', '=', id)
      .orderBy('s.name')
      .execute();
    const quoteLines = suppliers.length
      ? await this.db
          .selectFrom('rfq_quote_lines')
          .selectAll()
          .where(
            'rfq_supplier_id',
            'in',
            suppliers.map((s) => s.id),
          )
          .execute()
      : [];
    const orders = await this.db
      .selectFrom('purchase_orders as po')
      .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
      .select([
        'po.id',
        'po.number',
        'po.status',
        'po.total',
        'po.currency',
        's.name as supplier_name',
      ])
      .where('po.rfq_id', '=', id)
      .execute();
    return {
      ...rfq,
      lines,
      suppliers: suppliers.map((s) => ({
        ...s,
        lines: quoteLines.filter((q) => q.rfq_supplier_id === s.id),
      })),
      orders,
    };
  }

  async create(
    ctx: RequestContext,
    input: {
      title?: string;
      requisitionId?: string | null;
      responseDue?: string | null;
      notes?: string | null;
      supplierIds: string[];
      lines?: RfqLineInput[];
    },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      let lines = input.lines ?? [];
      let title = input.title;
      if (input.requisitionId) {
        const { requisition, lines: open } = await this.requisitions.openLines(
          trx,
          companyId,
          input.requisitionId,
        );
        title ??= requisition.title;
        if (!lines.length)
          lines = open.map((l) => ({
            productId: l.product_id,
            description: l.description,
            quantity: l.open_qty.toString(),
            uom: l.uom,
            requisitionLineId: l.id,
          }));
      }
      if (!title) throw new UnprocessableEntityException('Give the RFQ a title');
      if (!lines.length) throw new UnprocessableEntityException('Add at least one line');
      const number = await this.sequences.next(trx, companyId, 'rfq');
      const rfq = await trx
        .insertInto('rfqs')
        .values({
          company_id: companyId,
          number,
          title,
          requisition_id: input.requisitionId ?? null,
          response_due: input.responseDue ?? null,
          notes: input.notes ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.writeLines(trx, companyId, rfq.id, lines);
      await this.writeSuppliers(trx, companyId, rfq.id, input.supplierIds);
      await this.audit.record(trx, ctx, {
        action: 'rfq.created',
        entityType: 'rfq',
        entityId: rfq.id,
        after: { number, title, lines: lines.length, suppliers: input.supplierIds.length },
      });
      return rfq.id;
    });
    return this.get(ctx, id);
  }

  async update(
    ctx: RequestContext,
    id: string,
    input: {
      title?: string;
      responseDue?: string | null;
      notes?: string | null;
      supplierIds?: string[];
      lines?: RfqLineInput[];
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const rfq = await this.lock(trx, companyId, id);
      if (!['draft', 'sent'].includes(rfq.status))
        throw new ConflictException(`This RFQ is ${rfq.status}`);
      if (input.lines && rfq.status !== 'draft')
        throw new ConflictException('Lines can only change while the RFQ is a draft');
      await trx
        .updateTable('rfqs')
        .set({
          ...(input.title !== undefined && { title: input.title }),
          ...(input.responseDue !== undefined && { response_due: input.responseDue }),
          ...(input.notes !== undefined && { notes: input.notes }),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (input.lines) {
        await trx.deleteFrom('rfq_lines').where('rfq_id', '=', id).execute();
        await this.writeLines(trx, companyId, id, input.lines);
      }
      if (input.supplierIds) await this.writeSuppliers(trx, companyId, id, input.supplierIds);
      await this.audit.record(trx, ctx, {
        action: 'rfq.updated',
        entityType: 'rfq',
        entityId: id,
        after: input,
      });
    });
    return this.get(ctx, id);
  }

  async markSent(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const rfq = await this.lock(trx, ctx.companyId!, id);
      if (rfq.status !== 'draft') throw new ConflictException(`This RFQ is ${rfq.status}`);
      await trx
        .updateTable('rfqs')
        .set({ status: 'sent', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, { action: 'rfq.sent', entityType: 'rfq', entityId: id });
    });
    return this.get(ctx, id);
  }

  /** Record (or replace) one supplier's quote. */
  async recordQuote(ctx: RequestContext, id: string, supplierId: string, input: QuoteInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const rfq = await this.lock(trx, companyId, id);
      if (!['draft', 'sent'].includes(rfq.status))
        throw new ConflictException(`This RFQ is ${rfq.status}`);
      const invited = await trx
        .selectFrom('rfq_suppliers')
        .select('id')
        .where('rfq_id', '=', id)
        .where('supplier_id', '=', supplierId)
        .executeTakeFirst();
      if (!invited) throw new UnprocessableEntityException('That supplier is not invited');
      const rfqLines = await trx
        .selectFrom('rfq_lines')
        .select('id')
        .where('rfq_id', '=', id)
        .execute();
      const valid = new Set(rfqLines.map((l) => l.id));
      for (const l of input.lines)
        if (!valid.has(l.rfqLineId)) throw new UnprocessableEntityException('Unknown RFQ line');
      if (new Set(input.lines.map((l) => l.rfqLineId)).size !== input.lines.length)
        throw new UnprocessableEntityException('A line is quoted twice');
      const fx = input.fxRate
        ? new Decimal(input.fxRate)
        : await fxToBase(this.settings, trx, companyId, input.currency);
      await trx
        .updateTable('rfq_suppliers')
        .set({
          status: 'quoted',
          quote_reference: input.quoteReference ?? null,
          quote_date: input.quoteDate ?? null,
          valid_until: input.validUntil ?? null,
          currency: input.currency,
          fx_rate: fx.toString(),
          lead_time_days: input.leadTimeDays ?? null,
          payment_terms: input.paymentTerms ?? null,
          incoterms: input.incoterms ?? null,
          notes: input.notes ?? null,
        })
        .where('id', '=', invited.id)
        .execute();
      await trx.deleteFrom('rfq_quote_lines').where('rfq_supplier_id', '=', invited.id).execute();
      if (input.lines.length)
        await trx
          .insertInto('rfq_quote_lines')
          .values(
            input.lines.map((l) => ({
              rfq_supplier_id: invited.id,
              rfq_line_id: l.rfqLineId,
              unit_price: l.unitPrice,
              lead_time_days: l.leadTimeDays ?? null,
              notes: l.notes ?? null,
            })),
          )
          .execute();
      if (rfq.status === 'draft')
        await trx.updateTable('rfqs').set({ status: 'sent' }).where('id', '=', id).execute();
      await this.audit.record(trx, ctx, {
        action: 'rfq.quote_recorded',
        entityType: 'rfq',
        entityId: id,
        after: {
          supplier_id: supplierId,
          currency: input.currency,
          fx_rate: fx.toString(),
          lines: input.lines.length,
        },
      });
    });
    return this.get(ctx, id);
  }

  async decline(ctx: RequestContext, id: string, supplierId: string, notes?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const rfq = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'sent'].includes(rfq.status))
        throw new ConflictException(`This RFQ is ${rfq.status}`);
      const res = await trx
        .updateTable('rfq_suppliers')
        .set({ status: 'declined', notes: notes ?? null })
        .where('rfq_id', '=', id)
        .where('supplier_id', '=', supplierId)
        .executeTakeFirst();
      if (!res.numUpdatedRows)
        throw new UnprocessableEntityException('That supplier is not invited');
      await trx
        .deleteFrom('rfq_quote_lines')
        .where('rfq_supplier_id', 'in', (eb) =>
          eb
            .selectFrom('rfq_suppliers')
            .select('id')
            .where('rfq_id', '=', id)
            .where('supplier_id', '=', supplierId),
        )
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'rfq.declined',
        entityType: 'rfq',
        entityId: id,
        after: { supplier_id: supplierId },
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Bid comparison in AED. Per line: each quote's unit and line price at the
   * quote's rate, with the cheapest marked. Per supplier: total in AED and
   * whether every line is quoted. The recommendation is the cheapest
   * supplier that quoted every line; line-by-line awards are possible too.
   */
  async comparison(ctx: RequestContext, id: string) {
    const rfq = await this.get(ctx, id);
    const quoted = rfq.suppliers.filter((s) =>
      ['quoted', 'awarded', 'not_awarded'].includes(s.status),
    );
    const lines = rfq.lines.map((l) => {
      const quotes = quoted
        .map((s) => {
          const q = s.lines.find((x) => x.rfq_line_id === l.id);
          if (!q) return null;
          const unitBase = new Decimal(q.unit_price).times(s.fx_rate ?? 1);
          return {
            rfq_supplier_id: s.id,
            supplier_id: s.supplier_id,
            supplier_name: s.supplier_name,
            currency: s.currency,
            unit_price: q.unit_price,
            unit_price_base: unitBase.toFixed(4),
            line_total_base: unitBase.times(l.quantity).toFixed(2),
            lead_time_days: q.lead_time_days ?? s.lead_time_days,
            cheapest: false,
          };
        })
        .filter((x): x is NonNullable<typeof x> => !!x);
      const min = quotes.reduce<Decimal | null>(
        (m, q) =>
          m === null || new Decimal(q.line_total_base).lt(m) ? new Decimal(q.line_total_base) : m,
        null,
      );
      for (const q of quotes) q.cheapest = min !== null && new Decimal(q.line_total_base).eq(min);
      return {
        rfq_line_id: l.id,
        line_no: l.line_no,
        sku: l.sku,
        description: l.description,
        quantity: l.quantity,
        uom: l.uom,
        quotes,
        best_base: min?.toFixed(2) ?? null,
      };
    });
    const suppliers = quoted.map((s) => {
      const mine = lines.flatMap((l) => l.quotes.filter((q) => q.rfq_supplier_id === s.id));
      return {
        rfq_supplier_id: s.id,
        supplier_id: s.supplier_id,
        supplier_name: s.supplier_name,
        supplier_status: s.supplier_status,
        currency: s.currency,
        fx_rate: s.fx_rate,
        lead_time_days: s.lead_time_days,
        valid_until: s.valid_until,
        payment_terms: s.payment_terms,
        lines_quoted: mine.length,
        complete: mine.length === lines.length,
        total_base: mine.reduce((t, q) => t.plus(q.line_total_base), new Decimal(0)).toFixed(2),
        cheapest_lines: mine.filter((q) => q.cheapest).length,
      };
    });
    const complete = suppliers.filter((s) => s.complete);
    const recommended = complete.reduce<(typeof suppliers)[number] | null>(
      (best, s) => (!best || new Decimal(s.total_base).lt(best.total_base) ? s : best),
      null,
    );
    const bestPerLine = lines.reduce(
      (t, l) => (l.best_base ? t.plus(l.best_base) : t),
      new Decimal(0),
    );
    return {
      rfq: { id: rfq.id, number: rfq.number, title: rfq.title, status: rfq.status },
      lines,
      suppliers,
      recommended_supplier_id: recommended?.supplier_id ?? null,
      best_per_line_total_base: bestPerLine.toFixed(2),
    };
  }

  /**
   * Award: either everything to one supplier, or line by line. Creates one
   * draft PO per awarded supplier at the quoted prices and currency.
   */
  async award(
    ctx: RequestContext,
    id: string,
    input: {
      supplierId?: string | null;
      lines?: { rfqLineId: string; supplierId: string }[];
      warehouseId?: string | null;
      expectedDelivery?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const poIds = await this.db.transaction().execute(async (trx) => {
      const rfq = await this.lock(trx, companyId, id);
      if (!['draft', 'sent'].includes(rfq.status))
        throw new ConflictException(`This RFQ is ${rfq.status}`);
      const lines = await trx
        .selectFrom('rfq_lines')
        .selectAll()
        .where('rfq_id', '=', id)
        .orderBy('line_no')
        .execute();
      const invited = await trx
        .selectFrom('rfq_suppliers')
        .selectAll()
        .where('rfq_id', '=', id)
        .execute();
      const awards = new Map<string, string>(); // rfq line → supplier
      if (input.lines?.length) {
        for (const a of input.lines) awards.set(a.rfqLineId, a.supplierId);
      } else if (input.supplierId) {
        for (const l of lines) awards.set(l.id, input.supplierId);
      } else throw new UnprocessableEntityException('Choose a supplier or award line by line');

      const bySupplier = new Map<string, { line: (typeof lines)[number]; price: string }[]>();
      for (const [lineId, supplierId] of awards) {
        const line = lines.find((l) => l.id === lineId);
        if (!line) throw new UnprocessableEntityException('Unknown RFQ line');
        const rs = invited.find((s) => s.supplier_id === supplierId);
        if (!rs || !['quoted'].includes(rs.status))
          throw new UnprocessableEntityException('Award only to a supplier that quoted');
        const q = await trx
          .selectFrom('rfq_quote_lines')
          .select('unit_price')
          .where('rfq_supplier_id', '=', rs.id)
          .where('rfq_line_id', '=', lineId)
          .executeTakeFirst();
        if (!q)
          throw new UnprocessableEntityException(`The supplier did not quote line ${line.line_no}`);
        bySupplier.set(supplierId, [
          ...(bySupplier.get(supplierId) ?? []),
          { line, price: q.unit_price },
        ]);
      }
      const requisition = rfq.requisition_id
        ? await trx
            .selectFrom('purchase_requisitions')
            .select(['sales_order_id', 'project_reference', 'warehouse_id', 'needed_by'])
            .where('id', '=', rfq.requisition_id)
            .executeTakeFirst()
        : undefined;
      const created: string[] = [];
      for (const [supplierId, awarded] of bySupplier) {
        const rs = invited.find((s) => s.supplier_id === supplierId)!;
        created.push(
          await this.orders.createIn(trx, ctx, {
            supplierId,
            currency: rs.currency!,
            fxRate: rs.fx_rate,
            incoterms: rs.incoterms ?? undefined,
            paymentTerms: rs.payment_terms ?? undefined,
            supplierReference: rs.quote_reference,
            warehouseId: input.warehouseId ?? requisition?.warehouse_id ?? null,
            expectedDelivery: input.expectedDelivery ?? requisition?.needed_by ?? null,
            requisitionId: rfq.requisition_id,
            rfqId: id,
            salesOrderId: requisition?.sales_order_id ?? null,
            projectReference: requisition?.project_reference ?? null,
            lines: awarded.map(({ line, price }) => ({
              productId: line.product_id,
              description: line.description,
              quantity: line.quantity,
              uom: line.uom,
              unitPrice: price,
              requisitionLineId: line.requisition_line_id,
              rfqLineId: line.id,
            })),
          }),
        );
      }
      for (const s of invited) {
        if (!['quoted'].includes(s.status)) continue;
        await trx
          .updateTable('rfq_suppliers')
          .set({ status: bySupplier.has(s.supplier_id) ? 'awarded' : 'not_awarded' })
          .where('id', '=', s.id)
          .execute();
      }
      await trx
        .updateTable('rfqs')
        .set({ status: 'awarded', awarded_at: new Date(), updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'rfq.awarded',
        entityType: 'rfq',
        entityId: id,
        after: {
          awards: Object.fromEntries(awards),
          purchase_orders: created,
        },
      });
      return created;
    });
    return { rfq: await this.get(ctx, id), purchaseOrderIds: poIds };
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const rfq = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'sent'].includes(rfq.status))
        throw new ConflictException(`This RFQ is ${rfq.status}`);
      await trx
        .updateTable('rfqs')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'rfq.cancelled',
        entityType: 'rfq',
        entityId: id,
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------

  private async writeLines(
    trx: Kysely<DB>,
    companyId: string,
    rfqId: string,
    lines: RfqLineInput[],
  ) {
    const rows = [];
    for (const [i, l] of lines.entries()) {
      let description = l.description ?? null;
      let uom = l.uom ?? null;
      if (l.productId) {
        const p = await trx
          .selectFrom('products')
          .select(['name', 'uom'])
          .where('id', '=', l.productId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!p) throw new UnprocessableEntityException(`Line ${i + 1}: unknown product`);
        description ??= p.name;
        uom ??= p.uom;
      }
      if (!description) throw new UnprocessableEntityException(`Line ${i + 1}: describe the item`);
      rows.push({
        rfq_id: rfqId,
        line_no: (i + 1) * 10,
        product_id: l.productId ?? null,
        description,
        quantity: l.quantity,
        uom: uom ?? 'EA',
        requisition_line_id: l.requisitionLineId ?? null,
      });
    }
    if (rows.length) await trx.insertInto('rfq_lines').values(rows).execute();
  }

  private async writeSuppliers(trx: Kysely<DB>, companyId: string, rfqId: string, ids: string[]) {
    const unique = [...new Set(ids)];
    if (!unique.length) throw new UnprocessableEntityException('Invite at least one supplier');
    const found = await trx
      .selectFrom('suppliers')
      .select(['id', 'status', 'name'])
      .where('company_id', '=', companyId)
      .where('id', 'in', unique)
      .execute();
    if (found.length !== unique.length) throw new UnprocessableEntityException('Unknown supplier');
    const blocked = found.find((s) => s.status === 'blocked');
    if (blocked) throw new UnprocessableEntityException(`${blocked.name} is blocked`);
    const current = await trx
      .selectFrom('rfq_suppliers')
      .select(['id', 'supplier_id', 'status'])
      .where('rfq_id', '=', rfqId)
      .execute();
    for (const c of current) {
      if (unique.includes(c.supplier_id)) continue;
      if (c.status !== 'invited')
        throw new ConflictException('A supplier who already answered cannot be removed');
      await trx.deleteFrom('rfq_suppliers').where('id', '=', c.id).execute();
    }
    const add = unique.filter((s) => !current.some((c) => c.supplier_id === s));
    if (add.length)
      await trx
        .insertInto('rfq_suppliers')
        .values(add.map((supplier_id) => ({ rfq_id: rfqId, supplier_id })))
        .execute();
  }

  private async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const rfq = await executor
      .selectFrom('rfqs')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!rfq) throw new NotFoundException('RFQ not found');
    return rfq;
  }
}
