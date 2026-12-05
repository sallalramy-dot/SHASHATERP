import {
  Body,
  Controller,
  Delete,
  Get,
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
import { Ctx, RequestContext, RequirePermissions } from '../../common/auth-context';
import { zbody } from '../../common/zod-validation.pipe';
import { day, num, positive, text } from '../procurement/procurement.controller';
import { EmployeesService } from './employees.service';
import { ExpensesService } from './expenses.service';
import { HrSetupService } from './hr-setup.service';
import { LeaveService } from './leave.service';
import { PayrollService } from './payroll.service';
import { payrollMonth } from '../../common/query-dates';

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date as YYYY-MM-DD');
const money = num(12, 2);
const optUuid = uuid.nullable().optional();

const employeeFields = {
  employeeNo: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,30}$/)
    .optional(),
  userId: optUuid,
  fullNameAr: text(200),
  workEmail: z.string().email().nullable().optional(),
  personalEmail: z.string().email().nullable().optional(),
  phone: text(50),
  nationality: text(100),
  gender: z.enum(['female', 'male']).nullable().optional(),
  dateOfBirth: day,
  maritalStatus: text(30),
  homeAddress: text(500),
  emergencyContact: text(300),
  departmentId: optUuid,
  siteId: optUuid,
  jobTitle: text(200),
  gradeId: optUuid,
  managerId: optUuid,
  probationEnd: day,
  contractType: z.enum(['limited', 'unlimited', 'part_time', 'temporary']).optional(),
  contractEnd: day,
  workPermitNo: text(50),
  costProjectId: optUuid,
  notes: text(4000),
};
const salaryFields = {
  basicSalary: positive(12, 2),
  housingAllowance: money.optional(),
  transportAllowance: money.optional(),
  otherAllowance: money.optional(),
};
const bankBody = z.object({
  paymentMethod: z.enum(['wps_bank', 'wps_exchange', 'cash', 'non_wps']),
  bankName: text(200),
  iban: z.string().trim().toUpperCase().nullable().optional(),
  wpsRoutingCode: z
    .string()
    .regex(/^\d{9}$/, '9 digits')
    .nullable()
    .optional(),
  molPersonId: z
    .string()
    .regex(/^\d{14}$/, '14 digits')
    .nullable()
    .optional(),
});
const createEmployee = z.object({
  ...employeeFields,
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  joinDate: date,
  salary: z.object(salaryFields).nullable().optional(),
  bank: bankBody.nullable().optional(),
});
const updateEmployee = z.object({
  ...employeeFields,
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
  joinDate: date.optional(),
});
const salaryBody = z.object({
  ...salaryFields,
  effectiveDate: date,
  reason: z.string().trim().min(3).max(500),
});
const noticeBody = z.object({
  lastWorkingDay: date,
  exitReason: z.enum([
    'resignation',
    'termination',
    'end_of_contract',
    'retirement',
    'death',
    'other',
  ]),
  notes: text(2000),
});
const docBody = z.object({
  docType: z.enum([
    'passport',
    'visa',
    'emirates_id',
    'labour_card',
    'work_permit',
    'medical_insurance',
    'driving_licence',
    'contract',
    'certificate',
    'other',
  ]),
  number: text(100),
  issueDate: day,
  expiryDate: day,
  issuingCountry: text(100),
  documentId: optUuid,
  notes: text(1000),
});
const docPatch = z.object({
  number: text(100),
  issueDate: day,
  expiryDate: day,
  documentId: optUuid,
  notes: text(1000),
});
const trainingBody = z.object({
  course: z.string().trim().min(1).max(300),
  provider: text(200),
  startDate: date,
  endDate: day,
  hours: num(5, 2).nullable().optional(),
  result: text(100),
  expiryDate: day,
  cost: money.nullable().optional(),
  certificateDocumentId: optUuid,
});
const payTier = z.object({
  days: z.number().int().min(1).max(9999),
  pct: z.number().min(0).max(100),
});
const leaveTypeBody = z.object({
  name: z.string().trim().min(1).max(100),
  accrual: z.enum(['statutory_annual', 'yearly', 'none']),
  daysPerYear: num(3, 1),
  payTiers: z.array(payTier).min(1).max(10),
  dayBasis: z.enum(['calendar', 'working']),
  requiresDocument: z.boolean().optional(),
  unpaidInProbation: z.boolean().optional(),
  gender: z.enum(['female', 'male']).nullable().optional(),
  isActive: z.boolean().optional(),
});
const holidaysBody = z.object({
  holidays: z.array(z.object({ date, name: z.string().trim().min(1).max(100) })).max(40),
});
const adjustLeave = z.object({
  leaveTypeId: uuid,
  days: z.string().regex(/^-?\d{1,3}(\.\d)?$/),
  kind: z.enum(['opening', 'adjustment', 'carry_forward_expiry', 'encashment']),
  effectiveDate: date,
  reason: z.string().trim().min(3).max(500),
});
const leaveBody = z.object({
  employeeId: optUuid,
  leaveTypeId: uuid,
  startDate: date,
  endDate: date,
  halfDay: z.boolean().optional(),
  reason: text(1000),
  documentId: optUuid,
  submit: z.boolean().optional(),
});
const attendanceRow = z.object({
  employeeId: uuid.optional(),
  employeeNo: z.string().max(30).optional(),
  workDate: date,
  checkIn: z.string().datetime({ offset: true }).nullable().optional(),
  checkOut: z.string().datetime({ offset: true }).nullable().optional(),
  status: z.enum(['present', 'absent', 'late', 'leave', 'holiday', 'weekend']).optional(),
  notes: text(500),
});
const attendanceBody = z.object({ rows: z.array(attendanceRow).min(1).max(5000) });
const csvBody = z.object({ csv: z.string().min(1).max(5_000_000) });
const overtimeBody = z.object({
  employeeId: optUuid,
  workDate: date,
  hours: positive(2, 2),
  kind: z.enum(['normal', 'night', 'rest_day']).optional(),
  reason: text(1000),
  projectId: optUuid,
  submit: z.boolean().optional(),
});
const claimLine = z.object({
  expenseDate: date,
  category: z.enum([
    'travel',
    'accommodation',
    'meals',
    'fuel',
    'telecom',
    'office',
    'site_expenses',
    'training',
    'visa_fees',
    'other',
  ]),
  description: z.string().trim().min(1).max(500),
  amount: positive(12, 2),
  vatAmount: money.optional(),
  accountId: optUuid,
  projectId: optUuid,
  receiptDocumentId: optUuid,
});
const claimBody = z.object({
  employeeId: optUuid,
  title: z.string().trim().min(1).max(200),
  claimDate: day,
  payVia: z.enum(['payroll', 'finance']).optional(),
  notes: text(2000),
  lines: z.array(claimLine).min(1).max(200),
});
const claimPatch = claimBody.partial().omit({ employeeId: true });
const payBody = z.object({ date: day, bankAccountId: optUuid });
const postBody = z.object({ date: day });
const runBody = z.object({
  year: z.number().int().min(2020).max(2100),
  month: z.number().int().min(1).max(12),
});
const adjustmentBody = runBody.extend({
  employeeId: uuid,
  kind: z.enum(['earning', 'deduction']),
  code: z.enum([
    'bonus',
    'commission',
    'arrears',
    'allowance',
    'notice_pay',
    'advance_recovery',
    'loan_recovery',
    'fine',
    'other',
  ]),
  description: z.string().trim().min(1).max(300),
  amount: positive(12, 2),
});
const varianceBody = z.object({ note: z.string().trim().min(3).max(1000) });
const settingsBody = z
  .object({
    weekend_days: z.array(z.number().int().min(0).max(6)).max(3),
    hours_per_day: positive(2, 2),
    daily_rate_divisor: positive(2, 2),
    ot_rate_normal: positive(1, 2),
    ot_rate_night: positive(1, 2),
    ot_rate_rest_day: positive(1, 2),
    annual_leave_basis: z.enum(['calendar', 'working']),
    max_carry_forward_days: num(3, 1),
    probation_months: z.number().int().min(0).max(6),
    payroll_mode: z.enum(['provider', 'in_house']),
    provider_tolerance: num(6, 2),
    leave_accrual_basis: z.enum(['basic', 'gross']),
    salary_change_alert_pct: num(3, 2),
    wps_employer_id: z
      .string()
      .regex(/^\d{13}$/, '13 digits')
      .nullable(),
    wps_bank_routing: z
      .string()
      .regex(/^\d{9}$/, '9 digits')
      .nullable(),
    wps_employer_reference: z.string().max(50).nullable(),
    document_alert_days: z.number().int().min(1).max(365),
    retention_years_after_exit: z.number().int().min(1).max(25),
  })
  .partial();
