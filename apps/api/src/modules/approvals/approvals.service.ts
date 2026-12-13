import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ApprovalAction } from '@shashat/shared';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type {
  ApprovalPolicyStep,
  ApprovalRequest,
  ApprovalRequestStep,
  DB,
} from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../iam/authorization.service';
import { NotificationsService } from '../notifications/notifications.service';
import { materialHash } from './material-hash';
import { applicableSteps } from './policy-resolution';

export interface SubmitInput {
  documentType: string;
  documentId: string;
  documentNumber?: string | null;
  /** Revision of the document being submitted. Increase it whenever the document is edited. */
  revision: number;
  title: string;
  /** Decimal string with up to 2 decimals, in `currency`. Drives the threshold steps. */
  amount?: string | null;
  currency?: string | null;
  /** Margin in % (quotations): steps with a margin floor apply below it. */
  marginPct?: string | null;
  /** Fields whose change must trigger re-approval. */
  materialFields: Record<string, unknown>;
  /**
   * Who fills "line manager" steps when the document is about someone else
   * (an HR officer submitting an employee's leave). Defaults to the
   * initiator's manager.
   */
  lineManagerUserId?: string | null;
  /**
   * People who may not approve this request because they have a stake in it
   * (the employee whose leave it is, whoever changed bank details in a
   * payroll run). Treated like the initiator.
   */
  conflictedUserIds?: string[];
  conflictNote?: string | null;
}

export interface ApprovalCheck {
  approved: boolean;
  reason:
    | 'approved'
    | 'not_submitted'
    | 'pending'
    | 'rejected'
    | 'returned'
    | 'cancelled'
    | 'changed_since_approval';
  requestId: string | null;
  approvedRevision: number | null;
}

/** A request reached a final decision (or was withdrawn). */
export interface ApprovalOutcome {
  requestId: string;
  companyId: string;
  documentType: string;
  documentId: string;
  revision: number;
  status: 'approved' | 'rejected' | 'returned' | 'cancelled';
  comment: string | null;
}

/** A step as routed on a request: from the policy, or the fallback reviewer. */
type RoutedStep = Pick<
  ApprovalPolicyStep,
  'sequence' | 'name' | 'approver_kind' | 'approver_role_id' | 'approver_user_id' | 'due_hours'
>;

/** Who reviews a document no step of its rule applies to, after the line manager. */
const FALLBACK_ROLES = [
  ['ops_director', 'Operations Director'],
  ['ceo', 'CEO'],
] as const;

export type ApprovalOutcomeHandler = (
  trx: Kysely<DB>,
  ctx: RequestContext,
  outcome: ApprovalOutcome,
) => Promise<void>;

/**
 * The approval engine.
 *
 * A document module (quotations, POs, payments...) calls `submit` with the
 * document revision and its material fields. The engine picks the company's
 * active policy for that document type, works out which steps apply to the
 * amount, and routes the request step by step. Before the module lets the
 * document take effect (send to customer, issue to supplier, post), it calls
 * `check` with the document's current material fields: if anything material
 * changed since approval, the approval no longer counts and the document
 * must be resubmitted as a new revision.
 *
 * Modules that keep their own document status (a quotation moving from
 * "pending approval" to "approved") register an outcome handler with
 * `onOutcome`. It runs inside the transaction that records the decision, so
 * the document status and the approval can never disagree.
 *
 * Nothing is approved by default (APR-1): when the rule's thresholds leave no
 * step for a document, one independent reviewer still signs it off (see
 * `fallbackStep`), and the event `approval.no_rule_matched` shows on the
 * governance dashboard so the rule can be fixed.
 */
@Injectable()
export class ApprovalsService {
  private readonly handlers = new Map<string, ApprovalOutcomeHandler[]>();

  /** Register a callback for final decisions on one document type. */
  onOutcome(documentType: string, handler: ApprovalOutcomeHandler) {
    this.handlers.set(documentType, [...(this.handlers.get(documentType) ?? []), handler]);
  }

