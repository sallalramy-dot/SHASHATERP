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
import type { DB, PayrollException, PayTier } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid } from '../../common/columns';
import { emitEvent } from '../../common/domain-events';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { DocumentsService } from '../documents/documents.service';
import { PostingService, type PostingLine } from '../finance/posting.service';
import { SequencesService } from '../organization/sequences.service';
import { EmployeesService, SALARY_FIELDS } from './employees.service';
import { HrSetupService } from './hr-setup.service';
import { LeaveService } from './leave.service';
import { calculatePay } from './payroll-calc';
import {
  addDays,
  gratuity,
  maxDate,
  minDate,
  monthBounds,
  tierDeductionDays,
  validIban,
  validMolPersonId,
  validRouting,
} from './uae-labour';
import { buildSif } from './wps-sif';

const ZERO = new Decimal(0);
const WPS_METHODS = new Set(['wps_bank', 'wps_exchange']);
const LINE_MONEY = [
  'basic',
  'housing',
  'transport',
  'other_allowance',
  'overtime_amount',
  'other_earnings',
  'reimbursements',
  'gratuity_paid',
  'leave_encashment',
  'leave_deduction',
  'other_deductions',
  'advance_recovery',
  'gross',
  'total_deductions',
  'net',
  'fixed_component',
  'variable_component',
  'gratuity_liability',
  'leave_liability',
  'provider_gross',
  'provider_net',
  'variance',
] as const;

/**
 * Monthly payroll.
 *
 * The run is calculated in the ERP from the HR records (salary effective at
 * month end, approved leave with its pay tiers, recorded absences, approved
 * overtime, one-off adjustments, expense claims to reimburse and final
 * settlements for leavers). SHASHAT's payroll provider (or bank) also
 * calculates and pays at first; its results are imported and every
 * difference above the tolerance must be explained before the run can be
 * submitted. The ERP stays the book of record: the approved run posts the
 * payroll journal with the gratuity and leave salary accruals, and produces
 * the WPS salary file.
 *
 * Approval ('payroll_run') shows the approvers the exceptions: joiners,
 * leavers, salary and bank changes, missing WPS details, provider
 * differences. Whoever changed salaries or bank details of people in the
 * run since the last run cannot approve it.
 */
