import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

export interface PolicyStepInput {
  name: string;
  approverKind: 'role' | 'user' | 'line_manager';
  approverRoleId?: string | null;
  approverUserId?: string | null;
  minAmount?: string | null;
  /** Also applies when the document's margin (%) is below this (quotations). */
  belowMarginPct?: string | null;
  /** Hours before a reminder; at twice this the step escalates. */
  dueHours?: number | null;
}

export interface PolicyInput {
  documentType: string;
  name: string;
  distinctApprovers?: boolean;
  steps: PolicyStepInput[];
}

/**
 * Approval policies per company and document type. Saving a policy creates
 * a new version and retires the previous one; requests already in flight
 * keep the steps they were created with, so a policy change never alters
 * an approval that is under way.
 */
@Injectable()
export class PoliciesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async list(companyId: string, includeInactive = false) {
    let q = this.db
      .selectFrom('approval_policies')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('document_type')
      .orderBy('version', 'desc');
    if (!includeInactive) q = q.where('is_active', '=', true);
    const policies = await q.execute();
    if (!policies.length) return [];
    const steps = await this.db
      .selectFrom('approval_policy_steps as s')
      .leftJoin('roles as r', 'r.id', 's.approver_role_id')
      .leftJoin('users as u', 'u.id', 's.approver_user_id')
      .select([
        's.id',
        's.policy_id',
        's.sequence',
        's.name',
        's.approver_kind',
        's.approver_role_id',
        'r.name as approver_role_name',
        's.approver_user_id',
        'u.display_name as approver_user_name',
        's.min_amount',
        's.below_margin_pct',
        's.due_hours',
      ])
      .where(
        's.policy_id',
        'in',
        policies.map((p) => p.id),
      )
      .orderBy('s.sequence')
      .execute();
    return policies.map((p) => ({ ...p, steps: steps.filter((s) => s.policy_id === p.id) }));
  }

  async approverOptions() {
    const [roles, users] = await Promise.all([
      this.db.selectFrom('roles').select(['id', 'code', 'name']).orderBy('name').execute(),
      this.db
        .selectFrom('users')
        .select(['id', 'display_name', 'email', 'job_title'])
        .where('status', '=', 'active')
        .orderBy('display_name')
        .execute(),
    ]);
    return { roles, users };
  }

  async get(companyId: string, id: string) {
    const policy = (await this.list(companyId, true)).find((p) => p.id === id);
    if (!policy) throw new NotFoundException('Approval policy not found');
    return policy;
  }

  async save(ctx: RequestContext, input: PolicyInput) {
    const companyId = ctx.companyId!;
    await this.validateSteps(input.steps);
    const id = await this.db.transaction().execute(async (trx) => {
      // Lock the current active version so two admins cannot both create v(n+1).
      const current = await trx
        .selectFrom('approval_policies')
        .select(['id', 'version'])
        .where('company_id', '=', companyId)
        .where('document_type', '=', input.documentType)
        .orderBy('version', 'desc')
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (current) {
        await trx
          .updateTable('approval_policies')
          .set({ is_active: false, updated_at: new Date() })
          .where('company_id', '=', companyId)
          .where('document_type', '=', input.documentType)
          .where('is_active', '=', true)
          .execute();
      }
      const policy = await trx
        .insertInto('approval_policies')
        .values({
          company_id: companyId,
          document_type: input.documentType,
          name: input.name,
          version: (current?.version ?? 0) + 1,
          distinct_approvers: input.distinctApprovers ?? true,
          created_by: ctx.user!.id,
        })
        .returning(['id', 'version'])
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('approval_policy_steps')
        .values(
          input.steps.map((s, i) => ({
            policy_id: policy.id,
            sequence: (i + 1) * 10,
            name: s.name,
            approver_kind: s.approverKind,
            approver_role_id: s.approverKind === 'role' ? s.approverRoleId! : null,
            approver_user_id: s.approverKind === 'user' ? s.approverUserId! : null,
            min_amount: s.minAmount ?? null,
            below_margin_pct: s.belowMarginPct ?? null,
            due_hours: s.dueHours ?? null,
          })),
        )
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'approval_policy.saved',
        entityType: 'approval_policy',
        entityId: policy.id,
        after: { ...input, version: policy.version },
        metadata: { replaced_policy_id: current?.id ?? null },
      });
      return policy.id;
    });
    return this.get(companyId, id);
  }

  async deactivate(ctx: RequestContext, id: string) {
    const policy = await this.get(ctx.companyId!, id);
    if (!policy.is_active) return policy;
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('approval_policies')
        .set({ is_active: false, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'approval_policy.deactivated',
        entityType: 'approval_policy',
        entityId: id,
      });
    });
    return this.get(ctx.companyId!, id);
  }

  private async validateSteps(steps: PolicyStepInput[]) {
    if (!steps.length) throw new BadRequestException('A policy needs at least one step');
    for (const [i, s] of steps.entries()) {
      const label = `Step ${i + 1} (${s.name})`;
      if (s.approverKind === 'role') {
        if (!s.approverRoleId)
          throw new BadRequestException(`${label}: approverRoleId is required`);
        const role = await this.db
          .selectFrom('roles')
          .select('id')
          .where('id', '=', s.approverRoleId)
          .executeTakeFirst();
        if (!role) throw new BadRequestException(`${label}: role not found`);
      } else if (s.approverKind === 'user') {
        if (!s.approverUserId)
          throw new BadRequestException(`${label}: approverUserId is required`);
        const user = await this.db
          .selectFrom('users')
          .select('id')
          .where('id', '=', s.approverUserId)
          .where('status', '=', 'active')
          .executeTakeFirst();
        if (!user) throw new BadRequestException(`${label}: active user not found`);
      }
    }
    // Thresholds must not decrease along the chain: a higher level that applies
    // to smaller amounts than a lower level is almost always a configuration error.
    let last = -1;
    for (const s of steps) {
      if (s.minAmount == null) continue;
      const v = Number(s.minAmount);
      if (v < last)
        throw new BadRequestException('Step thresholds must not decrease along the chain');
      last = v;
    }
    // Margin floors must not rise along the chain: a higher level applies to
    // thinner margins than a lower one.
    let floor = 101;
    for (const s of steps) {
      if (s.belowMarginPct == null) continue;
      const v = Number(s.belowMarginPct);
      if (v > floor) throw new BadRequestException('Margin floors must not rise along the chain');
      floor = v;
    }
  }
}
