import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql } from 'kysely';
import { PERMISSIONS } from '@shashat/shared';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SodService, sodConflicts } from '../iam/sod.service';
import { UsersService } from '../iam/users.service';

/**
 * Key audited actions the control report counts, grouped by the control
 * they evidence. Auditors read the detail in the audit log.
 */
export const CONTROL_ACTIONS: { area: string; control: string; actions: string[] }[] = [
  {
    area: 'Access',
    control: 'Role grants and revocations',
    actions: ['user.role_assigned', 'user.role_revoked'],
  },
  {
    area: 'Access',
    control: 'Segregation-of-duties exceptions granted',
    actions: ['sod.exception_granted', 'sod.exception_revoked'],
  },
  { area: 'Access', control: 'Access reviews completed', actions: ['access_review.completed'] },
  {
    area: 'Approvals',
    control: 'Approval policies changed',
    actions: ['approval_policy.saved', 'approval_policy.deactivated'],
  },
  {
    area: 'Approvals',
    // Nothing is approved by default: a document no rule step applies to goes
    // to a fallback reviewer. Each one is a gap in a rule to close.
    control: 'Documents no rule step matched (sent to a fallback reviewer)',
    actions: ['approval.no_rule_matched', 'approval.auto_approved'],
  },
  { area: 'Approvals', control: 'Overdue approvals escalated', actions: ['approval.escalated'] },
  { area: 'Approvals', control: 'Delegations created', actions: ['approval_delegation.created'] },
  { area: 'Finance', control: 'Manual journals posted', actions: ['journal.posted'] },
  { area: 'Finance', control: 'Journals reversed', actions: ['journal.reversed'] },
  {
    area: 'Finance',
    control: 'Periods closed or reopened',
    actions: ['period.closed', 'period.reopened'],
  },
  { area: 'Finance', control: 'Supplier records changed', actions: ['supplier.updated'] },
  {
    area: 'Finance',
    control: 'Supplier bank details changed / verified',
    actions: ['supplier.bank_changed', 'supplier.bank_verified'],
  },
  { area: 'Payroll', control: 'Salary changes', actions: ['employee.salary_changed'] },
  { area: 'Payroll', control: 'Employee bank detail changes', actions: ['employee.bank_changed'] },
  { area: 'Payroll', control: 'Payroll runs posted', actions: ['payroll_run.posted'] },
  {
    area: 'Payroll',
    control: 'Payroll adjustments entered',
    actions: ['payroll.adjustment_added'],
  },
  { area: 'Privacy', control: 'Personal data viewed (PDPL)', actions: ['hr.personal_data_viewed'] },
  { area: 'Privacy', control: 'Former employees anonymised', actions: ['employee.anonymised'] },
  {
    area: 'Inventory',
    control: 'Stock adjustments',
    actions: ['stock_adjustment.posted', 'stock_count.posted'],
  },
  {
    area: 'Operations',
    control: 'Calibration failed or lapsed',
    actions: ['equipment.calibration_failed', 'equipment.calibration_lapsed'],
  },
  { area: 'Service', control: 'SLA breaches', actions: ['service_ticket.sla_breached'] },
  { area: 'Settings', control: 'HR rules changed', actions: ['hr.settings_changed'] },
];

/**
 * Governance: segregation of duties (rules, report, exceptions), periodic
 * access reviews, and the control report that evidences the key controls
 * for management and the auditors.
 */
