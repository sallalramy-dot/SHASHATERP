import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { toColumns } from '../../common/columns';
import { zbody } from '../../common/zod-validation.pipe';
import { ProcurementSettingsService } from './procurement-settings.service';
import { PurchaseOrdersService } from './purchase-orders.service';
import { RequisitionsService } from './requisitions.service';
import { RfqsService } from './rfqs.service';
import { SuppliersService } from './suppliers.service';

export const num = (int: number, scale: number) =>
  z
    .string()
    .trim()
    .regex(
      new RegExp(`^\\d{1,${int}}(\\.\\d{1,${scale}})?$`),
      `number with up to ${scale} decimals`,
    );
export const positive = (int: number, scale: number) =>
  num(int, scale).refine((v) => Number(v) > 0, 'must be above zero');
export const text = (max: number) => z.string().trim().max(max).nullable().optional();
export const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD')
  .nullable()
  .optional();
const currency = z.string().regex(/^[A-Z]{3}$/);
const uuid = z.string().uuid();

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------

const address = z.record(z.string().max(300)).optional();
const supplierBody = z.object({
  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/)
    .optional(),
  name: z.string().trim().min(1).max(200),
  nameAr: text(200),
  status: z.enum(['prospective', 'approved', 'on_hold', 'blocked']).optional(),
  category: text(100),
  country: text(100),
  // Any TRN is accepted: one that is not 15 digits is kept as printed, with the reason.
  vatTrn: z.string().trim().max(40).nullable().optional(),
  tradeLicenseNo: text(50),
  email: z.string().email().nullable().optional(),
  phone: text(50),
  website: text(200),
  address,
  contactName: text(200),
  contactEmail: z.string().email().nullable().optional(),
  contactPhone: text(50),
  currency: currency.optional(),
  paymentTerms: text(500),
  incoterms: text(200),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  bankDetails: z.record(z.string().max(200)).optional(),
  notes: text(4000),
});
const supplierMap = {
  code: 'code',
  name: 'name',
  nameAr: 'name_ar',
  status: 'status',
  category: 'category',
  country: 'country',
  vatTrn: 'vat_trn',
  tradeLicenseNo: 'trade_license_no',
  email: 'email',
  phone: 'phone',
  website: 'website',
  address: 'address',
  contactName: 'contact_name',
  contactEmail: 'contact_email',
  contactPhone: 'contact_phone',
  currency: 'currency',
  paymentTerms: 'payment_terms',
  incoterms: 'incoterms',
  leadTimeDays: 'lead_time_days',
  rating: 'rating',
  bankDetails: 'bank_details',
  notes: 'notes',
} as const;
const approveSupplierBody = z.object({ note: text(1000) });
const supplierItem = z.object({
  productId: uuid,
  supplierSku: text(100),
  unitPrice: num(12, 6),
  currency: currency.optional(),
  minOrderQty: num(12, 4).optional(),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
  isPreferred: z.boolean().optional(),
  validUntil: day,
});

// ---------------------------------------------------------------------------
// Requisitions
// ---------------------------------------------------------------------------

const reqLine = z.object({
  productId: uuid.nullable().optional(),
  description: text(2000),
  quantity: positive(12, 4),
  uom: text(10),
  estimatedUnitCost: num(12, 6).nullable().optional(),
  suggestedSupplierId: uuid.nullable().optional(),
  neededBy: day,
  salesOrderLineId: uuid.nullable().optional(),
  notes: text(1000),
});
const reqBody = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  neededBy: day,
  warehouseId: uuid.nullable().optional(),
  departmentId: uuid.nullable().optional(),
  salesOrderId: uuid.nullable().optional(),
  projectReference: text(100),
  notes: text(4000),
  lines: z.array(reqLine).max(500).optional(),
});
const reqCreate = reqBody.extend({ title: z.string().trim().min(1).max(300) });
const reason = z.object({ reason: text(1000) });

// ---------------------------------------------------------------------------
// RFQs
// ---------------------------------------------------------------------------

