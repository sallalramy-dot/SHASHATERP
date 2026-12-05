import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { z } from 'zod';
import { CompanyId, Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { Inject } from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import { day, num, positive, text } from '../procurement/procurement.controller';
import type { UploadedFile as UploadedFileType } from '../documents/documents.service';
import { AdjustmentsService } from './adjustments.service';
import { type Label, payloads, zpl } from './labels';
import { ReceiptsService } from './receipts.service';
import { StockService } from './stock.service';
import { WarehousesService } from './warehouses.service';

const uuid = z.string().uuid();
const putAwayBody = z.object({ toLocationId: z.string().uuid().nullable().optional() });
const inventorySettingsBody = z.object({
  inspectCategories: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
  inspectProjectGoods: z.boolean().optional(),
});
const code = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/, 'letters, digits and - (max 30)');
const signed = z
  .string()
  .trim()
  .regex(/^-?\d{1,12}(\.\d{1,4})?$/, 'number with up to 4 decimals')
  .refine((v) => Number(v) !== 0, 'cannot be zero');

const locationBody = z.object({
  code,
  name: text(200),
  kind: z.enum(['receiving', 'storage', 'quarantine', 'rejected', 'shipping']).optional(),
  zone: text(30),
  rack: text(30),
  shelf: text(30),
  bin: text(30),
});
const stockLine = {
  productId: uuid,
  quantity: positive(12, 4),
  lotId: uuid.nullable().optional(),
  serialIds: z.array(uuid).max(1000).optional(),
};
const receiptBody = z.object({
  purchaseOrderId: uuid,
  receivedAt: z.string().datetime().nullable().optional(),
  deliveryNote: text(100),
  notes: text(2000),
  landedCosts: z
    .array(
      z.object({
        kind: z.enum(['freight', 'duty', 'clearance', 'insurance', 'other']),
        amount: num(12, 2),
      }),
    )
    .max(20)
    .optional(),
  lines: z
    .array(
      z.object({
        purchaseOrderLineId: uuid,
        quantity: positive(12, 4),
        locationId: uuid.nullable().optional(),
        lotNo: text(60),
        supplierLot: text(60),
        expiryDate: day,
        serialNos: z.array(z.string().trim().min(1).max(80)).max(1000).optional(),
      }),
    )
    .min(1)
    .max(500),
});
const inspectBody = z.object({
  acceptedQty: num(12, 4),
  rejectedQty: num(12, 4),
  rejectedSerialNos: z.array(z.string().trim().min(1).max(80)).max(1000).optional(),
  toLocationId: uuid.nullable().optional(),
  notes: text(2000),
});
const returnBody = z.object({
  quantity: positive(12, 4),
  serialNos: z.array(z.string().trim().min(1).max(80)).max(1000).optional(),
  reason: text(1000),
});
const transferBody = z.object({
  notes: text(2000),
  lines: z
    .array(z.object({ ...stockLine, fromLocationId: uuid, toLocationId: uuid }))
    .min(1)
    .max(500),
});
const issueBody = z.object({
  salesOrderId: uuid.nullable().optional(),
  projectReference: text(100),
  issuedTo: text(200),
  deliveryAddress: text(1000),
  notes: text(2000),
  lines: z
    .array(
      z.object({ ...stockLine, locationId: uuid, salesOrderLineId: uuid.nullable().optional() }),
    )
    .min(1)
    .max(500),
});
// Signed delivery notes are photos or scans; the configured limit is checked in the service.
const podUpload = FileInterceptor('file', {
  limits: { fileSize: Number(process.env.DOCUMENT_MAX_BYTES ?? 50 * 1024 * 1024) + 1, files: 1 },
});
const podBody = z.object({
  receivedByName: z.string().trim().min(1).max(200),
  receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD'),
});
const reserveBody = z.object({
  productId: uuid,
  warehouseId: uuid,
  quantity: positive(12, 4),
  salesOrderLineId: uuid.nullable().optional(),
  notes: text(1000),
});
const adjLine = z.object({
  productId: uuid,
  locationId: uuid,
  lotNo: text(60),
  serialNo: text(80),
  quantityChange: signed,
  unitCost: num(12, 6).nullable().optional(),
  notes: text(500),
});
const adjCreate = z.object({
  warehouseId: uuid,
  reason: z.string().trim().min(3).max(500),
  lines: z.array(adjLine).min(1).max(500),
});
const adjUpdate = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
  lines: z.array(adjLine).min(1).max(500).optional(),
});
const countCreate = z.object({
  warehouseId: uuid,
  locationId: uuid.nullable().optional(),
  notes: text(1000),
});
const countLines = z.object({
  lines: z
    .array(
      z.object({
        productId: uuid,
        locationId: uuid,
        lotNo: text(60),
        countedQty: num(12, 4),
      }),
    )
    .min(1)
    .max(2000),
});
const reorderBody = z.object({
  productId: uuid,
  warehouseId: uuid,
  minQty: num(12, 4),
  reorderQty: positive(12, 4),
  isActive: z.boolean().optional(),
});