  private async emit(trx: Kysely<DB>, ctx: RequestContext, outcome: ApprovalOutcome) {
    for (const h of this.handlers.get(outcome.documentType) ?? []) await h(trx, ctx, outcome);
  }

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly authz: AuthorizationService,
    private readonly notifications: NotificationsService,
  ) {}

  // -------------------------------------------------------------------------
  // Submit
  // -------------------------------------------------------------------------

  async submit(ctx: RequestContext, input: SubmitInput, executor?: Kysely<DB>) {
    if (executor) {
      // Inside the caller's transaction: the request is not committed yet, so
      // read it back through the same transaction.
      const id = await this.submitIn(executor, ctx, input);
      return executor
        .selectFrom('approval_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
    }
    const id = await this.db.transaction().execute((trx) => this.submitIn(trx, ctx, input));
    return this.get(ctx, id, { skipAccessCheck: true });
  }

  private async submitIn(
    trx: Kysely<DB>,
    ctx: RequestContext,
    input: SubmitInput,
  ): Promise<string> {
    const companyId = ctx.companyId!;
    const initiatorId = ctx.user!.id;
    const hash = materialHash(input.materialFields);
    const doc = {
      company_id: companyId,
      document_type: input.documentType,
      document_id: input.documentId,
    };

    // Serialize submissions for the same document.
    const existing = await trx
      .selectFrom('approval_requests')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('document_type', '=', input.documentType)
      .where('document_id', '=', input.documentId)
      .orderBy('document_revision', 'desc')
      .forUpdate()
      .execute();

    const sameRevision = existing.find((r) => r.document_revision === input.revision);
    if (sameRevision) {
      if (
        sameRevision.material_hash === hash &&
        ['pending', 'approved'].includes(sameRevision.status)
      ) {
        return sameRevision.id; // idempotent resubmit
      }
      throw new ConflictException(
        `Revision ${input.revision} was already submitted (${sameRevision.status}). Submit the changed document as a new revision.`,
      );
    }
    const latest = existing[0];
    if (latest && input.revision < latest.document_revision) {
      throw new ConflictException(
        `Revision ${input.revision} is older than the latest submitted revision ${latest.document_revision}`,
      );
    }

    const policy = await trx
      .selectFrom('approval_policies')
      .select(['id', 'distinct_approvers'])
      .where('company_id', '=', companyId)
      .where('document_type', '=', input.documentType)
      .where('is_active', '=', true)
      .executeTakeFirst();
    if (!policy) {
      throw new UnprocessableEntityException(
        `No active approval policy for '${input.documentType}' in this company`,
      );
    }
    const policySteps = await trx
      .selectFrom('approval_policy_steps')
      .selectAll()
      .where('policy_id', '=', policy.id)
      .execute();
    const steps: RoutedStep[] = applicableSteps(
      policySteps,
      input.amount ?? null,
      input.marginPct ?? null,
    );

    // Resolve who approves each step, and refuse up front if a step could
    // never be approved (e.g. the initiator is the only holder of the role).
    const initiator = await trx
      .selectFrom('users')
      .select(['id', 'manager_id'])
      .where('id', '=', initiatorId)
      .executeTakeFirstOrThrow();
    const conflicted = [
      ...new Set((input.conflictedUserIds ?? []).filter((u) => u !== initiatorId)),
    ];
    const excluded = new Set([initiatorId, ...conflicted]);
    const lineManager =
      input.lineManagerUserId !== undefined ? input.lineManagerUserId : initiator.manager_id;

    // Never approve by default (APR-1): when the rule's thresholds leave no
    // step for this document, one independent reviewer still signs it off.
    const noRuleMatched = steps.length === 0;
    if (noRuleMatched) {
      steps.push(await this.fallbackStep(trx, companyId, policySteps, lineManager, excluded));
    }
    const resolved = [];
    for (const s of steps) {
      let approverUserId: string | null = null;
      if (s.approver_kind === 'line_manager') {
        if (!lineManager) {
          throw new UnprocessableEntityException(
            input.lineManagerUserId !== undefined
              ? `Step "${s.name}" needs a line manager, but none is set for the person this document is about`
              : `Step "${s.name}" needs your line manager, but none is set on your user`,
          );
        }
        approverUserId = lineManager;
      } else if (s.approver_kind === 'user') {
        approverUserId = s.approver_user_id;
      }
      const candidates = approverUserId
        ? [approverUserId]
        : await this.authz.usersWithRole(s.approver_role_id!, companyId);
      if (!candidates.some((u) => !excluded.has(u))) {
        throw new UnprocessableEntityException(
          excluded.size > 1
            ? `Step "${s.name}" has no approver who is independent of this document. Ask an administrator to assign the role or update the policy.`
            : `Step "${s.name}" has no approver other than you. Ask an administrator to assign the role or update the policy.`,
        );
      }
      resolved.push({ ...s, approverUserId });
    }

    // Any earlier open or approved revision is replaced by this one.
    const superseded = existing.filter((r) => r.status === 'pending' || r.status === 'approved');
    if (superseded.length) {
      await trx
        .updateTable('approval_requests')
        .set({ status: 'superseded', completed_at: new Date(), updated_at: new Date() })
        .where(
          'id',
          'in',
          superseded.map((r) => r.id),
        )
        .execute();
      await trx
        .updateTable('approval_request_steps')
        .set({ status: 'skipped' })
        .where(
          'request_id',
          'in',
          superseded.map((r) => r.id),
        )
        .where('status', 'in', ['pending', 'waiting'])
        .execute();
    }

    const request = await trx
      .insertInto('approval_requests')
      .values({
        ...doc,
        policy_id: policy.id,
        document_number: input.documentNumber ?? null,
        document_revision: input.revision,
        material_hash: hash,
        material_snapshot: JSON.stringify(input.materialFields),
        amount: input.amount ?? null,
        margin_pct: input.marginPct ?? null,
        currency: input.currency ?? null,
        title: input.title,
        initiator_id: initiatorId,
        conflicted_user_ids: conflicted,
        conflict_note: input.conflictNote ?? null,
        status: 'pending',
        completed_at: null,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    await trx
      .insertInto('approval_request_steps')
      .values(
        resolved.map((s, i) => ({
          request_id: request.id,
          sequence: s.sequence,
          name: s.name,
          approver_kind: s.approver_kind,
          approver_role_id: s.approver_role_id,
          approver_user_id: s.approverUserId,
          status: i === 0 ? ('pending' as const) : ('waiting' as const),
          due_hours: s.due_hours,
          activated_at: i === 0 ? new Date() : null,
          due_at: i === 0 && s.due_hours ? new Date(Date.now() + s.due_hours * 3_600_000) : null,
        })),
      )
      .execute();

    await this.audit.record(trx, ctx, {
      action: 'approval.submitted',
      entityType: input.documentType,
      entityId: input.documentId,
      after: {
        request_id: request.id,
        revision: input.revision,
        amount: input.amount ?? null,
        currency: input.currency ?? null,
        material_hash: hash,
        steps: resolved.map((s) => s.name),
        no_rule_matched: noRuleMatched,
      },
      metadata: { superseded: superseded.map((r) => r.id) },
    });
    if (noRuleMatched) {
      // Counted on the governance dashboard: a gap in the rule to close.
      await this.audit.record(trx, ctx, {
        action: 'approval.no_rule_matched',
        entityType: input.documentType,
        entityId: input.documentId,
        after: {
          request_id: request.id,
          policy_id: policy.id,
          amount: input.amount ?? null,
          currency: input.currency ?? null,
          margin_pct: input.marginPct ?? null,
          routed_to: resolved[0].name,
        },
      });
    }

    const first = await this.currentStep(trx, request.id);
    await this.notifyStep(trx, companyId, request.id, input.title, first!, initiatorId);
    return request.id;
  }

  /**
   * The reviewer for a document that no step of its rule applies to (every
   * step has a threshold the document does not reach): the line manager when
   * independent of the document, else the Operations Director, else the CEO.
   * Refuses the submission when none of them is independent.
   */
  private async fallbackStep(
    trx: Kysely<DB>,
    companyId: string,
    policySteps: RoutedStep[],
    lineManager: string | null,
    excluded: Set<string>,
  ): Promise<RoutedStep> {
    const first = [...policySteps].sort((a, b) => a.sequence - b.sequence)[0];
    const base = { sequence: 10, approver_user_id: null, due_hours: first?.due_hours ?? null };
    if (lineManager && !excluded.has(lineManager)) {
      return {
        ...base,
        name: 'Review (no rule matched): line manager',
        approver_kind: 'line_manager',
        approver_role_id: null,
      };
    }
    for (const [code, label] of FALLBACK_ROLES) {
      const role = await trx
        .selectFrom('roles')
        .select('id')
        .where('code', '=', code)
        .executeTakeFirst();
      if (!role) continue;
      const holders = await this.authz.usersWithRole(role.id, companyId);
      if (holders.some((u) => !excluded.has(u))) {
        return {
          ...base,
          name: `Review (no rule matched): ${label}`,
          approver_kind: 'role',
          approver_role_id: role.id,
        };
      }
    }
    throw new UnprocessableEntityException(
      'No step of the approval rule applies to this document, and no independent reviewer (line manager, Operations Director or CEO) was found. Ask an administrator to update the approval rule.',
    );
  }

  // -------------------------------------------------------------------------
  // Act
  // -------------------------------------------------------------------------

  async act(
    ctx: RequestContext,
    requestId: string,
    action: ApprovalAction,
    comment?: string | null,
  ) {
    if ((action === 'reject' || action === 'return') && !comment?.trim()) {
      throw new BadRequestException('A comment is required to reject or return a request');
    }
    await this.db.transaction().execute(async (trx) => {
      const request = await trx
        .selectFrom('approval_requests')
        .selectAll()
        .where('id', '=', requestId)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!request) throw new NotFoundException('Approval request not found');
      if (request.status !== 'pending')
        throw new ConflictException(`This request is already ${request.status}`);

      const step = await this.currentStep(trx, requestId);
      if (!step) throw new ConflictException('This request has no pending step');

      const eligibility = await this.eligibility(trx, ctx.user!.id, request, step);
      if (!eligibility.allowed) throw new ForbiddenException(eligibility.reason);

      const now = new Date();
      const stepStatus =
        action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'returned';
      await trx
        .updateTable('approval_request_steps')
        .set({
          status: stepStatus,
          acted_by: ctx.user!.id,
          acted_on_behalf_of: eligibility.onBehalfOf,
          acted_at: now,
          comment: comment?.trim() || null,
        })
        .where('id', '=', step.id)
        .execute();

      let requestStatus: ApprovalRequest['status'] = 'pending';
      let next: ApprovalRequestStep | undefined;
      if (action === 'approve') {
        next = await trx
          .selectFrom('approval_request_steps')
          .selectAll()
          .where('request_id', '=', requestId)
          .where('status', '=', 'waiting')
          .orderBy('sequence')
          .limit(1)
          .executeTakeFirst();
        if (next) {
          await trx
            .updateTable('approval_request_steps')
            .set({
              status: 'pending',
              activated_at: now,
              due_at: next.due_hours ? new Date(now.getTime() + next.due_hours * 3_600_000) : null,
            })
            .where('id', '=', next.id)
            .execute();
        } else {
          requestStatus = 'approved';
        }
      } else {
        requestStatus = action === 'reject' ? 'rejected' : 'returned';
        await trx
          .updateTable('approval_request_steps')
          .set({ status: 'skipped' })
          .where('request_id', '=', requestId)
          .where('status', '=', 'waiting')
          .execute();
      }

      if (requestStatus !== 'pending') {
        await trx
          .updateTable('approval_requests')
          .set({ status: requestStatus, completed_at: now, updated_at: now })
          .where('id', '=', requestId)
          .execute();
      } else {
        await trx
          .updateTable('approval_requests')
          .set({ updated_at: now })
          .where('id', '=', requestId)
          .execute();
      }

      await this.audit.record(trx, ctx, {
        action: `approval.${stepStatus}`,
        entityType: request.document_type,
        entityId: request.document_id,
        after: {
          request_id: requestId,
          revision: request.document_revision,
          step: step.name,
          request_status: requestStatus,
          comment: comment ?? null,
          on_behalf_of: eligibility.onBehalfOf,
        },
      });

      if (requestStatus !== 'pending') {
        await this.emit(trx, ctx, {
          requestId,
          companyId: request.company_id,
          documentType: request.document_type,
          documentId: request.document_id,
          revision: request.document_revision,
          status: requestStatus as ApprovalOutcome['status'],
          comment: comment?.trim() || null,
        });
      }

      if (next) {
        await this.notifyStep(
          trx,
          request.company_id,
          requestId,
          request.title,
          next,
          request.initiator_id,
        );
      }
      if (requestStatus !== 'pending') {
        const verb = {
          approved: 'approved',
          rejected: 'rejected',
          returned: 'returned for changes',
        }[requestStatus as 'approved' | 'rejected' | 'returned'];
        await this.notifications.notify(trx, {
          userIds: [request.initiator_id],
          companyId: request.company_id,
          type: `approval.${requestStatus}`,
          title: `${request.title} was ${verb}`,
          body: comment ? `Comment from ${ctx.user!.displayName}: ${comment}` : undefined,
          link: `/approvals/${requestId}`,
          data: { request_id: requestId },
        });
      }
    });
    return this.get(ctx, requestId, { skipAccessCheck: true });
  }

  /** The initiator withdraws a pending request. */
  async cancel(ctx: RequestContext, requestId: string, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const request = await trx
        .selectFrom('approval_requests')
        .selectAll()
        .where('id', '=', requestId)
        .where('company_id', '=', ctx.companyId!)
        .forUpdate()
        .executeTakeFirst();
      if (!request) throw new NotFoundException('Approval request not found');
      if (request.initiator_id !== ctx.user!.id)
        throw new ForbiddenException('Only the initiator can cancel a request');
      if (request.status !== 'pending')
        throw new ConflictException(`This request is already ${request.status}`);
      const now = new Date();
      await trx
        .updateTable('approval_requests')
        .set({ status: 'cancelled', completed_at: now, updated_at: now })
        .where('id', '=', requestId)
        .execute();
      await trx
        .updateTable('approval_request_steps')
        .set({ status: 'skipped' })
        .where('request_id', '=', requestId)
        .where('status', 'in', ['pending', 'waiting'])
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'approval.cancelled',
        entityType: request.document_type,
        entityId: request.document_id,
        after: { request_id: requestId, reason: reason ?? null },
      });
      await this.emit(trx, ctx, {
        requestId,
        companyId: request.company_id,
        documentType: request.document_type,
        documentId: request.document_id,
        revision: request.document_revision,
        status: 'cancelled',
        comment: reason ?? null,
      });
    });
    return this.get(ctx, requestId, { skipAccessCheck: true });
  }

  // -------------------------------------------------------------------------
  // Check (used by document modules before a document takes effect)
  // -------------------------------------------------------------------------

  async check(
    companyId: string,
    documentType: string,
    documentId: string,
    currentMaterialFields: Record<string, unknown>,
    executor: Kysely<DB> = this.db,
  ): Promise<ApprovalCheck> {
    const latest = await executor
      .selectFrom('approval_requests')
      .select(['id', 'status', 'material_hash', 'document_revision'])
      .where('company_id', '=', companyId)
      .where('document_type', '=', documentType)
      .where('document_id', '=', documentId)
      .where('status', '!=', 'superseded')
      .orderBy('document_revision', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!latest)
      return { approved: false, reason: 'not_submitted', requestId: null, approvedRevision: null };
    if (latest.status !== 'approved') {
      return {
        approved: false,
        reason: latest.status as ApprovalCheck['reason'],
        requestId: latest.id,
        approvedRevision: null,
      };
    }
    if (latest.material_hash !== materialHash(currentMaterialFields)) {
      return {
        approved: false,
        reason: 'changed_since_approval',
        requestId: latest.id,
        approvedRevision: latest.document_revision,
      };
    }
    return {
      approved: true,
      reason: 'approved',
      requestId: latest.id,
      approvedRevision: latest.document_revision,
    };
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  /** Compact status of one request with its steps, for document pages. */
  async summary(companyId: string, requestId: string | null) {
    if (!requestId) return null;
    const request = await this.db
      .selectFrom('approval_requests')
      .select(['id', 'status', 'document_revision', 'amount', 'submitted_at', 'completed_at'])
      .where('id', '=', requestId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!request) return null;
    const steps = await this.db
      .selectFrom('approval_request_steps as s')
      .leftJoin('users as actor', 'actor.id', 's.acted_by')
      .leftJoin('users as au', 'au.id', 's.approver_user_id')
      .leftJoin('roles as r', 'r.id', 's.approver_role_id')
      .select([
        's.sequence',
        's.name',
        's.status',
        's.acted_at',
        's.comment',
        'actor.display_name as acted_by_name',
        'au.display_name as approver_user_name',
        'r.name as approver_role_name',
      ])
      .where('s.request_id', '=', request.id)
      .orderBy('s.sequence')
      .execute();
    return { ...request, steps };
  }

  async get(ctx: RequestContext, id: string, opts: { skipAccessCheck?: boolean } = {}) {
    const request = await this.db
      .selectFrom('approval_requests as r')
      .innerJoin('users as u', 'u.id', 'r.initiator_id')
      .selectAll('r')
      .select('u.display_name as initiator_name')
      .where('r.id', '=', id)
      .where('r.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!request) throw new NotFoundException('Approval request not found');

    const steps = await this.db
      .selectFrom('approval_request_steps as s')
      .leftJoin('roles as r', 'r.id', 's.approver_role_id')
      .leftJoin('users as au', 'au.id', 's.approver_user_id')
      .leftJoin('users as actor', 'actor.id', 's.acted_by')
      .leftJoin('users as obo', 'obo.id', 's.acted_on_behalf_of')
      .selectAll('s')
      .select([
        'r.name as approver_role_name',
        'au.display_name as approver_user_name',
        'actor.display_name as acted_by_name',
        'obo.display_name as acted_on_behalf_of_name',
      ])
      .where('s.request_id', '=', id)
      .orderBy('s.sequence')
      .execute();

    let canAct = false;
    const current = steps.find((s) => s.status === 'pending');
    if (request.status === 'pending' && current) {
      canAct = (await this.eligibility(this.db, ctx.user!.id, request, current)).allowed;
    }

    if (!opts.skipAccessCheck) {
      const involved =
        request.initiator_id === ctx.user!.id ||
        canAct ||
        steps.some((s) => s.acted_by === ctx.user!.id || s.approver_user_id === ctx.user!.id);
      if (!involved && !ctx.permissions?.has('approvals.requests.read')) {
        throw new NotFoundException('Approval request not found');
      }
    }
    return { ...request, steps, can_act: canAct };
  }

  /** Requests waiting for the user's decision, directly or through a delegation. */
  async inbox(ctx: RequestContext) {
    const userId = ctx.user!.id;
    const companyId = ctx.companyId!;
    const delegators = await this.activeDelegators(this.db, userId, companyId);
    const actingFor = [userId, ...delegators];
    const roleIds = (
      await this.db
        .selectFrom('user_roles')
        .select('role_id')
        .distinct()
        .where('user_id', 'in', actingFor)
        .where((eb) => eb.or([eb('company_id', '=', companyId), eb('company_id', 'is', null)]))
        .execute()
    ).map((r) => r.role_id);

    const candidates = await this.db
      .selectFrom('approval_request_steps as s')
      .innerJoin('approval_requests as r', 'r.id', 's.request_id')
      .innerJoin('users as u', 'u.id', 'r.initiator_id')
      .selectAll('r')
      .select(['s.id as step_id', 's.name as step_name', 'u.display_name as initiator_name'])
      .where('r.company_id', '=', companyId)
      .where('r.status', '=', 'pending')
      .where('s.status', '=', 'pending')
      .where((eb) =>
        eb.or([
          eb('s.approver_user_id', 'in', actingFor),
          ...(roleIds.length ? [eb('s.approver_role_id', 'in', roleIds)] : []),
        ]),
      )
      .orderBy('r.submitted_at')
      .limit(500)
      .execute();

    const result = [];
    for (const c of candidates) {
      const step = await this.db
        .selectFrom('approval_request_steps')
        .selectAll()
        .where('id', '=', c.step_id)
        .executeTakeFirstOrThrow();
      if ((await this.eligibility(this.db, userId, c, step)).allowed) result.push(c);
    }
    return result;
  }

  /** Requests the user submitted. */
  mine(ctx: RequestContext, limit = 100) {
    return this.db
      .selectFrom('approval_requests')
      .selectAll()
      .where('company_id', '=', ctx.companyId!)
      .where('initiator_id', '=', ctx.user!.id)
      .orderBy('submitted_at', 'desc')
      .limit(limit)
      .execute();
  }

  /** All requests in the company (needs approvals.requests.read). */
  list(
    companyId: string,
    f: { status?: string; documentType?: string; documentId?: string; limit: number },
  ) {
    let q = this.db
      .selectFrom('approval_requests')
      .selectAll()
      .where('company_id', '=', companyId)
      .orderBy('submitted_at', 'desc')
      .limit(f.limit);
    if (f.status) q = q.where('status', '=', f.status as ApprovalRequest['status']);
    if (f.documentType) q = q.where('document_type', '=', f.documentType);
    if (f.documentId) q = q.where('document_id', '=', f.documentId);
    return q.execute();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private currentStep(executor: Kysely<DB>, requestId: string) {
    return executor
      .selectFrom('approval_request_steps')
      .selectAll()
      .where('request_id', '=', requestId)
      .where('status', '=', 'pending')
      .orderBy('sequence')
      .limit(1)
      .executeTakeFirst();
  }

  /**
   * May this user act on this step? Rules, in order:
   *  1. The initiator never approves their own request.
   *  2. With distinct approvers on, nobody acts on two steps of one request.
   *  3. The user is the step's approver (named user / line manager / holds the role),
   *     or acts for someone who is, under an active delegation.
   */
  private async eligibility(
    executor: Kysely<DB>,
    userId: string,
    request: Pick<
      ApprovalRequest,
      'id' | 'company_id' | 'initiator_id' | 'policy_id' | 'conflicted_user_ids'
    >,
    step: Pick<
      ApprovalRequestStep,
      'id' | 'approver_kind' | 'approver_role_id' | 'approver_user_id'
    >,
  ): Promise<{ allowed: true; onBehalfOf: string | null } | { allowed: false; reason: string }> {
    if (userId === request.initiator_id) {
      return { allowed: false, reason: 'You cannot approve a request you submitted' };
    }
    const conflicted = new Set(request.conflicted_user_ids ?? []);
    if (conflicted.has(userId)) {
      return {
        allowed: false,
        reason:
          'You have a stake in this document (segregation of duties), so you cannot approve it',
      };
    }
    const policy = await executor
      .selectFrom('approval_policies')
      .select('distinct_approvers')
      .where('id', '=', request.policy_id)
      .executeTakeFirstOrThrow();
    if (policy.distinct_approvers) {
      const earlier = await executor
        .selectFrom('approval_request_steps')
        .select('id')
        .where('request_id', '=', request.id)
        .where('id', '!=', step.id)
        .where((eb) => eb.or([eb('acted_by', '=', userId), eb('acted_on_behalf_of', '=', userId)]))
        .executeTakeFirst();
      if (earlier)
        return { allowed: false, reason: 'You already approved an earlier step of this request' };
    }

    const isApprover = async (candidate: string) =>
      step.approver_kind === 'role'
        ? this.authz.hasRole(candidate, step.approver_role_id!, request.company_id)
        : step.approver_user_id === candidate;

    if (await isApprover(userId)) return { allowed: true, onBehalfOf: null };

    for (const delegator of await this.activeDelegators(executor, userId, request.company_id)) {
      if (delegator === request.initiator_id || conflicted.has(delegator)) continue;
      if (await isApprover(delegator)) {
        if (policy.distinct_approvers) {
          const earlier = await executor
            .selectFrom('approval_request_steps')
            .select('id')
            .where('request_id', '=', request.id)
            .where((eb) =>
              eb.or([eb('acted_by', '=', delegator), eb('acted_on_behalf_of', '=', delegator)]),
            )
            .executeTakeFirst();
          if (earlier) continue;
        }
        return { allowed: true, onBehalfOf: delegator };
      }
    }
    return { allowed: false, reason: 'You are not an approver for the current step' };
  }

  private async activeDelegators(
    executor: Kysely<DB>,
    userId: string,
    companyId: string,
  ): Promise<string[]> {
    const now = new Date();
    const rows = await executor
      .selectFrom('approval_delegations as d')
      .innerJoin('users as u', 'u.id', 'd.from_user_id')
      .select('d.from_user_id')
      .distinct()
      .where('d.to_user_id', '=', userId)
      .where('d.company_id', '=', companyId)
      .where('d.revoked_at', 'is', null)
      .where('d.starts_at', '<=', now)
      .where('d.ends_at', '>', now)
      .execute();
    return rows.map((r) => r.from_user_id);
  }

  private async notifyStep(
    executor: Kysely<DB>,
    companyId: string,
    requestId: string,
    title: string,
    step: Pick<
      ApprovalRequestStep,
      'name' | 'approver_kind' | 'approver_role_id' | 'approver_user_id'
    >,
    initiatorId: string,
  ) {
    const userIds = step.approver_user_id
      ? [step.approver_user_id]
      : await this.authz.usersWithRole(step.approver_role_id!, companyId);
    // Delegates of those approvers are told too.
    const now = new Date();
    const delegates = userIds.length
      ? await executor
          .selectFrom('approval_delegations')
          .select('to_user_id')
          .where('from_user_id', 'in', userIds)
          .where('company_id', '=', companyId)
          .where('revoked_at', 'is', null)
          .where('starts_at', '<=', now)
          .where('ends_at', '>', now)
          .execute()
      : [];
    await this.notifications.notify(executor, {
      userIds: [...userIds, ...delegates.map((d) => d.to_user_id)].filter((u) => u !== initiatorId),
      companyId,
      type: 'approval.assigned',
      title: `Approval needed: ${title}`,
      body: `Step: ${step.name}`,
      link: `/approvals/${requestId}`,
      data: { request_id: requestId },
    });
  }
}
