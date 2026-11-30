import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { AttendanceStatus, DB, PayTier } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { EmployeesService } from './employees.service';
import { HrSetupService } from './hr-setup.service';
import { annualLeaveAccrued, leaveDays } from './uae-labour';

type Employee = Awaited<ReturnType<EmployeesService['lock']>>;

/**
 * Approver context for an HR document about an employee: the employee's
 * manager (from the HR reporting line, else their user's manager) fills the
 * "line manager" steps, and the employee can never approve it.
 */
export async function hrApprovalContext(executor: Kysely<DB>, e: Employee) {
  let lineManagerUserId: string | null = null;
  if (e.manager_id) {
    const m = await executor
      .selectFrom('employees')
      .select('user_id')
      .where('id', '=', e.manager_id)
      .executeTakeFirst();
    lineManagerUserId = m?.user_id ?? null;
  }
  if (!lineManagerUserId && e.user_id) {
    const u = await executor
      .selectFrom('users')
      .select('manager_id')
      .where('id', '=', e.user_id)
      .executeTakeFirst();
    lineManagerUserId = u?.manager_id ?? null;
  }
  return { lineManagerUserId, conflictedUserIds: e.user_id ? [e.user_id] : [] };
}

/**
 * Leave, attendance and overtime.
 *
 * Leave requests are approved through the engine ('leave_request', the
 * amount is the number of days so thresholds can add levels for long
 * leave). Balances are computed, not stored: annual leave accrues by the
 * labour law from the join date, yearly types reset each calendar year;
 * approved and pending requests and adjustments (opening balances,
 * corrections, encashment) move them. Overtime is approved
 * ('overtime_request') before payroll pays it.
 */
