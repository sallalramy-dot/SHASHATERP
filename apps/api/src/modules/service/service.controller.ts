import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { partsBody } from '../maintenance/maintenance.controller';
import { day, num, positive, text } from '../procurement/procurement.controller';
import { ServiceService } from './service.service';
import { reportPeriod } from '../../common/query-dates';

const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD');
const datetime = z.string().datetime({ offset: true });
const tp = z.enum(['P1', 'P2', 'P3', 'P4']);
const coverage = z.enum(['warranty', 'extended_warranty', 'chargeable', 'goodwill']);
const target = z.object({
  response: z.number().positive().max(2160),
  resolution: z.number().positive().max(8760),
});
const code = (s: string) =>
  s
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '')
    .slice(0, 20);

const slaBody = z.object({
  name: z.string().trim().min(1).max(100),
  targets: z.object({
    P1: target.optional(),
    P2: target.optional(),
    P3: target.optional(),
    P4: target.optional(),
  }),
  workingDaysOnly: z.boolean().optional(),
  isActive: z.boolean().optional(),
});
const warrantyBody = z.object({
  name: z.string().trim().min(1).max(100),
  months: z.number().int().min(0).max(240),
  coversParts: z.boolean().optional(),
  coversLabour: z.boolean().optional(),
  coversOnsite: z.boolean().optional(),
  slaId: optUuid,
  isDefault: z.boolean().optional(),
  isActive: z.boolean().optional(),
});
const assetBody = z.object({
  customerId: uuid,
  productId: uuid,
  serialId: optUuid,
  serialNo: text(100),
  quantity: positive(10, 4).optional(),
  salesOrderId: optUuid,
  projectId: optUuid,
  siteName: text(200),
  siteAddress: text(500),
  installedOn: day,
  warrantyPolicyId: optUuid,
  warrantyStart: day,
  notes: text(2000),
});
const assetPatch = z.object({
  siteName: text(200),
  siteAddress: text(500),
  installedOn: day,
  extendedWarrantyEnd: day,
  slaId: optUuid,
  status: z.enum(['active', 'decommissioned']).optional(),
  notes: text(2000),
});
const fromSoBody = z.object({
  installedOn: day,
  siteName: text(200),
  siteAddress: text(500),
  warrantyPolicyId: optUuid,
});
const ticketBody = z.object({
  customerId: optUuid,
  installedAssetId: optUuid,
  serialNo: text(100),
  contactName: text(200),
  contactPhone: text(50),
  contactEmail: z.string().email().nullable().optional(),
  channel: z.enum(['phone', 'email', 'portal', 'site', 'whatsapp', 'other']).optional(),
  category: z
    .enum(['fault', 'installation', 'maintenance', 'training', 'inquiry', 'complaint'])
    .optional(),
  priority: tp.optional(),
  subject: z.string().trim().min(3).max(200),
  description: text(4000),
  coverage: coverage.nullable().optional(),
  assignedTo: optUuid,
});
const ticketPatch = z.object({
  status: z
    .enum([
      'new',
      'assigned',
      'in_progress',
      'waiting_customer',
      'waiting_parts',
      'resolved',
      'closed',
      'cancelled',
    ])
    .optional(),
  assignedTo: optUuid,
  priority: tp.optional(),
  resolution: text(4000),
  rootCause: text(2000),
  coverage: coverage.optional(),
});
const noteBody = z.object({
  body: z.string().trim().min(1).max(4000),
  customerVisible: z.boolean().optional(),
});
const visitBody = z.object({
  engineerId: optUuid,
  scheduledStart: datetime,
  scheduledEnd: datetime.nullable().optional(),
});
const visitDone = z.object({
  checkIn: datetime,
  checkOut: datetime,
  workDone: z.string().trim().min(3).max(4000),
  customerSignoff: text(200),
});
const invoiceBody = z.object({
  labourRate: num(8, 2),
  partsMargin: z
    .string()
    .regex(/^0(\.\d{1,4})?$/)
    .optional(),
  extraLines: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(300),
        quantity: positive(10, 4),
        unitPrice: num(12, 2),
      }),
    )
    .max(50)
    .optional(),
});
const rmaBody = z.object({
  ticketId: optUuid,
  installedAssetId: optUuid,
  customerId: optUuid,
  productId: optUuid,
  serialNo: text(100),
  quantity: positive(10, 4).optional(),
  reason: z.string().trim().min(3).max(2000),
  resolution: z.enum(['repair', 'replace', 'credit', 'reject']),
  estimatedValue: num(12, 2).optional(),
  coverage: coverage.nullable().optional(),
});
const receiveBody = z.object({
  receivedOn: date,
  condition: text(1000),
  custodyLocation: text(200),
});
const repairBody = z.object({
  diagnosis: z.string().trim().min(3).max(4000),
  workPerformed: text(4000),
  labourHours: num(4, 2).optional(),
  result: z.enum(['repaired', 'no_fault_found', 'beyond_repair']),
  testPassed: z.boolean().nullable().optional(),
  completedOn: date,
  parts: partsBody.shape.parts.optional(),
});
const completeRma = z.object({
  outcome: z.enum([
    'repaired',
    'replaced',
    'credited',
    'no_fault_found',
    'beyond_repair',
    'returned_unrepaired',
  ]),
  replacement: z
    .object({ productId: optUuid, locationId: uuid, serialId: optUuid, lotId: optUuid })
    .nullable()
    .optional(),
  creditInvoiceId: optUuid,
  creditAmount: positive(12, 2).nullable().optional(),
  shippedBackOn: day,
});

