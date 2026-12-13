import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { PERMISSIONS } from '@shashat/shared';
import { APP_CONFIG, AppConfig } from '../../config/config';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { usersWithPermission } from '../../common/permission-users';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../iam/authorization.service';
import { EmployeesService } from '../hr/employees.service';
import { MaintenanceService } from '../maintenance/maintenance.service';
import { NotificationsService } from '../notifications/notifications.service';
import { QualityRegisterService } from '../quality/quality-register.service';
import { ServiceService } from '../service/service.service';
import { expireDeals } from '../tenders/tenders.service';
import { dueQuoteFollowUps } from '../sales/quote-follow-up';
import { overdueSubmittals } from '../projects/submittals.service';

export const JOBS = {
  'approvals.reminders': { every: 'run', label: 'Approval reminders and escalation' },
  'service.sla': { every: 'run', label: 'Service SLA breaches' },
  'hr.document_expiry': { every: 'day', label: 'Employee document and certificate expiry alerts' },
  'maintenance.preventive': { every: 'day', label: 'Preventive maintenance work orders' },
  'maintenance.calibration': { every: 'day', label: 'Lapsed calibration' },
  'quality.reminders': {
    every: 'day',
    label:
      'Quality: certificate expiry and surveillance audits, document reviews, overdue CAPAs, audits and supplier re-evaluation',
  },
  'deals.expiry': {
    every: 'day',
    label: 'Deals with no PO a year after their last activity (warn 30 days before, then lost)',
  },
  'quotes.follow_up': {
    every: 'day',
    label: 'Quote follow-up reminders 7 and 14 days after a quote is sent',
  },
  'projects.submittals_overdue': {
    every: 'day',
    label: "Submittals past the date the customer's reply was due (project manager told once)",
  },
} as const;
export type JobName = keyof typeof JOBS;

/**
 * Scheduled controls. Each pass runs every job for every company and keeps
 * a `scheduled_job_runs` row as evidence (the control report shows when
 * each last ran and whether it failed). Daily jobs run once per UAE
 * calendar day. A pass is serialised with an advisory lock, so a second
 * instance with the scheduler on does nothing.
 *
 * Off by default (SCHEDULER_ENABLED); a governance manager can also run a
 * job by hand.
 */
