import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, SubmittalKind } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { AuditService } from '../audit/audit.service';
import { PostingService } from '../finance/posting.service';
import { SequencesService, dealNoFor } from '../organization/sequences.service';
import { APPROVED_SUBMITTAL, drawingGate, SUBMITTAL_STATUS_LABELS } from './drawing-gate';

/** Days the customer has to answer when no date is given (assumption PRJ-4). */
export const DEFAULT_REVIEW_DAYS = 14;

export interface SubmittalInput {
  kind?: SubmittalKind;
  title?: string;
  /** The product a shop drawing covers; none = the whole project. */
  productId?: string | null;
  notes?: string | null;
  /** The file sent, filed on the project. */
  documentId?: string | null;
}

export type SubmittalAnswer = 'approved' | 'approved_as_noted' | 'revise_resubmit' | 'rejected';

const addDays = (day: string, days: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/**
 * Submittal register (PRJ-4): what goes to the customer or consultant for
 * approval, numbered SHA-SUB-YY-DEAL-NNN. A resubmission keeps the number
 * with the next revision. The customer's answer is recorded with their
 * reply on file: A approved, B approved as noted, C revise and resubmit,
 * D rejected. The approved shop drawings open stage 3 and production
 * (see drawing-gate.ts).
 */
@Injectable()
export class SubmittalsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly posting: PostingService,
  ) {}

  /** Every revision (newest first within a number), plus where the drawing approval stands. */
  async register(ctx: RequestContext, projectId: string) {
    const companyId = ctx.companyId!;
    const p = await this.db
      .selectFrom('projects as p')
      .leftJoin('users as u', 'u.id', 'p.drawings_set_by')
      .select([
        'p.id',
        'p.drawings_required',
        'p.drawings_note',
        'p.drawings_set_at',
        'u.display_name as drawings_set_by_name',
      ])
      .where('p.id', '=', projectId)
      .where('p.company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) throw new NotFoundException('Project not found');
    const today = await this.posting.today(this.db, companyId);
    const rows = await this.db
      .selectFrom('project_submittals as s')
      .leftJoin('products as pr', 'pr.id', 's.product_id')
      .leftJoin('documents as d', 'd.id', 's.document_id')
      .leftJoin('documents as rd', 'rd.id', 's.response_document_id')
      .leftJoin('users as sb', 'sb.id', 's.submitted_by')
      .leftJoin('users as rb', 'rb.id', 's.recorded_by')
      .selectAll('s')
      .select([
        'pr.sku as product_sku',
        'pr.name as product_name',
        'd.file_name as document_name',
        'rd.file_name as response_document_name',
        'sb.display_name as submitted_by_name',
        'rb.display_name as recorded_by_name',
      ])
      .where('s.project_id', '=', projectId)
      .where('s.company_id', '=', companyId)
      .orderBy('s.number')
      .orderBy('s.revision', 'desc')
      .execute();
    const seen = new Set<string>();
    const items = rows.map((r) => {
      const latest = !seen.has(r.number);
      seen.add(r.number);
      return {
        ...r,
        latest,
        overdue: r.status === 'submitted' && !!r.due_on && r.due_on < today,
      };
    });
    // What a shop drawing can be for: the products on the project's order.
    const products = await this.db
      .selectFrom('projects as p')
      .innerJoin('sales_order_lines as l', 'l.sales_order_id', 'p.sales_order_id')
      .innerJoin('products as pr', 'pr.id', 'l.product_id')
      .select(['pr.id', 'pr.sku', 'pr.name'])
      .distinct()
      .where('p.id', '=', projectId)
      .orderBy('pr.sku')
      .execute();
    return {
      drawings_required: p.drawings_required,
      drawings_note: p.drawings_note,
      drawings_set_at: p.drawings_set_at,
      drawings_set_by_name: p.drawings_set_by_name,
      gate: await drawingGate(this.db, projectId),
      products,
      items,
    };
  }

  async create(
    ctx: RequestContext,
    projectId: string,
    input: SubmittalInput & { kind: SubmittalKind; title: string },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      await this.liveProject(trx, companyId, projectId);
      if (input.productId) await this.checkProduct(trx, companyId, input.productId);
      if (input.documentId) await this.checkDocument(trx, companyId, projectId, input.documentId);
      const deal = await dealNoFor(trx, { projectId });
      const number = await this.sequences.next(trx, companyId, 'submittal', new Date(), deal);
      await trx
        .insertInto('project_submittals')
        .values({
          company_id: companyId,
          project_id: projectId,
          number,
          revision: 0,
          kind: input.kind,
          title: input.title,
          product_id: input.productId ?? null,
          document_id: input.documentId ?? null,
          notes: input.notes ?? null,
          created_by: ctx.user!.id,
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.submittal_created',
        entityType: 'project',
        entityId: projectId,
        after: { number, revision: 0, kind: input.kind, title: input.title },
      });
    });
    return this.register(ctx, projectId);
  }

  /** Change a draft before it is sent. */
  async update(ctx: RequestContext, id: string, input: SubmittalInput) {
    const companyId = ctx.companyId!;
    const projectId = await this.db.transaction().execute(async (trx) => {
      const s = await this.lock(trx, companyId, id);
      if (s.status !== 'draft')
        throw new ConflictException(
          `${s.number} rev ${s.revision} is ${SUBMITTAL_STATUS_LABELS[s.status]}: only a draft changes`,
        );
      await this.liveProject(trx, companyId, s.project_id);
      if (input.productId) await this.checkProduct(trx, companyId, input.productId);
      if (input.documentId)
        await this.checkDocument(trx, companyId, s.project_id, input.documentId);
      const changes = {
        ...(input.kind !== undefined && { kind: input.kind }),
        ...(input.title !== undefined && { title: input.title }),
        ...(input.productId !== undefined && { product_id: input.productId }),
        ...(input.notes !== undefined && { notes: input.notes }),
        ...(input.documentId !== undefined && { document_id: input.documentId }),
      };
      if (!Object.keys(changes).length) return s.project_id;
      await trx
        .updateTable('project_submittals')
        .set({ ...changes, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.submittal_updated',
        entityType: 'project',
        entityId: s.project_id,
        before: { number: s.number, revision: s.revision, title: s.title, kind: s.kind },
        after: { number: s.number, revision: s.revision, ...changes },
      });
      return s.project_id;
    });
    return this.register(ctx, projectId);
  }

  /** Send it: the file sent is on record, with the date and when the reply is due. */
  async submit(
    ctx: RequestContext,
    id: string,
    input: { submittedOn?: string | null; dueOn?: string | null; documentId?: string | null },
  ) {
    const companyId = ctx.companyId!;
    const projectId = await this.db.transaction().execute(async (trx) => {
      const s = await this.lock(trx, companyId, id);
      if (s.status !== 'draft')
        throw new ConflictException(
          `${s.number} rev ${s.revision} is ${SUBMITTAL_STATUS_LABELS[s.status]}`,
        );
      await this.liveProject(trx, companyId, s.project_id);
      const documentId = input.documentId ?? s.document_id;
      if (!documentId)
        throw new UnprocessableEntityException(
          'Attach the file you send to the customer first (file it on the project)',
        );
      await this.checkDocument(trx, companyId, s.project_id, documentId);
      const today = await this.posting.today(trx, companyId);
      const submittedOn = input.submittedOn ?? today;
      if (submittedOn > today)
        throw new UnprocessableEntityException('The date sent cannot be in the future');
      const dueOn = input.dueOn ?? addDays(submittedOn, DEFAULT_REVIEW_DAYS);
      if (dueOn < submittedOn)
        throw new UnprocessableEntityException('The reply is due on or after the date sent');
      await trx
        .updateTable('project_submittals')
        .set({
          status: 'submitted',
          document_id: documentId,
          submitted_on: submittedOn,
          due_on: dueOn,
          submitted_by: ctx.user!.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.submittal_submitted',
        entityType: 'project',
        entityId: s.project_id,
        after: { number: s.number, revision: s.revision, submitted_on: submittedOn, due_on: dueOn },
      });
      return s.project_id;
    });
    return this.register(ctx, projectId);
  }

  /**
   * Record the customer's answer. An approval (A or B) needs their reply on
   * file (stamped drawing, letter or email), which is not the file sent;
   * comments are required for B, C and D.
   */
  async respond(
    ctx: RequestContext,
    id: string,
    input: {
      status: SubmittalAnswer;
      respondedOn?: string | null;
      responseBy?: string | null;
      note?: string | null;
      documentId?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const projectId = await this.db.transaction().execute(async (trx) => {
      const s = await this.lock(trx, companyId, id);
      if (s.status !== 'submitted')
        throw new ConflictException(
          `${s.number} rev ${s.revision} is ${SUBMITTAL_STATUS_LABELS[s.status]}: an answer is recorded once it is with the customer`,
        );
      await this.liveProject(trx, companyId, s.project_id);
      const approving = APPROVED_SUBMITTAL.includes(input.status);
      if (approving && !input.documentId)
        throw new UnprocessableEntityException(
          "Attach the customer's reply (stamped drawing, letter or email), filed on the project",
        );
      if (input.status !== 'approved' && !input.note?.trim())
        throw new UnprocessableEntityException("Record the customer's comments");
      if (input.documentId) {
        await this.checkDocument(trx, companyId, s.project_id, input.documentId);
        if (input.documentId === s.document_id)
          throw new UnprocessableEntityException(
            "The reply must be the customer's own answer, not the file that was sent",
          );
      }
      const today = await this.posting.today(trx, companyId);
      const respondedOn = input.respondedOn ?? today;
      if (respondedOn > today)
        throw new UnprocessableEntityException('The reply date cannot be in the future');
      if (s.submitted_on && respondedOn < s.submitted_on)
        throw new UnprocessableEntityException(
          `The reply cannot be before the date sent (${s.submitted_on})`,
        );
      await trx
        .updateTable('project_submittals')
        .set({
          status: input.status,
          responded_on: respondedOn,
          response_by: input.responseBy ?? null,
          response_note: input.note?.trim() || null,
          response_document_id: input.documentId ?? null,
          recorded_by: ctx.user!.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.submittal_answered',
        entityType: 'project',
        entityId: s.project_id,
        after: {
          number: s.number,
          revision: s.revision,
          status: input.status,
          responded_on: respondedOn,
          response_by: input.responseBy ?? null,
        },
      });
      await emitEvent(trx, {
        companyId,
        type: 'project.submittal_answered',
        aggregateType: 'project',
        aggregateId: s.project_id,
        payload: {
          submittal_id: s.id,
          number: s.number,
          revision: s.revision,
          kind: s.kind,
          status: input.status,
        },
      });
      return s.project_id;
    });
    return this.register(ctx, projectId);
  }

  /** Start the next revision after the customer's comments (B, C or D). */
  async revise(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const projectId = await this.db.transaction().execute(async (trx) => {
      const s = await this.lock(trx, companyId, id);
      await this.liveProject(trx, companyId, s.project_id);
      const newer = await trx
        .selectFrom('project_submittals')
        .select('revision')
        .where('company_id', '=', companyId)
        .where('number', '=', s.number)
        .where('revision', '>', s.revision)
        .executeTakeFirst();
      if (newer) throw new ConflictException(`${s.number} already has revision ${newer.revision}`);
      if (!['approved_as_noted', 'revise_resubmit', 'rejected'].includes(s.status))
        throw new ConflictException(
          `A new revision follows the customer's comments (B, C or D); ${s.number} rev ${s.revision} is ${SUBMITTAL_STATUS_LABELS[s.status]}`,
        );
      await trx
        .insertInto('project_submittals')
        .values({
          company_id: companyId,
          project_id: s.project_id,
          number: s.number,
          revision: s.revision + 1,
          kind: s.kind,
          title: s.title,
          product_id: s.product_id,
          created_by: ctx.user!.id,
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.submittal_revised',
        entityType: 'project',
        entityId: s.project_id,
        after: { number: s.number, revision: s.revision + 1, after_answer: s.status },
      });
      return s.project_id;
    });
    return this.register(ctx, projectId);
  }

  /** No longer needed (a draft made by mistake, a resubmission not required): kept, ignored. */
  async withdraw(ctx: RequestContext, id: string, reason: string) {
    const companyId = ctx.companyId!;
    const projectId = await this.db.transaction().execute(async (trx) => {
      const s = await this.lock(trx, companyId, id);
      if (!['draft', 'submitted'].includes(s.status))
        throw new ConflictException(
          `${s.number} rev ${s.revision} is ${SUBMITTAL_STATUS_LABELS[s.status]}: only a draft or one with the customer is withdrawn`,
        );
      await trx
        .updateTable('project_submittals')
        .set({
          status: 'withdrawn',
          response_note: reason,
          recorded_by: ctx.user!.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.submittal_withdrawn',
        entityType: 'project',
        entityId: s.project_id,
        before: { number: s.number, revision: s.revision, status: s.status },
        after: { status: 'withdrawn', reason },
      });
      return s.project_id;
    });
    return this.register(ctx, projectId);
  }

  /**
   * MFG-4: the project manager records that a project needs no drawing
   * approval (standard product, supply only), with the reason, or switches
   * the requirement back on.
   */
  async setDrawingsRequired(
    ctx: RequestContext,
    projectId: string,
    input: { required: boolean; note?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await trx
        .selectFrom('projects')
        .select(['id', 'status', 'drawings_required', 'drawings_note'])
        .where('id', '=', projectId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!p) throw new NotFoundException('Project not found');
      if (['closed', 'cancelled'].includes(p.status))
        throw new ConflictException(`The project is ${p.status}`);
      const note = input.note?.trim() || null;
      if (!input.required && (note?.length ?? 0) < 10)
        throw new UnprocessableEntityException(
          'Say why the project needs no drawing approval (at least 10 characters)',
        );
      await trx
        .updateTable('projects')
        .set({
          drawings_required: input.required,
          drawings_note: note,
          drawings_set_by: ctx.user!.id,
          drawings_set_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', projectId)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.drawing_approval_rule',
        entityType: 'project',
        entityId: projectId,
        before: { drawings_required: p.drawings_required, note: p.drawings_note },
        after: { drawings_required: input.required, note },
      });
    });
    return this.register(ctx, projectId);
  }

  private async lock(trx: Kysely<DB>, companyId: string, id: string) {
    const s = await trx
      .selectFrom('project_submittals')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!s) throw new NotFoundException('Submittal not found');
    return s;
  }

  private async liveProject(trx: Kysely<DB>, companyId: string, projectId: string) {
    const p = await trx
      .selectFrom('projects')
      .select(['id', 'status'])
      .where('id', '=', projectId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) throw new NotFoundException('Project not found');
    if (['closed', 'cancelled'].includes(p.status))
      throw new ConflictException(`The project is ${p.status}`);
    return p;
  }

  private async checkProduct(trx: Kysely<DB>, companyId: string, productId: string) {
    const pr = await trx
      .selectFrom('products')
      .select('id')
      .where('id', '=', productId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!pr) throw new UnprocessableEntityException('Unknown product');
  }

  private async checkDocument(
    trx: Kysely<DB>,
    companyId: string,
    projectId: string,
    documentId: string,
  ) {
    const doc = await trx
      .selectFrom('documents')
      .select('id')
      .where('id', '=', documentId)
      .where('company_id', '=', companyId)
      .where('entity_type', '=', 'project')
      .where('entity_id', '=', projectId)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (!doc) throw new UnprocessableEntityException('File the document on this project first');
  }
}

/**
 * Replies past their due date that nobody was told about yet (daily job
 * projects.submittals_overdue): marked, so each is reported once.
 */
export async function overdueSubmittals(trx: Kysely<DB>, companyId: string, today: string) {
  const rows = await trx
    .selectFrom('project_submittals as s')
    .innerJoin('projects as p', 'p.id', 's.project_id')
    .select([
      's.id',
      's.number',
      's.revision',
      's.title',
      's.due_on',
      's.submitted_by',
      'p.id as project_id',
      'p.code as project_code',
      'p.project_manager_id',
    ])
    .where('s.company_id', '=', companyId)
    .where('s.status', '=', 'submitted')
    .where('s.due_on', '<', today)
    .where('s.overdue_notified_at', 'is', null)
    .where('p.status', 'not in', ['closed', 'cancelled'])
    .orderBy('s.due_on')
    .execute();
  if (rows.length)
    await trx
      .updateTable('project_submittals')
      .set({ overdue_notified_at: sql`now()` })
      .where(
        'id',
        'in',
        rows.map((r) => r.id),
      )
      .execute();
  return rows.map((r) => ({
    ...r,
    userIds: [r.project_manager_id ?? r.submitted_by].filter((u): u is string => !!u),
  }));
}
