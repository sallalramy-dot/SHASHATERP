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
import type { DB, PurchaseOrderStatus } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { isUuid, likePattern } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { materialHash } from '../approvals/material-hash';
import { AuditService } from '../audit/audit.service';
import { DocumentsService } from '../documents/documents.service';
import { WarehousesService } from '../inventory/warehouses.service';
import { SequencesService, dealNoFor } from '../organization/sequences.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { QualityRegisterService, qualityFlag } from '../quality/quality-register.service';
import { poRef, renderPoPdf } from './po-pdf';
import { ProcurementSettingsService } from './procurement-settings.service';
import { RequisitionsService } from './requisitions.service';
import { fxToBase, SuppliersService } from './suppliers.service';

export interface PoLineInput {
  id?: string;
  productId?: string | null;
  supplierSku?: string | null;
  description?: string | null;
  quantity: string;
  uom?: string | null;
  unitPrice?: string | null;
  requisitionLineId?: string | null;
  rfqLineId?: string | null;
  salesOrderLineId?: string | null;
  expectedDelivery?: string | null;
}

export interface PoInput {
  supplierId?: string;
  warehouseId?: string | null;
  orderDate?: string | null;
  expectedDelivery?: string | null;
  currency?: string;
  fxRate?: string | null;
  vatRate?: string;
  incoterms?: string | null;
  paymentTerms?: string | null;
  deliveryAddress?: string | null;
  supplierReference?: string | null;
  requisitionId?: string | null;
  rfqId?: string | null;
  salesOrderId?: string | null;
  projectId?: string | null;
  projectReference?: string | null;
  notes?: string | null;
  internalNotes?: string | null;
  /** Why fewer quotes than the purchasing rule asks for were obtained (PUR-2). */
  singleSourceReason?: string | null;
  lines?: PoLineInput[];
}

type Po = Awaited<ReturnType<PurchaseOrdersService['lock']>>;

const RECEIVABLE: PurchaseOrderStatus[] = ['issued', 'partially_received'];

/**
 * Purchase orders. Lifecycle: draft → pending approval ('purchase_order'
 * policy, DoA on the AED value before VAT) → approved → issued (PDF kept
 * with the PO) → partially received → received → closed; or cancelled while
 * nothing has been received.
 *
 * Editing an approved PO in a way that changes supplier, prices, quantities,
 * dates or terms sends it back to draft. An issued PO is changed by revising
 * it: revision + 1, back to draft, re-approved and re-issued; quantities
 * already received are kept and a line cannot drop below them.
 */