@Controller()
export class InventoryController {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly warehouses: WarehousesService,
    private readonly stock: StockService,
    private readonly receipts: ReceiptsService,
    private readonly adjustments: AdjustmentsService,
  ) {}

  // Warehouses and locations -----------------------------------------------

  @Get('warehouses')
  @RequirePermissions('inventory.stock.read')
  listWarehouses(@CompanyId() companyId: string) {
    return this.warehouses.list(companyId);
  }

  @Get('warehouses/:id')
  @RequirePermissions('inventory.stock.read')
  getWarehouse(@CompanyId() companyId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.warehouses.get(companyId, id);
  }

  @Post('warehouses')
  @RequirePermissions('inventory.warehouses.manage')
  createWarehouse(
    @Ctx() ctx: RequestContext,
    @Body(
      zbody(
        z.object({
          code,
          name: z.string().trim().min(1).max(200),
          siteId: uuid.nullable().optional(),
        }),
      ),
    )
    body: { code: string; name: string; siteId?: string | null },
  ) {
    return this.warehouses.create(ctx, body);
  }

  @Patch('warehouses/:id')
  @RequirePermissions('inventory.warehouses.manage')
  updateWarehouse(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        z.object({
          name: z.string().trim().min(1).max(200).optional(),
          siteId: uuid.nullable().optional(),
          isActive: z.boolean().optional(),
        }),
      ),
    )
    body: { name?: string; siteId?: string | null; isActive?: boolean },
  ) {
    return this.warehouses.update(ctx, id, {
      ...(body.name !== undefined && { name: body.name }),
      ...(body.siteId !== undefined && { site_id: body.siteId }),
      ...(body.isActive !== undefined && { is_active: body.isActive }),
    });
  }

  @Post('warehouses/:id/locations')
  @RequirePermissions('inventory.warehouses.manage')
  addLocation(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(locationBody)) body: z.infer<typeof locationBody>,
  ) {
    return this.warehouses.addLocation(ctx, id, body);
  }

  @Patch('locations/:id')
  @RequirePermissions('inventory.warehouses.manage')
  updateLocation(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(
      zbody(
        locationBody
          .omit({ code: true, kind: true })
          .extend({ isActive: z.boolean().optional() })
          .partial(),
      ),
    )
    body: Partial<z.infer<typeof locationBody>> & { isActive?: boolean },
  ) {
    const { isActive, ...rest } = body;
    return this.warehouses.updateLocation(ctx, id, {
      ...rest,
      ...(isActive !== undefined && { is_active: isActive }),
    });
  }

  @Get('reorder-rules')
  @RequirePermissions('inventory.stock.read')
  reorderRules(@CompanyId() companyId: string) {
    return this.warehouses.listReorderRules(companyId);
  }

  @Put('reorder-rules')
  @RequirePermissions('inventory.warehouses.manage')
  saveReorderRule(
    @Ctx() ctx: RequestContext,
    @Body(zbody(reorderBody)) body: z.infer<typeof reorderBody>,
  ) {
    return this.warehouses.upsertReorderRule(ctx, body);
  }

  // Stock enquiries --------------------------------------------------------

  @Get('stock')
  @RequirePermissions('inventory.stock.read')
  summary(
    @Ctx() ctx: RequestContext,
    @Query('warehouseId') warehouseId?: string,
    @Query('search') search?: string,
    @Query('productId') productId?: string,
  ) {
    return this.stock.summary(ctx, { warehouseId, search, productId });
  }

  @Get('stock/balances')
  @RequirePermissions('inventory.stock.read')
  balances(
    @Ctx() ctx: RequestContext,
    @Query('warehouseId') warehouseId?: string,
    @Query('locationId') locationId?: string,
    @Query('productId') productId?: string,
    @Query('search') search?: string,
  ) {
    return this.stock.balances(ctx, { warehouseId, locationId, productId, search });
  }

  @Get('stock/moves')
  @RequirePermissions('inventory.stock.read')
  moves(
    @Ctx() ctx: RequestContext,
    @Query('productId') productId?: string,
    @Query('locationId') locationId?: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('sourceType') sourceType?: string,
    @Query('sourceId') sourceId?: string,
    @Query('lotId') lotId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.stock.moves(ctx, {
      productId,
      locationId,
      warehouseId,
      sourceType,
      sourceId,
      lotId,
      limit: limit ? Number(limit) || undefined : undefined,
    });
  }

  @Get('stock/lots')
  @RequirePermissions('inventory.stock.read')
  lots(@Ctx() ctx: RequestContext, @Query('productId') productId?: string) {
    return this.stock.lots(ctx, productId);
  }

  @Get('stock/serials')
  @RequirePermissions('inventory.stock.read')
  serials(
    @Ctx() ctx: RequestContext,
    @Query('productId') productId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.stock.serials(ctx, { productId, status, search });
  }

  @Get('stock/serials/:id')
  @RequirePermissions('inventory.stock.read')
  serial(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.stock.serial(ctx, id);
  }

  @Get('stock/scan')
  @RequirePermissions('inventory.stock.read')
  scan(@Ctx() ctx: RequestContext, @Query('code') code = '') {
    return this.stock.scan(ctx, code);
  }

  /**
   * Labels for locations, products, lots or serials: JSON (QR payloads, for
   * the web app to print) or ZPL for label printers (?format=zpl).
   */
  @Get('stock/labels')
  @RequirePermissions('inventory.stock.read')
  async labels(
    @CompanyId() companyId: string,
    @Res() res: Response,
    @Query('type') type: string,
    @Query('ids') idList = '',
    @Query('format') format = 'json',
  ) {
    const ids = idList
      .split(',')
      .filter((x) => /^[0-9a-f-]{36}$/i.test(x))
      .slice(0, 500);
    if (!ids.length) throw new NotFoundException('Give the ids to label');
    let labels: Label[] = [];
    if (type === 'location') {
      const rows = await this.db
        .selectFrom('locations as l')
        .innerJoin('warehouses as w', 'w.id', 'l.warehouse_id')
        .select(['l.barcode', 'l.code', 'l.name', 'w.code as warehouse_code'])
        .where('l.company_id', '=', companyId)
        .where('l.id', 'in', ids)
        .orderBy('l.code')
        .execute();
      labels = rows.map((r) => ({
        payload: r.barcode,
        title: `${r.warehouse_code} ${r.code}`,
        subtitle: r.name,
      }));
    } else if (type === 'product') {
      const rows = await this.db
        .selectFrom('products')
        .select(['sku', 'name', 'barcode'])
        .where('company_id', '=', companyId)
        .where('id', 'in', ids)
        .execute();
      labels = rows.map((r) => ({
        payload: r.barcode ?? payloads.product(r.sku),
        title: r.sku,
        subtitle: r.name,
      }));
    } else if (type === 'lot') {
      const rows = await this.db
        .selectFrom('lots as l')
        .innerJoin('products as p', 'p.id', 'l.product_id')
        .select(['l.lot_no', 'l.expiry_date', 'p.sku', 'p.name'])
        .where('l.company_id', '=', companyId)
        .where('l.id', 'in', ids)
        .execute();
      labels = rows.map((r) => ({
        payload: payloads.lot(r.sku, r.lot_no),
        title: `${r.sku} · Lot ${r.lot_no}`,
        subtitle: r.expiry_date ? `Expires ${r.expiry_date}` : r.name,
      }));
    } else if (type === 'serial') {
      const rows = await this.db
        .selectFrom('serials as s')
        .innerJoin('products as p', 'p.id', 's.product_id')
        .select(['s.serial_no', 'p.sku', 'p.name'])
        .where('s.company_id', '=', companyId)
        .where('s.id', 'in', ids)
        .execute();
      labels = rows.map((r) => ({
        payload: payloads.serial(r.sku, r.serial_no),
        title: `S/N ${r.serial_no}`,
        subtitle: `${r.sku} ${r.name}`,
      }));
    } else throw new NotFoundException('Label type is location, product, lot or serial');
    if (format === 'zpl') {
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.setHeader('content-disposition', `attachment; filename="labels-${type}.zpl"`);
      res.send(zpl(labels));
      return;
    }
    res.json(labels);
  }

  // Goods receipts -----------------------------------------------------------

  @Get('goods-receipts')
  @RequirePermissions('inventory.stock.read')
  listReceipts(
    @Ctx() ctx: RequestContext,
    @Query('search') search?: string,
    @Query('purchaseOrderId') purchaseOrderId?: string,
    @Query('pendingInspection') pending?: string,
  ) {
    return this.receipts.list(ctx, {
      search,
      purchaseOrderId,
      pendingInspection: pending === 'true',
    });
  }

  @Get('goods-receipts/:id')
  @RequirePermissions('inventory.stock.read')
  getReceipt(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.get(ctx, id);
  }

  @Post('goods-receipts')
  @RequirePermissions('inventory.receipts.manage')
  receive(@Ctx() ctx: RequestContext, @Body(zbody(receiptBody)) body: z.infer<typeof receiptBody>) {
    return this.receipts.create(ctx, body);
  }

  @Post('goods-receipts/:id/lines/:lineId/inspect')
  @RequirePermissions('inventory.inspections.manage')
  inspect(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body(zbody(inspectBody)) body: z.infer<typeof inspectBody>,
  ) {
    return this.receipts.inspect(ctx, id, lineId, body);
  }

  @Post('goods-receipts/:id/put-away')
  @RequirePermissions('inventory.movements.manage')
  putAway(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(putAwayBody)) body: z.infer<typeof putAwayBody>,
  ) {
    return this.receipts.putAway(ctx, id, body.toLocationId);
  }

  @Get('inventory/settings')
  @RequirePermissions('inventory.stock.read')
  inventorySettings(@Ctx() ctx: RequestContext) {
    return this.receipts.inspectionRules(this.db, ctx.companyId!);
  }

  @Put('inventory/settings')
  @RequirePermissions('inventory.warehouses.manage')
  updateInventorySettings(
    @Ctx() ctx: RequestContext,
    @Body(zbody(inventorySettingsBody)) body: z.infer<typeof inventorySettingsBody>,
  ) {
    return this.receipts.updateInspectionRules(ctx, body);
  }

  @Post('goods-receipts/:id/lines/:lineId/return')
  @RequirePermissions('inventory.receipts.manage')
  returnToSupplier(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body(zbody(returnBody)) body: z.infer<typeof returnBody>,
  ) {
    return this.receipts.returnToSupplier(ctx, id, lineId, body);
  }

  // Transfers, reservations, issues -----------------------------------------

  @Get('stock-transfers')
  @RequirePermissions('inventory.stock.read')
  listTransfers(@Ctx() ctx: RequestContext) {
    return this.stock.listTransfers(ctx);
  }

  @Post('stock-transfers')
  @RequirePermissions('inventory.movements.manage')
  transfer(
    @Ctx() ctx: RequestContext,
    @Body(zbody(transferBody)) body: z.infer<typeof transferBody>,
  ) {
    return this.stock.transfer(ctx, body);
  }

  @Get('stock-reservations')
  @RequirePermissions('inventory.stock.read')
  listReservations(
    @Ctx() ctx: RequestContext,
    @Query('salesOrderId') salesOrderId?: string,
    @Query('productId') productId?: string,
    @Query('status') status?: string,
  ) {
    return this.stock.reservations(ctx, { salesOrderId, productId, status });
  }

  @Post('stock-reservations')
  @RequirePermissions('inventory.movements.manage')
  reserve(@Ctx() ctx: RequestContext, @Body(zbody(reserveBody)) body: z.infer<typeof reserveBody>) {
    return this.stock.reserve(ctx, body);
  }

  @Post('stock-reservations/:id/release')
  @RequirePermissions('inventory.movements.manage')
  release(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ notes: text(1000) }))) body: { notes?: string | null },
  ) {
    return this.stock.release(ctx, id, body.notes);
  }

  @Post('sales-orders/:id/reserve')
  @RequirePermissions('inventory.movements.manage', 'sales.orders.read')
  reserveForOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(z.object({ warehouseId: uuid }))) body: { warehouseId: string },
  ) {
    return this.stock.reserveForSalesOrder(ctx, id, body.warehouseId);
  }

  @Get('goods-issues')
  @RequirePermissions('inventory.stock.read')
  listIssues(@Ctx() ctx: RequestContext, @Query('salesOrderId') salesOrderId?: string) {
    return this.stock.listIssues(ctx, {
      salesOrderId:
        salesOrderId && /^[0-9a-f-]{36}$/i.test(salesOrderId) ? salesOrderId : undefined,
    });
  }

  @Get('goods-issues/:id')
  @RequirePermissions('inventory.stock.read')
  getIssue(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.stock.issueDoc(ctx, id);
  }

  @Get('goods-issues/:id/delivery-note')
  @RequirePermissions('inventory.stock.read')
  async deliveryNote(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const { buffer, fileName } = await this.stock.deliveryNotePdf(ctx, id);
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="${fileName}"`);
    res.setHeader('cache-control', 'no-store');
    res.end(buffer);
  }

  @Post('goods-issues/:id/proof-of-delivery')
  @RequirePermissions('inventory.movements.manage', 'documents.upload')
  @UseInterceptors(podUpload)
  proofOfDelivery(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: UploadedFileType | undefined,
    @Body(zbody(podBody)) body: z.infer<typeof podBody>,
  ) {
    return this.stock.recordProofOfDelivery(ctx, id, file, body);
  }

  @Post('goods-issues')
  @RequirePermissions('inventory.movements.manage')
  issue(@Ctx() ctx: RequestContext, @Body(zbody(issueBody)) body: z.infer<typeof issueBody>) {
    return this.stock.issue(ctx, body);
  }

  // Adjustments and counts ---------------------------------------------------

  @Get('stock-adjustments')
  @RequirePermissions('inventory.stock.read')
  listAdjustments(@Ctx() ctx: RequestContext, @Query('status') status?: string) {
    return this.adjustments.list(ctx, { status });
  }

  @Get('stock-adjustments/:id')
  @RequirePermissions('inventory.stock.read')
  getAdjustment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.get(ctx, id);
  }

  @Post('stock-adjustments')
  @RequirePermissions('inventory.adjustments.manage')
  createAdjustment(
    @Ctx() ctx: RequestContext,
    @Body(zbody(adjCreate)) body: z.infer<typeof adjCreate>,
  ) {
    return this.adjustments.create(ctx, body);
  }

  @Patch('stock-adjustments/:id')
  @RequirePermissions('inventory.adjustments.manage')
  updateAdjustment(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(adjUpdate)) body: z.infer<typeof adjUpdate>,
  ) {
    return this.adjustments.update(ctx, id, body);
  }

  @Post('stock-adjustments/:id/submit')
  @RequirePermissions('inventory.adjustments.manage', 'approvals.requests.submit')
  submitAdjustment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.submit(ctx, id);
  }

  @Post('stock-adjustments/:id/withdraw')
  @RequirePermissions('inventory.adjustments.manage')
  withdrawAdjustment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.withdraw(ctx, id);
  }

  @Post('stock-adjustments/:id/post')
  @RequirePermissions('inventory.adjustments.manage')
  postAdjustment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.post(ctx, id);
  }

  @Post('stock-adjustments/:id/cancel')
  @RequirePermissions('inventory.adjustments.manage')
  cancelAdjustment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.cancel(ctx, id);
  }

  @Get('stock-counts')
  @RequirePermissions('inventory.stock.read')
  listCounts(@Ctx() ctx: RequestContext) {
    return this.adjustments.listCounts(ctx);
  }

  @Get('stock-counts/:id')
  @RequirePermissions('inventory.stock.read')
  getCount(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.getCount(ctx, id);
  }

  @Post('stock-counts')
  @RequirePermissions('inventory.adjustments.manage')
  startCount(
    @Ctx() ctx: RequestContext,
    @Body(zbody(countCreate)) body: z.infer<typeof countCreate>,
  ) {
    return this.adjustments.startCount(ctx, body);
  }

  @Put('stock-counts/:id/lines')
  @RequirePermissions('inventory.adjustments.manage')
  recordCount(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(countLines)) body: z.infer<typeof countLines>,
  ) {
    return this.adjustments.recordCount(ctx, id, body.lines);
  }

  @Post('stock-counts/:id/complete')
  @RequirePermissions('inventory.adjustments.manage', 'approvals.requests.submit')
  completeCount(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.completeCount(ctx, id);
  }

  @Post('stock-counts/:id/cancel')
  @RequirePermissions('inventory.adjustments.manage')
  cancelCount(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.adjustments.cancelCount(ctx, id);
  }
}