@Controller('service')
export class ServiceController {
  constructor(private readonly service: ServiceService) {}

  @Get('slas')
  @RequirePermissions('service.read')
  slas(@Ctx() ctx: RequestContext) {
    return this.service.slas(ctx);
  }

  @Put('slas/:code')
  @RequirePermissions('service.settings.manage')
  saveSla(
    @Ctx() ctx: RequestContext,
    @Param('code') c: string,
    @Body(zbody(slaBody)) body: z.infer<typeof slaBody>,
  ) {
    return this.service.saveSla(ctx, code(c), body);
  }

  @Get('warranty-policies')
  @RequirePermissions('service.read')
  policies(@Ctx() ctx: RequestContext) {
    return this.service.warrantyPolicies(ctx);
  }

  @Put('warranty-policies/:code')
  @RequirePermissions('service.settings.manage')
  savePolicy(
    @Ctx() ctx: RequestContext,
    @Param('code') c: string,
    @Body(zbody(warrantyBody)) body: z.infer<typeof warrantyBody>,
  ) {
    return this.service.saveWarrantyPolicy(ctx, code(c), body);
  }

  @Get('assets')
  @RequirePermissions('service.read')
  assets(
    @Ctx() ctx: RequestContext,
    @Query('customerId') customerId?: string,
    @Query('search') search?: string,
    @Query('status') status?: string,
    @Query('warranty') warranty?: 'active' | 'expiring' | 'expired',
  ) {
    return this.service.assets(ctx, { customerId, search, status, warranty });
  }

  @Get('assets/:id')
  @RequirePermissions('service.read')
  asset(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.asset(ctx, id);
  }

  @Post('assets')
  @RequirePermissions('service.manage')
  createAsset(@Ctx() ctx: RequestContext, @Body(zbody(assetBody)) body: z.infer<typeof assetBody>) {
    return this.service.createAsset(ctx, body);
  }