const gradeBody = z.object({
  name: z.string().trim().min(1).max(100),
  minSalary: money.nullable().optional(),
  maxSalary: money.nullable().optional(),
  isActive: z.boolean().optional(),
});
const retentionBody = z.object({ apply: z.boolean() });

/**
 * HR: employee records, leave, attendance, overtime, expense claims and
 * payroll. Self-service actions (own leave, overtime, claims, payslips) need
 * only `hr.self`; the services check that the record is the caller's own.
 */
@Controller('hr')
export class HrController {
  constructor(
    private readonly employees: EmployeesService,
    private readonly leave: LeaveService,
    private readonly expenses: ExpensesService,
    private readonly payroll: PayrollService,
    private readonly setup: HrSetupService,
  ) {}

  // Settings ---------------------------------------------------------------

  @Get('settings')
  @RequirePermissions('hr.employees.read')
  settings(@Ctx() ctx: RequestContext) {
    return this.setup.current(ctx);
  }

  @Patch('settings')
  @RequirePermissions('hr.settings.manage')
  updateSettings(
    @Ctx() ctx: RequestContext,
    @Body(zbody(settingsBody)) body: z.infer<typeof settingsBody>,
  ) {
    return this.setup.updateSettings(ctx, body);
  }

  @Get('grades')
  @RequirePermissions('hr.employees.read')
  grades(@Ctx() ctx: RequestContext) {
    return this.setup.grades(ctx);
  }