@Injectable()
export class GovernanceService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sod: SodService,
    private readonly users: UsersService,
    private readonly notifications: NotificationsService,
  ) {}

  // -------------------------------------------------------------------------
  // Segregation of duties
  // -------------------------------------------------------------------------

  async rules() {
    return this.db.selectFrom('sod_rules').selectAll().orderBy('code').execute();
  }

  async saveRule(
    ctx: RequestContext,
    code: string,
    input: {
      name: string;
      risk: string;
      permissionsA: string[];
      permissionsB: string[];
      severity: 'block' | 'warn';
      isActive?: boolean;
    },
  ) {
    const known = new Set(Object.keys(PERMISSIONS));
    const unknown = [...input.permissionsA, ...input.permissionsB].filter((p) => !known.has(p));
    if (unknown.length)
      throw new UnprocessableEntityException(`Unknown permissions: ${unknown.join(', ')}`);
    if (input.permissionsA.some((p) => input.permissionsB.includes(p)))
      throw new UnprocessableEntityException('A permission cannot be on both sides of a rule');
    return this.db.transaction().execute(async (trx) => {
      const before = await trx
        .selectFrom('sod_rules')
        .selectAll()
        .where('code', '=', code)
        .executeTakeFirst();
      const values = {
        name: input.name,
        risk: input.risk,
        permissions_a: input.permissionsA,
        permissions_b: input.permissionsB,
        severity: input.severity,
        is_active: input.isActive ?? true,
        updated_by: ctx.user!.id,
        updated_at: new Date(),
      };
      const row = await trx
        .insertInto('sod_rules')
        .values({ code, ...values })
        .onConflict((oc) => oc.column('code').doUpdateSet(values))
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: before ? 'sod.rule_updated' : 'sod.rule_created',
        entityType: 'sod_rule',
        entityId: row.id,
        before: before ?? null,
        after: row,
        companyId: null,
      });
      return row;
    });
  }

  /** Every active user's conflicts in this company, with any accepted exception. */
  async sodReport(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const users = await this.db
      .selectFrom('users as u')
      .select(['u.id', 'u.email', 'u.display_name', 'u.job_title'])
      .where('u.status', '=', 'active')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('user_roles as ur')
            .select(sql.lit(1).as('one'))
            .whereRef('ur.user_id', '=', 'u.id')
            .where((w) =>
              w.or([w('ur.company_id', '=', companyId), w('ur.company_id', 'is', null)]),
            ),
        ),
      )
      .orderBy('u.display_name')
      .execute();
    const out = [];
    for (const u of users) {
      const conflicts = await this.sod.conflictsFor(this.db, u.id, companyId);
      if (conflicts.length) out.push({ ...u, conflicts });
    }
    const total = out.reduce((s, u) => s + u.conflicts.length, 0);
    const blocking = out.reduce(
      (s, u) => s + u.conflicts.filter((c) => c.severity === 'block' && !c.exception).length,
      0,
    );
    return { users: out, total_conflicts: total, unresolved_blocking: blocking };
  }

  /** Conflicts a role holds on its own (a role that is itself a conflict should be split). */
  async roleConflicts() {
    const rules = await this.sod.rules(this.db);
    const roles = await this.db
      .selectFrom('roles')
      .select(['id', 'code', 'name'])
      .orderBy('code')
      .execute();
    const perms = await this.db
      .selectFrom('role_permissions')
      .select(['role_id', 'permission_code'])
      .execute();
    return roles
      .map((r) => ({
        ...r,
        conflicts: sodConflicts(
          new Set(perms.filter((p) => p.role_id === r.id).map((p) => p.permission_code)),
          rules,
        ),
      }))
      .filter((r) => r.conflicts.length);
  }

  async exceptions(ctx: RequestContext, includeInactive = false) {
    let q = this.db
      .selectFrom('sod_exceptions as x')
      .innerJoin('sod_rules as r', 'r.id', 'x.rule_id')
      .innerJoin('users as u', 'u.id', 'x.user_id')
      .innerJoin('users as a', 'a.id', 'x.approved_by')
      .selectAll('x')
      .select([
        'r.code as rule_code',
        'r.name as rule_name',
        'u.display_name as user_name',
        'a.display_name as approved_by_name',
      ])
      .where('x.company_id', '=', ctx.companyId!)
      .orderBy('x.expires_on');
    if (!includeInactive)
      q = q
        .where('x.revoked_at', 'is', null)
        .where('x.expires_on', '>=', sql<string>`current_date`);
    return q.execute();
  }

  async revokeException(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const x = await trx
        .updateTable('sod_exceptions')
        .set({ revoked_at: new Date(), revoked_by: ctx.user!.id })
        .where('id', '=', id)
        .where('company_id', '=', ctx.companyId!)
        .where('revoked_at', 'is', null)
        .returningAll()
        .executeTakeFirst();
      if (!x) throw new NotFoundException('No active exception with that id');
      await this.audit.record(trx, ctx, {
        action: 'sod.exception_revoked',
        entityType: 'user',
        entityId: x.user_id,
        after: { exception_id: id, rule_id: x.rule_id },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Access reviews
  // -------------------------------------------------------------------------

  async reviews(ctx: RequestContext) {
    return this.db
      .selectFrom('access_reviews as r')
      .selectAll('r')
      .select((eb) => [
        eb
          .selectFrom('access_review_items as i')
          .select(sql<string>`count(*)`.as('n'))
          .whereRef('i.review_id', '=', 'r.id')
          .as('items'),
        eb
          .selectFrom('access_review_items as i')
          .select(sql<string>`count(*)`.as('n'))
          .whereRef('i.review_id', '=', 'r.id')
          .where('i.decision', '=', 'pending')
          .as('pending'),
      ])
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.created_at', 'desc')
      .execute();
  }

  async review(ctx: RequestContext, id: string) {
    const r = await this.db
      .selectFrom('access_reviews')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!r) throw new NotFoundException('Access review not found');
    const items = await this.db
      .selectFrom('access_review_items as i')
      .innerJoin('users as u', 'u.id', 'i.user_id')
      .innerJoin('roles as ro', 'ro.id', 'i.role_id')
      .leftJoin('users as rv', 'rv.id', 'i.reviewer_id')
      .selectAll('i')
      .select([
        'u.display_name as user_name',
        'u.email',
        'u.last_login_at',
        'u.status as user_status',
        'ro.code as role_code',
        'ro.name as role_name',
        'rv.display_name as reviewer_name',
      ])
      .where('i.review_id', '=', id)
      .orderBy('u.display_name')
      .orderBy('ro.code')
      .execute();
    return { ...r, items };
  }

  /**
   * Start a review: a snapshot of every role assignment in the company (and
   * group-wide ones), each for the user's manager to confirm or revoke. With
   * no manager, a governance manager decides.
   */
  async startReview(ctx: RequestContext, input: { title: string; dueDate: string }) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const open = await trx
        .selectFrom('access_reviews')
        .select('title')
        .where('company_id', '=', companyId)
        .where('status', '=', 'open')
        .executeTakeFirst();
      if (open) throw new ConflictException(`"${open.title}" is still open`);
      const r = await trx
        .insertInto('access_reviews')
        .values({
          company_id: companyId,
          title: input.title,
          due_date: input.dueDate,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const assignments = await trx
        .selectFrom('user_roles as ur')
        .innerJoin('users as u', 'u.id', 'ur.user_id')
        .select(['ur.id', 'ur.user_id', 'ur.role_id', 'ur.company_id', 'u.manager_id'])
        .where((eb) =>
          eb.or([eb('ur.company_id', '=', companyId), eb('ur.company_id', 'is', null)]),
        )
        .where('u.status', '=', 'active')
        .execute();
      if (assignments.length)
        await trx
          .insertInto('access_review_items')
          .values(
            assignments.map((a) => ({
              review_id: r.id,
              user_id: a.user_id,
              assignment_id: a.id,
              role_id: a.role_id,
              role_scope: a.company_id ? ('company' as const) : ('group' as const),
              reviewer_id: a.manager_id && a.manager_id !== a.user_id ? a.manager_id : null,
            })),
          )
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'access_review.started',
        entityType: 'access_review',
        entityId: r.id,
        after: { ...input, items: assignments.length },
      });
      const reviewers = [
        ...new Set(assignments.map((a) => a.manager_id).filter((m): m is string => !!m)),
      ];
      await this.notifications.notify(trx, {
        userIds: reviewers,
        companyId,
        type: 'governance.access_review',
        title: `Access review: confirm your team's ERP access by ${input.dueDate}`,
        link: `/governance/access-reviews/${r.id}`,
        email: true,
      });
      return r.id;
    });
    return this.review(ctx, id);
  }

  async decide(
    ctx: RequestContext,
    reviewId: string,
    decisions: { itemId: string; decision: 'keep' | 'revoke'; comment?: string | null }[],
  ) {
    await this.db.transaction().execute(async (trx) => {
      const r = await trx
        .selectFrom('access_reviews')
        .selectAll()
        .where('id', '=', reviewId)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!r) throw new NotFoundException('Access review not found');
      if (r.status !== 'open') throw new ConflictException('The review is closed');
      const manager = !!ctx.permissions?.has('governance.manage');
      for (const d of decisions) {
        const item = await trx
          .selectFrom('access_review_items')
          .selectAll()
          .where('id', '=', d.itemId)
          .where('review_id', '=', reviewId)
          .executeTakeFirst();
        if (!item) throw new NotFoundException('Review item not found');
        if (item.user_id === ctx.user!.id)
          throw new ForbiddenException('You cannot review your own access');
        if (item.reviewer_id !== ctx.user!.id && !manager)
          throw new ForbiddenException('This item is for another reviewer');
        if (d.decision === 'revoke' && !d.comment)
          throw new UnprocessableEntityException('Say why the access should be removed');
        await trx
          .updateTable('access_review_items')
          .set({
            decision: d.decision,
            comment: d.comment ?? null,
            decided_by: ctx.user!.id,
            decided_at: new Date(),
          })
          .where('id', '=', d.itemId)
          .execute();
      }
      await this.audit.record(trx, ctx, {
        action: 'access_review.decided',
        entityType: 'access_review',
        entityId: reviewId,
        after: { decisions },
      });
    });
    return this.review(ctx, reviewId);
  }

  /** Close the review and remove the access marked for revocation. */
  async completeReview(ctx: RequestContext, id: string) {
    const r = await this.review(ctx, id);
    if (r.status !== 'open') throw new ConflictException('The review is closed');
    const pending = r.items.filter((i) => i.decision === 'pending');
    if (pending.length)
      throw new UnprocessableEntityException(`${pending.length} item(s) still need a decision`);
    if (r.items.some((i) => i.decision === 'revoke' && i.user_id === ctx.user!.id))
      throw new ForbiddenException('Someone else must apply a review that removes your own access');
    const revoked: string[] = [];
    for (const i of r.items.filter((x) => x.decision === 'revoke' && !x.applied_at)) {
      const still = await this.db
        .selectFrom('user_roles')
        .select('id')
        .where('id', '=', i.assignment_id)
        .executeTakeFirst();
      if (still) await this.users.revokeRole(ctx, i.user_id, i.assignment_id);
      await this.db
        .updateTable('access_review_items')
        .set({ applied_at: new Date() })
        .where('id', '=', i.id)
        .execute();
      revoked.push(`${i.user_name}: ${i.role_code}`);
    }
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('access_reviews')
        .set({ status: 'completed', completed_by: ctx.user!.id, completed_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'access_review.completed',
        entityType: 'access_review',
        entityId: id,
        after: { items: r.items.length, revoked },
      });
    });
    return this.review(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Control report
  // -------------------------------------------------------------------------

  /**
   * One page for management and the auditors: how often each key control
   * fired in the period, the open exceptions (SoD, overdue approvals,
   * expiring documents, lapsed calibration, breached SLAs) and whether the
   * scheduled controls ran.
   */
  async controlReport(ctx: RequestContext, from: string, to: string) {
    const companyId = ctx.companyId!;
    const start = new Date(`${from}T00:00:00+04:00`);
    const end = new Date(`${to}T23:59:59+04:00`);
    const all = CONTROL_ACTIONS.flatMap((c) => c.actions);
    const counts = await this.db
      .selectFrom('audit_log')
      .select([
        'action',
        sql<string>`count(*)`.as('n'),
        sql<string>`count(DISTINCT actor_id)`.as('actors'),
      ])
      .where((eb) => eb.or([eb('company_id', '=', companyId), eb('company_id', 'is', null)]))
      .where('action', 'in', all)
      .where('occurred_at', '>=', start)
      .where('occurred_at', '<=', end)
      .groupBy('action')
      .execute();
    const by = new Map(counts.map((c) => [c.action, c]));
    const controls = CONTROL_ACTIONS.map((c) => ({
      ...c,
      count: c.actions.reduce((s, a) => s + Number(by.get(a)?.n ?? 0), 0),
      by_action: Object.fromEntries(c.actions.map((a) => [a, Number(by.get(a)?.n ?? 0)])),
    }));
    const now = new Date();
    const [overdue, docs, calibration, sla, jobs, sod, selfApprovals, bankPending] =
      await Promise.all([
        this.db
          .selectFrom('approval_request_steps as s')
          .innerJoin('approval_requests as r', 'r.id', 's.request_id')
          .select([
            'r.document_type',
            'r.document_number',
            'r.title',
            's.name as step',
            's.due_at',
            's.escalated_at',
          ])
          .where('r.company_id', '=', companyId)
          .where('s.status', '=', 'pending')
          .where('s.due_at', '<', now)
          .orderBy('s.due_at')
          .execute(),
        this.db
          .selectFrom('employee_documents as d')
          .innerJoin('employees as e', 'e.id', 'd.employee_id')
          .select(['e.employee_no', 'd.doc_type', 'd.expiry_date'])
          .where('e.company_id', '=', companyId)
          .where('e.status', '!=', 'terminated')
          .where('d.expiry_date', '<', sql<string>`current_date + 30`)
          .orderBy('d.expiry_date')
          .execute(),
        this.db
          .selectFrom('equipment')
          .select(['code', 'name', 'calibration_due', 'status'])
          .where('company_id', '=', companyId)
          .where('status', '=', 'out_of_calibration')
          .execute(),
        this.db
          .selectFrom('service_tickets')
          .select(['number', 'priority', 'subject', 'resolution_due'])
          .where('company_id', '=', companyId)
          .where('status', 'in', [
            'new',
            'assigned',
            'in_progress',
            'waiting_customer',
            'waiting_parts',
          ])
          .where((eb) =>
            eb.or([eb('response_breached', '=', true), eb('resolution_breached', '=', true)]),
          )
          .execute(),
        this.db
          .selectFrom('scheduled_job_runs')
          .select([
            'job',
            sql<Date>`max(started_at)`.as('last_run'),
            sql<string>`count(*) FILTER (WHERE status = 'failed')`.as('failures'),
          ])
          .where((eb) => eb.or([eb('company_id', '=', companyId), eb('company_id', 'is', null)]))
          .where('started_at', '>=', start)
          .groupBy('job')
          .execute(),
        this.sodReport(ctx),
        // Any approval acted on by the document's own initiator (should be zero).
        this.db
          .selectFrom('approval_request_steps as s')
          .innerJoin('approval_requests as r', 'r.id', 's.request_id')
          .select(['r.document_type', 'r.document_number'])
          .where('r.company_id', '=', companyId)
          .where('s.status', '=', 'approved')
          .whereRef('s.acted_by', '=', 'r.initiator_id')
          .where('s.acted_at', '>=', start)
          .where('s.acted_at', '<=', end)
          .execute(),
        // Supplier bank changes nobody has verified yet (payments are blocked).
        this.db
          .selectFrom('suppliers as s')
          .leftJoin('users as u', 'u.id', 's.bank_changed_by')
          .select(['s.code', 's.name', 's.bank_changed_at', 'u.display_name as changed_by_name'])
          .where('s.company_id', '=', companyId)
          .where('s.bank_changed_at', 'is not', null)
          .where((eb) =>
            eb.or([
              eb('s.bank_verified_at', 'is', null),
              eb('s.bank_verified_at', '<', eb.ref('s.bank_changed_at')),
            ]),
          )
          .orderBy('s.bank_changed_at')
          .execute(),
      ]);
    return {
      period: { from, to },
      controls,
      exceptions: {
        sod_conflicts: sod.total_conflicts,
        sod_unresolved_blocking: sod.unresolved_blocking,
        overdue_approvals: overdue,
        documents_expiring_30_days: docs,
        out_of_calibration: calibration,
        sla_breached_open: sla,
        self_approvals: selfApprovals,
        supplier_bank_unverified: bankPending,
      },
      scheduled_jobs: jobs,
    };
  }
}