@Injectable()
export class PayrollService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly posting: PostingService,
    private readonly documents: DocumentsService,
    private readonly employees: EmployeesService,
    private readonly leave: LeaveService,
    private readonly setup: HrSetupService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('payroll_run', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const r = await trx
        .selectFrom('payroll_runs')
        .select(['id', 'status', 'approval_round', 'number'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!r || r.approval_round !== outcome.revision || r.status !== 'pending_approval') return;
      await trx
        .updateTable('payroll_runs')
        .set({
          status: outcome.status === 'approved' ? 'approved' : 'draft',
          updated_at: new Date(),
        })
        .where('id', '=', r.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `payroll_run.${outcome.status}`,
        entityType: 'payroll_run',
        entityId: r.id,
        after: { number: r.number, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async list(ctx: RequestContext) {
    const rows = await this.db
      .selectFrom('payroll_runs')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .orderBy('period_year', 'desc')
      .orderBy('period_month', 'desc')
      .execute();
    return rows.map((r) => this.redactRun(ctx, r));
  }

  async get(ctx: RequestContext, id: string) {
    const run = await this.find(this.db, ctx.companyId!, id);
    const lines = await this.db
      .selectFrom('payroll_lines as l')
      .innerJoin('employees as e', 'e.id', 'l.employee_id')
      .leftJoin('departments as d', 'd.id', 'e.department_id')
      .selectAll('l')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
        'd.name as department_name',
      ])
      .where('l.run_id', '=', id)
      .orderBy('e.employee_no')
      .execute();
    const seesSalary = !!ctx.permissions?.has('hr.salary.read');
    const journal = run.journal_id
      ? await this.db
          .selectFrom('journals')
          .select('number')
          .where('id', '=', run.journal_id)
          .executeTakeFirst()
      : null;
    return {
      ...this.redactRun(ctx, run),
      journal_number: journal?.number ?? null,
      lines: lines.map((l) => {
        if (seesSalary) return l;
        const out: Record<string, unknown> = { ...l, details: {} };
        for (const f of LINE_MONEY) out[f] = null;
        out.iban = null;
        out.mol_person_id = null;
        return out;
      }),
      approval: await this.approvals.summary(ctx.companyId!, run.approval_request_id),
    };
  }

  private redactRun<T extends Record<string, unknown>>(ctx: RequestContext, r: T): T {
    if (ctx.permissions?.has('hr.salary.read')) return r;
    return {
      ...r,
      gross_total: null,
      deductions_total: null,
      net_total: null,
      gratuity_accrual: null,
      leave_accrual: null,
    };
  }

  // -------------------------------------------------------------------------
  // Prepare
  // -------------------------------------------------------------------------

  async create(ctx: RequestContext, year: number, month: number) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      await this.setup.ensure(trx, companyId);
      await this.posting.ensureSetup(trx, companyId);
      const existing = await trx
        .selectFrom('payroll_runs')
        .select('number')
        .where('company_id', '=', companyId)
        .where('period_year', '=', year)
        .where('period_month', '=', month)
        .where('status', '!=', 'cancelled')
        .executeTakeFirst();
      if (existing)
        throw new ConflictException(`${existing.number} already covers ${month}/${year}`);
      const later = await trx
        .selectFrom('payroll_runs')
        .select('number')
        .where('company_id', '=', companyId)
        .where('status', 'in', ['posted', 'paid'])
        .where(sql<boolean>`(period_year * 12 + period_month) > ${year * 12 + month}`)
        .executeTakeFirst();
      if (later) throw new ConflictException(`${later.number} for a later month is already posted`);
      const { start, end } = monthBounds(year, month);
      const number = await this.sequences.next(
        trx,
        companyId,
        'payroll_run',
        new Date(`${end}T12:00:00Z`),
      );
      const row = await trx
        .insertInto('payroll_runs')
        .values({
          company_id: companyId,
          number,
          period_year: year,
          period_month: month,
          period_start: start,
          period_end: end,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.created',
        entityType: 'payroll_run',
        entityId: row.id,
        after: { number, year, month },
      });
      await this.calculateIn(trx, ctx, row.id);
      return row.id;
    });
    return this.get(ctx, id);
  }

  async calculate(ctx: RequestContext, id: string) {
    await this.db.transaction().execute((trx) => this.calculateIn(trx, ctx, id));
    return this.get(ctx, id);
  }

  private async calculateIn(trx: Kysely<DB>, ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const run = await this.lock(trx, companyId, id);
    if (run.status !== 'draft') throw new ConflictException('Only a draft run can be recalculated');
    const settings = await this.setup.settings(trx, companyId);
    const { period_start: start, period_end: end } = run;
    const yearStart = `${run.period_year}-01-01`;
    const divisor = new Decimal(settings.daily_rate_divisor);

    const employees = await trx
      .selectFrom('employees')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('anonymised_at', 'is', null)
      .where('join_date', '<=', end)
      .where((eb) =>
        eb.or([eb('last_working_day', 'is', null), eb('last_working_day', '>=', start)]),
      )
      .orderBy('employee_no')
      .execute();
    const previous = await trx
      .selectFrom('payroll_runs')
      .select(['id', 'posted_at', 'period_end'])
      .where('company_id', '=', companyId)
      .where('status', 'in', ['posted', 'paid'])
      .where(
        sql<boolean>`(period_year * 12 + period_month) < ${run.period_year * 12 + run.period_month}`,
      )
      .orderBy('period_year', 'desc')
      .orderBy('period_month', 'desc')
      .limit(1)
      .executeTakeFirst();
    const since = previous?.posted_at ?? new Date(`${addDays(start, -31)}T00:00:00Z`);

    await trx.deleteFrom('payroll_lines').where('run_id', '=', id).execute();
    const exceptions: PayrollException[] = [];
    const add = (code: string, e: { id: string; employee_no: string } | null, message: string) =>
      exceptions.push({
        code,
        ...(e && { employee_id: e.id, employee_no: e.employee_no }),
        message,
      });

    for (const e of employees) {
      const lastDay = e.last_working_day && e.last_working_day <= end ? e.last_working_day : null;
      const from = maxDate(start, e.join_date);
      const to = lastDay ? minDate(end, lastDay) : end;

      // Salary effective at the end of the period.
      const sal =
        (await trx
          .selectFrom('employee_salary_history')
          .selectAll()
          .where('employee_id', '=', e.id)
          .where('effective_date', '<=', to)
          .orderBy('effective_date', 'desc')
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst()) ?? e;
      if (new Decimal(sal.basic_salary).lte(0)) add('NO_SALARY', e, 'No basic salary is set');

      // Leave in the period: pay lost to tiers (sick half pay, unpaid...).
      const leaves = await trx
        .selectFrom('leave_requests as r')
        .innerJoin('leave_types as t', 't.id', 'r.leave_type_id')
        .select([
          'r.id',
          'r.start_date',
          'r.end_date',
          'r.half_day',
          'r.leave_type_id',
          't.code',
          't.accrual',
          't.day_basis',
          't.pay_tiers',
          't.unpaid_in_probation',
        ])
        .where('r.employee_id', '=', e.id)
        .where('r.status', '=', 'approved')
        .where('r.start_date', '<=', to)
        .where('r.end_date', '>=', yearStart)
        .orderBy('r.start_date')
        .execute();
      let lostDays = ZERO;
      let leaveDaysInPeriod = ZERO;
      const usedBefore = new Map<string, number>();
      const leaveDetail: { code: string; days: number; lost: string }[] = [];
      for (const l of leaves) {
        const count = (a: string, b: string) =>
          b < a ? Promise.resolve(0) : this.leave.countDays(trx, companyId, l, a, b, l.half_day);
        const before = await count(
          maxDate(l.start_date, yearStart),
          minDate(l.end_date, addDays(from, -1)),
        );
        const inPeriod = await count(maxDate(l.start_date, from), minDate(l.end_date, to));
        const used = usedBefore.get(l.leave_type_id) ?? 0;
        usedBefore.set(l.leave_type_id, used + before + inPeriod);
        if (!inPeriod) continue;
        leaveDaysInPeriod = leaveDaysInPeriod.plus(inPeriod);
        const inProbation =
          l.unpaid_in_probation && e.probation_end && l.start_date < e.probation_end;
        const lost = inProbation
          ? new Decimal(inPeriod)
          : tierDeductionDays(l.pay_tiers as PayTier[], used + before, inPeriod).lost;
        lostDays = lostDays.plus(lost);
        leaveDetail.push({ code: l.code, days: inPeriod, lost: lost.toString() });
      }
      // Recorded absences that no approved leave covers.
      const absences = await trx
        .selectFrom('attendance_records as a')
        .select(sql<string>`count(*)`.as('n'))
        .where('a.employee_id', '=', e.id)
        .where('a.status', '=', 'absent')
        .where('a.work_date', '>=', from)
        .where('a.work_date', '<=', to)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('leave_requests as r')
                .select(sql.lit(1).as('one'))
                .where('r.employee_id', '=', e.id)
                .where('r.status', '=', 'approved')
                .whereRef('r.start_date', '<=', 'a.work_date')
                .whereRef('r.end_date', '>=', 'a.work_date'),
            ),
          ),
        )
        .executeTakeFirstOrThrow();

      const overtime = await trx
        .selectFrom('overtime_requests')
        .select(['id', 'hours', 'kind'])
        .where('employee_id', '=', e.id)
        .where('status', '=', 'approved')
        .where('payroll_run_id', 'is', null)
        .where('work_date', '<=', end)
        .execute();
      const adjustments = await trx
        .selectFrom('payroll_adjustments')
        .select(['id', 'kind', 'code', 'amount', 'description'])
        .where('employee_id', '=', e.id)
        .where('period_year', '=', run.period_year)
        .where('period_month', '=', run.period_month)
        .where((eb) => eb.or([eb('payroll_run_id', 'is', null), eb('payroll_run_id', '=', id)]))
        .execute();
      const claims = await trx
        .selectFrom('expense_claims')
        .select(['id', 'number', 'total'])
        .where('employee_id', '=', e.id)
        .where('status', '=', 'posted')
        .where('pay_via', '=', 'payroll')
        .where('payroll_run_id', 'is', null)
        .execute();
      const reimbursements = claims.reduce((s, c) => s.plus(c.total), ZERO);

      const settlement = lastDay
        ? await this.employees.settlementFor(
            trx,
            companyId,
            { ...e, basic_salary: sal.basic_salary },
            lastDay,
          )
        : null;

      const pay = calculatePay({
        periodStart: start,
        periodEnd: end,
        joinDate: e.join_date,
        lastWorkingDay: lastDay,
        basic: sal.basic_salary,
        housing: sal.housing_allowance,
        transport: sal.transport_allowance,
        other: sal.other_allowance,
        divisor,
        hoursPerDay: settings.hours_per_day,
        otRates: {
          normal: settings.ot_rate_normal,
          night: settings.ot_rate_night,
          rest_day: settings.ot_rate_rest_day,
        },
        unpaidDays: Number(absences.n),
        tierLostDays: lostDays,
        leaveDays: leaveDaysInPeriod,
        overtime: overtime.map((o) => ({ hours: o.hours, kind: o.kind })),
        earnings: adjustments.filter((a) => a.kind === 'earning'),
        deductions: adjustments.filter((a) => a.kind === 'deduction'),
        reimbursements,
        finalSettlement: settlement
          ? { gratuity: settlement.gratuity, leaveEncashment: settlement.leave_encashment }
          : null,
      });

      // Liabilities at the period end (zero for a leaver: paid out now).
      let gratuityLiability = ZERO;
      let leaveBalance = ZERO;
      let leaveLiability = ZERO;
      if (!lastDay) {
        const unpaid = await this.employees.unpaidLeaveDays(trx, e.id, end);
        gratuityLiability = gratuity(sal.basic_salary, e.join_date, end, unpaid, divisor).amount;
        leaveBalance = await this.employees.annualBalance(trx, companyId, e, end);
        const base =
          settings.leave_accrual_basis === 'gross'
            ? new Decimal(sal.basic_salary)
                .plus(sal.housing_allowance)
                .plus(sal.transport_allowance)
                .plus(sal.other_allowance)
            : new Decimal(sal.basic_salary);
        leaveLiability = Decimal.max(0, base.div(divisor).times(leaveBalance)).toDecimalPlaces(
          2,
          Decimal.ROUND_HALF_UP,
        );
      }

      // Exceptions for the approvers.
      if (e.join_date >= start) add('NEW_JOINER', e, `Joined on ${e.join_date}`);
      if (lastDay)
        add(
          'LEAVER',
          e,
          `Leaves on ${lastDay}: gratuity ${settlement!.gratuity}, leave encashment ${settlement!.leave_encashment}`,
        );
      if (WPS_METHODS.has(e.payment_method)) {
        const missing = [
          !validIban(e.iban) && 'IBAN',
          !validMolPersonId(e.mol_person_id) && 'MOHRE person id',
          !validRouting(e.wps_routing_code) && 'routing code',
        ].filter(Boolean);
        if (missing.length) add('MISSING_WPS', e, `Missing for WPS: ${missing.join(', ')}`);
      }
      if (pay.net.lt(0)) add('NEGATIVE_NET', e, `Net pay is negative (${pay.net.toFixed(2)})`);
      if (e.grade_id) {
        const g = await trx
          .selectFrom('hr_grades')
          .select(['code', 'min_salary', 'max_salary'])
          .where('id', '=', e.grade_id)
          .executeTakeFirst();
        const fixed = new Decimal(sal.basic_salary)
          .plus(sal.housing_allowance)
          .plus(sal.transport_allowance)
          .plus(sal.other_allowance);
        if (
          g &&
          ((g.min_salary && fixed.lt(g.min_salary)) || (g.max_salary && fixed.gt(g.max_salary)))
        )
          add('OUTSIDE_GRADE', e, `Salary ${fixed.toFixed(2)} is outside grade ${g.code}`);
      }

      await trx
        .insertInto('payroll_lines')
        .values({
          run_id: id,
          employee_id: e.id,
          days_in_period: pay.daysInPeriod,
          days_paid: pay.daysPaid.toString(),
          unpaid_days: new Decimal(absences.n).plus(lostDays).toString(),
          leave_days: leaveDaysInPeriod.toString(),
          basic: pay.basic.toFixed(2),
          housing: pay.housing.toFixed(2),
          transport: pay.transport.toFixed(2),
          other_allowance: pay.other.toFixed(2),
          overtime_hours: pay.overtimeHours.toString(),
          overtime_amount: pay.overtimeAmount.toFixed(2),
          other_earnings: pay.otherEarnings.toFixed(2),
          reimbursements: pay.reimbursements.toFixed(2),
          gratuity_paid: pay.gratuityPaid.toFixed(2),
          leave_encashment: pay.leaveEncashment.toFixed(2),
          leave_deduction: pay.leaveDeduction.toFixed(2),
          other_deductions: pay.otherDeductions.toFixed(2),
          advance_recovery: pay.advanceRecovery.toFixed(2),
          gross: pay.gross.toFixed(2),
          total_deductions: pay.totalDeductions.toFixed(2),
          net: pay.net.toFixed(2),
          fixed_component: pay.fixedComponent.toFixed(2),
          variable_component: pay.variableComponent.toFixed(2),
          gratuity_liability: gratuityLiability.toFixed(2),
          leave_balance_days: leaveBalance.toString(),
          leave_liability: leaveLiability.toFixed(2),
          payment_method: e.payment_method,
          iban: e.iban,
          wps_routing_code: e.wps_routing_code,
          mol_person_id: e.mol_person_id,
          is_final_settlement: !!lastDay,
          details: JSON.stringify({
            leave: leaveDetail,
            absences: Number(absences.n),
            overtime_ids: overtime.map((o) => o.id),
            adjustment_ids: adjustments.map((a) => a.id),
            adjustments: adjustments.map((a) => ({
              kind: a.kind,
              code: a.code,
              description: a.description,
              amount: a.amount,
            })),
            claim_ids: claims.map((c) => c.id),
            claims: claims.map((c) => c.number),
            settlement,
            salary_effective: 'effective_date' in sal ? sal.effective_date : e.join_date,
          }),
        })
        .execute();
    }

    // Salary and bank changes since the last run, and who made them.
    const ids = employees.map((e) => e.id);
    const changes = ids.length
      ? await trx
          .selectFrom('audit_log as a')
          .innerJoin('employees as e', (j) => j.on(sql`e.id::text`, '=', sql.ref('a.entity_id')))
          .leftJoin('users as u', 'u.id', 'a.actor_id')
          .select(['a.action', 'a.actor_id', 'u.display_name', 'e.id', 'e.employee_no'])
          .where('a.company_id', '=', companyId)
          .where('a.entity_type', '=', 'employee')
          .where('a.action', 'in', ['employee.salary_changed', 'employee.bank_changed'])
          .where('a.occurred_at', '>', since)
          .where('e.id', 'in', ids)
          .execute()
      : [];
    for (const c of changes)
      add(
        c.action === 'employee.bank_changed' ? 'BANK_CHANGED' : 'SALARY_CHANGED',
        { id: c.id, employee_no: c.employee_no },
        `${c.action === 'employee.bank_changed' ? 'Bank details' : 'Salary'} changed by ${c.display_name ?? 'system'} since the last payroll`,
      );
    if (settings.payroll_mode === 'provider')
      add('PROVIDER_PENDING', null, 'Import the payroll provider results to reconcile them');

    await this.refreshTotals(trx, id, exceptions, previous?.id ?? null);
    await trx
      .updateTable('payroll_runs')
      .set({ calculated_at: new Date(), provider_imported_at: null, updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await this.audit.record(trx, ctx, {
      action: 'payroll_run.calculated',
      entityType: 'payroll_run',
      entityId: id,
      after: { employees: employees.length, exceptions: exceptions.length },
    });
  }

  /** Totals and accrual movements (liability now − (liability last run − paid from the provision)). */
  private async refreshTotals(
    trx: Kysely<DB>,
    id: string,
    exceptions: PayrollException[],
    previousRunId: string | null,
  ) {
    const lines = await trx
      .selectFrom('payroll_lines')
      .selectAll()
      .where('run_id', '=', id)
      .execute();
    const prior = previousRunId
      ? await trx
          .selectFrom('payroll_lines')
          .select(['employee_id', 'gratuity_liability', 'leave_liability'])
          .where('run_id', '=', previousRunId)
          .execute()
      : [];
    const priorBy = new Map(prior.map((p) => [p.employee_id, p]));
    let gross = ZERO;
    let ded = ZERO;
    let net = ZERO;
    let gAcc = ZERO;
    let lAcc = ZERO;
    for (const l of lines) {
      gross = gross.plus(l.gross);
      ded = ded.plus(l.total_deductions);
      net = net.plus(l.net);
      const p = priorBy.get(l.employee_id);
      gAcc = gAcc.plus(
        new Decimal(l.gratuity_liability).minus(
          new Decimal(p?.gratuity_liability ?? 0).minus(l.gratuity_paid),
        ),
      );
      lAcc = lAcc.plus(
        new Decimal(l.leave_liability).minus(
          new Decimal(p?.leave_liability ?? 0).minus(l.leave_encashment),
        ),
      );
    }
    await trx
      .updateTable('payroll_runs')
      .set({
        employee_count: lines.length,
        gross_total: gross.toFixed(2),
        deductions_total: ded.toFixed(2),
        net_total: net.toFixed(2),
        gratuity_accrual: gAcc.toFixed(2),
        leave_accrual: lAcc.toFixed(2),
        exceptions: JSON.stringify(exceptions),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
  }

  async addAdjustment(
    ctx: RequestContext,
    input: {
      employeeId: string;
      year: number;
      month: number;
      kind: 'earning' | 'deduction';
      code:
        | 'bonus'
        | 'commission'
        | 'arrears'
        | 'allowance'
        | 'notice_pay'
        | 'advance_recovery'
        | 'loan_recovery'
        | 'fine'
        | 'other';
      description: string;
      amount: string;
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const e = await this.employees.lock(trx, companyId, input.employeeId);
      if (e.user_id === ctx.user!.id)
        throw new ForbiddenException('You cannot enter payroll adjustments for yourself');
      const locked = await trx
        .selectFrom('payroll_runs')
        .select(['number', 'status'])
        .where('company_id', '=', companyId)
        .where('period_year', '=', input.year)
        .where('period_month', '=', input.month)
        .where('status', 'not in', ['draft', 'cancelled'])
        .executeTakeFirst();
      if (locked)
        throw new ConflictException(
          `${locked.number} for that month is ${locked.status.replace('_', ' ')}`,
        );
      const row = await trx
        .insertInto('payroll_adjustments')
        .values({
          company_id: companyId,
          employee_id: input.employeeId,
          period_year: input.year,
          period_month: input.month,
          kind: input.kind,
          code: input.code,
          description: input.description,
          amount: input.amount,
          created_by: ctx.user!.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'payroll.adjustment_added',
        entityType: 'employee',
        entityId: input.employeeId,
        after: { id: row.id, ...input },
      });
      return row;
    });
  }

  async adjustments(ctx: RequestContext, year: number, month: number) {
    return this.db
      .selectFrom('payroll_adjustments as a')
      .innerJoin('employees as e', 'e.id', 'a.employee_id')
      .selectAll('a')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
      ])
      .where('a.company_id', '=', ctx.companyId!)
      .where('a.period_year', '=', year)
      .where('a.period_month', '=', month)
      .orderBy('e.employee_no')
      .execute();
  }

  async removeAdjustment(ctx: RequestContext, adjustmentId: string) {
    await this.db.transaction().execute(async (trx) => {
      const a = await trx
        .selectFrom('payroll_adjustments')
        .selectAll()
        .where('id', '=', adjustmentId)
        .where('company_id', '=', ctx.companyId!)
        .executeTakeFirst();
      if (!a) throw new NotFoundException('Adjustment not found');
      if (a.payroll_run_id) throw new ConflictException('The adjustment has been paid');
      await trx.deleteFrom('payroll_adjustments').where('id', '=', adjustmentId).execute();
      await this.audit.record(trx, ctx, {
        action: 'payroll.adjustment_removed',
        entityType: 'employee',
        entityId: a.employee_id,
        before: a,
      });
    });
  }

  // -------------------------------------------------------------------------
  // Provider reconciliation
  // -------------------------------------------------------------------------

  /** Payroll inputs for the provider: one row per employee. */
  async inputsCsv(ctx: RequestContext, id: string) {
    const run = await this.get(ctx, id);
    const head = [
      'employee_no',
      'name',
      'days_paid',
      'unpaid_days',
      'leave_days',
      'basic',
      'housing',
      'transport',
      'other_allowance',
      'overtime_hours',
      'overtime_amount',
      'other_earnings',
      'reimbursements',
      'gratuity',
      'leave_encashment',
      'deductions',
      'erp_gross',
      'erp_net',
    ];
    const rows = run.lines.map((l) =>
      [
        l.employee_no,
        `"${String(l.employee_name).replace(/"/g, "'")}"`,
        l.days_paid,
        l.unpaid_days,
        l.leave_days,
        l.basic,
        l.housing,
        l.transport,
        l.other_allowance,
        l.overtime_hours,
        l.overtime_amount,
        l.other_earnings,
        l.reimbursements,
        l.gratuity_paid,
        l.leave_encashment,
        l.total_deductions,
        l.gross,
        l.net,
      ].join(','),
    );
    return {
      fileName: `${run.number}-inputs.csv`,
      content: [head.join(','), ...rows].join('\n') + '\n',
    };
  }

  /** Import the provider's results (employee_no,gross,net) and compare. */
  async importProvider(ctx: RequestContext, id: string, csv: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const run = await this.lock(trx, companyId, id);
      if (run.status !== 'draft')
        throw new ConflictException('Only a draft run takes provider results');
      const settings = await this.setup.settings(trx, companyId);
      const lines = csv
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const header = (lines.shift() ?? '')
        .toLowerCase()
        .split(',')
        .map((h) => h.trim());
      const [no, gross, net] = ['employee_no', 'gross', 'net'].map((h) => header.indexOf(h));
      if (no < 0 || net < 0)
        throw new UnprocessableEntityException('The file needs employee_no and net columns');
      const runLines = await trx
        .selectFrom('payroll_lines as l')
        .innerJoin('employees as e', 'e.id', 'l.employee_id')
        .select(['l.id', 'l.net', 'e.employee_no', 'e.id as employee_id'])
        .where('l.run_id', '=', id)
        .execute();
      const byNo = new Map(runLines.map((l) => [l.employee_no, l]));
      const seen = new Set<string>();
      const exceptions = (run.exceptions as PayrollException[]).filter(
        (x) =>
          !['PROVIDER_PENDING', 'PROVIDER_VARIANCE', 'PROVIDER_MISSING', 'PROVIDER_EXTRA'].includes(
            x.code,
          ),
      );
      for (const l of lines) {
        const c = l.split(',').map((x) => x.trim());
        const line = byNo.get(c[no]);
        if (!line) {
          exceptions.push({
            code: 'PROVIDER_EXTRA',
            employee_no: c[no],
            message: `${c[no]} is in the provider file but not in this run`,
          });
          continue;
        }
        seen.add(c[no]);
        const pNet = new Decimal(c[net] || 0);
        const variance = pNet.minus(line.net);
        await trx
          .updateTable('payroll_lines')
          .set({
            provider_net: pNet.toFixed(2),
            provider_gross: gross >= 0 && c[gross] ? new Decimal(c[gross]).toFixed(2) : null,
            variance: variance.toFixed(2),
          })
          .where('id', '=', line.id)
          .execute();
        if (variance.abs().gt(settings.provider_tolerance))
          exceptions.push({
            code: 'PROVIDER_VARIANCE',
            employee_id: line.employee_id,
            employee_no: line.employee_no,
            message: `Provider net ${pNet.toFixed(2)} differs from the ERP by ${variance.toFixed(2)}`,
          });
      }
      for (const l of runLines)
        if (!seen.has(l.employee_no))
          exceptions.push({
            code: 'PROVIDER_MISSING',
            employee_id: l.employee_id,
            employee_no: l.employee_no,
            message: `${l.employee_no} is missing from the provider file`,
          });
      await trx
        .updateTable('payroll_runs')
        .set({
          exceptions: JSON.stringify(exceptions),
          provider_imported_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.provider_imported',
        entityType: 'payroll_run',
        entityId: id,
        after: {
          rows: lines.length,
          variances: exceptions.filter((x) => x.code === 'PROVIDER_VARIANCE').length,
        },
      });
    });
    return this.get(ctx, id);
  }

  /** Explain a provider difference (required above the tolerance before submitting). */
  async explainVariance(ctx: RequestContext, id: string, lineId: string, note: string) {
    await this.db.transaction().execute(async (trx) => {
      const run = await this.lock(trx, ctx.companyId!, id);
      if (run.status !== 'draft') throw new ConflictException('The run is no longer a draft');
      const r = await trx
        .updateTable('payroll_lines')
        .set({ variance_note: note })
        .where('id', '=', lineId)
        .where('run_id', '=', id)
        .returning('employee_id')
        .executeTakeFirst();
      if (!r) throw new NotFoundException('Payroll line not found');
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.variance_explained',
        entityType: 'payroll_run',
        entityId: id,
        after: { employee_id: r.employee_id, note },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Approve and post
  // -------------------------------------------------------------------------

  private async materialFields(
    executor: Kysely<DB>,
    run: { id: string; net_total: string; gross_total: string },
  ) {
    const lines = await executor
      .selectFrom('payroll_lines as l')
      .innerJoin('employees as e', 'e.id', 'l.employee_id')
      .select(['e.employee_no', 'l.gross', 'l.net', 'l.iban', 'l.payment_method'])
      .where('l.run_id', '=', run.id)
      .orderBy('e.employee_no')
      .execute();
    return {
      gross_total: new Decimal(run.gross_total).toFixed(2),
      net_total: new Decimal(run.net_total).toFixed(2),
      lines: lines.map((l) => [
        l.employee_no,
        new Decimal(l.gross).toFixed(2),
        new Decimal(l.net).toFixed(2),
        l.payment_method,
        l.iban,
      ]),
    };
  }

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const run = await this.lock(trx, companyId, id);
      if (run.status !== 'draft')
        throw new ConflictException(`The run is ${run.status.replace('_', ' ')}`);
      if (!run.employee_count) throw new UnprocessableEntityException('The run has no employees');
      const settings = await this.setup.settings(trx, companyId);
      const lines = await trx
        .selectFrom('payroll_lines')
        .selectAll()
        .where('run_id', '=', id)
        .execute();
      if (settings.payroll_mode === 'provider') {
        if (!run.provider_imported_at)
          throw new UnprocessableEntityException('Import the payroll provider results first');
        const open = lines.filter(
          (l) =>
            (l.provider_net === null ||
              new Decimal(l.variance ?? 0).abs().gt(settings.provider_tolerance)) &&
            !l.variance_note,
        );
        if (open.length)
          throw new UnprocessableEntityException(
            `${open.length} employee(s) differ from the provider beyond AED ${settings.provider_tolerance} without an explanation`,
          );
      }
      if (lines.some((l) => new Decimal(l.net).lt(0)))
        throw new UnprocessableEntityException('A net pay is negative; fix the deductions first');
      // People who changed salaries or bank details in this run cannot approve it.
      const changes = (run.exceptions as PayrollException[]).filter((x) =>
        ['BANK_CHANGED', 'SALARY_CHANGED'].includes(x.code),
      );
      const conflicted = changes.length
        ? (
            await trx
              .selectFrom('audit_log')
              .select('actor_id')
              .distinct()
              .where('company_id', '=', companyId)
              .where('entity_type', '=', 'employee')
              .where('action', 'in', ['employee.salary_changed', 'employee.bank_changed'])
              .where('entity_id', 'in', [...new Set(changes.map((c) => c.employee_id!))])
              .where('occurred_at', '>', new Date(`${addDays(run.period_start, -62)}T00:00:00Z`))
              .execute()
          )
            .map((r) => r.actor_id)
            .filter((x): x is string => !!x)
        : [];
      const round = run.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'payroll_run',
          documentId: id,
          documentNumber: run.number,
          revision: round,
          title: `${run.number}: payroll ${String(run.period_month).padStart(2, '0')}/${run.period_year}, ${run.employee_count} employees, net AED ${new Decimal(run.net_total).toFixed(2)}`,
          amount: new Decimal(run.net_total).toFixed(2),
          currency: 'AED',
          materialFields: await this.materialFields(trx, run),
          conflictedUserIds: conflicted,
          conflictNote: conflicted.length
            ? 'Changed salaries or bank details of employees in this run'
            : null,
        },
        trx,
      );
      await trx
        .updateTable('payroll_runs')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.submitted',
        entityType: 'payroll_run',
        entityId: id,
        after: {
          round,
          net_total: run.net_total,
          exceptions: (run.exceptions as PayrollException[]).length,
        },
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Post the approved run: one journal with the payroll (Dr salaries or
   * project labour, claims payable, provisions for final settlements;
   * Cr advances recovered, salaries payable) and the gratuity and leave
   * salary accruals. Overtime, adjustments and claims paid are linked to
   * the run; leavers are marked as exited.
   */
  async post(ctx: RequestContext, id: string, date?: string | null) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const run = await this.lock(trx, companyId, id);
      if (run.status !== 'approved')
        throw new ConflictException('Only an approved run can be posted');
      const check = await this.approvals.check(
        companyId,
        'payroll_run',
        id,
        await this.materialFields(trx, run),
        trx,
      );
      if (!check.approved)
        throw new ConflictException(
          `The run is not approved as it stands (${check.reason.replace(/_/g, ' ')})`,
        );
      const lines = await trx
        .selectFrom('payroll_lines as l')
        .innerJoin('employees as e', 'e.id', 'l.employee_id')
        .selectAll('l')
        .select(['e.cost_project_id', 'e.employee_no'])
        .where('l.run_id', '=', id)
        .execute();
      const sum = (
        f: (typeof LINE_MONEY)[number],
        filter: (l: (typeof lines)[number]) => boolean = () => true,
      ) =>
        lines
          .filter(filter)
          .reduce((s, l) => s.plus((l as unknown as Record<string, string>)[f] ?? 0), ZERO);
      const expenseOf = (l: (typeof lines)[number]) =>
        new Decimal(l.basic)
          .plus(l.housing)
          .plus(l.transport)
          .plus(l.other_allowance)
          .plus(l.overtime_amount)
          .plus(l.other_earnings)
          .minus(l.leave_deduction)
          .minus(l.other_deductions);
      const gl: PostingLine[] = [];
      const label = `Payroll ${String(run.period_month).padStart(2, '0')}/${run.period_year}`;
      const byProject = new Map<string | null, Decimal>();
      for (const l of lines)
        byProject.set(
          l.cost_project_id,
          (byProject.get(l.cost_project_id) ?? ZERO).plus(expenseOf(l)),
        );
      for (const [projectId, amount] of byProject)
        gl.push({
          account: { key: projectId ? 'project_labour' : 'salaries_expense' },
          debit: amount,
          description: projectId ? `${label}: project labour` : label,
          projectId,
          costCategory: projectId ? 'labour' : null,
        });
      gl.push({
        account: { key: 'employee_claims' },
        debit: sum('reimbursements'),
        description: `${label}: expense claims reimbursed`,
      });
      gl.push({
        account: { key: 'gratuity_provision' },
        debit: sum('gratuity_paid'),
        description: `${label}: end of service paid`,
      });
      gl.push({
        account: { key: 'leave_provision' },
        debit: sum('leave_encashment'),
        description: `${label}: leave encashment`,
      });
      gl.push({
        account: { key: 'employee_advances' },
        credit: sum('advance_recovery'),
        description: `${label}: advances recovered`,
      });
      gl.push({
        account: { key: 'salaries_payable' },
        credit: sum('net'),
        description: `${label}: net pay`,
      });
      // Accruals.
      gl.push({
        account: { key: 'gratuity_expense' },
        debit: run.gratuity_accrual,
        description: `${label}: end of service accrual`,
      });
      gl.push({
        account: { key: 'gratuity_provision' },
        credit: run.gratuity_accrual,
        description: `${label}: end of service accrual`,
      });
      gl.push({
        account: { key: 'leave_expense' },
        debit: run.leave_accrual,
        description: `${label}: leave salary accrual`,
      });
      gl.push({
        account: { key: 'leave_provision' },
        credit: run.leave_accrual,
        description: `${label}: leave salary accrual`,
      });
      const journal = await this.posting.post(trx, ctx, {
        date: date ?? run.period_end,
        sourceType: 'payroll_run',
        sourceId: id,
        sourceNumber: run.number,
        description: `${label} (${run.number})`,
        lines: gl,
      });

      for (const l of lines) {
        const d = l.details as {
          overtime_ids?: string[];
          adjustment_ids?: string[];
          claim_ids?: string[];
        };
        if (d.overtime_ids?.length)
          await trx
            .updateTable('overtime_requests')
            .set({ payroll_run_id: id })
            .where('id', 'in', d.overtime_ids)
            .execute();
        if (d.adjustment_ids?.length)
          await trx
            .updateTable('payroll_adjustments')
            .set({ payroll_run_id: id })
            .where('id', 'in', d.adjustment_ids)
            .execute();
        if (d.claim_ids?.length)
          await trx
            .updateTable('expense_claims')
            .set({ payroll_run_id: id, status: 'paid', updated_at: new Date() })
            .where('id', 'in', d.claim_ids)
            .execute();
        if (l.is_final_settlement && new Decimal(l.leave_encashment).gt(0)) {
          const annual = await trx
            .selectFrom('leave_types')
            .select('id')
            .where('company_id', '=', companyId)
            .where('accrual', '=', 'statutory_annual')
            .executeTakeFirst();
          const settled = (l.details as { settlement?: { leave_balance_days: string } }).settlement;
          if (annual && settled && new Decimal(settled.leave_balance_days).gt(0))
            await trx
              .insertInto('leave_adjustments')
              .values({
                company_id: companyId,
                employee_id: l.employee_id,
                leave_type_id: annual.id,
                days: new Decimal(settled.leave_balance_days).neg().toString(),
                kind: 'encashment',
                effective_date: run.period_end,
                reason: `Encashed in final settlement ${run.number}`,
                payroll_run_id: id,
                created_by: ctx.user!.id,
              })
              .execute();
        }
      }
      await this.employees.markLeft(
        trx,
        ctx,
        lines.filter((l) => l.is_final_settlement).map((l) => l.employee_id),
      );
      await trx
        .updateTable('payroll_runs')
        .set({
          status: 'posted',
          journal_id: journal?.id ?? null,
          posted_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.posted',
        entityType: 'payroll_run',
        entityId: id,
        after: { journal: journal?.number ?? null, net_total: run.net_total },
      });
      await emitEvent(trx, {
        companyId,
        type: 'payroll_run.posted',
        aggregateType: 'payroll_run',
        aggregateId: id,
        payload: {
          number: run.number,
          year: run.period_year,
          month: run.period_month,
          net_total: run.net_total,
        },
      });
    });
    return this.get(ctx, id);
  }

  /** Build the WPS SIF for the run and keep it with the run's documents. */
  async sif(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const run = await this.find(this.db, companyId, id);
    if (!['approved', 'posted', 'paid'].includes(run.status))
      throw new ConflictException('The WPS file is made from an approved run');
    const settings = await this.setup.settings(this.db, companyId);
    const lines = await this.db
      .selectFrom('payroll_lines as l')
      .innerJoin('employees as e', 'e.id', 'l.employee_id')
      .selectAll('l')
      .select('e.employee_no')
      .where('l.run_id', '=', id)
      .where('l.payment_method', 'in', [...WPS_METHODS] as never)
      .orderBy('e.employee_no')
      .execute();
    const file = buildSif({
      employerId: settings.wps_employer_id,
      employerRouting: settings.wps_bank_routing,
      reference: settings.wps_employer_reference ?? run.number,
      year: run.period_year,
      month: run.period_month,
      createdAt: new Date(),
      employees: lines.map((l) => ({
        employeeNo: l.employee_no,
        molPersonId: l.mol_person_id,
        routingCode: l.wps_routing_code,
        iban: l.iban,
        payStart: run.period_start,
        payEnd: run.period_end,
        daysInPeriod: l.days_in_period,
        fixed: l.fixed_component,
        variable: l.variable_component,
        leaveDays: l.leave_days,
      })),
    });
    if (file.errors.length)
      throw new UnprocessableEntityException({
        message: 'The WPS file cannot be made yet',
        errors: file.errors,
      });
    const buffer = Buffer.from(file.content, 'utf8');
    const doc = await this.documents.upload(
      ctx,
      { originalname: file.fileName, mimetype: 'text/csv', size: buffer.length, buffer },
      { entityType: 'payroll_run', entityId: id, category: 'wps_sif' },
    );
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('payroll_runs')
        .set({ sif_document_id: doc.id, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.sif_generated',
        entityType: 'payroll_run',
        entityId: id,
        after: {
          file: file.fileName,
          total: file.total,
          employees: lines.length,
          document_id: doc.id,
        },
      });
    });
    return { ...file, document_id: doc.id };
  }

  /** Record the salary payment: Dr salaries payable, Cr bank. */
  async markPaid(
    ctx: RequestContext,
    id: string,
    input: { date?: string | null; bankAccountId?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const run = await this.lock(trx, companyId, id);
      if (run.status !== 'posted') throw new ConflictException('Post the run before paying it');
      let bank: string | { key: 'default_bank' } = { key: 'default_bank' };
      if (input.bankAccountId) {
        const b = await trx
          .selectFrom('bank_accounts')
          .select('account_id')
          .where('id', '=', input.bankAccountId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!b) throw new UnprocessableEntityException('Unknown bank account');
        bank = b.account_id;
      }
      const date = input.date ?? (await this.posting.today(trx, companyId));
      const journal = await this.posting.post(trx, ctx, {
        date,
        sourceType: 'payroll_payment',
        sourceId: id,
        sourceNumber: run.number,
        description: `Salary payment ${run.number}`,
        lines: [
          { account: { key: 'salaries_payable' }, debit: run.net_total, description: run.number },
          { account: bank, credit: run.net_total, description: `Salaries ${run.number}` },
        ],
      });
      await trx
        .updateTable('payroll_runs')
        .set({
          status: 'paid',
          payment_date: date,
          payment_journal_id: journal?.id ?? null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.paid',
        entityType: 'payroll_run',
        entityId: id,
        after: { date, journal: journal?.number },
      });
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const run = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'approved'].includes(run.status))
        throw new ConflictException(`A ${run.status.replace('_', ' ')} run cannot be cancelled`);
      await trx
        .updateTable('payroll_runs')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payroll_run.cancelled',
        entityType: 'payroll_run',
        entityId: id,
      });
    });
    return this.get(ctx, id);
  }

  /** Employee self-service payslip (only posted runs). */
  async payslip(ctx: RequestContext, id: string, employeeId: string) {
    const own = await this.employees.isSelf(ctx, employeeId);
    if (!own && !ctx.permissions?.has('hr.salary.read'))
      throw new ForbiddenException('You can only see your own payslip');
    const run = await this.find(this.db, ctx.companyId!, id);
    if (own && !['posted', 'paid'].includes(run.status))
      throw new NotFoundException('The payslip is not ready yet');
    const line = await this.db
      .selectFrom('payroll_lines as l')
      .innerJoin('employees as e', 'e.id', 'l.employee_id')
      .selectAll('l')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
        'e.job_title',
      ])
      .where('l.run_id', '=', id)
      .where('l.employee_id', '=', employeeId)
      .executeTakeFirst();
    if (!line) throw new NotFoundException('No payslip for this employee in the run');
    return {
      run: { number: run.number, period_start: run.period_start, period_end: run.period_end },
      ...line,
    };
  }

  // -------------------------------------------------------------------------

  private async find(executor: Kysely<DB>, companyId: string, id: string) {
    const r = await executor
      .selectFrom('payroll_runs')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!r) throw new NotFoundException('Payroll run not found');
    return r;
  }

  private async lock(trx: Kysely<DB>, companyId: string, id: string) {
    const r = await trx
      .selectFrom('payroll_runs')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!r) throw new NotFoundException('Payroll run not found');
    return r;
  }
}

export { SALARY_FIELDS };