  @Put('grades/:code')
  @RequirePermissions('hr.settings.manage')
  saveGrade(
    @Ctx() ctx: RequestContext,
    @Param('code') code: string,
    @Body(zbody(gradeBody)) body: z.infer<typeof gradeBody>,
  ) {
    return this.setup.saveGrade(ctx, code.toUpperCase().slice(0, 20), body);
  }

  @Get('leave-types')
  @RequirePermissions('hr.self')
  leaveTypes(@Ctx() ctx: RequestContext) {
    return this.leave.types(ctx);
  }

  @Put('leave-types/:code')
  @RequirePermissions('hr.settings.manage')
  saveLeaveType(
    @Ctx() ctx: RequestContext,
    @Param('code') code: string,
    @Body(zbody(leaveTypeBody)) body: z.infer<typeof leaveTypeBody>,
  ) {
    return this.leave.saveType(ctx, code.toUpperCase().slice(0, 20), body);
  }

  @Get('holidays')
  @RequirePermissions('hr.self')
  holidays(@Ctx() ctx: RequestContext, @Query('year') year?: string) {
    return this.leave.holidays(ctx, Number(year) || new Date().getUTCFullYear());
  }

  @Put('holidays/:year')
  @RequirePermissions('hr.settings.manage')
  setHolidays(
    @Ctx() ctx: RequestContext,
    @Param('year') year: string,
    @Body(zbody(holidaysBody)) body: z.infer<typeof holidaysBody>,
  ) {
    return this.leave.setHolidays(ctx, Number(year), body.holidays);
  }

  // Employees --------------------------------------------------------------

  @Get('me')
  @RequirePermissions('hr.self')
  async me(@Ctx() ctx: RequestContext) {
    return this.employees.get(ctx, await this.employees.mine(ctx));
  }

  @Get('employees')
  @RequirePermissions('hr.employees.read')
  list(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('departmentId') departmentId?: string,
  ) {
    return this.employees.list(ctx, { status, search, departmentId });
  }