@Injectable()
export class PurchaseOrdersService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly settings: SalesSettingsService,
    private readonly suppliers: SuppliersService,
    private readonly requisitions: RequisitionsService,
    private readonly warehouses: WarehousesService,
    private readonly documents: DocumentsService,
    private readonly quality: QualityRegisterService,
    private readonly purchasing: ProcurementSettingsService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('purchase_order', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const po = await trx
        .selectFrom('purchase_orders')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!po || po.status !== 'pending_approval' || po.approval_round !== outcome.revision) return;
      const status: PurchaseOrderStatus =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('purchase_orders')
        .set({ status, updated_at: new Date() })
        .where('id', '=', po.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `purchase_order.${outcome.status}`,
        entityType: 'purchase_order',
        entityId: po.id,
        before: { status: po.status },
        after: { status, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  list(
    ctx: RequestContext,
    f: { status?: string; supplierId?: string; search?: string; receivable?: boolean },
  ) {
    let q = this.db
      .selectFrom('purchase_orders as po')
      .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
      .innerJoin('warehouses as w', 'w.id', 'po.warehouse_id')
      .selectAll('po')
      .select(['s.name as supplier_name', 'w.code as warehouse_code'])
      .where('po.company_id', '=', ctx.companyId!)
      .orderBy('po.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('po.status', '=', f.status as never);
    if (f.receivable) q = q.where('po.status', 'in', RECEIVABLE);
    if (f.supplierId) q = q.where('po.supplier_id', '=', f.supplierId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('po.number', 'ilike', like),
          eb('s.name', 'ilike', like),
          eb('po.project_reference', 'ilike', like),
          eb('po.supplier_reference', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const po = await this.db
      .selectFrom('purchase_orders as po')
      .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
      .innerJoin('warehouses as w', 'w.id', 'po.warehouse_id')
      .leftJoin('purchase_requisitions as pr', 'pr.id', 'po.requisition_id')
      .leftJoin('rfqs as rfq', 'rfq.id', 'po.rfq_id')
      .leftJoin('sales_orders as so', 'so.id', 'po.sales_order_id')
      .leftJoin('users as b', 'b.id', 'po.buyer_id')
      .selectAll('po')
      .select([
        's.name as supplier_name',
        's.code as supplier_code',
        's.status as supplier_status',
        's.quality_status as supplier_quality_status',
        's.quality_next_review as supplier_quality_next_review',
        'w.code as warehouse_code',
        'w.name as warehouse_name',
        'pr.number as requisition_number',
        'rfq.number as rfq_number',
        'so.number as sales_order_number',
        'b.display_name as buyer_name',
      ])
      .where('po.id', '=', id)
      .where('po.company_id', '=', companyId)
      .executeTakeFirst();
    if (!po) throw new NotFoundException('Purchase order not found');
    const lines = await this.db
      .selectFrom('purchase_order_lines as l')
      .leftJoin('products as p', 'p.id', 'l.product_id')
      .selectAll('l')
      .select(['p.sku', 'p.tracking', 'p.requires_inspection', 'p.kind as product_kind'])
      .where('l.purchase_order_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const receipts = await this.db
      .selectFrom('goods_receipts')
      .select(['id', 'number', 'received_at', 'delivery_note'])
      .where('purchase_order_id', '=', id)
      .orderBy('received_at')
      .execute();
    return {
      ...po,
      lines,
      receipts,
      // ISO 9001 8.4: Quality's view of the supplier, shown on the PO.
      supplier_quality: qualityFlag(po.supplier_quality_status, po.supplier_quality_next_review),
      approval: await this.approvals.summary(companyId, po.approval_request_id),
    };
  }

  // -------------------------------------------------------------------------
  // Create and edit
  // -------------------------------------------------------------------------

  async create(ctx: RequestContext, input: PoInput & { supplierId: string }) {
    const id = await this.db.transaction().execute((trx) => this.createIn(trx, ctx, input));
    return this.get(ctx, id);
  }

  /** Create a draft PO inside the caller's transaction (RFQ awards use this). */
  async createIn(trx: Kysely<DB>, ctx: RequestContext, input: PoInput & { supplierId: string }) {
    const companyId = ctx.companyId!;
    const supplier = await trx
      .selectFrom('suppliers')
      .selectAll()
      .where('id', '=', input.supplierId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!supplier) throw new UnprocessableEntityException('Unknown supplier');
    if (supplier.status === 'blocked')
      throw new UnprocessableEntityException(`${supplier.name} is blocked`);
    await this.quality.supplierCheck(trx, companyId, supplier.id);
    const warehouse = input.warehouseId
      ? await this.warehouses.warehouse(trx, companyId, input.warehouseId)
      : await this.warehouses.defaultWarehouse(trx, companyId);
    const currency = input.currency ?? supplier.currency;
    const fx = input.fxRate
      ? new Decimal(input.fxRate)
      : await fxToBase(this.settings, trx, companyId, currency);
    const company = await trx
      .selectFrom('companies')
      .select(['default_vat_rate'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    await this.checkRefs(trx, companyId, input);
    // The project the PO buys for: given, else the project of its sales
    // order or project reference.
    const project = input.projectId
      ? await trx
          .selectFrom('projects')
          .select(['id', 'sales_order_id', 'code'])
          .where('id', '=', input.projectId)
          .where('company_id', '=', companyId)
          .executeTakeFirst()
      : input.salesOrderId || input.projectReference
        ? await trx
            .selectFrom('projects')
            .select(['id', 'sales_order_id', 'code'])
            .where('company_id', '=', companyId)
            .where('status', '!=', 'cancelled')
            .where((eb) =>
              input.salesOrderId
                ? eb('sales_order_id', '=', input.salesOrderId)
                : eb('code', '=', input.projectReference!),
            )
            .executeTakeFirst()
        : undefined;
    if (input.projectId && !project) throw new UnprocessableEntityException('Unknown project');
    const deal = await dealNoFor(trx, {
      salesOrderId: input.salesOrderId ?? null,
      projectId: project?.id ?? null,
    });
    const number = await this.sequences.next(trx, companyId, 'purchase_order', new Date(), deal);
    const row = await trx
      .insertInto('purchase_orders')
      .values({
        company_id: companyId,
        number,
        supplier_id: supplier.id,
        ...(input.orderDate && { order_date: input.orderDate }),
        expected_delivery: input.expectedDelivery ?? null,
        warehouse_id: warehouse.id,
        currency,
        fx_rate: fx.toString(),
        vat_rate: input.vatRate ?? company.default_vat_rate,
        incoterms: input.incoterms ?? supplier.incoterms,
        payment_terms: input.paymentTerms ?? supplier.payment_terms,
        delivery_address: input.deliveryAddress ?? `${warehouse.name} (${warehouse.code})`,
        supplier_reference: input.supplierReference ?? null,
        requisition_id: input.requisitionId ?? null,
        rfq_id: input.rfqId ?? null,
        sales_order_id: input.salesOrderId ?? project?.sales_order_id ?? null,
        project_id: project?.id ?? null,
        project_reference: input.projectReference ?? project?.code ?? null,
        notes: input.notes ?? null,
        internal_notes: input.internalNotes ?? null,
        single_source_reason: input.singleSourceReason ?? null,
        buyer_id: ctx.user!.id,
        created_by: ctx.user!.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const po = await this.lock(trx, companyId, row.id);
    await this.writeLines(trx, companyId, po, input.lines ?? []);
    await this.audit.record(trx, ctx, {
      action: 'purchase_order.created',
      entityType: 'purchase_order',
      entityId: row.id,
      after: { number, supplier: supplier.code, lines: input.lines?.length ?? 0 },
    });
    return row.id;
  }

  /** Draft PO for the open lines of an approved requisition. */
  async fromRequisition(
    ctx: RequestContext,
    requisitionId: string,
    opts: { supplierId?: string | null; lineIds?: string[]; warehouseId?: string | null },
  ) {
    const id = await this.db.transaction().execute(async (trx) => {
      const { requisition, lines } = await this.requisitions.openLines(
        trx,
        ctx.companyId!,
        requisitionId,
      );
      const chosen = opts.lineIds ? lines.filter((l) => opts.lineIds!.includes(l.id)) : lines;
      const supplierId =
        opts.supplierId ?? chosen.find((l) => l.suggested_supplier_id)?.suggested_supplier_id;
      if (!supplierId) throw new UnprocessableEntityException('Choose a supplier');
      const forSupplier = opts.supplierId
        ? chosen
        : chosen.filter((l) => !l.suggested_supplier_id || l.suggested_supplier_id === supplierId);
      if (!forSupplier.length) throw new UnprocessableEntityException('No open lines to order');
      return this.createIn(trx, ctx, {
        supplierId,
        warehouseId: opts.warehouseId ?? requisition.warehouse_id,
        expectedDelivery: requisition.needed_by,
        requisitionId,
        salesOrderId: requisition.sales_order_id,
        projectReference: requisition.project_reference,
        lines: forSupplier.map((l) => ({
          productId: l.product_id,
          description: l.description,
          quantity: l.open_qty.toString(),
          uom: l.uom,
          requisitionLineId: l.id,
          salesOrderLineId: l.sales_order_line_id,
          expectedDelivery: l.needed_by,
        })),
      });
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: PoInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lock(trx, companyId, id);
      if (po.status === 'pending_approval')
        throw new ConflictException('Withdraw the PO from approval before changing it');
      if (!['draft', 'rejected', 'approved'].includes(po.status))
        throw new ConflictException(
          `A ${po.status.replace('_', ' ')} PO cannot be edited; revise it to make changes`,
        );
      const before = materialHash(await this.materialFields(trx, po));
      await this.checkRefs(trx, companyId, input);
      if (input.supplierId && input.supplierId !== po.supplier_id) {
        const s = await trx
          .selectFrom('suppliers')
          .select(['id', 'status', 'name'])
          .where('id', '=', input.supplierId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!s) throw new UnprocessableEntityException('Unknown supplier');
        if (s.status === 'blocked') throw new UnprocessableEntityException(`${s.name} is blocked`);
        await this.quality.supplierCheck(trx, companyId, s.id);
        const received = await trx
          .selectFrom('purchase_order_lines')
          .select('id')
          .where('purchase_order_id', '=', id)
          .where('received_qty', '>', '0')
          .executeTakeFirst();
        if (received)
          throw new ConflictException('Goods were received; the supplier cannot change');
      }
      if (input.warehouseId) await this.warehouses.warehouse(trx, companyId, input.warehouseId);
      const header = {
        ...(input.supplierId !== undefined && { supplier_id: input.supplierId }),
        ...(input.warehouseId && { warehouse_id: input.warehouseId }),
        ...(input.orderDate && { order_date: input.orderDate }),
        ...(input.expectedDelivery !== undefined && { expected_delivery: input.expectedDelivery }),
        ...(input.currency !== undefined && { currency: input.currency }),
        ...(input.fxRate && { fx_rate: input.fxRate }),
        ...(input.vatRate !== undefined && { vat_rate: input.vatRate }),
        ...(input.incoterms !== undefined && { incoterms: input.incoterms }),
        ...(input.paymentTerms !== undefined && { payment_terms: input.paymentTerms }),
        ...(input.deliveryAddress !== undefined && { delivery_address: input.deliveryAddress }),
        ...(input.supplierReference !== undefined && {
          supplier_reference: input.supplierReference,
        }),
        ...(input.salesOrderId !== undefined && { sales_order_id: input.salesOrderId }),
        ...(input.projectReference !== undefined && { project_reference: input.projectReference }),
        ...(input.notes !== undefined && { notes: input.notes }),
        ...(input.internalNotes !== undefined && { internal_notes: input.internalNotes }),
        ...(input.singleSourceReason !== undefined && {
          single_source_reason: input.singleSourceReason,
        }),
      };
      if (input.currency && input.currency !== po.currency && !input.fxRate)
        header.fx_rate = (await fxToBase(this.settings, trx, companyId, input.currency)).toString();
      if (Object.keys(header).length)
        await trx.updateTable('purchase_orders').set(header).where('id', '=', id).execute();
      const current = await this.lock(trx, companyId, id);
      if (input.lines) await this.writeLines(trx, companyId, current, input.lines);
      else await this.recalc(trx, current);
      const after = await this.lock(trx, companyId, id);
      const changed = materialHash(await this.materialFields(trx, after)) !== before;
      const status: PurchaseOrderStatus =
        po.status === 'rejected' || (po.status === 'approved' && changed) ? 'draft' : po.status;
      await trx
        .updateTable('purchase_orders')
        .set({ status, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'purchase_order.updated',
        entityType: 'purchase_order',
        entityId: id,
        before: { status: po.status },
        after: { ...header, status, ...(input.lines && { lines: input.lines.length }) },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Approval, issue, revise, cancel, close
  // -------------------------------------------------------------------------

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected'].includes(po.status))
        throw new ConflictException(`This PO is ${po.status.replace('_', ' ')}`);
      const supplier = await this.suppliers.requireApproved(trx, companyId, po.supplier_id);
      await this.quality.supplierCheck(trx, companyId, po.supplier_id);
      const lines = await this.lines(trx, id);
      if (!lines.length) throw new UnprocessableEntityException('Add at least one line first');
      await this.assertSourced(trx, companyId, po);
      const round = po.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'purchase_order',
          documentId: id,
          documentNumber: poRef(po),
          revision: round,
          title: `${poRef(po)}: ${supplier.name}`,
          amount: new Decimal(po.total_base).toFixed(2),
          currency: 'AED',
          materialFields: await this.materialFields(trx, po),
        },
        trx,
      );
      await trx
        .updateTable('purchase_orders')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'purchase_order.submitted',
        entityType: 'purchase_order',
        entityId: id,
        after: { round, request_id: request.id, amount_base: po.total_base },
      });
    });
    return this.get(ctx, id);
  }

  async withdraw(ctx: RequestContext, id: string) {
    const po = await this.lock(this.db, ctx.companyId!, id);
    if (po.status !== 'pending_approval')
      throw new ConflictException('Only a PO waiting for approval can be withdrawn');
    if (po.approval_request_id)
      await this.approvals.cancel(ctx, po.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  /** Send an approved PO to the supplier: the PDF is generated and kept. */
  async issue(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const po = await this.lock(this.db, companyId, id);
    if (po.status !== 'approved') throw new ConflictException('Only an approved PO can be issued');
    await this.assertApproved(this.db, po);
    await this.suppliers.requireApproved(this.db, companyId, po.supplier_id);
    await this.quality.supplierCheck(this.db, companyId, po.supplier_id);
    const { buffer, fileName } = await this.pdf(ctx, id);
    const doc = await this.documents.upload(
      ctx,
      { originalname: fileName, mimetype: 'application/pdf', size: buffer.length, buffer },
      { entityType: 'purchase_order', entityId: id, category: 'purchase_order' },
    );
    await this.db.transaction().execute(async (trx) => {
      const locked = await this.lock(trx, companyId, id);
      if (locked.status !== 'approved') throw new ConflictException('The PO changed meanwhile');
      await this.assertApproved(trx, locked);
      const lines = await this.lines(trx, id);
      const status = this.receiptStatus(lines) ?? 'issued';
      await trx
        .updateTable('purchase_orders')
        .set({ status, issued_at: new Date(), issued_document_id: doc.id, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'purchase_order.issued',
        entityType: 'purchase_order',
        entityId: id,
        after: { revision: locked.revision, document_id: doc.id, sha256: doc.sha256 },
      });
      await emitEvent(trx, {
        companyId,
        type: 'purchase_order.issued',
        aggregateType: 'purchase_order',
        aggregateId: id,
        payload: {
          number: locked.number,
          revision: locked.revision,
          supplier_id: locked.supplier_id,
          warehouse_id: locked.warehouse_id,
          expected_delivery: locked.expected_delivery,
          sales_order_id: locked.sales_order_id,
          project_reference: locked.project_reference,
          lines: lines.map((l) => ({
            line_id: l.id,
            product_id: l.product_id,
            quantity: l.quantity,
            received_qty: l.received_qty,
            expected_delivery: l.expected_delivery ?? locked.expected_delivery,
          })),
        },
      });
    });
    return this.get(ctx, id);
  }

  /** Reopen an issued PO as the next revision (back to draft). */
  async revise(ctx: RequestContext, id: string, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lock(trx, ctx.companyId!, id);
      if (!RECEIVABLE.includes(po.status))
        throw new ConflictException('Only an issued, not fully received PO can be revised');
      await trx
        .updateTable('purchase_orders')
        .set({ revision: po.revision + 1, status: 'draft', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'purchase_order.revised',
        entityType: 'purchase_order',
        entityId: id,
        before: { revision: po.revision, status: po.status },
        after: { revision: po.revision + 1, status: 'draft', reason: reason ?? null },
      });
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lock(trx, ctx.companyId!, id);
      if (['cancelled', 'closed', 'received'].includes(po.status))
        throw new ConflictException(`This PO is already ${po.status}`);
      if (po.status === 'pending_approval')
        throw new ConflictException('Withdraw it from approval first');
      const lines = await this.lines(trx, id);
      if (lines.some((l) => new Decimal(l.received_qty).gt(0)))
        throw new ConflictException('Goods were received on this PO; close it instead');
      await trx
        .updateTable('purchase_orders')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.requisitions.refreshOrdered(
        trx,
        lines.map((l) => l.requisition_line_id),
      );
      await this.audit.record(trx, ctx, {
        action: 'purchase_order.cancelled',
        entityType: 'purchase_order',
        entityId: id,
        before: { status: po.status },
        after: { status: 'cancelled', reason: reason ?? null },
      });
      if (po.issued_at)
        await emitEvent(trx, {
          companyId: ctx.companyId!,
          type: 'purchase_order.cancelled',
          aggregateType: 'purchase_order',
          aggregateId: id,
          payload: { number: po.number, reason: reason ?? null },
        });
    });
    return this.get(ctx, id);
  }

  /** Short-close: nothing more will be delivered on this PO. */
  async close(ctx: RequestContext, id: string, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const po = await this.lock(trx, ctx.companyId!, id);
      if (!['partially_received', 'received', 'issued'].includes(po.status))
        throw new ConflictException(`A ${po.status.replace('_', ' ')} PO cannot be closed`);
      await trx
        .updateTable('purchase_orders')
        .set({ status: 'closed', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'purchase_order.closed',
        entityType: 'purchase_order',
        entityId: id,
        before: { status: po.status },
        after: { status: 'closed', reason: reason ?? null },
      });
    });
    return this.get(ctx, id);
  }

  async pdf(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const po = await this.get(ctx, id);
    const company = await this.db
      .selectFrom('companies')
      .select(['legal_name', 'vat_trn', 'address'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const supplier = await this.db
      .selectFrom('suppliers')
      .selectAll()
      .where('id', '=', po.supplier_id)
      .executeTakeFirstOrThrow();
    const buyer = po.buyer_id
      ? await this.db
          .selectFrom('users')
          .select(['display_name', 'email'])
          .where('id', '=', po.buyer_id)
          .executeTakeFirst()
      : undefined;
    const buffer = await renderPoPdf({
      watermark: ['approved', 'issued', 'partially_received', 'received', 'closed'].includes(
        po.status,
      )
        ? null
        : po.status === 'cancelled'
          ? 'CANCELLED'
          : 'DRAFT',
      company,
      po: { ...po, buyer_name: buyer?.display_name ?? null, buyer_email: buyer?.email ?? null },
      supplier,
      lines: po.lines,
    });
    return { buffer, fileName: `${poRef(po).replace(/ /g, '-')}.pdf` };
  }

  // -------------------------------------------------------------------------
  // Used by projects and finance
  // -------------------------------------------------------------------------

  /**
   * Open commitments for a project: what approved or issued POs still have
   * to deliver, in AED (quantity not yet received × price × PO rate).
   */
  async openCommitments(
    companyId: string,
    ref: { projectReference: string; salesOrderId?: string | null },
  ) {
    const rows = await this.db
      .selectFrom('purchase_order_lines as l')
      .innerJoin('purchase_orders as po', 'po.id', 'l.purchase_order_id')
      .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
      .leftJoin('products as p', 'p.id', 'l.product_id')
      .select([
        'po.id as purchase_order_id',
        'po.number',
        'po.status',
        's.name as supplier_name',
        'l.id as line_id',
        'l.description',
        'l.quantity',
        'l.received_qty',
        'l.unit_price',
        'po.fx_rate',
        'p.kind as product_kind',
      ])
      .where('po.company_id', '=', companyId)
      .where('po.status', 'in', ['approved', 'issued', 'partially_received'])
      .where((eb) =>
        eb.or([
          eb('po.project_reference', '=', ref.projectReference),
          ...(ref.salesOrderId ? [eb('po.sales_order_id', '=', ref.salesOrderId)] : []),
        ]),
      )
      .execute();
    return rows
      .map((r) => {
        const open = Decimal.max(0, new Decimal(r.quantity).minus(r.received_qty));
        return {
          ...r,
          open_qty: open.toString(),
          open_value_base: open.times(r.unit_price).times(r.fx_rate).toFixed(2),
        };
      })
      .filter((r) => new Decimal(r.open_qty).gt(0));
  }

  /** Lock PO lines for billing (three-way match). */
  async linesForBilling(trx: Kysely<DB>, companyId: string, lineIds: string[]) {
    if (!lineIds.length) return [];
    return trx
      .selectFrom('purchase_order_lines as l')
      .innerJoin('purchase_orders as po', 'po.id', 'l.purchase_order_id')
      .select([
        'l.id',
        'l.line_no',
        'l.description',
        'l.quantity',
        'l.received_qty',
        'l.billed_qty',
        'l.unit_price',
        'l.product_id',
        'po.id as purchase_order_id',
        'po.number as po_number',
        'po.supplier_id',
        'po.currency',
        'po.fx_rate',
        'po.status as po_status',
        'po.project_reference',
        'po.sales_order_id',
      ])
      .where('l.id', 'in', lineIds)
      .where('po.company_id', '=', companyId)
      .forUpdate()
      .execute();
  }

  /** Add (or for a cancelled bill, subtract) billed quantity on a PO line. */
  async applyBilled(trx: Kysely<DB>, lineId: string, delta: Decimal) {
    const line = await trx
      .updateTable('purchase_order_lines')
      .set((eb) => ({ billed_qty: eb('billed_qty', '+', delta.toString()) }))
      .where('id', '=', lineId)
      .returning(['billed_qty'])
      .executeTakeFirstOrThrow();
    if (new Decimal(line.billed_qty).lt(0))
      throw new UnprocessableEntityException('Billed quantity would become negative');
  }

  // -------------------------------------------------------------------------
  // Used by goods receipts
  // -------------------------------------------------------------------------

  /** Lock a PO that can receive goods, with its lines. */
  async lockForReceipt(trx: Kysely<DB>, companyId: string, id: string) {
    const po = await this.lock(trx, companyId, id);
    if (!RECEIVABLE.includes(po.status))
      throw new ConflictException(
        `Goods can only be received on an issued PO (${poRef(po)} is ${po.status.replace('_', ' ')})`,
      );
    const lines = await trx
      .selectFrom('purchase_order_lines')
      .selectAll()
      .where('purchase_order_id', '=', id)
      .forUpdate()
      .execute();
    return { po, lines };
  }

  /** Add (or, for returns, subtract) received quantity and update the PO status. */
  async applyReceipt(trx: Kysely<DB>, poId: string, lineId: string, delta: Decimal) {
    const line = await trx
      .updateTable('purchase_order_lines')
      .set((eb) => ({ received_qty: eb('received_qty', '+', delta.toString()) }))
      .where('id', '=', lineId)
      .where('purchase_order_id', '=', poId)
      .returning(['received_qty', 'quantity'])
      .executeTakeFirstOrThrow();
    if (new Decimal(line.received_qty).gt(line.quantity))
      throw new UnprocessableEntityException('More than the ordered quantity');
    if (new Decimal(line.received_qty).lt(0))
      throw new UnprocessableEntityException('Received quantity would become negative');
    const po = await trx
      .selectFrom('purchase_orders')
      .select('status')
      .where('id', '=', poId)
      .executeTakeFirstOrThrow();
    if (!['issued', 'partially_received', 'received'].includes(po.status)) return;
    const status = this.receiptStatus(await this.lines(trx, poId)) ?? 'issued';
    if (status !== po.status)
      await trx
        .updateTable('purchase_orders')
        .set({ status, updated_at: new Date() })
        .where('id', '=', poId)
        .execute();
  }

  // -------------------------------------------------------------------------

  private receiptStatus(
    lines: { quantity: string; received_qty: string }[],
  ): PurchaseOrderStatus | null {
    if (lines.length && lines.every((l) => new Decimal(l.received_qty).gte(l.quantity)))
      return 'received';
    if (lines.some((l) => new Decimal(l.received_qty).gt(0))) return 'partially_received';
    return null;
  }

  private async checkRefs(executor: Kysely<DB>, companyId: string, input: PoInput) {
    if (input.requisitionId) {
      const r = await executor
        .selectFrom('purchase_requisitions')
        .select('id')
        .where('id', '=', input.requisitionId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!r) throw new UnprocessableEntityException('Unknown requisition');
    }
    if (input.salesOrderId) {
      const so = await executor
        .selectFrom('sales_orders')
        .select('id')
        .where('id', '=', input.salesOrderId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!so) throw new UnprocessableEntityException('Unknown sales order');
    }
  }

  /**
   * Replace the PO's lines with `input`. Lines keep their id (and received
   * quantity) when the caller sends it back; removed lines must have nothing
   * received. Requisition ordered quantities are recomputed afterwards.
   */
  private async writeLines(trx: Kysely<DB>, companyId: string, po: Po, input: PoLineInput[]) {
    const existing = await this.lines(trx, po.id);
    const byId = new Map(existing.map((l) => [l.id, l]));
    const keep = new Set(input.map((l) => l.id).filter(Boolean));
    for (const l of existing) {
      if (keep.has(l.id)) continue;
      if (new Decimal(l.received_qty).gt(0))
        throw new ConflictException(`Line ${l.line_no} has receipts and cannot be removed`);
      await trx.deleteFrom('purchase_order_lines').where('id', '=', l.id).execute();
    }
    let nextNo = Math.max(0, ...existing.map((l) => l.line_no)) + 10;
    const fx = new Decimal(po.fx_rate);
    for (const [i, l] of input.entries()) {
      const prior = l.id ? byId.get(l.id) : undefined;
      if (l.id && !prior) throw new UnprocessableEntityException(`Line ${i + 1}: unknown line id`);
      if (prior && new Decimal(l.quantity).lt(prior.received_qty))
        throw new UnprocessableEntityException(
          `Line ${prior.line_no}: quantity cannot go below the ${new Decimal(prior.received_qty)} already received`,
        );
      let description = l.description ?? prior?.description ?? null;
      let uom = l.uom ?? prior?.uom ?? null;
      let unitPrice = l.unitPrice ?? prior?.unit_price ?? null;
      let supplierSku = l.supplierSku !== undefined ? l.supplierSku : (prior?.supplier_sku ?? null);
      const productId = l.productId !== undefined ? l.productId : (prior?.product_id ?? null);
      if (prior && productId !== prior.product_id && new Decimal(prior.received_qty).gt(0))
        throw new ConflictException(
          `Line ${prior.line_no} has receipts; its product cannot change`,
        );
      if (productId) {
        const p = await trx
          .selectFrom('products')
          .select(['name', 'uom', 'status'])
          .where('id', '=', productId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!p) throw new UnprocessableEntityException(`Line ${i + 1}: unknown product`);
        description ??= p.name;
        uom ??= p.uom;
        if (unitPrice === null || supplierSku === null) {
          const price = await this.suppliers.priceFor(trx, productId, po.supplier_id);
          if (price) {
            supplierSku ??= price.supplier_sku;
            if (unitPrice === null) {
              const rate = await fxToBase(this.settings, trx, companyId, price.currency);
              unitPrice = new Decimal(price.unit_price)
                .times(rate)
                .div(fx)
                .toDecimalPlaces(6)
                .toString();
            }
          }
        }
      }
      if (!description) throw new UnprocessableEntityException(`Line ${i + 1}: describe the item`);
      if (unitPrice === null)
        throw new UnprocessableEntityException(`Line ${i + 1}: enter a unit price`);
      if (l.requisitionLineId && l.requisitionLineId !== prior?.requisition_line_id) {
        const rl = await trx
          .selectFrom('purchase_requisition_lines as rl')
          .innerJoin('purchase_requisitions as pr', 'pr.id', 'rl.requisition_id')
          .select(['pr.status', 'pr.number', 'rl.product_id'])
          .where('rl.id', '=', l.requisitionLineId)
          .where('pr.company_id', '=', companyId)
          .executeTakeFirst();
        if (!rl) throw new UnprocessableEntityException(`Line ${i + 1}: unknown requisition line`);
        if (!['approved', 'partially_ordered'].includes(rl.status))
          throw new UnprocessableEntityException(
            `Line ${i + 1}: requisition ${rl.number} is ${rl.status.replace('_', ' ')}`,
          );
      }
      const values = {
        product_id: productId,
        supplier_sku: supplierSku,
        description,
        quantity: l.quantity,
        uom: uom ?? 'EA',
        unit_price: unitPrice,
        line_total: new Decimal(l.quantity).times(unitPrice).toFixed(2),
        requisition_line_id:
          l.requisitionLineId !== undefined
            ? l.requisitionLineId
            : (prior?.requisition_line_id ?? null),
        rfq_line_id: l.rfqLineId !== undefined ? l.rfqLineId : (prior?.rfq_line_id ?? null),
        sales_order_line_id:
          l.salesOrderLineId !== undefined
            ? l.salesOrderLineId
            : (prior?.sales_order_line_id ?? null),
        expected_delivery:
          l.expectedDelivery !== undefined
            ? l.expectedDelivery
            : (prior?.expected_delivery ?? null),
      };
      if (prior) {
        await trx
          .updateTable('purchase_order_lines')
          .set(values)
          .where('id', '=', prior.id)
          .execute();
      } else {
        await trx
          .insertInto('purchase_order_lines')
          .values({ ...values, purchase_order_id: po.id, line_no: nextNo })
          .execute();
        nextNo += 10;
      }
    }
    await this.recalc(trx, po);
    const after = await this.lines(trx, po.id);
    await this.requisitions.refreshOrdered(trx, [
      ...existing.map((l) => l.requisition_line_id),
      ...after.map((l) => l.requisition_line_id),
    ]);
  }

  private async recalc(trx: Kysely<DB>, po: Po) {
    const lines = await this.lines(trx, po.id);
    const fresh = await trx
      .selectFrom('purchase_orders')
      .select(['vat_rate', 'fx_rate'])
      .where('id', '=', po.id)
      .executeTakeFirstOrThrow();
    // Totals follow the stored line totals (rounded per line, like the sheet).
    const subtotal = lines.reduce(
      (s, l) => s.plus(new Decimal(l.quantity).times(l.unit_price).toDecimalPlaces(2)),
      new Decimal(0),
    );
    for (const l of lines) {
      const total = new Decimal(l.quantity).times(l.unit_price).toFixed(2);
      if (total !== new Decimal(l.line_total).toFixed(2))
        await trx
          .updateTable('purchase_order_lines')
          .set({ line_total: total })
          .where('id', '=', l.id)
          .execute();
    }
    const vat = subtotal.times(fresh.vat_rate).div(100).toDecimalPlaces(2);
    await trx
      .updateTable('purchase_orders')
      .set({
        subtotal: subtotal.toFixed(2),
        vat_amount: vat.toFixed(2),
        total: subtotal.plus(vat).toFixed(2),
        total_base: subtotal.times(fresh.fx_rate).toFixed(2),
      })
      .where('id', '=', po.id)
      .execute();
  }

  private async materialFields(executor: Kysely<DB>, po: Po) {
    const lines = await this.lines(executor, po.id);
    return {
      revision: po.revision,
      supplier_id: po.supplier_id,
      warehouse_id: po.warehouse_id,
      currency: po.currency,
      fx_rate: new Decimal(po.fx_rate).toString(),
      vat_rate: new Decimal(po.vat_rate).toString(),
      expected_delivery: po.expected_delivery,
      incoterms: po.incoterms,
      payment_terms: po.payment_terms,
      delivery_address: po.delivery_address,
      notes: po.notes,
      // Left out while empty, so approvals given before the field existed still match.
      single_source_reason: po.single_source_reason ?? undefined,
      lines: lines.map((l) => ({
        line_no: l.line_no,
        product_id: l.product_id,
        description: l.description,
        quantity: new Decimal(l.quantity).toString(),
        uom: l.uom,
        unit_price: new Decimal(l.unit_price).toString(),
        expected_delivery: l.expected_delivery,
      })),
    };
  }

  /**
   * PUR-2: from the set amount (AED, before VAT) a PO needs quotes from the
   * set number of suppliers, recorded on its RFQ, or a written single-source
   * reason that the approvers see.
   */
  private async assertSourced(executor: Kysely<DB>, companyId: string, po: Po) {
    const rules = await this.purchasing.get(companyId, executor);
    const value = new Decimal(po.total_base);
    if (value.lt(rules.quotes_required_from) || po.single_source_reason?.trim()) return;
    const quotes = po.rfq_id
      ? Number(
          (
            await executor
              .selectFrom('rfq_suppliers')
              .select((eb) => eb.fn.countAll<number>().as('n'))
              .where('rfq_id', '=', po.rfq_id)
              .where('status', 'in', ['quoted', 'awarded', 'not_awarded'])
              .executeTakeFirstOrThrow()
          ).n,
        )
      : 0;
    if (quotes >= rules.min_quotes) return;
    throw new UnprocessableEntityException(
      `This PO is AED ${value.toFixed(2)} before VAT. From AED ${new Decimal(rules.quotes_required_from).toFixed(2)} a PO needs quotes from ${rules.min_quotes} suppliers (${po.rfq_id ? `its RFQ has ${quotes}` : 'it has no RFQ'}), or a written single-source reason.`,
    );
  }

  private async assertApproved(executor: Kysely<DB>, po: Po) {
    const check = await this.approvals.check(
      po.company_id,
      'purchase_order',
      po.id,
      await this.materialFields(executor, po),
      executor,
    );
    if (!check.approved)
      throw new ConflictException(
        check.reason === 'changed_since_approval'
          ? 'The PO changed after it was approved. Submit it for approval again.'
          : `The PO is not approved (${check.reason.replace('_', ' ')})`,
      );
  }

  private lines(executor: Kysely<DB>, id: string) {
    return executor
      .selectFrom('purchase_order_lines')
      .selectAll()
      .where('purchase_order_id', '=', id)
      .orderBy('line_no')
      .execute();
  }

  private async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const po = await executor
      .selectFrom('purchase_orders')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!po) throw new NotFoundException('Purchase order not found');
    return po;
  }
}