  @Patch('assets/:id')
  @RequirePermissions('service.manage')
  updateAsset(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(assetPatch)) body: z.infer<typeof assetPatch>,
  ) {
    return this.service.updateAsset(ctx, id, body);
  }

  @Post('assets/from-sales-order/:salesOrderId')
  @RequirePermissions('service.manage')
  fromSo(
    @Ctx() ctx: RequestContext,
    @Param('salesOrderId', ParseUUIDPipe) soId: string,
    @Body(zbody(fromSoBody)) body: z.infer<typeof fromSoBody>,
  ) {
    return this.service.fromSalesOrder(ctx, soId, body);
  }

  @Get('tickets')
  @RequirePermissions('service.read')
  tickets(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('open') open?: string,
    @Query('customerId') customerId?: string,
    @Query('assignedTo') assignedTo?: string,
    @Query('breached') breached?: string,
    @Query('mine') mine?: string,
  ) {
    return this.service.tickets(ctx, {
      status,
      open: open === 'true',
      customerId,
      assignedTo,
      breached: breached === 'true',
      mine: mine === 'true',
    });
  }

  @Get('tickets/:id')
  @RequirePermissions('service.read')
  ticket(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.ticket(ctx, id);
  }

  @Post('tickets')
  @RequirePermissions('service.read')
  createTicket(
    @Ctx() ctx: RequestContext,
    @Body(zbody(ticketBody)) body: z.infer<typeof ticketBody>,
  ) {
    return this.service.createTicket(ctx, body);
  }

  @Patch('tickets/:id')
  @RequirePermissions('service.read')
  updateTicket(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(ticketPatch)) body: z.infer<typeof ticketPatch>,
  ) {
    return this.service.updateTicket(ctx, id, body);
  }

  @Post('tickets/:id/notes')
  @RequirePermissions('service.read')
  note(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(noteBody)) body: z.infer<typeof noteBody>,
  ) {
    return this.service.addNote(ctx, id, body);
  }

  @Post('tickets/:id/visits')
  @RequirePermissions('service.read')
  visit(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(visitBody)) body: z.infer<typeof visitBody>,
  ) {
    return this.service.scheduleVisit(ctx, id, body);
  }

  @Post('tickets/:id/visits/:visitId/complete')
  @RequirePermissions('service.read')
  visitDone(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('visitId', ParseUUIDPipe) visitId: string,
    @Body(zbody(visitDone)) body: z.infer<typeof visitDone>,
  ) {
    return this.service.completeVisit(ctx, id, visitId, body);
  }

  @Post('tickets/:id/parts')
  @RequirePermissions('service.read')
  parts(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(partsBody)) body: z.infer<typeof partsBody>,
  ) {
    return this.service.addParts(ctx, id, body.parts);
  }

  @Post('tickets/:id/invoice')
  @RequirePermissions('service.manage')
  invoice(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(invoiceBody)) body: z.infer<typeof invoiceBody>,
  ) {
    return this.service.invoice(ctx, id, body);
  }

  @Post('tickets/flag-breaches')
  @RequirePermissions('service.manage')
  breaches(@Ctx() ctx: RequestContext) {
    return this.service.flagBreaches(ctx);
  }

  @Get('reports/sla')
  @RequirePermissions('service.read')
  slaReport(@Ctx() ctx: RequestContext, @Query('from') from: string, @Query('to') to: string) {
    reportPeriod(from, to);
    return this.service.slaReport(ctx, from, to);
  }

  @Get('rmas')
  @RequirePermissions('service.read')
  rmas(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('customerId') customerId?: string,
  ) {
    return this.service.rmas(ctx, { status, customerId });
  }

  @Get('rmas/:id')
  @RequirePermissions('service.read')
  rma(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.rma(ctx, id);
  }

  @Post('rmas')
  @RequirePermissions('service.rma.manage')
  createRma(@Ctx() ctx: RequestContext, @Body(zbody(rmaBody)) body: z.infer<typeof rmaBody>) {
    return this.service.createRma(ctx, body);
  }

  @Post('rmas/:id/submit')
  @RequirePermissions('service.rma.manage')
  submitRma(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.submitRma(ctx, id);
  }

  @Post('rmas/:id/receive')
  @RequirePermissions('service.rma.manage')
  receive(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(receiveBody)) body: z.infer<typeof receiveBody>,
  ) {
    return this.service.receiveRma(ctx, id, body);
  }

  @Post('rmas/:id/repairs')
  @RequirePermissions('service.rma.manage')
  repair(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(repairBody)) body: z.infer<typeof repairBody>,
  ) {
    return this.service.addRepair(ctx, id, body);
  }

  @Post('rmas/:id/complete')
  @RequirePermissions('service.rma.manage')
  complete(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(completeRma)) body: z.infer<typeof completeRma>,
  ) {
    return this.service.completeRma(ctx, id, body);
  }

  @Post('rmas/:id/close')
  @RequirePermissions('service.rma.manage')
  close(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.closeRma(ctx, id);
  }

  @Post('rmas/:id/cancel')
  @RequirePermissions('service.rma.manage')
  cancel(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.cancelRma(ctx, id);
  }
}
