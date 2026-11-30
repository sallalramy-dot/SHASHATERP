import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, EmployeeDocType, ExitReason, PaymentMethodHr } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { likePattern } from '../../common/columns';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { HrSetupService } from './hr-setup.service';
import { addDays, annualLeaveAccrued, gratuity, validIban } from './uae-labour';

export interface EmployeeInput {
  employeeNo?: string;
  userId?: string | null;
  firstName?: string;
  lastName?: string;
  fullNameAr?: string | null;
  workEmail?: string | null;
  personalEmail?: string | null;
  phone?: string | null;
  nationality?: string | null;
  gender?: 'female' | 'male' | null;
  dateOfBirth?: string | null;
  maritalStatus?: string | null;
  homeAddress?: string | null;
  emergencyContact?: string | null;
  departmentId?: string | null;
  siteId?: string | null;
  jobTitle?: string | null;
  gradeId?: string | null;
  managerId?: string | null;
  joinDate?: string;
  probationEnd?: string | null;
  contractType?: 'limited' | 'unlimited' | 'part_time' | 'temporary';
  contractEnd?: string | null;
  workPermitNo?: string | null;
  costProjectId?: string | null;
  notes?: string | null;
}

export interface SalaryInput {
  effectiveDate: string;
  basicSalary: string;
  housingAllowance?: string;
  transportAllowance?: string;
  otherAllowance?: string;
  reason: string;
}

export interface BankInput {
  paymentMethod: PaymentMethodHr;
  bankName?: string | null;
  iban?: string | null;
  wpsRoutingCode?: string | null;
  molPersonId?: string | null;
}

/** Personal data under the UAE PDPL: shown only with `hr.personal.read`. */
export const PERSONAL_FIELDS = [
  'date_of_birth',
  'marital_status',
  'home_address',
  'emergency_contact',
  'personal_email',
  'nationality',
  'bank_name',
  'iban',
  'wps_routing_code',
  'mol_person_id',
  'work_permit_no',
] as const;
/** Salary: shown only with `hr.salary.read`. */
export const SALARY_FIELDS = [
  'basic_salary',
  'housing_allowance',
  'transport_allowance',
  'other_allowance',
] as const;

const COLUMN_MAP: Record<keyof EmployeeInput, string> = {
  employeeNo: 'employee_no',
  userId: 'user_id',
  firstName: 'first_name',
  lastName: 'last_name',
  fullNameAr: 'full_name_ar',
  workEmail: 'work_email',
  personalEmail: 'personal_email',
  phone: 'phone',
  nationality: 'nationality',
  gender: 'gender',
  dateOfBirth: 'date_of_birth',
  maritalStatus: 'marital_status',
  homeAddress: 'home_address',
  emergencyContact: 'emergency_contact',
  departmentId: 'department_id',
  siteId: 'site_id',
  jobTitle: 'job_title',
  gradeId: 'grade_id',
  managerId: 'manager_id',
  joinDate: 'join_date',
  probationEnd: 'probation_end',
  contractType: 'contract_type',
  contractEnd: 'contract_end',
  workPermitNo: 'work_permit_no',
  costProjectId: 'cost_project_id',
  notes: 'notes',
};
const PERSONAL_INPUTS = new Set([
  'personalEmail',
  'nationality',
  'dateOfBirth',
  'maritalStatus',
  'homeAddress',
  'emergencyContact',
  'workPermitNo',
]);

type Row = Record<string, unknown> & { id: string; user_id: string | null };

/**
 * Employees: the HR master record, kept apart from ERP user accounts (an
 * employee may have no login; a login may belong to a contractor). A
 * linked user lets the employee use self-service and lets the approval
 * engine find their line manager.
 *
 * Governance:
 * - Personal data (PDPL) and salary are separate permissions; everyone
 *   else sees a directory record. Each view of another person's personal
 *   data or salary is written to the audit log.
 * - Salary and bank details change only through their own actions (with
 *   `hr.salary.manage`), keep an effective-dated history and are flagged
 *   to payroll approvers, who cannot be the person who made the change.
 */
