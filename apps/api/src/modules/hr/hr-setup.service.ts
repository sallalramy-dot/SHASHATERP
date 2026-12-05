import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, PayTier } from '../../database/schema';
import { MATERNITY_TIERS, SICK_TIERS } from './uae-labour';

/**
 * Starter leave types from the UAE labour law (Federal Decree-Law 33 of
 * 2021, Art. 29–32). Each is editable under HR settings.
 */
export const LEAVE_TYPE_TEMPLATE: {
  code: string;
  name: string;
  accrual: 'statutory_annual' | 'yearly' | 'none';
  days_per_year: number;
  pay_tiers: PayTier[];
  day_basis: 'calendar' | 'working';
  requires_document?: boolean;
  unpaid_in_probation?: boolean;
  gender?: 'female' | 'male';
}[] = [
  {
    code: 'ANNUAL',
    name: 'Annual leave',
    accrual: 'statutory_annual',
    days_per_year: 30,
    pay_tiers: [{ days: 9999, pct: 100 }],
    day_basis: 'calendar',
  },
  {
    code: 'SICK',
    name: 'Sick leave',
    accrual: 'yearly',
    days_per_year: 90,
    pay_tiers: SICK_TIERS,
    day_basis: 'calendar',
    requires_document: true,
    unpaid_in_probation: true,
  },
  {
    code: 'MATERNITY',
    name: 'Maternity leave',
    accrual: 'yearly',
    days_per_year: 60,
    pay_tiers: MATERNITY_TIERS,
    day_basis: 'calendar',
    requires_document: true,
    gender: 'female',
  },
  {
    code: 'PARENTAL',
    name: 'Parental leave',
    accrual: 'yearly',
    days_per_year: 5,
    pay_tiers: [{ days: 9999, pct: 100 }],
    day_basis: 'working',
  },
  {
    code: 'BEREAVEMENT',
    name: 'Bereavement leave',
    accrual: 'yearly',
    days_per_year: 5,
    pay_tiers: [{ days: 9999, pct: 100 }],
    day_basis: 'calendar',
  },
  {
    code: 'STUDY',
    name: 'Study leave (exams)',
    accrual: 'yearly',
    days_per_year: 10,
    pay_tiers: [{ days: 9999, pct: 100 }],
    day_basis: 'working',
  },
  {
    code: 'HAJJ',
    name: 'Hajj leave (unpaid, once in service)',
    accrual: 'yearly',
    days_per_year: 30,
    pay_tiers: [{ days: 9999, pct: 0 }],
    day_basis: 'calendar',
  },
  {
    code: 'UNPAID',
    name: 'Unpaid leave',
    accrual: 'none',
    days_per_year: 0,
    pay_tiers: [{ days: 9999, pct: 0 }],
    day_basis: 'calendar',
  },
];

export const HR_SEQUENCES = [
  { type: 'employee', prefix: 'EMP', padding: 4, resetYearly: false },
  { type: 'leave_request', prefix: 'LV' },
  { type: 'overtime_request', prefix: 'OT' },
  { type: 'expense_claim', prefix: 'EXP' },
  { type: 'payroll_run', prefix: 'PAY', padding: 3 },
  { type: 'maintenance_request', prefix: 'MR' },
  { type: 'work_order', prefix: 'WO' },
  { type: 'installed_asset', prefix: 'IB', padding: 5, resetYearly: false },
  { type: 'service_ticket', prefix: 'ST' },
  { type: 'rma', prefix: 'RMA' },
];

/**
 * Installs HR settings, the starter leave types and the Phase 5 document
 * numbering for a company on first use. Idempotent.
 */