  @Get('employees/expiring-documents')
  @RequirePermissions('hr.employees.read')
  expiring(@Ctx() ctx: RequestContext, @Query('days') days?: string) {
    return this.employees.expiring(ctx, days ? Number(days) : undefined);
  }

  @Get('employees/:id')
  @RequirePermissions('hr.self')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.employees
      .assertAccess(ctx, id, 'hr.employees.read')
      .then(() => this.employees.get(ctx, id));
  }

  @Post('employees')
  @RequirePermissions('hr.employees.manage')
  create(
    @Ctx() ctx: RequestContext,
    @Body(zbody(createEmployee)) body: z.infer<typeof createEmployee>,
  ) {
    const { salary, bank, ...input } = body;
    return this.employees.create(ctx, input, salary, bank);
  }

  @Patch('employees/:id')
  @RequirePermissions('hr.employees.manage')
  update(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(updateEmployee)) body: z.infer<typeof updateEmployee>,
  ) {
    return this.employees.update(ctx, id, body);
  }

  @Post('employees/:id/salary')
  @RequirePermissions('hr.salary.manage')
  salary(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(salaryBody)) body: z.infer<typeof salaryBody>,
  ) {
    return this.employees.changeSalary(ctx, id, body);
  }

  @Post('employees/:id/bank')
  @RequirePermissions('hr.salary.manage')
  bank(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(bankBody)) body: z.infer<typeof bankBody>,
  ) {
    return this.employees.changeBank(ctx, id, body);
  }

  @Post('employees/:id/notice')
  @RequirePermissions('hr.employees.manage')
  notice(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(noticeBody)) body: z.infer<typeof noticeBody>,
  ) {
    return this.employees.giveNotice(ctx, id, body);
  }

  @Get('employees/:id/final-settlement')
  @RequirePermissions('hr.salary.read')
  settlement(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('lastDay') lastDay?: string,
  ) {
    return this.employees.finalSettlement(ctx, id, lastDay);
  }

  @Post('employees/:id/documents')
  @RequirePermissions('hr.employees.manage')
  addDocument(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(docBody)) body: z.infer<typeof docBody>,
  ) {
    return this.employees.addDocument(ctx, id, body);
  }

  @Patch('employees/:id/documents/:docId')
  @RequirePermissions('hr.employees.manage')
  updateDocument(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('docId', ParseUUIDPipe) docId: string,
    @Body(zbody(docPatch)) body: z.infer<typeof docPatch>,
  ) {
    return this.employees.updateDocument(ctx, id, docId, body);
  }

  @Post('employees/:id/training')
  @RequirePermissions('hr.employees.manage')
  addTraining(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(trainingBody)) body: z.infer<typeof trainingBody>,
  ) {
    return this.employees.addTraining(ctx, id, body);
  }

  @Get('employees/:id/leave-balances')
  @RequirePermissions('hr.self')
  balances(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('asOf') asOf?: string,
  ) {
    return this.leave.balances(ctx, id, asOf);
  }

  @Post('employees/:id/leave-adjustments')
  @RequirePermissions('hr.leave.manage')
  adjustLeave(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(adjustLeave)) body: z.infer<typeof adjustLeave>,
  ) {
    return this.leave.adjust(ctx, id, body);
  }

  @Post('retention')
  @RequirePermissions('governance.manage')
  retention(
    @Ctx() ctx: RequestContext,
    @Body(zbody(retentionBody)) body: z.infer<typeof retentionBody>,
  ) {
    return this.employees.retention(ctx, body.apply);
  }

  // Leave ------------------------------------------------------------------

  @Get('leave')
  @RequirePermissions('hr.self')
  leaveList(
    @Ctx() ctx: RequestContext,
    @Query('employeeId') employeeId?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('mine') mine?: string,
  ) {
    return this.leave.listRequests(ctx, { employeeId, status, from, to, mine: mine === 'true' });
  }

  @Get('leave/calendar')
  @RequirePermissions('hr.self')
  calendar(@Ctx() ctx: RequestContext, @Query('from') from: string, @Query('to') to: string) {
    return this.leave.calendar(ctx, from, to);
  }

  @Get('leave/:id')
  @RequirePermissions('hr.self')
  leaveGet(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.leave.getRequest(ctx, id);
  }

  @Post('leave')
  @RequirePermissions('hr.self')
  leaveCreate(@Ctx() ctx: RequestContext, @Body(zbody(leaveBody)) body: z.infer<typeof leaveBody>) {
    return this.leave.createRequest(ctx, body);
  }

  @Post('leave/:id/submit')
  @RequirePermissions('hr.self')
  leaveSubmit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.leave.submitRequest(ctx, id);
  }

  @Post('leave/:id/cancel')
  @RequirePermissions('hr.self')
  leaveCancel(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { reason?: string },
  ) {
    return this.leave.cancelRequest(
      ctx,
      id,
      body?.reason ? String(body.reason).slice(0, 500) : null,
    );
  }

  // Attendance -------------------------------------------------------------

  @Get('attendance')
  @RequirePermissions('hr.self')
  attendance(
    @Ctx() ctx: RequestContext,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('employeeId') employeeId?: string,
  ) {
    return this.leave.attendance(ctx, { employeeId, from, to });
  }

  @Get('attendance/summary')
  @RequirePermissions('hr.employees.read')
  attendanceSummary(
    @Ctx() ctx: RequestContext,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.leave.attendanceSummary(ctx, from, to);
  }

  @Post('attendance')
  @RequirePermissions('hr.leave.manage')
  record(
    @Ctx() ctx: RequestContext,
    @Body(zbody(attendanceBody)) body: z.infer<typeof attendanceBody>,
  ) {
    return this.leave.recordAttendance(ctx, body.rows, 'manual');
  }

  @Post('attendance/import')
  @RequirePermissions('hr.leave.manage')
  importAttendance(
    @Ctx() ctx: RequestContext,
    @Body(zbody(csvBody)) body: z.infer<typeof csvBody>,
  ) {
    return this.leave.recordAttendance(ctx, this.leave.parseAttendanceCsv(body.csv), 'import');
  }

  // Overtime ---------------------------------------------------------------

  @Get('overtime')
  @RequirePermissions('hr.self')
  overtime(
    @Ctx() ctx: RequestContext,
    @Query('employeeId') employeeId?: string,
    @Query('status') status?: string,
  ) {
    return this.leave.listOvertime(ctx, { employeeId, status });
  }

  @Post('overtime')
  @RequirePermissions('hr.self')
  overtimeCreate(
    @Ctx() ctx: RequestContext,
    @Body(zbody(overtimeBody)) body: z.infer<typeof overtimeBody>,
  ) {
    return this.leave.createOvertime(ctx, body);
  }

  @Post('overtime/:id/submit')
  @RequirePermissions('hr.self')
  overtimeSubmit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.leave.submitOvertime(ctx, id);
  }

  // Expense claims ---------------------------------------------------------

  @Get('claims')
  @RequirePermissions('hr.self')
  claims(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('employeeId') employeeId?: string,
  ) {
    return this.expenses.list(ctx, { status, employeeId });
  }

  @Get('claims/:id')
  @RequirePermissions('hr.self')
  claim(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.get(ctx, id);
  }

  @Post('claims')
  @RequirePermissions('hr.self')
  claimCreate(@Ctx() ctx: RequestContext, @Body(zbody(claimBody)) body: z.infer<typeof claimBody>) {
    return this.expenses.create(ctx, body);
  }

  @Patch('claims/:id')
  @RequirePermissions('hr.self')
  claimUpdate(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(claimPatch)) body: z.infer<typeof claimPatch>,
  ) {
    return this.expenses.update(ctx, id, body);
  }

  @Post('claims/:id/submit')
  @RequirePermissions('hr.self')
  claimSubmit(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.submit(ctx, id);
  }

  @Post('claims/:id/post')
  @RequirePermissions('finance.expenses.manage')
  claimPost(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(postBody)) body: z.infer<typeof postBody>,
  ) {
    return this.expenses.post(ctx, id, body.date);
  }

  @Post('claims/:id/pay')
  @RequirePermissions('finance.expenses.manage')
  claimPay(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(payBody)) body: z.infer<typeof payBody>,
  ) {
    return this.expenses.markPaid(ctx, id, body);
  }

  @Post('claims/:id/cancel')
  @RequirePermissions('hr.self')
  claimCancel(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.expenses.cancel(ctx, id);
  }

  // Payroll ----------------------------------------------------------------

  @Get('payroll')
  @RequirePermissions('hr.salary.read')
  runs(@Ctx() ctx: RequestContext) {
    return this.payroll.list(ctx);
  }

  @Get('payroll/adjustments')
  @RequirePermissions('hr.payroll.manage')
  adjustments(
    @Ctx() ctx: RequestContext,
    @Query('year') year: string,
    @Query('month') month: string,
  ) {
    const p = payrollMonth(year, month);
    return this.payroll.adjustments(ctx, p.year, p.month);
  }

  @Post('payroll/adjustments')
  @RequirePermissions('hr.payroll.manage')
  addAdjustment(
    @Ctx() ctx: RequestContext,
    @Body(zbody(adjustmentBody)) body: z.infer<typeof adjustmentBody>,
  ) {
    return this.payroll.addAdjustment(ctx, body);
  }

  @Delete('payroll/adjustments/:id')
  @RequirePermissions('hr.payroll.manage')
  removeAdjustment(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.removeAdjustment(ctx, id);
  }

  @Get('payroll/:id')
  @RequirePermissions('hr.salary.read')
  run(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.get(ctx, id);
  }

  @Post('payroll')
  @RequirePermissions('hr.payroll.manage')
  createRun(@Ctx() ctx: RequestContext, @Body(zbody(runBody)) body: z.infer<typeof runBody>) {
    return this.payroll.create(ctx, body.year, body.month);
  }

  @Post('payroll/:id/calculate')
  @RequirePermissions('hr.payroll.manage')
  calculate(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.calculate(ctx, id);
  }

  @Get('payroll/:id/inputs.csv')
  @RequirePermissions('hr.payroll.manage')
  async inputs(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const { fileName, content } = await this.payroll.inputsCsv(ctx, id);
    res.setHeader('content-type', 'text/csv');
    res.setHeader('content-disposition', `attachment; filename="${fileName}"`);
    res.send(content);
  }

  @Post('payroll/:id/provider-results')
  @RequirePermissions('hr.payroll.manage')
  provider(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(csvBody)) body: z.infer<typeof csvBody>,
  ) {
    return this.payroll.importProvider(ctx, id, body.csv);
  }

  @Post('payroll/:id/lines/:lineId/variance-note')
  @RequirePermissions('hr.payroll.manage')
  variance(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('lineId', ParseUUIDPipe) lineId: string,
    @Body(zbody(varianceBody)) body: z.infer<typeof varianceBody>,
  ) {
    return this.payroll.explainVariance(ctx, id, lineId, body.note);
  }

  @Post('payroll/:id/submit')
  @RequirePermissions('hr.payroll.manage')
  submitRun(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.submit(ctx, id);
  }

  @Post('payroll/:id/post')
  @RequirePermissions('hr.payroll.manage')
  postRun(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(postBody)) body: z.infer<typeof postBody>,
  ) {
    return this.payroll.post(ctx, id, body.date);
  }

  @Post('payroll/:id/sif')
  @RequirePermissions('hr.payroll.manage')
  sif(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.sif(ctx, id);
  }

  @Post('payroll/:id/pay')
  @RequirePermissions('finance.payments.manage')
  payRun(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zbody(payBody)) body: z.infer<typeof payBody>,
  ) {
    return this.payroll.markPaid(ctx, id, body);
  }

  @Post('payroll/:id/cancel')
  @RequirePermissions('hr.payroll.manage')
  cancelRun(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payroll.cancel(ctx, id);
  }

  @Get('payroll/:id/payslips/:employeeId')
  @RequirePermissions('hr.self')
  payslip(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('employeeId', ParseUUIDPipe) employeeId: string,
  ) {
    return this.payroll.payslip(ctx, id, employeeId);
  }
}