const rfqLine = z.object({
  productId: uuid.nullable().optional(),
  description: text(2000),
  quantity: positive(12, 4),
  uom: text(10),
  requisitionLineId: uuid.nullable().optional(),
});
const rfqCreate = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  requisitionId: uuid.nullable().optional(),
  responseDue: day,
  notes: text(4000),
  supplierIds: z.array(uuid).min(1).max(50),
  lines: z.array(rfqLine).max(500).optional(),
});
const rfqUpdate = rfqCreate.omit({ requisitionId: true }).partial();
const quoteBody = z.object({
  quoteReference: text(100),
  quoteDate: day,
  validUntil: day,
  currency,
  fxRate: positive(6, 6).nullable().optional(),
  leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
  paymentTerms: text(500),
  incoterms: text(200),
  notes: text(2000),
  lines: z
    .array(
      z.object({
        rfqLineId: uuid,
        unitPrice: num(12, 6),
        leadTimeDays: z.number().int().min(0).max(3650).nullable().optional(),
        notes: text(1000),
      }),
    )
    .max(500),
});
const awardBody = z.object({
  supplierId: uuid.nullable().optional(),
  lines: z
    .array(z.object({ rfqLineId: uuid, supplierId: uuid }))
    .max(500)
    .optional(),
  warehouseId: uuid.nullable().optional(),
  expectedDelivery: day,
});

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

const poLine = z.object({
  id: uuid.optional(),
  productId: uuid.nullable().optional(),
  supplierSku: text(100),
  description: text(2000),
  quantity: positive(12, 4),
  uom: text(10),
  unitPrice: num(12, 6).nullable().optional(),
  requisitionLineId: uuid.nullable().optional(),
  salesOrderLineId: uuid.nullable().optional(),
  expectedDelivery: day,
});
const poBody = z.object({
  supplierId: uuid.optional(),
  warehouseId: uuid.nullable().optional(),
  orderDate: day,
  expectedDelivery: day,
  currency: currency.optional(),
  fxRate: positive(6, 6).nullable().optional(),
  vatRate: num(2, 2).optional(),
  incoterms: text(200),
  paymentTerms: text(500),
  deliveryAddress: text(500),
  supplierReference: text(100),
  requisitionId: uuid.nullable().optional(),
  salesOrderId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  projectReference: text(100),
  notes: text(4000),
  internalNotes: text(4000),
  // Fewer quotes than the purchasing rule asks for (PUR-2): say why.
  singleSourceReason: z.string().trim().min(10).max(2000).nullable().optional(),
  lines: z.array(poLine).max(500).optional(),
});
const poCreate = poBody.extend({ supplierId: uuid });
const procurementSettingsBody = z.object({
  minQuotes: z.number().int().min(1).max(10).optional(),
  quotesRequiredFrom: num(16, 2).optional(),
});

@Controller()
export class ProcurementController {
  constructor(
    private readonly suppliers: SuppliersService,
    private readonly requisitions: RequisitionsService,
    private readonly rfqs: RfqsService,
    private readonly orders: PurchaseOrdersService,
    private readonly settings: ProcurementSettingsService,
  ) {}

  // Purchasing rules ----------------------------------------------------------

  @Get('procurement/settings')
  @RequirePermissions('procurement.orders.read')
  procurementSettings(@CompanyId() companyId: string) {
    return this.settings.get(companyId);
  }

  @Put('procurement/settings')
  @RequirePermissions('procurement.settings.manage')
  updateProcurementSettings(
    @Ctx() ctx: RequestContext,
    @Body(zbody(procurementSettingsBody)) body: z.infer<typeof procurementSettingsBody>,
  ) {
    return this.settings.update(ctx, body);
  }

  // Suppliers ---------------------------------------------------------------

  @Get('suppliers')
  @RequirePermissions('procurement.suppliers.read')
  listSuppliers(
    @CompanyId() companyId: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
  ) {
    return this.suppliers.list(companyId, { search, status });
  }

  @Get('suppliers/:id')
  @RequirePermissions('procurement.suppliers.read')
  getSupplier(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.suppliers.get(companyId, id);
  }