@Injectable()
export class HrSetupService {
  private ready = new Set<string>();

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async ensure(executor: Kysely<DB>, companyId: string) {
    if (this.ready.has(companyId)) return;
    const has = await executor
      .selectFrom('hr_settings')
      .select('company_id')
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!has) {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`hr-setup:${companyId}`}))`.execute(
        executor,
      );
      await executor
        .insertInto('hr_settings')
        .values({ company_id: companyId })
        .onConflict((oc) => oc.column('company_id').doNothing())
        .execute();
      for (const t of LEAVE_TYPE_TEMPLATE)
        await executor
          .insertInto('leave_types')
          .values({
            company_id: companyId,
            code: t.code,
            name: t.name,
            accrual: t.accrual,
            days_per_year: t.days_per_year,
            pay_tiers: JSON.stringify(t.pay_tiers),
            day_basis: t.day_basis,
            requires_document: t.requires_document ?? false,
            unpaid_in_probation: t.unpaid_in_probation ?? false,
            gender: t.gender ?? null,
          })
          .onConflict((oc) => oc.columns(['company_id', 'code']).doNothing())
          .execute();
    }
    for (const sq of HR_SEQUENCES)
      await executor
        .insertInto('document_sequences')
        .values({
          company_id: companyId,
          document_type: sq.type,
          prefix: sq.prefix,
          padding: sq.padding ?? 4,
          reset_yearly: sq.resetYearly ?? true,
          show_year: sq.resetYearly ?? true,
        })
        .onConflict((oc) => oc.columns(['company_id', 'document_type']).doNothing())
        .execute();
    this.ready.add(companyId);
  }

  async settings(executor: Kysely<DB>, companyId: string) {
    await this.ensure(executor, companyId);
    return executor
      .selectFrom('hr_settings')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirstOrThrow();
  }

  async holidays(executor: Kysely<DB>, companyId: string, from: string, to: string) {
    const rows = await executor
      .selectFrom('public_holidays')
      .select('holiday')
      .where('company_id', '=', companyId)
      .where('holiday', '>=', from)
      .where('holiday', '<=', to)
      .execute();
    return new Set(rows.map((r) => String(r.holiday).slice(0, 10)));
  }

  current(ctx: RequestContext) {
    return this.settings(this.db, ctx.companyId!);
  }

  /** HR rules are business settings, editable in the app (audited). */
  async updateSettings(ctx: RequestContext, patch: Partial<Record<SettingKey, unknown>>) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const before = await this.settings(trx, companyId);
      const set: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) set[k] = v;
      if (!Object.keys(set).length) return;
      await trx
        .updateTable('hr_settings')
        .set({ ...(set as object), updated_at: new Date() })
        .where('company_id', '=', companyId)
        .execute();
      const was: Record<string, unknown> = {};
      for (const k of Object.keys(set)) was[k] = (before as Record<string, unknown>)[k];
      await this.audit.record(trx, ctx, {
        action: 'hr.settings_changed',
        entityType: 'hr_settings',
        entityId: companyId,
        before: was,
        after: set,
      });
    });
    return this.settings(this.db, companyId);
  }

  async grades(ctx: RequestContext) {
    return this.db
      .selectFrom('hr_grades')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .orderBy('code')
      .execute();
  }

  async saveGrade(
    ctx: RequestContext,
    code: string,
    input: {
      name: string;
      minSalary?: string | null;
      maxSalary?: string | null;
      isActive?: boolean;
    },
  ) {
    if (input.minSalary && input.maxSalary && Number(input.minSalary) > Number(input.maxSalary))
      throw new ConflictException('The minimum is above the maximum');
    return this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('hr_grades')
        .selectAll()
        .where('company_id', '=', ctx.companyId!)
        .where('code', '=', code)
        .executeTakeFirst();
      const values = {
        name: input.name,
        min_salary: input.minSalary ?? null,
        max_salary: input.maxSalary ?? null,
        is_active: input.isActive ?? true,
      };
      const row = await trx
        .insertInto('hr_grades')
        .values({ company_id: ctx.companyId!, code, ...values })
        .onConflict((oc) => oc.columns(['company_id', 'code']).doUpdateSet(values))
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'hr.grade_saved',
        entityType: 'hr_grade',
        entityId: row.id,
        before: before ?? null,
        after: row,
      });
      return row;
    });
  }
}

export const SETTING_KEYS = [
  'weekend_days',
  'hours_per_day',
  'daily_rate_divisor',
  'ot_rate_normal',
  'ot_rate_night',
  'ot_rate_rest_day',
  'annual_leave_basis',
  'max_carry_forward_days',
  'probation_months',
  'payroll_mode',
  'provider_tolerance',
  'leave_accrual_basis',
  'salary_change_alert_pct',
  'wps_employer_id',
  'wps_bank_routing',
  'wps_employer_reference',
  'document_alert_days',
  'retention_years_after_exit',
] as const;
type SettingKey = (typeof SETTING_KEYS)[number];