@Injectable()
export class LeaveService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly employees: EmployeesService,
    private readonly setup: HrSetupService,
  ) {}

  onModuleInit() {
    for (const [type, table] of [
      ['leave_request', 'leave_requests'],
      ['overtime_request', 'overtime_requests'],
    ] as const) {
      this.approvals.onOutcome(type, async (trx, ctx, outcome) => {
        if (!isUuid(outcome.documentId)) return;
        const r = await trx
          .selectFrom(table)
          .select(['id', 'status', 'approval_round', 'employee_id', 'number'])
          .where('id', '=', outcome.documentId)
          .forUpdate()
          .executeTakeFirst();
        if (!r || r.approval_round !== outcome.revision || r.status !== 'pending_approval') return;
        const status =
          outcome.status === 'approved'
            ? 'approved'
            : outcome.status === 'rejected'
              ? 'rejected'
              : 'draft';
        await trx
          .updateTable(table)
          .set({ status, updated_at: new Date() })
          .where('id', '=', r.id)
          .execute();
        await this.audit.record(trx, ctx, {
          action: `${type}.${outcome.status}`,
          entityType: type,
          entityId: r.id,
          after: { number: r.number, comment: outcome.comment },
        });
      });
    }
  }

  // -------------------------------------------------------------------------
  // Leave types and holidays
  // -------------------------------------------------------------------------

  async types(ctx: RequestContext) {
    await this.setup.ensure(this.db, ctx.companyId!);
    return this.db
      .selectFrom('leave_types')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .orderBy('code')
      .execute();
  }

  async saveType(
    ctx: RequestContext,
    code: string,
    input: {
      name: string;
      accrual: 'statutory_annual' | 'yearly' | 'none';
      daysPerYear: string;
      payTiers: PayTier[];
      dayBasis: 'calendar' | 'working';
      requiresDocument?: boolean;
      unpaidInProbation?: boolean;
      gender?: 'female' | 'male' | null;
      isActive?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      await this.setup.ensure(trx, companyId);
      if (input.accrual === 'statutory_annual') {
        const other = await trx
          .selectFrom('leave_types')
          .select('code')
          .where('company_id', '=', companyId)
          .where('accrual', '=', 'statutory_annual')
          .where('code', '!=', code)
          .executeTakeFirst();
        if (other)
          throw new ConflictException(`${other.code} is already the statutory annual leave type`);
      }
      const values = {
        name: input.name,
        accrual: input.accrual,
        days_per_year: input.daysPerYear,
        pay_tiers: JSON.stringify(input.payTiers),
        day_basis: input.dayBasis,
        requires_document: input.requiresDocument ?? false,
        unpaid_in_probation: input.unpaidInProbation ?? false,
        gender: input.gender ?? null,
        is_active: input.isActive ?? true,
      };
      await trx
        .insertInto('leave_types')
        .values({ company_id: companyId, code, ...values })
        .onConflict((oc) => oc.columns(['company_id', 'code']).doUpdateSet(values))
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'hr.leave_type_saved',
        entityType: 'leave_type',
        entityId: code,
        after: values,
      });
    });
    return this.types(ctx);
  }

  async holidays(ctx: RequestContext, year: number) {
    return this.db
      .selectFrom('public_holidays')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .where('holiday', '>=', `${year}-01-01`)
      .where('holiday', '<=', `${year}-12-31`)
      .orderBy('holiday')
      .execute();
  }

  /** Replace the public holidays of a year (they are announced late, so edits are common). */
  async setHolidays(ctx: RequestContext, year: number, list: { date: string; name: string }[]) {
    if (list.some((h) => !h.date.startsWith(`${year}-`)))
      throw new UnprocessableEntityException(`All dates must be in ${year}`);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('public_holidays')
        .where('company_id', '=', ctx.companyId!)
        .where('holiday', '>=', `${year}-01-01`)
        .where('holiday', '<=', `${year}-12-31`)
        .execute();
      if (list.length)
        await trx
          .insertInto('public_holidays')
          .values(list.map((h) => ({ company_id: ctx.companyId!, holiday: h.date, name: h.name })))
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'hr.holidays_saved',
        entityType: 'public_holidays',
        entityId: String(year),
        after: { holidays: list },
      });
    });
    return this.holidays(ctx, year);
  }

  // -------------------------------------------------------------------------
  // Balances
  // -------------------------------------------------------------------------

  async balances(ctx: RequestContext, employeeId: string, asOf?: string) {
    await this.employees.assertAccess(ctx, employeeId, 'hr.employees.read');
    return this.balancesFor(this.db, ctx.companyId!, employeeId, asOf ?? today());
  }

  async balancesFor(executor: Kysely<DB>, companyId: string, employeeId: string, asOf: string) {
    await this.setup.ensure(executor, companyId);
    const e = await this.employees.lock(executor, companyId, employeeId);
    const types = await executor
      .selectFrom('leave_types')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('is_active', '=', true)
      .orderBy('code')
      .execute();
    const year = asOf.slice(0, 4);
    const out = [];
    for (const t of types) {
      if (t.gender && e.gender && t.gender !== e.gender) continue;
      const yearly = t.accrual === 'yearly';
      const used = await executor
        .selectFrom('leave_requests')
        .select([
          sql<string>`coalesce(sum(days) FILTER (WHERE status = 'approved'), 0)`.as('approved'),
          sql<string>`coalesce(sum(days) FILTER (WHERE status = 'pending_approval'), 0)`.as(
            'pending',
          ),
        ])
        .where('employee_id', '=', employeeId)
        .where('leave_type_id', '=', t.id)
        .$if(yearly, (q) =>
          q.where('start_date', '>=', `${year}-01-01`).where('start_date', '<=', `${year}-12-31`),
        )
        .executeTakeFirstOrThrow();
      const adj = await executor
        .selectFrom('leave_adjustments')
        .select(sql<string>`coalesce(sum(days), 0)`.as('days'))
        .where('employee_id', '=', employeeId)
        .where('leave_type_id', '=', t.id)
        .where('effective_date', '<=', asOf)
        .$if(yearly, (q) => q.where('effective_date', '>=', `${year}-01-01`))
        .executeTakeFirstOrThrow();
      let entitled: Decimal | null = null;
      if (t.accrual === 'statutory_annual') {
        const unpaid = await this.employees.unpaidLeaveDays(executor, employeeId, asOf);
        entitled = annualLeaveAccrued(e.join_date, asOf, unpaid);
      } else if (yearly) entitled = new Decimal(t.days_per_year);
      const available =
        entitled === null ? null : entitled.plus(adj.days).minus(used.approved).minus(used.pending);
      out.push({
        leave_type_id: t.id,
        code: t.code,
        name: t.name,
        accrual: t.accrual,
        entitled: entitled?.toString() ?? null,
        adjustments: new Decimal(adj.days).toString(),
        taken: new Decimal(used.approved).toString(),
        pending: new Decimal(used.pending).toString(),
        available: available?.toString() ?? null,
      });
    }
    return { as_of: asOf, employee_id: employeeId, balances: out };
  }

  async adjust(
    ctx: RequestContext,
    employeeId: string,
    input: {
      leaveTypeId: string;
      days: string;
      kind: 'opening' | 'adjustment' | 'carry_forward_expiry' | 'encashment';
      effectiveDate: string;
      reason: string;
    },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const e = await this.employees.lock(trx, ctx.companyId!, employeeId);
      if (e.user_id === ctx.user!.id)
        throw new ForbiddenException('You cannot adjust your own leave balance');
      await this.leaveType(trx, ctx.companyId!, input.leaveTypeId);
      const row = await trx
        .insertInto('leave_adjustments')
        .values({
          company_id: ctx.companyId!,
          employee_id: employeeId,
          leave_type_id: input.leaveTypeId,
          days: input.days,
          kind: input.kind,
          effective_date: input.effectiveDate,
          reason: input.reason,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'hr.leave_adjusted',
        entityType: 'employee',
        entityId: employeeId,
        after: { id: row.id, ...input },
      });
    });
    return this.balancesFor(this.db, ctx.companyId!, employeeId, today());
  }

  // -------------------------------------------------------------------------
  // Leave requests
  // -------------------------------------------------------------------------

  async listRequests(
    ctx: RequestContext,
    f: { employeeId?: string; status?: string; from?: string; to?: string; mine?: boolean },
  ) {
    let q = this.db
      .selectFrom('leave_requests as r')
      .innerJoin('employees as e', 'e.id', 'r.employee_id')
      .innerJoin('leave_types as t', 't.id', 'r.leave_type_id')
      .leftJoin('employees as m', 'm.id', 'e.manager_id')
      .selectAll('r')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
        't.code as leave_code',
        't.name as leave_name',
      ])
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.start_date', 'desc')
      .limit(500);
    if (f.employeeId) q = q.where('r.employee_id', '=', f.employeeId);
    if (f.status) q = q.where('r.status', '=', f.status as never);
    if (f.from) q = q.where('r.end_date', '>=', f.from);
    if (f.to) q = q.where('r.start_date', '<=', f.to);
    // Without HR rights: own requests and those of direct reports.
    if (f.mine || !ctx.permissions?.has('hr.employees.read'))
      q = q.where((eb) =>
        eb.or([eb('e.user_id', '=', ctx.user!.id), eb('m.user_id', '=', ctx.user!.id)]),
      );
    return q.execute();
  }

  async getRequest(ctx: RequestContext, id: string) {
    const r = await this.db
      .selectFrom('leave_requests as r')
      .innerJoin('employees as e', 'e.id', 'r.employee_id')
      .innerJoin('leave_types as t', 't.id', 'r.leave_type_id')
      .selectAll('r')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
        't.code as leave_code',
        't.name as leave_name',
        't.requires_document',
      ])
      .where('r.id', '=', id)
      .where('r.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!r) throw new NotFoundException('Leave request not found');
    await this.employees.assertAccess(ctx, r.employee_id, 'hr.employees.read');
    return { ...r, approval: await this.approvals.summary(ctx.companyId!, r.approval_request_id) };
  }

  /**
   * Request leave. Employees request for themselves (`hr.self`); HR records
   * leave for anyone (`hr.leave.manage`).
   */
  async createRequest(
    ctx: RequestContext,
    input: {
      employeeId?: string | null;
      leaveTypeId: string;
      startDate: string;
      endDate: string;
      halfDay?: boolean;
      reason?: string | null;
      documentId?: string | null;
      submit?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    const employeeId = await this.resolveEmployee(ctx, input.employeeId);
    const id = await this.db.transaction().execute(async (trx) => {
      const e = await this.employees.lock(trx, companyId, employeeId);
      if (e.status === 'terminated') throw new ConflictException('The employee has left');
      const t = await this.leaveType(trx, companyId, input.leaveTypeId);
      if (t.gender && e.gender && t.gender !== e.gender)
        throw new UnprocessableEntityException(`${t.name} does not apply to this employee`);
      const days = await this.countDays(
        trx,
        companyId,
        t,
        input.startDate,
        input.endDate,
        input.halfDay,
      );
      if (days <= 0) throw new UnprocessableEntityException('The dates contain no leave days');
      await this.assertNoOverlap(trx, employeeId, input.startDate, input.endDate, null);
      const number = await this.sequences.next(trx, companyId, 'leave_request');
      const row = await trx
        .insertInto('leave_requests')
        .values({
          company_id: companyId,
          number,
          employee_id: employeeId,
          leave_type_id: t.id,
          start_date: input.startDate,
          end_date: input.endDate,
          half_day: input.halfDay ?? false,
          days: String(days),
          reason: input.reason ?? null,
          document_id: input.documentId ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'leave_request.created',
        entityType: 'leave_request',
        entityId: row.id,
        after: { number, type: t.code, start: input.startDate, end: input.endDate, days },
      });
      if (input.submit) await this.submitIn(trx, ctx, row.id);
      return row.id;
    });
    return this.getRequest(ctx, id);
  }

  async submitRequest(ctx: RequestContext, id: string) {
    await this.db.transaction().execute((trx) => this.submitIn(trx, ctx, id));
    return this.getRequest(ctx, id);
  }

  private async submitIn(trx: Kysely<DB>, ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const r = await this.lockRequest(trx, companyId, id);
    await this.assertOwnerOrHr(ctx, r.employee_id, 'hr.leave.manage');
    if (r.status !== 'draft')
      throw new ConflictException(`The request is ${r.status.replace('_', ' ')}`);
    const e = await this.employees.lock(trx, companyId, r.employee_id);
    const t = await this.leaveType(trx, companyId, r.leave_type_id);
    // Balance check (the request itself is a draft, so not yet counted).
    if (t.accrual !== 'none') {
      const b = (await this.balancesFor(trx, companyId, e.id, r.start_date)).balances.find(
        (x) => x.leave_type_id === t.id,
      );
      if (b?.available !== null && b && new Decimal(b.available!).lt(r.days))
        throw new UnprocessableEntityException(
          `Not enough ${t.name.toLowerCase()}: ${b.available} days available, ${new Decimal(r.days).toString()} requested`,
        );
    }
    const round = r.approval_round + 1;
    const who = await hrApprovalContext(trx, e);
    const request = await this.approvals.submit(
      ctx,
      {
        documentType: 'leave_request',
        documentId: r.id,
        documentNumber: r.number,
        revision: round,
        title: `${r.number}: ${t.name}, ${e.first_name} ${e.last_name} (${new Decimal(r.days).toString()} days from ${r.start_date})`,
        amount: new Decimal(r.days).toFixed(2),
        currency: null,
        materialFields: {
          employee: e.employee_no,
          type: t.code,
          start: r.start_date,
          end: r.end_date,
          days: new Decimal(r.days).toString(),
          document_attached: !!r.document_id,
        },
        ...who,
      },
      trx,
    );
    await trx
      .updateTable('leave_requests')
      .set({
        approval_round: round,
        approval_request_id: request.id,
        status: request.status === 'approved' ? 'approved' : 'pending_approval',
        updated_at: new Date(),
      })
      .where('id', '=', r.id)
      .execute();
  }

  /** Withdraw a pending request, or cancel an approved one. */
  async cancelRequest(ctx: RequestContext, id: string, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRequest(trx, ctx.companyId!, id);
      await this.assertOwnerOrHr(ctx, r.employee_id, 'hr.leave.manage');
      if (['cancelled', 'rejected'].includes(r.status))
        throw new ConflictException(`The request is already ${r.status}`);
      if (
        r.status === 'approved' &&
        r.start_date <= today() &&
        !ctx.permissions?.has('hr.leave.manage')
      )
        throw new ForbiddenException('Leave that has started can only be cancelled by HR');
      if (r.status === 'pending_approval' && r.approval_request_id) {
        await trx
          .updateTable('approval_requests')
          .set({ status: 'cancelled', completed_at: new Date(), updated_at: new Date() })
          .where('id', '=', r.approval_request_id)
          .where('status', '=', 'pending')
          .execute();
        await trx
          .updateTable('approval_request_steps')
          .set({ status: 'skipped' })
          .where('request_id', '=', r.approval_request_id)
          .where('status', 'in', ['pending', 'waiting'])
          .execute();
      }
      await trx
        .updateTable('leave_requests')
        .set({ status: 'cancelled', cancel_reason: reason ?? null, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'leave_request.cancelled',
        entityType: 'leave_request',
        entityId: id,
        before: { status: r.status },
        after: { reason: reason ?? null },
      });
    });
    return this.getRequest(ctx, id);
  }

  /** Who is off on each day of a range (team calendar). */
  async calendar(ctx: RequestContext, from: string, to: string) {
    return this.listRequests(ctx, { from, to }).then((rows) =>
      rows.filter((r) => ['approved', 'pending_approval'].includes(r.status)),
    );
  }

  // -------------------------------------------------------------------------
  // Attendance
  // -------------------------------------------------------------------------

  async attendance(ctx: RequestContext, f: { employeeId?: string; from: string; to: string }) {
    if (f.employeeId) await this.employees.assertAccess(ctx, f.employeeId, 'hr.employees.read');
    else if (!ctx.permissions?.has('hr.employees.read'))
      throw new ForbiddenException('Choose an employee');
    let q = this.db
      .selectFrom('attendance_records as a')
      .innerJoin('employees as e', 'e.id', 'a.employee_id')
      .selectAll('a')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
      ])
      .where('a.company_id', '=', ctx.companyId!)
      .where('a.work_date', '>=', f.from)
      .where('a.work_date', '<=', f.to)
      .orderBy('a.work_date')
      .orderBy('e.employee_no')
      .limit(5000);
    if (f.employeeId) q = q.where('a.employee_id', '=', f.employeeId);
    return q.execute();
  }

  /**
   * Record or correct attendance (manual entry, a device export or a CSV
   * import). One record per employee and day; a later import replaces it.
   */
  async recordAttendance(
    ctx: RequestContext,
    rows: {
      employeeId?: string;
      employeeNo?: string;
      workDate: string;
      checkIn?: string | null;
      checkOut?: string | null;
      status?: AttendanceStatus;
      notes?: string | null;
    }[],
    source: 'manual' | 'device' | 'import' = 'manual',
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const settings = await this.setup.settings(trx, companyId);
      const byNo = new Map<string, string>();
      let written = 0;
      const errors: string[] = [];
      for (const [i, r] of rows.entries()) {
        let employeeId = r.employeeId ?? null;
        if (!employeeId && r.employeeNo) {
          if (!byNo.has(r.employeeNo)) {
            const e = await trx
              .selectFrom('employees')
              .select('id')
              .where('company_id', '=', companyId)
              .where('employee_no', '=', r.employeeNo)
              .executeTakeFirst();
            if (e) byNo.set(r.employeeNo, e.id);
          }
          employeeId = byNo.get(r.employeeNo) ?? null;
        }
        if (!employeeId) {
          errors.push(`Row ${i + 1}: unknown employee ${r.employeeNo ?? ''}`);
          continue;
        }
        const checkIn = r.checkIn ? new Date(r.checkIn) : null;
        const checkOut = r.checkOut ? new Date(r.checkOut) : null;
        if (checkIn && checkOut && checkOut < checkIn) {
          errors.push(`Row ${i + 1}: check-out is before check-in`);
          continue;
        }
        const hours =
          checkIn && checkOut
            ? new Decimal(checkOut.getTime() - checkIn.getTime()).div(3_600_000).toDecimalPlaces(2)
            : new Decimal(0);
        const status: AttendanceStatus = r.status ?? (checkIn ? 'present' : 'absent');
        const values = {
          check_in: checkIn,
          check_out: checkOut,
          hours_worked: hours.toFixed(2),
          status,
          source,
          notes: r.notes ?? null,
          updated_by: ctx.user!.id,
          updated_at: new Date(),
        };
        await trx
          .insertInto('attendance_records')
          .values({
            company_id: companyId,
            employee_id: employeeId,
            work_date: r.workDate,
            ...values,
          })
          .onConflict((oc) => oc.columns(['employee_id', 'work_date']).doUpdateSet(values))
          .execute();
        written += 1;
      }
      await this.audit.record(trx, ctx, {
        action: 'hr.attendance_recorded',
        entityType: 'attendance',
        entityId: companyId,
        metadata: { source, rows: rows.length, written, errors: errors.length },
      });
      return { written, errors, hours_per_day: settings.hours_per_day };
    });
  }

  /** Parse a device or spreadsheet export: employee_no,date,check_in,check_out[,status]. */
  parseAttendanceCsv(csv: string) {
    const lines = csv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return [];
    const header = lines[0]
      .toLowerCase()
      .split(',')
      .map((h) => h.trim());
    const col = (n: string) => header.indexOf(n);
    const [no, d, ci, co, st] = ['employee_no', 'date', 'check_in', 'check_out', 'status'].map(col);
    if (no < 0 || d < 0)
      throw new UnprocessableEntityException('The CSV needs employee_no and date columns');
    return lines.slice(1).map((l) => {
      const c = l.split(',').map((x) => x.trim());
      const at = (t: string) =>
        t ? (t.length <= 5 ? `${c[d]}T${t.padStart(5, '0')}:00+04:00` : t) : null;
      return {
        employeeNo: c[no],
        workDate: c[d],
        checkIn: ci >= 0 ? at(c[ci]) : null,
        checkOut: co >= 0 ? at(c[co]) : null,
        status: st >= 0 && c[st] ? (c[st] as AttendanceStatus) : undefined,
      };
    });
  }

  /** Per employee for a period: days present, absent, hours and hours above the standard day. */
  async attendanceSummary(ctx: RequestContext, from: string, to: string) {
    const settings = await this.setup.settings(this.db, ctx.companyId!);
    const rows = await this.db
      .selectFrom('attendance_records as a')
      .innerJoin('employees as e', 'e.id', 'a.employee_id')
      .select([
        'a.employee_id',
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
        sql<string>`count(*) FILTER (WHERE a.status IN ('present', 'late'))`.as('present_days'),
        sql<string>`count(*) FILTER (WHERE a.status = 'late')`.as('late_days'),
        sql<string>`count(*) FILTER (WHERE a.status = 'absent')`.as('absent_days'),
        sql<string>`coalesce(sum(a.hours_worked), 0)`.as('hours'),
        sql<string>`coalesce(sum(greatest(a.hours_worked - ${settings.hours_per_day}::numeric, 0)), 0)`.as(
          'extra_hours',
        ),
      ])
      .where('a.company_id', '=', ctx.companyId!)
      .where('a.work_date', '>=', from)
      .where('a.work_date', '<=', to)
      .groupBy(['a.employee_id', 'e.employee_no', 'e.first_name', 'e.last_name'])
      .orderBy('e.employee_no')
      .execute();
    return { from, to, hours_per_day: settings.hours_per_day, employees: rows };
  }

  // -------------------------------------------------------------------------
  // Overtime
  // -------------------------------------------------------------------------

  async listOvertime(ctx: RequestContext, f: { employeeId?: string; status?: string }) {
    let q = this.db
      .selectFrom('overtime_requests as o')
      .innerJoin('employees as e', 'e.id', 'o.employee_id')
      .leftJoin('employees as m', 'm.id', 'e.manager_id')
      .leftJoin('projects as p', 'p.id', 'o.project_id')
      .selectAll('o')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
        'p.code as project_code',
      ])
      .where('o.company_id', '=', ctx.companyId!)
      .orderBy('o.work_date', 'desc')
      .limit(500);
    if (f.employeeId) q = q.where('o.employee_id', '=', f.employeeId);
    if (f.status) q = q.where('o.status', '=', f.status as never);
    if (!ctx.permissions?.has('hr.employees.read'))
      q = q.where((eb) =>
        eb.or([eb('e.user_id', '=', ctx.user!.id), eb('m.user_id', '=', ctx.user!.id)]),
      );
    const rows = await q.execute();
    return Promise.all(
      rows.map(async (r) => ({
        ...r,
        approval: await this.approvals.summary(ctx.companyId!, r.approval_request_id),
      })),
    );
  }

  async createOvertime(
    ctx: RequestContext,
    input: {
      employeeId?: string | null;
      workDate: string;
      hours: string;
      kind?: 'normal' | 'night' | 'rest_day';
      reason?: string | null;
      projectId?: string | null;
      submit?: boolean;
    },
  ) {
    const companyId = ctx.companyId!;
    const employeeId = await this.resolveEmployee(ctx, input.employeeId);
    const id = await this.db.transaction().execute(async (trx) => {
      const e = await this.employees.lock(trx, companyId, employeeId);
      if (e.status === 'terminated') throw new ConflictException('The employee has left');
      const number = await this.sequences.next(trx, companyId, 'overtime_request');
      const row = await trx
        .insertInto('overtime_requests')
        .values({
          company_id: companyId,
          number,
          employee_id: employeeId,
          work_date: input.workDate,
          hours: input.hours,
          kind: input.kind ?? 'normal',
          reason: input.reason ?? null,
          project_id: input.projectId ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'overtime_request.created',
        entityType: 'overtime_request',
        entityId: row.id,
        after: { number, date: input.workDate, hours: input.hours, kind: input.kind ?? 'normal' },
      });
      if (input.submit) await this.submitOvertimeIn(trx, ctx, row.id);
      return row.id;
    });
    return (await this.listOvertime(ctx, { employeeId })).find((o) => o.id === id);
  }

  async submitOvertime(ctx: RequestContext, id: string) {
    await this.db.transaction().execute((trx) => this.submitOvertimeIn(trx, ctx, id));
    const r = await this.db
      .selectFrom('overtime_requests')
      .select('employee_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    return (await this.listOvertime(ctx, { employeeId: r.employee_id })).find((o) => o.id === id);
  }

  private async submitOvertimeIn(trx: Kysely<DB>, ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const o = await trx
      .selectFrom('overtime_requests')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!o) throw new NotFoundException('Overtime request not found');
    await this.assertOwnerOrHr(ctx, o.employee_id, 'hr.leave.manage');
    if (o.status !== 'draft') throw new ConflictException(`The request is ${o.status}`);
    const e = await this.employees.lock(trx, companyId, o.employee_id);
    const round = o.approval_round + 1;
    const request = await this.approvals.submit(
      ctx,
      {
        documentType: 'overtime_request',
        documentId: o.id,
        documentNumber: o.number,
        revision: round,
        title: `${o.number}: ${new Decimal(o.hours).toString()} h overtime (${o.kind.replace('_', ' ')}), ${e.first_name} ${e.last_name}, ${o.work_date}`,
        amount: new Decimal(o.hours).toFixed(2),
        currency: null,
        materialFields: {
          employee: e.employee_no,
          date: o.work_date,
          hours: new Decimal(o.hours).toString(),
          kind: o.kind,
          // Art. 17: overtime should not exceed 2 hours a day.
          above_two_hours: new Decimal(o.hours).gt(2),
        },
        ...(await hrApprovalContext(trx, e)),
      },
      trx,
    );
    await trx
      .updateTable('overtime_requests')
      .set({
        approval_round: round,
        approval_request_id: request.id,
        status: request.status === 'approved' ? 'approved' : 'pending_approval',
        updated_at: new Date(),
      })
      .where('id', '=', o.id)
      .execute();
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** The employee a self-service request is for. */
  async resolveEmployee(ctx: RequestContext, employeeId?: string | null) {
    const mine = await this.db
      .selectFrom('employees')
      .select('id')
      .where('company_id', '=', ctx.companyId!)
      .where('user_id', '=', ctx.user!.id)
      .executeTakeFirst();
    if (!employeeId || employeeId === mine?.id) {
      if (!mine) throw new UnprocessableEntityException('Choose an employee');
      if (!ctx.permissions?.has('hr.self') && !ctx.permissions?.has('hr.leave.manage'))
        throw new ForbiddenException('Self-service needs hr.self');
      return mine.id;
    }
    if (!ctx.permissions?.has('hr.leave.manage'))
      throw new ForbiddenException('Recording this for another employee needs hr.leave.manage');
    return employeeId;
  }

  private async assertOwnerOrHr(ctx: RequestContext, employeeId: string, hrPermission: string) {
    if (ctx.permissions?.has(hrPermission)) return;
    if (await this.employees.isSelf(ctx, employeeId)) return;
    throw new ForbiddenException('This belongs to another employee');
  }

  private async leaveType(executor: Kysely<DB>, companyId: string, id: string) {
    const t = await executor
      .selectFrom('leave_types')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!t) throw new UnprocessableEntityException('Unknown leave type');
    if (!t.is_active) throw new UnprocessableEntityException(`${t.name} is not in use`);
    return t;
  }

  async countDays(
    executor: Kysely<DB>,
    companyId: string,
    t: { accrual: string; day_basis: 'calendar' | 'working' },
    start: string,
    end: string,
    halfDay?: boolean,
  ) {
    const settings = await this.setup.settings(executor, companyId);
    const basis = t.accrual === 'statutory_annual' ? settings.annual_leave_basis : t.day_basis;
    const holidays = await this.setup.holidays(executor, companyId, start, end);
    return leaveDays(start, end, basis, settings.weekend_days, holidays, halfDay);
  }

  private async assertNoOverlap(
    trx: Kysely<DB>,
    employeeId: string,
    start: string,
    end: string,
    exceptId: string | null,
  ) {
    const clash = await trx
      .selectFrom('leave_requests')
      .select(['number', 'start_date', 'end_date'])
      .where('employee_id', '=', employeeId)
      .where('status', 'in', ['draft', 'pending_approval', 'approved'])
      .where('start_date', '<=', end)
      .where('end_date', '>=', start)
      .$if(!!exceptId, (q) => q.where('id', '!=', exceptId!))
      .executeTakeFirst();
    if (clash)
      throw new ConflictException(
        `Overlaps ${clash.number} (${clash.start_date} to ${clash.end_date})`,
      );
  }

  private async lockRequest(trx: Kysely<DB>, companyId: string, id: string) {
    const r = await trx
      .selectFrom('leave_requests')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!r) throw new NotFoundException('Leave request not found');
    return r;
  }
}

export const today = () => new Date().toISOString().slice(0, 10);