  /** Second-person check of changed bank details; finance, not purchasing. */
  @Post('suppliers/:id/verify-bank')
  @RequirePermissions('finance.settings.manage')
  verifySupplierBank(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ note: z.string().trim().min(3).max(500) })))
    body: { note: string },
  ) {
    return this.suppliers.verifyBank(ctx, id, body.note);
  }

  /** Finance puts a supplier on the approved vendor list (PUR-4). */
  @Post('suppliers/:id/approve')
  @HttpCode(200)
  @RequirePermissions('procurement.suppliers.approve')
  approveSupplier(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(approveSupplierBody)) body: z.infer<typeof approveSupplierBody>,
  ) {
    return this.suppliers.approve(ctx, id, body.note);
  }

  @Post('suppliers')
  @RequirePermissions('procurement.suppliers.manage')
  createSupplier(
    @Ctx() ctx: RequestContext,
    @Body(zbody(supplierBody)) body: z.infer<typeof supplierBody>,
  ) {
    return this.suppliers.create(ctx, toColumns(body, supplierMap));
  }

  @Patch('suppliers/:id')
  @RequirePermissions('procurement.suppliers.manage')
  updateSupplier(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(supplierBody.omit({ code: true }).partial()))
    body: Partial<z.infer<typeof supplierBody>>,
  ) {
    return this.suppliers.update(ctx, id, toColumns(body, supplierMap));
  }

  @Put('suppliers/:id/items')
  @RequirePermissions('procurement.suppliers.manage')
  upsertSupplierItem(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(supplierItem)) body: z.infer<typeof supplierItem>,
  ) {
    return this.suppliers.upsertItem(ctx, id, body);
  }

  @Delete('suppliers/:id/items/:itemId')
  @RequirePermissions('procurement.suppliers.manage')
  removeSupplierItem(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ) {
    return this.suppliers.removeItem(ctx, id, itemId);
  }

  // Requisitions ------------------------------------------------------------

  @Get('purchase-requisitions')
  @RequirePermissions('procurement.requisitions.read')
  listRequisitions(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('salesOrderId') salesOrderId?: string,
  ) {
    return this.requisitions.list(ctx, { status, search, salesOrderId });
  }

  @Get('purchase-requisitions/reorder-suggestions')
  @RequirePermissions('procurement.requisitions.read', 'inventory.stock.read')
  reorderSuggestions(@CompanyId() companyId: string, @Query('warehouseId') warehouseId?: string) {
    return this.requisitions.reorderSuggestions(companyId, warehouseId);
  }

  @Get('purchase-requisitions/:id')
  @RequirePermissions('procurement.requisitions.read')
  getRequisition(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.requisitions.get(ctx, id);
  }

  @Post('purchase-requisitions')
  @RequirePermissions('procurement.requisitions.manage')
  createRequisition(
    @Ctx() ctx: RequestContext,
    @Body(zbody(reqCreate)) body: z.infer<typeof reqCreate>,
  ) {
    return this.requisitions.create(ctx, body);
  }

  @Post('purchase-requisitions/from-reorder')
  @RequirePermissions('procurement.requisitions.manage', 'inventory.stock.read')
  requisitionFromReorder(
    @Ctx() ctx: RequestContext,
    @Body(zbody(z.object({ warehouseId: uuid }))) body: { warehouseId: string },
  ) {
    return this.requisitions.fromReorder(ctx, body.warehouseId);
  }

  @Get('sales-orders/:id/material-demand')
  @RequirePermissions('procurement.requisitions.read', 'sales.orders.read')
  async materialDemand(
    @CompanyId() companyId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('explodeBoms') explode?: string,
  ) {
    const d = await this.requisitions.salesOrderDemand(companyId, id, explode !== 'false');
    return d.lines;
  }

  @Post('sales-orders/:id/requisition')
  @RequirePermissions('procurement.requisitions.manage', 'sales.orders.read')
  requisitionFromSalesOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          warehouseId: uuid.nullable().optional(),
          neededBy: day,
          explodeBoms: z.boolean().optional(),
        }),
      ),
    )
    body: { warehouseId?: string | null; neededBy?: string | null; explodeBoms?: boolean },
  ) {
    return this.requisitions.fromSalesOrder(ctx, id, body);
  }

  @Patch('purchase-requisitions/:id')
  @RequirePermissions('procurement.requisitions.manage')
  updateRequisition(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reqBody)) body: z.infer<typeof reqBody>,
  ) {
    return this.requisitions.update(ctx, id, body);
  }

  @Post('purchase-requisitions/:id/submit')
  @RequirePermissions('procurement.requisitions.manage', 'approvals.requests.submit')
  submitRequisition(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.requisitions.submit(ctx, id);
  }

  @Post('purchase-requisitions/:id/withdraw')
  @RequirePermissions('procurement.requisitions.manage')
  withdrawRequisition(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.requisitions.withdraw(ctx, id);
  }

  @Post('purchase-requisitions/:id/cancel')
  @RequirePermissions('procurement.requisitions.manage')
  cancelRequisition(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reason)) body: z.infer<typeof reason>,
  ) {
    return this.requisitions.cancel(ctx, id, body.reason);
  }

  @Post('purchase-requisitions/:id/purchase-order')
  @RequirePermissions('procurement.orders.manage')
  poFromRequisition(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          supplierId: uuid.nullable().optional(),
          lineIds: z.array(uuid).max(500).optional(),
          warehouseId: uuid.nullable().optional(),
        }),
      ),
    )
    body: { supplierId?: string | null; lineIds?: string[]; warehouseId?: string | null },
  ) {
    return this.orders.fromRequisition(ctx, id, body);
  }

  // RFQs --------------------------------------------------------------------

  @Get('rfqs')
  @RequirePermissions('procurement.rfqs.read')
  listRfqs(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.rfqs.list(ctx, { status, search });
  }

  @Get('rfqs/:id')
  @RequirePermissions('procurement.rfqs.read')
  getRfq(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.rfqs.get(ctx, id);
  }

  @Get('rfqs/:id/comparison')
  @RequirePermissions('procurement.rfqs.read')
  compareRfq(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.rfqs.comparison(ctx, id);
  }

  @Post('rfqs')
  @RequirePermissions('procurement.rfqs.manage')
  createRfq(@Ctx() ctx: RequestContext, @Body(zbody(rfqCreate)) body: z.infer<typeof rfqCreate>) {
    return this.rfqs.create(ctx, body);
  }

  @Patch('rfqs/:id')
  @RequirePermissions('procurement.rfqs.manage')
  updateRfq(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(rfqUpdate)) body: z.infer<typeof rfqUpdate>,
  ) {
    return this.rfqs.update(ctx, id, body);
  }

  @Post('rfqs/:id/sent')
  @RequirePermissions('procurement.rfqs.manage')
  markRfqSent(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.rfqs.markSent(ctx, id);
  }

  @Put('rfqs/:id/quotes/:supplierId')
  @RequirePermissions('procurement.rfqs.manage')
  recordQuote(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Body(zbody(quoteBody)) body: z.infer<typeof quoteBody>,
  ) {
    return this.rfqs.recordQuote(ctx, id, supplierId, body);
  }

  @Post('rfqs/:id/quotes/:supplierId/decline')
  @RequirePermissions('procurement.rfqs.manage')
  declineQuote(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('supplierId', ParseUUIDPipe) supplierId: string,
    @Body(zbody(z.object({ notes: text(1000) }))) body: { notes?: string | null },
  ) {
    return this.rfqs.decline(ctx, id, supplierId, body.notes);
  }

  @Post('rfqs/:id/award')
  @RequirePermissions('procurement.rfqs.manage', 'procurement.orders.manage')
  awardRfq(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(awardBody)) body: z.infer<typeof awardBody>,
  ) {
    return this.rfqs.award(ctx, id, body);
  }

  @Post('rfqs/:id/cancel')
  @RequirePermissions('procurement.rfqs.manage')
  cancelRfq(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.rfqs.cancel(ctx, id);
  }

  // Purchase orders ---------------------------------------------------------

  @Get('purchase-orders')
  @RequirePermissions('procurement.orders.read')
  listOrders(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('supplierId') supplierId?: string,
    @Query('search') search?: string,
    @Query('receivable') receivable?: string,
  ) {
    return this.orders.list(ctx, { status, supplierId, search, receivable: receivable === 'true' });
  }

  @Get('purchase-orders/:id')
  @RequirePermissions('procurement.orders.read')
  getOrder(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.get(ctx, id);
  }

  @Get('purchase-orders/:id/pdf')
  @RequirePermissions('procurement.orders.read')
  async orderPdf(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.orders.pdf(ctx, id);
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="${fileName}"`);
    res.send(buffer);
  }

  @Post('purchase-orders')
  @RequirePermissions('procurement.orders.manage')
  createOrder(@Ctx() ctx: RequestContext, @Body(zbody(poCreate)) body: z.infer<typeof poCreate>) {
    return this.orders.create(ctx, body);
  }

  @Patch('purchase-orders/:id')
  @RequirePermissions('procurement.orders.manage')
  updateOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(poBody)) body: z.infer<typeof poBody>,
  ) {
    return this.orders.update(ctx, id, body);
  }

  @Post('purchase-orders/:id/submit')
  @RequirePermissions('procurement.orders.manage', 'approvals.requests.submit')
  submitOrder(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.submit(ctx, id);
  }

  @Post('purchase-orders/:id/withdraw')
  @RequirePermissions('procurement.orders.manage')
  withdrawOrder(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.withdraw(ctx, id);
  }

  @Post('purchase-orders/:id/issue')
  @RequirePermissions('procurement.orders.manage')
  issueOrder(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.issue(ctx, id);
  }

  @Post('purchase-orders/:id/revise')
  @RequirePermissions('procurement.orders.manage')
  reviseOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reason)) body: z.infer<typeof reason>,
  ) {
    return this.orders.revise(ctx, id, body.reason);
  }

  @Post('purchase-orders/:id/cancel')
  @RequirePermissions('procurement.orders.manage')
  cancelOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reason)) body: z.infer<typeof reason>,
  ) {
    return this.orders.cancel(ctx, id, body.reason);
  }

  @Post('purchase-orders/:id/close')
  @RequirePermissions('procurement.orders.manage')
  closeOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reason)) body: z.infer<typeof reason>,
  ) {
    return this.orders.close(ctx, id, body.reason);
  }
}