@Injectable()
export class EmployeesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly setup: HrSetupService,
  ) {}

  // -------------------------------------------------------------------------
  // Visibility
  // -------------------------------------------------------------------------

  private can(ctx: RequestContext, p: string) {
    return !!ctx.permissions?.has(p);
  }

  /** Remove what the caller may not see. Own record: everything except nothing. */
  redact<T extends Row>(ctx: RequestContext, row: T): T {
    const own = row.user_id !== null && row.user_id === ctx.user?.id;
    const out: Record<string, unknown> = { ...row };
    if (!own && !this.can(ctx, 'hr.personal.read'))
      for (const f of PERSONAL_FIELDS) if (f in out) out[f] = null;
    if (!own && !this.can(ctx, 'hr.salary.read'))
      for (const f of SALARY_FIELDS) if (f in out) out[f] = null;
    return out as T;
  }

  /** The caller's own employee record in this company. */
  async mine(ctx: RequestContext) {
    const e = await this.db
      .selectFrom('employees')
      .select('id')
      .where('company_id', '=', ctx.companyId!)
      .where('user_id', '=', ctx.user!.id)
      .executeTakeFirst();
    if (!e) throw new NotFoundException('You have no employee record in this company');
    return e.id;
  }

  /** Is the caller this employee (self-service)? */
  async isSelf(ctx: RequestContext, employeeId: string) {
    const e = await this.db
      .selectFrom('employees')
      .select('user_id')
      .where('id', '=', employeeId)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    return !!e && e.user_id === ctx.user!.id;
  }

  /** Is the caller the employee's line manager (directly)? */
  async isManagerOf(ctx: RequestContext, employeeId: string) {
    const e = await this.db
      .selectFrom('employees as e')
      .innerJoin('employees as m', 'm.id', 'e.manager_id')
      .select('m.user_id')
      .where('e.id', '=', employeeId)
      .executeTakeFirst();
    return !!e && e.user_id === ctx.user!.id;
  }

  /**
   * Access rule for HR documents about one employee (leave, overtime,
   * claims): HR staff with the permission, the employee, or their manager.
   */
  async assertAccess(ctx: RequestContext, employeeId: string, hrPermission: string) {
    if (this.can(ctx, hrPermission)) return;
    if (await this.isSelf(ctx, employeeId)) return;
    if (await this.isManagerOf(ctx, employeeId)) return;
    throw new ForbiddenException('This belongs to another employee');
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async list(ctx: RequestContext, f: { status?: string; search?: string; departmentId?: string }) {
    let q = this.db
      .selectFrom('employees as e')
      .leftJoin('departments as d', 'd.id', 'e.department_id')
      .leftJoin('employees as m', 'm.id', 'e.manager_id')
      .leftJoin('hr_grades as g', 'g.id', 'e.grade_id')
      .select([
        'e.id',
        'e.employee_no',
        'e.user_id',
        'e.first_name',
        'e.last_name',
        'e.work_email',
        'e.job_title',
        'e.status',
        'e.join_date',
        'e.last_working_day',
        'e.basic_salary',
        'e.housing_allowance',
        'e.transport_allowance',
        'e.other_allowance',
        'e.payment_method',
        'd.name as department_name',
        'g.code as grade_code',
        sql<string>`m.first_name || ' ' || m.last_name`.as('manager_name'),
      ])
      .where('e.company_id', '=', ctx.companyId!)
      .where('e.anonymised_at', 'is', null)
      .orderBy('e.employee_no')
      .limit(1000);
    if (f.status) q = q.where('e.status', '=', f.status as never);
    if (f.departmentId) q = q.where('e.department_id', '=', f.departmentId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('e.employee_no', 'ilike', like),
          eb('e.first_name', 'ilike', like),
          eb('e.last_name', 'ilike', like),
          eb('e.job_title', 'ilike', like),
        ]),
      );
    }
    return (await q.execute()).map((r) => this.redact(ctx, r));
  }

  async get(ctx: RequestContext, id: string, opts: { logView?: boolean } = {}) {
    const companyId = ctx.companyId!;
    const e = await this.db
      .selectFrom('employees as e')
      .leftJoin('departments as d', 'd.id', 'e.department_id')
      .leftJoin('employees as m', 'm.id', 'e.manager_id')
      .leftJoin('hr_grades as g', 'g.id', 'e.grade_id')
      .leftJoin('users as u', 'u.id', 'e.user_id')
      .leftJoin('projects as p', 'p.id', 'e.cost_project_id')
      .selectAll('e')
      .select([
        'd.name as department_name',
        'g.code as grade_code',
        'g.min_salary as grade_min',
        'g.max_salary as grade_max',
        'u.email as user_email',
        'p.code as cost_project_code',
        sql<string>`m.first_name || ' ' || m.last_name`.as('manager_name'),
      ])
      .where('e.id', '=', id)
      .where('e.company_id', '=', companyId)
      .executeTakeFirst();
    if (!e) throw new NotFoundException('Employee not found');
    const own = e.user_id === ctx.user!.id;
    if (!own && !this.can(ctx, 'hr.employees.read') && !(await this.isManagerOf(ctx, id)))
      throw new ForbiddenException('You can only see your own employee record');
    const seesPersonal = own || this.can(ctx, 'hr.personal.read');
    const seesSalary = own || this.can(ctx, 'hr.salary.read');
    if (!own && opts.logView !== false && (seesPersonal || seesSalary))
      await this.audit.record(this.db, ctx, {
        action: 'hr.personal_data_viewed',
        entityType: 'employee',
        entityId: id,
        metadata: { personal: seesPersonal, salary: seesSalary },
      });
    const documents = await this.db
      .selectFrom('employee_documents')
      .selectAll()
      .where('employee_id', '=', id)
      .orderBy('expiry_date')
      .execute();
    const training = await this.db
      .selectFrom('training_records')
      .selectAll()
      .where('employee_id', '=', id)
      .orderBy('start_date', 'desc')
      .execute();
    const salaryHistory = seesSalary
      ? await this.db
          .selectFrom('employee_salary_history as h')
          .leftJoin('users as u', 'u.id', 'h.changed_by')
          .selectAll('h')
          .select('u.display_name as changed_by_name')
          .where('h.employee_id', '=', id)
          .orderBy('h.effective_date', 'desc')
          .execute()
      : null;
    return {
      ...this.redact(ctx, e),
      gross_salary: seesSalary
        ? new Decimal(e.basic_salary)
            .plus(e.housing_allowance)
            .plus(e.transport_allowance)
            .plus(e.other_allowance)
            .toFixed(2)
        : null,
      documents: documents.map((d) =>
        seesPersonal ? d : { ...d, number: d.number ? `••••${d.number.slice(-3)}` : null },
      ),
      training,
      salary_history: salaryHistory,
    };
  }

  // -------------------------------------------------------------------------
  // Hire and edit
  // -------------------------------------------------------------------------

  async create(
    ctx: RequestContext,
    input: EmployeeInput & { firstName: string; lastName: string; joinDate: string },
    salary?: Omit<SalaryInput, 'effectiveDate' | 'reason'> | null,
    bank?: BankInput | null,
  ) {
    const companyId = ctx.companyId!;
    if ((salary || bank) && !this.can(ctx, 'hr.salary.manage'))
      throw new ForbiddenException('Setting salary or bank details needs hr.salary.manage');
    const id = await this.db.transaction().execute(async (trx) => {
      const settings = await this.setup.settings(trx, companyId);
      await this.checkRefs(trx, companyId, input, null);
      const employeeNo =
        input.employeeNo?.trim() || (await this.sequences.next(trx, companyId, 'employee'));
      const clash = await trx
        .selectFrom('employees')
        .select('id')
        .where('company_id', '=', companyId)
        .where('employee_no', '=', employeeNo)
        .executeTakeFirst();
      if (clash) throw new ConflictException(`Employee number ${employeeNo} is already used`);
      const values: Record<string, unknown> = {};
      for (const [k, col] of Object.entries(COLUMN_MAP)) {
        const v = input[k as keyof EmployeeInput];
        if (v !== undefined) values[col] = v;
      }
      const row = await trx
        .insertInto('employees')
        .values({
          ...(values as object),
          company_id: companyId,
          employee_no: employeeNo,
          first_name: input.firstName,
          last_name: input.lastName,
          join_date: input.joinDate,
          probation_end:
            input.probationEnd ?? addMonthsSimple(input.joinDate, settings.probation_months),
          status: input.joinDate > new Date().toISOString().slice(0, 10) ? 'onboarding' : 'active',
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'employee.hired',
        entityType: 'employee',
        entityId: row.id,
        after: {
          employee_no: employeeNo,
          name: `${input.firstName} ${input.lastName}`,
          join_date: input.joinDate,
        },
      });
      if (salary)
        await this.writeSalary(trx, ctx, row.id, {
          ...salary,
          effectiveDate: input.joinDate,
          reason: 'Starting salary',
        });
      if (bank) await this.writeBank(trx, ctx, row.id, bank);
      await emitEvent(trx, {
        companyId,
        type: 'employee.hired',
        aggregateType: 'employee',
        aggregateId: row.id,
        payload: { employee_no: employeeNo, join_date: input.joinDate },
      });
      return row.id;
    });
    return this.get(ctx, id, { logView: false });
  }

  async update(ctx: RequestContext, id: string, input: EmployeeInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const e = await this.lock(trx, companyId, id);
      if (e.anonymised_at) throw new ConflictException('This record has been anonymised');
      if (input.employeeNo && input.employeeNo !== e.employee_no)
        throw new UnprocessableEntityException('The employee number cannot change');
      if (
        !this.can(ctx, 'hr.personal.read') &&
        Object.keys(input).some((k) => PERSONAL_INPUTS.has(k))
      )
        throw new ForbiddenException('Changing personal data needs hr.personal.read');
      await this.checkRefs(trx, companyId, input, id);
      const set: Record<string, unknown> = {};
      for (const [k, col] of Object.entries(COLUMN_MAP)) {
        if (k === 'employeeNo') continue;
        const v = input[k as keyof EmployeeInput];
        if (v !== undefined) set[col] = v;
      }
      if (!Object.keys(set).length) return;
      const before: Record<string, unknown> = {};
      for (const col of Object.keys(set)) before[col] = (e as Record<string, unknown>)[col];
      await trx
        .updateTable('employees')
        .set({ ...(set as object), updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'employee.updated',
        entityType: 'employee',
        entityId: id,
        before,
        after: set,
      });
    });
    return this.get(ctx, id, { logView: false });
  }

  async changeSalary(ctx: RequestContext, id: string, input: SalaryInput) {
    await this.db.transaction().execute(async (trx) => {
      const e = await this.lock(trx, ctx.companyId!, id);
      if (e.status === 'terminated') throw new ConflictException('The employee has left');
      await this.writeSalary(trx, ctx, id, input);
    });
    return this.get(ctx, id, { logView: false });
  }

  private async writeSalary(trx: Kysely<DB>, ctx: RequestContext, id: string, input: SalaryInput) {
    const e = await this.lock(trx, ctx.companyId!, id);
    const next = {
      basic_salary: new Decimal(input.basicSalary).toFixed(2),
      housing_allowance: new Decimal(input.housingAllowance ?? 0).toFixed(2),
      transport_allowance: new Decimal(input.transportAllowance ?? 0).toFixed(2),
      other_allowance: new Decimal(input.otherAllowance ?? 0).toFixed(2),
    };
    if (e.grade_id) {
      const g = await trx
        .selectFrom('hr_grades')
        .select(['code', 'min_salary', 'max_salary'])
        .where('id', '=', e.grade_id)
        .executeTakeFirst();
      const gross = Object.values(next).reduce((s, v) => s.plus(v), new Decimal(0));
      if (
        g &&
        ((g.min_salary && gross.lt(g.min_salary)) || (g.max_salary && gross.gt(g.max_salary)))
      )
        throw new UnprocessableEntityException(
          `Gross salary ${gross.toFixed(2)} is outside grade ${g.code} (${g.min_salary ?? '–'} to ${g.max_salary ?? '–'})`,
        );
    }
    await trx
      .insertInto('employee_salary_history')
      .values({
        company_id: ctx.companyId!,
        employee_id: id,
        effective_date: input.effectiveDate,
        ...next,
        reason: input.reason,
        changed_by: ctx.user!.id,
      })
      .execute();
    // The current salary is the latest effective one.
    const current = await trx
      .selectFrom('employee_salary_history')
      .selectAll()
      .where('employee_id', '=', id)
      .where('effective_date', '<=', sql<string>`greatest(current_date, ${e.join_date}::date)`)
      .orderBy('effective_date', 'desc')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (current)
      await trx
        .updateTable('employees')
        .set({
          basic_salary: current.basic_salary,
          housing_allowance: current.housing_allowance,
          transport_allowance: current.transport_allowance,
          other_allowance: current.other_allowance,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
    await this.audit.record(trx, ctx, {
      action: 'employee.salary_changed',
      entityType: 'employee',
      entityId: id,
      before: {
        basic_salary: e.basic_salary,
        housing_allowance: e.housing_allowance,
        transport_allowance: e.transport_allowance,
        other_allowance: e.other_allowance,
      },
      after: { ...next, effective_date: input.effectiveDate, reason: input.reason },
    });
  }

  async changeBank(ctx: RequestContext, id: string, input: BankInput) {
    await this.db.transaction().execute(async (trx) => {
      await this.lock(trx, ctx.companyId!, id);
      await this.writeBank(trx, ctx, id, input);
    });
    return this.get(ctx, id, { logView: false });
  }

  private async writeBank(trx: Kysely<DB>, ctx: RequestContext, id: string, input: BankInput) {
    const e = await this.lock(trx, ctx.companyId!, id);
    const iban = input.iban?.replace(/\s/g, '').toUpperCase() || null;
    if (input.paymentMethod === 'wps_bank' && iban && !validIban(iban))
      throw new UnprocessableEntityException('Not a valid UAE IBAN (AE followed by 21 digits)');
    const set = {
      payment_method: input.paymentMethod,
      bank_name: input.bankName ?? null,
      iban,
      wps_routing_code: input.wpsRoutingCode ?? null,
      mol_person_id: input.molPersonId ?? e.mol_person_id,
    };
    await trx
      .updateTable('employees')
      .set({ ...set, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    // Bank details are a fraud risk: the change is audited with the old
    // values (masked) and flagged on the next payroll run.
    const mask = (v: string | null) => (v ? `••••${v.slice(-4)}` : null);
    await this.audit.record(trx, ctx, {
      action: 'employee.bank_changed',
      entityType: 'employee',
      entityId: id,
      before: { payment_method: e.payment_method, iban: mask(e.iban), bank: e.bank_name },
      after: { payment_method: set.payment_method, iban: mask(set.iban), bank: set.bank_name },
    });
  }

  // -------------------------------------------------------------------------
  // Exit
  // -------------------------------------------------------------------------

  async giveNotice(
    ctx: RequestContext,
    id: string,
    input: { lastWorkingDay: string; exitReason: ExitReason; notes?: string | null },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const e = await this.lock(trx, ctx.companyId!, id);
      if (e.status === 'terminated') throw new ConflictException('The employee has already left');
      if (input.lastWorkingDay < e.join_date)
        throw new UnprocessableEntityException('The last working day is before the join date');
      await trx
        .updateTable('employees')
        .set({
          status: 'on_notice',
          last_working_day: input.lastWorkingDay,
          exit_reason: input.exitReason,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'employee.notice_recorded',
        entityType: 'employee',
        entityId: id,
        after: {
          last_working_day: input.lastWorkingDay,
          exit_reason: input.exitReason,
          notes: input.notes ?? null,
        },
      });
    });
    return this.get(ctx, id, { logView: false });
  }

  /** Mark leavers whose last day has passed (called when their final payroll posts). */
  async markLeft(trx: Kysely<DB>, ctx: RequestContext, ids: string[]) {
    if (!ids.length) return;
    await trx
      .updateTable('employees')
      .set({ status: 'terminated', updated_at: new Date() })
      .where('id', 'in', ids)
      .execute();
    for (const id of ids)
      await this.audit.record(trx, ctx, {
        action: 'employee.exited',
        entityType: 'employee',
        entityId: id,
      });
  }

  /**
   * Final settlement preview: gratuity, leave encashment (unused annual
   * leave at the basic daily wage) and the pro-rata salary for the last
   * month, which the payroll run pays.
   */
  async finalSettlement(ctx: RequestContext, id: string, lastDay?: string) {
    const companyId = ctx.companyId!;
    const e = await this.lock(this.db, companyId, id);
    const day = lastDay ?? e.last_working_day;
    if (!day) throw new UnprocessableEntityException('Give the last working day');
    return this.settlementFor(this.db, companyId, e, day);
  }

  async settlementFor(
    executor: Kysely<DB>,
    companyId: string,
    e: { id: string; join_date: string; basic_salary: string },
    lastDay: string,
  ) {
    const settings = await this.setup.settings(executor, companyId);
    const unpaid = await this.unpaidLeaveDays(executor, e.id, lastDay);
    const g = gratuity(e.basic_salary, e.join_date, lastDay, unpaid, settings.daily_rate_divisor);
    const leave = await this.annualBalance(executor, companyId, e, lastDay);
    const daily = new Decimal(e.basic_salary).div(settings.daily_rate_divisor);
    return {
      last_working_day: lastDay,
      service_years: g.years.toString(),
      unpaid_leave_days: unpaid,
      gratuity_days: g.days.toString(),
      gratuity: g.amount.toFixed(2),
      leave_balance_days: leave.toString(),
      leave_encashment: Decimal.max(0, daily.times(leave))
        .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
        .toFixed(2),
    };
  }

  /** Approved unpaid leave days (they do not count as service). */
  async unpaidLeaveDays(executor: Kysely<DB>, employeeId: string, asOf: string) {
    const r = await executor
      .selectFrom('leave_requests as r')
      .innerJoin('leave_types as t', 't.id', 'r.leave_type_id')
      .select(sql<string>`coalesce(sum(r.days), 0)`.as('days'))
      .where('r.employee_id', '=', employeeId)
      .where('r.status', '=', 'approved')
      .where('t.code', '=', 'UNPAID')
      .where('r.start_date', '<=', asOf)
      .executeTakeFirstOrThrow();
    return Number(r.days);
  }

  /** Annual leave balance on a date: accrued + adjustments − approved and pending leave. */
  async annualBalance(
    executor: Kysely<DB>,
    companyId: string,
    e: { id: string; join_date: string },
    asOf: string,
  ) {
    const type = await executor
      .selectFrom('leave_types')
      .select('id')
      .where('company_id', '=', companyId)
      .where('accrual', '=', 'statutory_annual')
      .executeTakeFirst();
    if (!type) return new Decimal(0);
    const unpaid = await this.unpaidLeaveDays(executor, e.id, asOf);
    const accrued = annualLeaveAccrued(e.join_date, asOf, unpaid);
    const adj = await executor
      .selectFrom('leave_adjustments')
      .select(sql<string>`coalesce(sum(days), 0)`.as('days'))
      .where('employee_id', '=', e.id)
      .where('leave_type_id', '=', type.id)
      .where('effective_date', '<=', asOf)
      .executeTakeFirstOrThrow();
    const taken = await executor
      .selectFrom('leave_requests')
      .select(sql<string>`coalesce(sum(days), 0)`.as('days'))
      .where('employee_id', '=', e.id)
      .where('leave_type_id', '=', type.id)
      .where('status', 'in', ['approved', 'pending_approval'])
      .executeTakeFirstOrThrow();
    return accrued.plus(adj.days).minus(taken.days);
  }

  // -------------------------------------------------------------------------
  // Documents and training
  // -------------------------------------------------------------------------

  async addDocument(
    ctx: RequestContext,
    id: string,
    input: {
      docType: EmployeeDocType;
      number?: string | null;
      issueDate?: string | null;
      expiryDate?: string | null;
      issuingCountry?: string | null;
      documentId?: string | null;
      notes?: string | null;
    },
  ) {
    await this.db.transaction().execute(async (trx) => {
      await this.lock(trx, ctx.companyId!, id);
      if (input.documentId) await this.assertDocument(trx, ctx.companyId!, input.documentId);
      const row = await trx
        .insertInto('employee_documents')
        .values({
          company_id: ctx.companyId!,
          employee_id: id,
          doc_type: input.docType,
          number: input.number ?? null,
          issue_date: input.issueDate ?? null,
          expiry_date: input.expiryDate ?? null,
          issuing_country: input.issuingCountry ?? null,
          document_id: input.documentId ?? null,
          notes: input.notes ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'employee.document_added',
        entityType: 'employee',
        entityId: id,
        after: { id: row.id, doc_type: input.docType, expiry_date: input.expiryDate ?? null },
      });
    });
    return this.get(ctx, id, { logView: false });
  }

  async updateDocument(
    ctx: RequestContext,
    id: string,
    docId: string,
    input: {
      number?: string | null;
      issueDate?: string | null;
      expiryDate?: string | null;
      documentId?: string | null;
      notes?: string | null;
    },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const d = await trx
        .selectFrom('employee_documents')
        .selectAll()
        .where('id', '=', docId)
        .where('employee_id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .executeTakeFirst();
      if (!d) throw new NotFoundException('Document not found');
      if (input.documentId) await this.assertDocument(trx, ctx.companyId!, input.documentId);
      const set = {
        ...(input.number !== undefined && { number: input.number }),
        ...(input.issueDate !== undefined && { issue_date: input.issueDate }),
        ...(input.expiryDate !== undefined && { expiry_date: input.expiryDate, alerted_at: null }),
        ...(input.documentId !== undefined && { document_id: input.documentId }),
        ...(input.notes !== undefined && { notes: input.notes }),
      };
      await trx
        .updateTable('employee_documents')
        .set({ ...set, updated_at: new Date() })
        .where('id', '=', docId)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'employee.document_updated',
        entityType: 'employee',
        entityId: id,
        before: { expiry_date: d.expiry_date },
        after: { id: docId, expiry_date: input.expiryDate ?? d.expiry_date },
      });
    });
    return this.get(ctx, id, { logView: false });
  }

  async addTraining(
    ctx: RequestContext,
    id: string,
    input: {
      course: string;
      provider?: string | null;
      startDate: string;
      endDate?: string | null;
      hours?: string | null;
      result?: string | null;
      expiryDate?: string | null;
      cost?: string | null;
      certificateDocumentId?: string | null;
    },
  ) {
    await this.db.transaction().execute(async (trx) => {
      await this.lock(trx, ctx.companyId!, id);
      if (input.certificateDocumentId)
        await this.assertDocument(trx, ctx.companyId!, input.certificateDocumentId);
      await trx
        .insertInto('training_records')
        .values({
          company_id: ctx.companyId!,
          employee_id: id,
          course: input.course,
          provider: input.provider ?? null,
          start_date: input.startDate,
          end_date: input.endDate ?? null,
          hours: input.hours ?? null,
          result: input.result ?? null,
          expiry_date: input.expiryDate ?? null,
          cost: input.cost ?? null,
          certificate_document_id: input.certificateDocumentId ?? null,
          created_by: ctx.user!.id,
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'employee.training_added',
        entityType: 'employee',
        entityId: id,
        after: { course: input.course, start_date: input.startDate },
      });
    });
    return this.get(ctx, id, { logView: false });
  }

  /** Personal documents and certificates expiring within the window (or expired). */
  async expiring(ctx: RequestContext, days?: number) {
    const companyId = ctx.companyId!;
    const settings = await this.setup.settings(this.db, companyId);
    const today = new Date().toISOString().slice(0, 10);
    const until = addDays(today, days ?? settings.document_alert_days);
    const docs = await this.db
      .selectFrom('employee_documents as d')
      .innerJoin('employees as e', 'e.id', 'd.employee_id')
      .select([
        'd.id',
        'd.employee_id',
        'd.doc_type',
        'd.expiry_date',
        'd.alerted_at',
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
      ])
      .where('d.company_id', '=', companyId)
      .where('e.status', '!=', 'terminated')
      .where('d.expiry_date', 'is not', null)
      .where('d.expiry_date', '<=', until)
      .orderBy('d.expiry_date')
      .execute();
    const training = await this.db
      .selectFrom('training_records as t')
      .innerJoin('employees as e', 'e.id', 't.employee_id')
      .select([
        't.id',
        't.employee_id',
        't.course',
        't.expiry_date',
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
      ])
      .where('t.company_id', '=', companyId)
      .where('e.status', '!=', 'terminated')
      .where('t.expiry_date', 'is not', null)
      .where('t.expiry_date', '<=', until)
      .orderBy('t.expiry_date')
      .execute();
    return {
      until,
      documents: docs.map((d) => ({ ...d, expired: d.expiry_date! < today })),
      training: training.map((t) => ({ ...t, expired: t.expiry_date! < today })),
    };
  }

  // -------------------------------------------------------------------------
  // Data retention (PDPL)
  // -------------------------------------------------------------------------

  /**
   * Leavers whose exit is older than the retention period. With apply,
   * their personal data, bank details and document numbers are erased;
   * the employee number, dates, payroll lines and ledger stay (they are
   * accounting records the law requires).
   */
  async retention(ctx: RequestContext, apply: boolean) {
    const companyId = ctx.companyId!;
    const settings = await this.setup.settings(this.db, companyId);
    const cutoff = addMonthsSimple(
      new Date().toISOString().slice(0, 10),
      -12 * settings.retention_years_after_exit,
    );
    const due = await this.db
      .selectFrom('employees')
      .select(['id', 'employee_no', 'last_working_day'])
      .where('company_id', '=', companyId)
      .where('status', '=', 'terminated')
      .where('anonymised_at', 'is', null)
      .where('last_working_day', '<', cutoff)
      .execute();
    if (apply && due.length)
      await this.db.transaction().execute(async (trx) => {
        for (const e of due) {
          await trx
            .updateTable('employees')
            .set({
              first_name: 'Former',
              last_name: `employee ${e.employee_no}`,
              full_name_ar: null,
              work_email: null,
              personal_email: null,
              phone: null,
              date_of_birth: null,
              marital_status: null,
              home_address: null,
              emergency_contact: null,
              nationality: null,
              iban: null,
              bank_name: null,
              wps_routing_code: null,
              mol_person_id: null,
              work_permit_no: null,
              notes: null,
              user_id: null,
              anonymised_at: new Date(),
              updated_at: new Date(),
            })
            .where('id', '=', e.id)
            .execute();
          await trx
            .updateTable('employee_documents')
            .set({ number: null, notes: null, updated_at: new Date() })
            .where('employee_id', '=', e.id)
            .execute();
          await trx
            .updateTable('payroll_lines')
            .set({ iban: null, mol_person_id: null, wps_routing_code: null })
            .where('employee_id', '=', e.id)
            .execute();
          await this.audit.record(trx, ctx, {
            action: 'employee.anonymised',
            entityType: 'employee',
            entityId: e.id,
            metadata: { retention_years: settings.retention_years_after_exit, cutoff },
          });
        }
      });
    return { cutoff, applied: apply, employees: due };
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const e = await executor
      .selectFrom('employees')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!e) throw new NotFoundException('Employee not found');
    return e;
  }

  private async assertDocument(trx: Kysely<DB>, companyId: string, documentId: string) {
    const d = await trx
      .selectFrom('documents')
      .select('id')
      .where('id', '=', documentId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!d) throw new UnprocessableEntityException('Unknown document');
  }

  private async checkRefs(
    trx: Kysely<DB>,
    companyId: string,
    input: EmployeeInput,
    selfId: string | null,
  ) {
    const one = async (
      table: 'departments' | 'sites' | 'hr_grades' | 'projects' | 'employees',
      id: string,
      label: string,
    ) => {
      const r = await trx
        .selectFrom(table)
        .select('id')
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!r) throw new UnprocessableEntityException(`Unknown ${label}`);
    };
    if (input.departmentId) await one('departments', input.departmentId, 'department');
    if (input.siteId) await one('sites', input.siteId, 'site');
    if (input.gradeId) await one('hr_grades', input.gradeId, 'grade');
    if (input.costProjectId) await one('projects', input.costProjectId, 'project');
    if (input.managerId) {
      await one('employees', input.managerId, 'manager');
      if (selfId) {
        // No reporting loops.
        let cursor: string | null = input.managerId;
        for (let i = 0; cursor && i < 50; i++) {
          if (cursor === selfId)
            throw new UnprocessableEntityException('That manager reports to this employee');
          const next: { manager_id: string | null } | undefined = await trx
            .selectFrom('employees')
            .select('manager_id')
            .where('id', '=', cursor)
            .executeTakeFirst();
          cursor = next?.manager_id ?? null;
        }
      }
    }
    if (input.userId) {
      const u = await trx
        .selectFrom('users')
        .select('id')
        .where('id', '=', input.userId)
        .executeTakeFirst();
      if (!u) throw new UnprocessableEntityException('Unknown user');
      const taken = await trx
        .selectFrom('employees')
        .select('employee_no')
        .where('company_id', '=', companyId)
        .where('user_id', '=', input.userId)
        .$if(!!selfId, (q) => q.where('id', '!=', selfId!))
        .executeTakeFirst();
      if (taken)
        throw new ConflictException(`That user is already linked to employee ${taken.employee_no}`);
    }
  }
}

/** Add months to a date (clamped to the month end). */
export function addMonthsSimple(d: string, months: number) {
  const y = +d.slice(0, 4);
  const m = +d.slice(5, 7) - 1 + months;
  const day = +d.slice(8, 10);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last))).toISOString().slice(0, 10);
}