@Injectable()
export class JobsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(JobsService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly authz: AuthorizationService,
    private readonly notifications: NotificationsService,
    private readonly employees: EmployeesService,
    private readonly maintenance: MaintenanceService,
    private readonly service: ServiceService,
    private readonly quality: QualityRegisterService,
  ) {}

  onApplicationBootstrap() {
    if (!this.config.SCHEDULER_ENABLED) return;
    this.timer = setInterval(
      () => void this.pass(),
      this.config.SCHEDULER_INTERVAL_MINUTES * 60_000,
    );
    setTimeout(() => void this.pass(), 30_000).unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One scheduler pass over all companies. */
  async pass() {
    const locked = await sql<{
      ok: boolean;
    }>`SELECT pg_try_advisory_lock(hashtext('erp-scheduler')) AS ok`.execute(this.db);
    if (!locked.rows[0]?.ok) return;
    try {
      const companies = await this.db.selectFrom('companies').select('id').execute();
      const today = gstToday();
      for (const c of companies)
        for (const job of Object.keys(JOBS) as JobName[]) {
          if (JOBS[job].every === 'day') {
            const ran = await this.db
              .selectFrom('scheduled_job_runs')
              .select('id')
              .where('job', '=', job)
              .where('company_id', '=', c.id)
              .where('status', '=', 'succeeded')
              .where('started_at', '>=', new Date(`${today}T00:00:00+04:00`))
              .executeTakeFirst();
            if (ran) continue;
          }
          await this.run(job, systemContext(c.id)).catch(() => undefined);
        }
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext('erp-scheduler'))`.execute(this.db);
    }
  }

  /** Run one job for one company, recording the run. */
  async run(job: JobName, ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const row = await this.db
      .insertInto('scheduled_job_runs')
      .values({ job, company_id: companyId, triggered_by: ctx.user?.id ?? null })
      .returning('id')
      .executeTakeFirstOrThrow();
    try {
      const result = await this.execute(job, ctx);
      await this.db
        .updateTable('scheduled_job_runs')
        .set({ status: 'succeeded', finished_at: new Date(), result: JSON.stringify(result) })
        .where('id', '=', row.id)
        .execute();
      return { job, status: 'succeeded' as const, result };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error(`Job ${job} failed for ${companyId}: ${message}`);
      await this.db
        .updateTable('scheduled_job_runs')
        .set({
          status: 'failed',
          finished_at: new Date(),
          result: JSON.stringify({ error: message }),
        })
        .where('id', '=', row.id)
        .execute();
      throw e;
    }
  }

  async runs(ctx: RequestContext, job?: string) {
    let q = this.db
      .selectFrom('scheduled_job_runs as r')
      .leftJoin('users as u', 'u.id', 'r.triggered_by')
      .selectAll('r')
      .select('u.display_name as triggered_by_name')
      .where('r.company_id', '=', ctx.companyId!)
      .orderBy('r.started_at', 'desc')
      .limit(100);
    if (job) q = q.where('r.job', '=', job);
    return q.execute();
  }

  private execute(job: JobName, ctx: RequestContext): Promise<Record<string, unknown>> {
    switch (job) {
      case 'approvals.reminders':
        return this.approvalReminders(ctx);
      case 'service.sla':
        return this.service.flagBreaches(ctx);
      case 'hr.document_expiry':
        return this.documentExpiry(ctx);
      case 'maintenance.preventive':
        return this.maintenance.generatePreventive(ctx);
      case 'maintenance.calibration':
        return this.maintenance.flagOverdueCalibration(ctx);
      case 'deals.expiry':
        return this.dealExpiry(ctx);
      case 'quality.reminders':
        return this.quality.reminders(ctx);
      case 'quotes.follow_up':
        return this.quoteFollowUps(ctx);
      case 'projects.submittals_overdue':
        return this.submittalsOverdue(ctx);
    }
  }

  /** Tell the project manager once when the customer's reply to a submittal is overdue (PRJ-4). */
  private async submittalsOverdue(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const today = gstToday();
      const overdue = await overdueSubmittals(trx, companyId, today);
      for (const s of overdue)
        await this.notifications.notify(trx, {
          userIds: s.userIds,
          companyId,
          type: 'project.submittal_overdue',
          title: `${s.number} rev ${s.revision}: the customer's reply is overdue`,
          body: `"${s.title}" on project ${s.project_code} was due back on ${s.due_on}. Chase the customer or consultant and record their answer on the submittal register.`,
          link: `/projects/${s.project_id}`,
          email: true,
        });
      return { overdue: overdue.length };
    });
  }

  /** Remind salespeople to follow up a sent quote at day 7 and day 14 (CRM-2). */
  private async quoteFollowUps(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const { due, skipped } = await dueQuoteFollowUps(trx, companyId);
      for (const q of due) {
        const number = q.revision ? `${q.number} Rev ${q.revision}` : q.number;
        await this.notifications.notify(trx, {
          userIds: q.userIds,
          companyId,
          type: 'quotation.follow_up',
          title: `Follow up ${number}: sent ${q.day} days ago`,
          body: `"${q.project_name}" went to the customer on ${q.sent_on} and no follow-up is logged on its deal. Call the customer and log it on the deal, or send a revision.`,
          link: `/quotations/${q.id}`,
          email: true,
        });
      }
      return {
        day7: due.filter((q) => q.day === 7).length,
        day14: due.filter((q) => q.day === 14).length,
        skipped,
      };
    });
  }

  /** Expire stale deals and warn their owners 30 days ahead (docs/standards.md, section 8). */
  private async dealExpiry(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const { expired, warn } = await expireDeals(trx, companyId);
      for (const w of warn)
        if (w.created_by)
          await this.notifications.notify(trx, {
            userIds: [w.created_by],
            companyId,
            type: 'deal.expiring',
            title: `Deal ${w.deal_no} expires on ${w.expires_on}`,
            body: `"${w.title}" has had no activity for almost a year. Log a follow-up, send a revision or extend it, or it closes as lost.`,
            link: `/tenders/${w.id}`,
            email: true,
          });
      return { expired: expired.length, warned: warn.length };
    });
  }

  /**
   * Steps past their deadline: the approvers get a reminder once; when a
   * step is overdue by a second deadline period it is escalated to the
   * approvers' managers (or the governance managers when there is none).
   * Escalation informs; it does not reassign the approval.
   */
  private async approvalReminders(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const now = new Date();
    const steps = await this.db
      .selectFrom('approval_request_steps as s')
      .innerJoin('approval_requests as r', 'r.id', 's.request_id')
      .select([
        's.id',
        's.name',
        's.approver_role_id',
        's.approver_user_id',
        's.due_at',
        's.due_hours',
        's.reminded_at',
        's.escalated_at',
        'r.id as request_id',
        'r.title',
        'r.initiator_id',
        'r.conflicted_user_ids',
      ])
      .where('r.company_id', '=', companyId)
      .where('r.status', '=', 'pending')
      .where('s.status', '=', 'pending')
      .where('s.due_at', '<', now)
      .execute();
    let reminded = 0;
    let escalated = 0;
    for (const s of steps) {
      const excluded = new Set([s.initiator_id, ...(s.conflicted_user_ids ?? [])]);
      const approvers = (
        s.approver_user_id
          ? [s.approver_user_id]
          : s.approver_role_id
            ? await this.authz.usersWithRole(s.approver_role_id, companyId)
            : []
      ).filter((u) => !excluded.has(u));
      await this.db.transaction().execute(async (trx) => {
        if (!s.reminded_at) {
          await this.notifications.notify(trx, {
            userIds: approvers,
            companyId,
            type: 'approval.overdue',
            title: `Overdue for your approval: ${s.title}`,
            body: `"${s.name}" was due ${s.due_at!.toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
            link: `/approvals/${s.request_id}`,
            email: true,
          });
          await trx
            .updateTable('approval_request_steps')
            .set({ reminded_at: now })
            .where('id', '=', s.id)
            .execute();
          reminded++;
        }
        const escalateAt = new Date(s.due_at!.getTime() + (s.due_hours ?? 24) * 3_600_000);
        if (!s.escalated_at && now >= escalateAt) {
          const managers = approvers.length
            ? (
                await trx
                  .selectFrom('users')
                  .select('manager_id')
                  .where('id', 'in', approvers)
                  .execute()
              )
                .map((u) => u.manager_id)
                .filter((m): m is string => !!m && !excluded.has(m))
            : [];
          const to = managers.length
            ? managers
            : await usersWithPermission(trx, companyId, 'governance.manage');
          await this.notifications.notify(trx, {
            userIds: to,
            companyId,
            type: 'approval.escalated',
            title: `Escalated: "${s.name}" on ${s.title} is overdue`,
            link: `/approvals/${s.request_id}`,
            email: true,
          });
          await trx
            .updateTable('approval_request_steps')
            .set({ escalated_at: now })
            .where('id', '=', s.id)
            .execute();
          await this.audit.record(trx, ctx, {
            action: 'approval.escalated',
            entityType: 'approval_request',
            entityId: s.request_id,
            after: { step: s.name, due_at: s.due_at, escalated_to: to },
          });
          escalated++;
        }
      });
    }
    return { overdue: steps.length, reminded, escalated };
  }

  /** Documents and certificates entering the alert window: HR and the employee are told once. */
  private async documentExpiry(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const list = await this.employees.expiring(ctx);
    const fresh = list.documents.filter((d) => !d.alerted_at);
    if (!fresh.length)
      return { documents: list.documents.length, alerted: 0, training: list.training.length };
    await this.db.transaction().execute(async (trx) => {
      const hr = await usersWithPermission(trx, companyId, 'hr.employees.manage');
      await this.notifications.notify(trx, {
        userIds: hr,
        companyId,
        type: 'hr.document_expiry',
        title: `${fresh.length} employee document(s) expire by ${list.until}`,
        body: fresh
          .map(
            (d) =>
              `${d.employee_no} ${d.doc_type.replace('_', ' ')}: ${d.expiry_date}${d.expired ? ' (EXPIRED)' : ''}`,
          )
          .join('\n'),
        link: '/hr',
        email: true,
      });
      const owners = await trx
        .selectFrom('employees')
        .select(['id', 'user_id'])
        .where('id', 'in', [...new Set(fresh.map((d) => d.employee_id))])
        .execute();
      for (const o of owners) {
        if (!o.user_id) continue;
        const mine = fresh.filter((d) => d.employee_id === o.id);
        await this.notifications.notify(trx, {
          userIds: [o.user_id],
          companyId,
          type: 'hr.document_expiry',
          title: `Your ${mine.map((d) => d.doc_type.replace('_', ' ')).join(', ')} expire(s) soon; please renew and send HR a copy`,
          link: '/hr/me',
        });
      }
      await trx
        .updateTable('employee_documents')
        .set({ alerted_at: new Date() })
        .where(
          'id',
          'in',
          fresh.map((d) => d.id),
        )
        .execute();
    });
    return {
      documents: list.documents.length,
      alerted: fresh.length,
      training: list.training.length,
    };
  }
}

function gstToday() {
  return new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
}

/** The scheduler acts as the system (no user) with every permission, in one company. */
export function systemContext(companyId: string): RequestContext {
  return {
    companyId,
    permissions: new Set(Object.keys(PERMISSIONS)),
    requestId: `scheduler-${Date.now()}`,
  };
}
