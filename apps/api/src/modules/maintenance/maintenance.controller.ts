import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { day, num, positive, text } from '../procurement/procurement.controller';
import { MaintenanceService } from './maintenance.service';
import { reportPeriod } from '../../common/query-dates';

const uuid = z.string().uuid();
const optUuid = uuid.nullable().optional();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD');
const priority = z.enum(['low', 'normal', 'high', 'urgent']);

const equipmentFields = {
  name: z.string().trim().min(1).max(200),
  category: z.enum(['machine', 'tool', 'instrument', 'vehicle', 'facility', 'it', 'other']),
  siteId: optUuid,
  location: text(200),
  fixedAssetId: optUuid,
  manufacturer: text(200),
  model: text(200),
  serialNo: text(100),
  criticality: z.enum(['A', 'B', 'C']).optional(),
  requiresCalibration: z.boolean().optional(),
  meterUnit: text(20),
  commissionedOn: day,
  mesResourceId: text(100),
  notes: text(4000),
};
const createEquipment = z.object({
  ...equipmentFields,
  code: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,29}$/),
});
const updateEquipment = z
  .object({ ...equipmentFields, status: z.enum(['active', 'retired']).optional() })
  .partial();
const meterBody = z.object({ reading: num(12, 2) });
const planBody = z.object({
  equipmentId: uuid,
  title: z.string().trim().min(1).max(200),
  kind: z.enum(['preventive', 'calibration', 'inspection']),
  intervalDays: z.number().int().min(1).max(3650).nullable().optional(),
  intervalMeter: positive(12, 2).nullable().optional(),
  scheduleBasis: z.enum(['fixed', 'floating']).optional(),
  nextDue: day,
  nextDueMeter: num(12, 2).nullable().optional(),
  leadDays: z.number().int().min(0).max(90).optional(),
  checklist: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
  assignedTo: optUuid,
  estimatedHours: num(4, 2).nullable().optional(),
  tolerance: text(300),
  referenceStandard: text(300),
  externalProvider: text(200),
  isActive: z.boolean().optional(),
});
const requestBody = z.object({
  equipmentId: uuid,
  description: z.string().trim().min(3).max(2000),
  priority: priority.optional(),
  machineDown: z.boolean().optional(),
});
const convertBody = z.object({ assignedTo: optUuid, dueDate: day, title: text(200) });
const reasonBody = z.object({ reason: z.string().trim().min(3).max(1000) });
const woBody = z.object({
  equipmentId: uuid,
  kind: z.enum(['preventive', 'corrective', 'calibration', 'inspection']),
  title: z.string().trim().min(1).max(200),
  description: text(4000),
  priority: priority.optional(),
  assignedTo: optUuid,
  dueDate: day,
  checklist: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
  machineDown: z.boolean().optional(),
});
const woPatch = z.object({
  status: z.enum(['open', 'in_progress', 'on_hold']).optional(),
  assignedTo: optUuid,
  dueDate: day,
  priority: priority.optional(),
  checklist: z
    .array(
      z.object({
        item: z.string().max(300),
        done: z.boolean().optional(),
        note: z.string().max(500).nullable().optional(),
      }),
    )
    .max(100)
    .optional(),
  failureCode: text(50),
  cause: text(2000),
  remedy: text(2000),
  downtimeStart: z.string().datetime({ offset: true }).nullable().optional(),
});
const labourBody = z.object({
  userId: optUuid,
  workDate: date,
  hours: positive(3, 2),
  rate: num(8, 2).nullable().optional(),
  notes: text(500),
});
export const partsBody = z.object({
  parts: z
    .array(
      z.object({
        productId: uuid,
        locationId: uuid,
        lotId: optUuid,
        serialId: optUuid,
        quantity: positive(10, 4),
        chargeable: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(100),
});
const calibrationBody = z.object({
  calibratedOn: date,
  validUntil: day,
  result: z.enum(['pass', 'adjusted', 'fail']),
  certificateNo: text(100),
  performedBy: text(200),
  referenceStandard: text(300),
  asFound: text(2000),
  asLeft: text(2000),
  documentId: optUuid,
  notes: text(2000),
});
const completeBody = z.object({
  completionNotes: text(4000),
  meterReading: num(12, 2).nullable().optional(),
  downtimeEnd: z.string().datetime({ offset: true }).nullable().optional(),
  completedOn: day,
  calibration: calibrationBody.nullable().optional(),
});
const generateBody = z.object({ asOf: day });

@Controller('maintenance')
export class MaintenanceController {
  constructor(private readonly maintenance: MaintenanceService) {}

  @Get('equipment')
  @RequirePermissions('maintenance.request')
  equipmentList(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('category') category?: string,
  ) {
    return this.maintenance.equipmentList(ctx, { status, search, category });
  }

  @Get('equipment/:id')
  @RequirePermissions('maintenance.read')
  equipment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.maintenance.equipment(ctx, id);
  }

  @Post('equipment')
  @RequirePermissions('maintenance.manage')
  createEquipment(
    @Ctx() ctx: RequestContext,
    @Body(zbody(createEquipment)) body: z.infer<typeof createEquipment>,
  ) {
    return this.maintenance.createEquipment(ctx, body);
  }

  @Patch('equipment/:id')
  @RequirePermissions('maintenance.manage')
  updateEquipment(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(updateEquipment)) body: z.infer<typeof updateEquipment>,
  ) {
    return this.maintenance.updateEquipment(ctx, id, body);
  }

  @Post('equipment/:id/meter')
  @RequirePermissions('maintenance.work')
  meter(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(meterBody)) body: z.infer<typeof meterBody>,
  ) {
    return this.maintenance.meter(ctx, id, body.reading);
  }

  @Post('equipment/:id/calibrations')
  @RequirePermissions('maintenance.calibration.manage')
  calibrate(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(calibrationBody)) body: z.infer<typeof calibrationBody>,
  ) {
    return this.maintenance.addCalibration(ctx, id, body);
  }

  @Get('plans')
  @RequirePermissions('maintenance.read')
  plans(
    @Ctx() ctx: RequestContext,
    @Query('equipmentId') equipmentId?: string,
    @Query('dueBefore') dueBefore?: string,
  ) {
    return this.maintenance.plans(ctx, { equipmentId, dueBefore });
  }

  @Post('plans')
  @RequirePermissions('maintenance.manage')
  createPlan(@Ctx() ctx: RequestContext, @Body(zbody(planBody)) body: z.infer<typeof planBody>) {
    return this.maintenance.savePlan(ctx, null, body);
  }

  @Patch('plans/:id')
  @RequirePermissions('maintenance.manage')
  updatePlan(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(planBody)) body: z.infer<typeof planBody>,
  ) {
    return this.maintenance.savePlan(ctx, id, body);
  }

  @Post('plans/generate')
  @RequirePermissions('maintenance.manage')
  generate(
    @Ctx() ctx: RequestContext,
    @Body(zbody(generateBody)) body: z.infer<typeof generateBody>,
  ) {
    return this.maintenance.generatePreventive(ctx, { asOf: body.asOf ?? undefined });
  }

  @Get('requests')
  @RequirePermissions('maintenance.read')
  requests(@Ctx() ctx: RequestContext, @Query('status') status?: string) {
    return this.maintenance.requests(ctx, { status });
  }

  @Post('requests')
  @RequirePermissions('maintenance.request')
  createRequest(
    @Ctx() ctx: RequestContext,
    @Body(zbody(requestBody)) body: z.infer<typeof requestBody>,
  ) {
    return this.maintenance.createRequest(ctx, body);
  }

  @Post('requests/:id/convert')
  @RequirePermissions('maintenance.manage')
  convert(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(convertBody)) body: z.infer<typeof convertBody>,
  ) {
    return this.maintenance.convertRequest(ctx, id, body);
  }

  @Post('requests/:id/reject')
  @RequirePermissions('maintenance.manage')
  reject(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reasonBody)) body: z.infer<typeof reasonBody>,
  ) {
    return this.maintenance.rejectRequest(ctx, id, body.reason);
  }

  @Get('work-orders')
  @RequirePermissions('maintenance.read')
  workOrders(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('equipmentId') equipmentId?: string,
    @Query('assignedTo') assignedTo?: string,
    @Query('open') open?: string,
  ) {
    return this.maintenance.workOrders(ctx, {
      status,
      equipmentId,
      assignedTo,
      open: open === 'true',
    });
  }

  @Get('work-orders/:id')
  @RequirePermissions('maintenance.read')
  workOrder(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.maintenance.workOrder(ctx, id);
  }

  @Post('work-orders')
  @RequirePermissions('maintenance.manage')
  createWorkOrder(@Ctx() ctx: RequestContext, @Body(zbody(woBody)) body: z.infer<typeof woBody>) {
    return this.maintenance.createWorkOrder(ctx, body);
  }

  @Patch('work-orders/:id')
  @RequirePermissions('maintenance.work')
  updateWorkOrder(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(woPatch)) body: z.infer<typeof woPatch>,
  ) {
    return this.maintenance.updateWorkOrder(ctx, id, body);
  }

  @Post('work-orders/:id/labour')
  @RequirePermissions('maintenance.work')
  labour(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(labourBody)) body: z.infer<typeof labourBody>,
  ) {
    return this.maintenance.addLabour(ctx, id, body);
  }

  @Post('work-orders/:id/parts')
  @RequirePermissions('maintenance.work')
  parts(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(partsBody)) body: z.infer<typeof partsBody>,
  ) {
    return this.maintenance.addParts(ctx, id, body.parts);
  }

  @Post('work-orders/:id/complete')
  @RequirePermissions('maintenance.work')
  complete(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(completeBody)) body: z.infer<typeof completeBody>,
  ) {
    return this.maintenance.complete(ctx, id, body);
  }

  @Post('work-orders/:id/close')
  @RequirePermissions('maintenance.manage')
  close(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.maintenance.close(ctx, id);
  }

  @Post('work-orders/:id/cancel')
  @RequirePermissions('maintenance.manage')
  cancel(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(reasonBody)) body: z.infer<typeof reasonBody>,
  ) {
    return this.maintenance.cancel(ctx, id, body.reason);
  }

  @Get('reports/reliability')
  @RequirePermissions('maintenance.read')
  reliability(@Ctx() ctx: RequestContext, @Query('from') from: string, @Query('to') to: string) {
    reportPeriod(from, to);
    return this.maintenance.reliabilityReport(ctx, from, to);
  }
}
