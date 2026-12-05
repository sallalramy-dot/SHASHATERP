import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { usersWithPermission } from '../../common/permission-users';
import { DATABASE, Database } from '../../database/database';
import type {
  DB,
  NcrDisposition,
  NcrSource,
  QmsDocType,
  SupplierCriterion,
} from '../../database/schema';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { PostingService } from '../finance/posting.service';
import { addDays } from '../hr/uae-labour';
import { NotificationsService } from '../notifications/notifications.service';
import { SequencesService } from '../organization/sequences.service';
import { addMonths, ensureQuality, nextRevision } from './quality-settings';

const isUuid = (v: string) => /^[0-9a-f-]{36}$/i.test(v);

export interface NcrInput {
  title: string;
  description?: string | null;
  source: NcrSource;
  severity?: 'minor' | 'major' | 'critical';
  detectedOn?: string | null;
  tenderId?: string | null;
  projectId?: string | null;
  productId?: string | null;
  serialNo?: string | null;
  supplierId?: string | null;
  purchaseOrderId?: string | null;
  goodsReceiptId?: string | null;
  customerId?: string | null;
  quantity?: string | null;
  containment?: string | null;
}

export interface NcrUpdate {
  title?: string;
  description?: string | null;
  severity?: 'minor' | 'major' | 'critical';
  containment?: string | null;
  rootCause?: string | null;
  disposition?: NcrDisposition | null;
  dispositionNotes?: string | null;
  costAed?: string;
  capaRequired?: boolean;
  serialNo?: string | null;
  quantity?: string | null;
}

export interface CapaInput {
  kind?: 'corrective' | 'preventive';
  title: string;
  problem: string;
  ncrId?: string | null;
  auditFindingId?: string | null;
  ownerId: string;
  dueDate?: string | null;
  actions?: { description: string; ownerId?: string | null; dueDate?: string | null }[];
}

export interface DocumentInput {
  code?: string | null;
  title: string;
  docType: QmsDocType;
  processArea?: string | null;
  isoClauses?: string[];
  ownerId?: string | null;
  reviewMonths?: number | null;
  changeSummary?: string | null;
}

export interface SettingsPatch {
  docReviewMonths?: number;
  docReviewWarnDays?: number;
  docTypePrefixes?: Record<string, string>;
  capaRequiredSeverities?: string[];
  capaDueDays?: number;
  capaEffectivenessDays?: number;
  autoNcrOnRejection?: boolean;
  supplierCriteria?: SupplierCriterion[];
  supplierApprovedMin?: string;
  supplierConditionalMin?: string;
  supplierReviewMonths?: number;
  poDisapprovedSupplier?: 'block' | 'warn';
  certWarnDays?: number[];
  surveillanceWarnDays?: number;
  auditWarnDays?: number;
}

const SETTING_COLUMNS: Record<keyof SettingsPatch, string> = {
  docReviewMonths: 'doc_review_months',
  docReviewWarnDays: 'doc_review_warn_days',
  docTypePrefixes: 'doc_type_prefixes',
  capaRequiredSeverities: 'capa_required_severities',
  capaDueDays: 'capa_due_days',
  capaEffectivenessDays: 'capa_effectiveness_days',
  autoNcrOnRejection: 'auto_ncr_on_rejection',
  supplierCriteria: 'supplier_criteria',
  supplierApprovedMin: 'supplier_approved_min',
  supplierConditionalMin: 'supplier_conditional_min',
  supplierReviewMonths: 'supplier_review_months',
  poDisapprovedSupplier: 'po_disapproved_supplier',
  certWarnDays: 'cert_warn_days',
  surveillanceWarnDays: 'surveillance_warn_days',
  auditWarnDays: 'audit_warn_days',
};

const OPEN_NCR = ['open', 'investigating', 'dispositioned'] as const;
const OPEN_CAPA = ['open', 'in_progress', 'verification'] as const;

/**
 * Quality management, ISO 9001 first.
 *
 * - Controlled documents (7.5): a register of procedures, work instructions
 *   and forms. Each revision is a file that goes through the approval engine
 *   ('controlled_document'); on approval it becomes the one revision in
 *   force and the previous one is superseded. Documents come up for review
 *   every N months.
 * - NCR (8.7): anyone reports a nonconformance, linked to the deal,
 *   project, product / serial, supplier, PO or goods receipt. Quality
 *   decides the disposition and closes it. Major and critical NCRs need a
 *   CAPA before they can close (configurable). A rejected incoming
 *   inspection opens an NCR by itself.
 * - CAPA (10.2): root cause, actions with owners and dates, then an
 *   effectiveness check by Quality. The person who owns the CAPA does not
 *   verify it.
 */
@Injectable()
export class QualityService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly notifications: NotificationsService,
    private readonly posting: PostingService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('controlled_document', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const r = await trx
        .selectFrom('qms_document_revisions')
        .selectAll()
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!r || r.approval_round !== outcome.revision || r.status !== 'in_review') return;
      if (outcome.status === 'approved') await this.makeEffective(trx, ctx, r.id);
      else
        await trx
          .updateTable('qms_document_revisions')
          .set({ status: 'rejected', updated_at: new Date() })
          .where('id', '=', r.id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: `qms_revision.${outcome.status}`,
        entityType: 'qms_document',
        entityId: r.qms_document_id,
        after: { revision: r.revision, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Settings and people
  // -------------------------------------------------------------------------

  settings(ctx: RequestContext) {
    return ensureQuality(this.db, ctx.companyId!);
  }

  async updateSettings(ctx: RequestContext, patch: SettingsPatch) {
    const companyId = ctx.companyId!;
    if (patch.supplierCriteria) {
      const total = patch.supplierCriteria.reduce((s, c) => s + c.weight, 0);
      if (total !== 100)
        throw new UnprocessableEntityException(`Criteria weights add up to ${total}, not 100`);
    }
    return this.db.transaction().execute(async (trx) => {
      const before = await ensureQuality(trx, companyId);
      const set: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue;
        const col = SETTING_COLUMNS[k as keyof SettingsPatch];
        set[col] =
          col === 'doc_type_prefixes' || col === 'supplier_criteria' ? JSON.stringify(v) : v;
      }
      const approved = Number(set.supplier_approved_min ?? before.supplier_approved_min);
      const conditional = Number(set.supplier_conditional_min ?? before.supplier_conditional_min);
      if (conditional > approved)
        throw new UnprocessableEntityException(
          'The conditional score cannot be above the approved score',
        );
      const row = await trx
        .updateTable('quality_settings')
        .set({ ...(set as object), updated_by: ctx.user!.id, updated_at: new Date() })
        .where('company_id', '=', companyId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'quality_settings.updated',
        entityType: 'quality_settings',
        entityId: companyId,
        before,
        after: row,
      });
      return row;
    });
  }

  /** Active people in the company, for owner / auditor pickers. */
  people(ctx: RequestContext) {
    return this.db
      .selectFrom('users as u')
      .select(['u.id', 'u.display_name', 'u.email'])
      .where('u.status', '=', 'active')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('user_roles as ur')
            .select(sql.lit(1).as('one'))
            .whereRef('ur.user_id', '=', 'u.id')
            .where((w) =>
              w.or([w('ur.company_id', '=', ctx.companyId!), w('ur.company_id', 'is', null)]),
            ),
        ),
      )
      .orderBy('u.display_name')
      .execute();
  }

  // -------------------------------------------------------------------------
  // Overview
  // -------------------------------------------------------------------------

  async overview(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const s = await ensureQuality(this.db, companyId);
    const today = await this.posting.today(this.db, companyId);
    const in90 = addDays(today, 90);
    const yearStart = `${today.slice(0, 4)}-01-01`;
    const one = <T>(q: Promise<T[]>) => q.then((r) => r[0]);
    const [docs, ncr, capa, certs, suppliers, audits, calibration, copq] = await Promise.all([
      one(
        this.db
          .selectFrom('qms_documents')
          .select([
            sql<number>`count(*) FILTER (WHERE status = 'effective')::int`.as('effective'),
            sql<number>`count(*) FILTER (WHERE status = 'draft')::int`.as('draft'),
            sql<number>`count(*) FILTER (WHERE status = 'effective' AND next_review <= ${addDays(today, s.doc_review_warn_days)})::int`.as(
              'review_due',
            ),
            sql<number>`(SELECT count(*) FROM qms_document_revisions r WHERE r.company_id = ${companyId} AND r.status = 'in_review')::int`.as(
              'in_review',
            ),
          ])
          .where('company_id', '=', companyId)
          .execute(),
      ),
      one(
        this.db
          .selectFrom('ncrs')
          .select([
            sql<number>`count(*) FILTER (WHERE status IN ('open','investigating','dispositioned'))::int`.as(
              'open',
            ),
            sql<number>`count(*) FILTER (WHERE status IN ('open','investigating','dispositioned') AND severity <> 'minor')::int`.as(
              'open_major',
            ),
            sql<number>`count(*) FILTER (WHERE detected_on >= ${yearStart})::int`.as('this_year'),
          ])
          .where('company_id', '=', companyId)
          .execute(),
      ),
      one(
        this.db
          .selectFrom('capas')
          .select([
            sql<number>`count(*) FILTER (WHERE status IN ('open','in_progress','verification'))::int`.as(
              'open',
            ),
            sql<number>`count(*) FILTER (WHERE status IN ('open','in_progress') AND due_date < ${today})::int`.as(
              'overdue',
            ),
            sql<number>`count(*) FILTER (WHERE status = 'verification')::int`.as('to_verify'),
          ])
          .where('company_id', '=', companyId)
          .execute(),
      ),
      one(
        this.db
          .selectFrom('certificates')
          .select([
            sql<number>`count(*) FILTER (WHERE status = 'active')::int`.as('active'),
            sql<number>`count(*) FILTER (WHERE status = 'active' AND expires_on < ${today})::int`.as(
              'expired',
            ),
            sql<number>`count(*) FILTER (WHERE status = 'active' AND expires_on >= ${today} AND expires_on <= ${in90})::int`.as(
              'expiring_90',
            ),
            sql<number>`count(*) FILTER (WHERE status = 'active' AND next_surveillance <= ${addDays(today, s.surveillance_warn_days)})::int`.as(
              'surveillance_due',
            ),
          ])
          .where('company_id', '=', companyId)
          .execute(),
      ),
      one(
        this.db
          .selectFrom('suppliers')
          .select([
            sql<number>`count(*) FILTER (WHERE quality_status = 'approved')::int`.as('approved'),
            sql<number>`count(*) FILTER (WHERE quality_status = 'conditional')::int`.as(
              'conditional',
            ),
            sql<number>`count(*) FILTER (WHERE quality_status = 'disapproved')::int`.as(
              'disapproved',
            ),
            sql<number>`count(*) FILTER (WHERE quality_status = 'not_evaluated' AND EXISTS (SELECT 1 FROM purchase_orders po WHERE po.supplier_id = suppliers.id AND po.order_date >= ${addMonths(today, -12)}))::int`.as(
              'active_not_evaluated',
            ),
            sql<number>`count(*) FILTER (WHERE quality_next_review <= ${today})::int`.as(
              'review_due',
            ),
          ])
          .where('company_id', '=', companyId)
          .where('status', '!=', 'blocked')
          .execute(),
      ),
      one(
        this.db
          .selectFrom('quality_audits')
          .select([
            sql<number>`count(*) FILTER (WHERE status = 'planned' AND planned_date <= ${addDays(today, 30)})::int`.as(
              'next_30_days',
            ),
            sql<number>`count(*) FILTER (WHERE status = 'planned' AND planned_date < ${today})::int`.as(
              'late',
            ),
            sql<number>`(SELECT count(*) FROM audit_findings f JOIN quality_audits a ON a.id = f.audit_id WHERE a.company_id = ${companyId} AND f.status = 'open')::int`.as(
              'open_findings',
            ),
          ])
          .where('company_id', '=', companyId)
          .execute(),
      ),
      one(
        this.db
          .selectFrom('equipment')
          .select([
            sql<number>`count(*) FILTER (WHERE requires_calibration AND status <> 'retired')::int`.as(
              'instruments',
            ),
            sql<number>`count(*) FILTER (WHERE status = 'out_of_calibration')::int`.as('out'),
            sql<number>`count(*) FILTER (WHERE requires_calibration AND status = 'active' AND calibration_due <= ${addDays(today, 30)})::int`.as(
              'due_30_days',
            ),
          ])
          .where('company_id', '=', companyId)
          .execute(),
      ),
      one(
        this.db
          .selectFrom('ncrs')
          .select(sql<string>`coalesce(sum(cost_aed), 0)::text`.as('cost'))
          .where('company_id', '=', companyId)
          .where('status', '!=', 'cancelled')
          .where('detected_on', '>=', yearStart)
          .execute(),
      ),
    ]);
    const [expiring, nextAudits, overdueCapas] = await Promise.all([
      this.db
        .selectFrom('certificates as c')
        .leftJoin('products as p', 'p.id', 'c.product_id')
        .select([
          'c.id',
          'c.code',
          'c.standard',
          'c.title',
          'c.expires_on',
          'c.next_surveillance',
          'p.sku',
        ])
        .where('c.company_id', '=', companyId)
        .where('c.status', '=', 'active')
        .where((eb) =>
          eb.or([
            eb('c.expires_on', '<=', in90),
            eb('c.next_surveillance', '<=', addDays(today, s.surveillance_warn_days)),
          ]),
        )
        .orderBy(sql`least(c.expires_on, c.next_surveillance)`)
        .limit(10)
        .execute(),
      this.db
        .selectFrom('quality_audits')
        .select(['id', 'number', 'kind', 'title', 'planned_date', 'status'])
        .where('company_id', '=', companyId)
        .where('status', 'in', ['planned', 'in_progress'])
        .orderBy('planned_date')
        .limit(5)
        .execute(),
      this.db
        .selectFrom('capas as c')
        .innerJoin('users as u', 'u.id', 'c.owner_id')
        .select(['c.id', 'c.number', 'c.title', 'c.due_date', 'u.display_name as owner_name'])
        .where('c.company_id', '=', companyId)
        .where('c.status', 'in', ['open', 'in_progress'])
        .where('c.due_date', '<', today)
        .orderBy('c.due_date')
        .limit(10)
        .execute(),
    ]);
    return {
      today,
      documents: docs,
      ncrs: { ...ncr, cost_this_year: copq.cost },
      capas: capa,
      certificates: certs,
      suppliers,
      audits,
      calibration,
      expiring_certificates: expiring,
      next_audits: nextAudits,
      overdue_capas: overdueCapas,
    };
  }

  // -------------------------------------------------------------------------
  // Controlled documents
  // -------------------------------------------------------------------------

  documents(ctx: RequestContext, f: { status?: string; type?: string; search?: string }) {
    let q = this.db
      .selectFrom('qms_documents as d')
      .leftJoin('users as u', 'u.id', 'd.owner_id')
      .selectAll('d')
      .select([
        'u.display_name as owner_name',
        (eb) =>
          eb
            .selectFrom('qms_document_revisions as r')
            .select('r.status')
            .whereRef('r.qms_document_id', '=', 'd.id')
            .where('r.status', 'in', ['draft', 'in_review', 'rejected'])
            .limit(1)
            .as('work_status'),
      ])
      .where('d.company_id', '=', ctx.companyId!)
      .orderBy('d.code');
    if (f.status) q = q.where('d.status', '=', f.status as never);
    if (f.type) q = q.where('d.doc_type', '=', f.type as never);
    if (f.search)
      q = q.where((eb) =>
        eb.or([eb('d.code', 'ilike', `%${f.search}%`), eb('d.title', 'ilike', `%${f.search}%`)]),
      );
    return q.execute();
  }

  async document(ctx: RequestContext, id: string) {
    const d = await this.db
      .selectFrom('qms_documents as d')
      .leftJoin('users as u', 'u.id', 'd.owner_id')
      .selectAll('d')
      .select('u.display_name as owner_name')
      .where('d.id', '=', id)
      .where('d.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!d) throw new NotFoundException('Document not found');
    const revisions = await this.db
      .selectFrom('qms_document_revisions as r')
      .leftJoin('users as u', 'u.id', 'r.prepared_by')
      .selectAll('r')
      .select([
        'u.display_name as prepared_by_name',
        (eb) =>
          eb
            .selectFrom('documents as f')
            .select('f.id')
            .where('f.entity_type', '=', 'qms_revision')
            .whereRef('f.entity_id', '=', sql<string>`r.id::text`)
            .where('f.archived_at', 'is', null)
            .orderBy('f.created_at', 'desc')
            .limit(1)
            .as('file_id'),
        (eb) =>
          eb
            .selectFrom('documents as f')
            .select('f.file_name')
            .where('f.entity_type', '=', 'qms_revision')
            .whereRef('f.entity_id', '=', sql<string>`r.id::text`)
            .where('f.archived_at', 'is', null)
            .orderBy('f.created_at', 'desc')
            .limit(1)
            .as('file_name'),
      ])
      .where('r.qms_document_id', '=', id)
      .orderBy('r.created_at', 'desc')
      .execute();
    const open = revisions.find((r) => ['draft', 'in_review', 'rejected'].includes(r.status));
    return {
      ...d,
      revisions,
      approval: open?.approval_request_id
        ? await this.approvals.summary(ctx.companyId!, open.approval_request_id)
        : null,
    };
  }

  async createDocument(ctx: RequestContext, input: DocumentInput) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const s = await ensureQuality(trx, companyId);
      if (input.ownerId) await this.checkUser(trx, input.ownerId);
      const code =
        input.code?.trim() ||
        (await this.nextDocCode(trx, companyId, input.docType, s.doc_type_prefixes));
      const clash = await trx
        .selectFrom('qms_documents')
        .select('id')
        .where('company_id', '=', companyId)
        .where('code', '=', code)
        .executeTakeFirst();
      if (clash) throw new ConflictException(`${code} already exists`);
      const doc = await trx
        .insertInto('qms_documents')
        .values({
          company_id: companyId,
          code,
          title: input.title,
          doc_type: input.docType,
          process_area: input.processArea ?? null,
          iso_clauses: input.isoClauses ?? [],
          owner_id: input.ownerId ?? ctx.user!.id,
          review_months: input.reviewMonths ?? null,
          created_by: ctx.user!.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('qms_document_revisions')
        .values({
          company_id: companyId,
          qms_document_id: doc.id,
          revision: 'A',
          change_summary: input.changeSummary?.trim() || 'First issue',
          prepared_by: ctx.user!.id,
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'qms_document.created',
        entityType: 'qms_document',
        entityId: doc.id,
        after: doc,
      });
      return doc.id;
    });
    return this.document(ctx, id);
  }

  async updateDocument(ctx: RequestContext, id: string, input: Partial<DocumentInput>) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lockDocument(trx, companyId, id);
      if (before.status === 'obsolete') throw new ConflictException('The document is obsolete');
      if (input.ownerId) await this.checkUser(trx, input.ownerId);
      const set: Record<string, unknown> = {};
      if (input.title !== undefined) set.title = input.title;
      if (input.processArea !== undefined) set.process_area = input.processArea;
      if (input.isoClauses !== undefined) set.iso_clauses = input.isoClauses;
      if (input.ownerId !== undefined) set.owner_id = input.ownerId;
      if (input.reviewMonths !== undefined) {
        set.review_months = input.reviewMonths;
        if (before.effective_from) {
          const s = await ensureQuality(trx, companyId);
          set.next_review = addMonths(
            String(before.effective_from),
            input.reviewMonths ?? s.doc_review_months,
          );
        }
      }
      const after = await trx
        .updateTable('qms_documents')
        .set({ ...(set as object), updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'qms_document.updated',
        entityType: 'qms_document',
        entityId: id,
        before,
        after,
      });
    });
    return this.document(ctx, id);
  }

  /** Start the next revision of a document in force (one in work at a time). */
  async revise(ctx: RequestContext, id: string, changeSummary: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const d = await this.lockDocument(trx, companyId, id);
      if (d.status !== 'effective')
        throw new ConflictException('Only a document in force can be revised');
      const open = await trx
        .selectFrom('qms_document_revisions')
        .select('revision')
        .where('qms_document_id', '=', id)
        .where('status', 'in', ['draft', 'in_review', 'rejected'])
        .executeTakeFirst();
      if (open) throw new ConflictException(`Revision ${open.revision} is already in work`);
      const revision = nextRevision(d.current_revision);
      await trx
        .insertInto('qms_document_revisions')
        .values({
          company_id: companyId,
          qms_document_id: id,
          revision,
          change_summary: changeSummary,
          prepared_by: ctx.user!.id,
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'qms_document.revision_started',
        entityType: 'qms_document',
        entityId: id,
        after: { revision, changeSummary },
      });
    });
    return this.document(ctx, id);
  }

  /** Confirm a periodic review with no change: the review date moves on. */
  async confirmReview(ctx: RequestContext, id: string, note: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const d = await this.lockDocument(trx, companyId, id);
      if (d.status !== 'effective')
        throw new ConflictException('Only a document in force is reviewed');
      const s = await ensureQuality(trx, companyId);
      const today = await this.posting.today(trx, companyId);
      const next = addMonths(today, d.review_months ?? s.doc_review_months);
      await trx
        .updateTable('qms_documents')
        .set({ next_review: next, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'qms_document.reviewed',
        entityType: 'qms_document',
        entityId: id,
        before: { next_review: d.next_review },
        after: { next_review: next, note },
      });
    });
    return this.document(ctx, id);
  }

  async updateRevision(ctx: RequestContext, revisionId: string, changeSummary: string) {
    const companyId = ctx.companyId!;
    const docId = await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRevision(trx, companyId, revisionId);
      if (!['draft', 'rejected'].includes(r.status))
        throw new ConflictException(`Revision ${r.revision} is ${r.status.replace('_', ' ')}`);
      await trx
        .updateTable('qms_document_revisions')
        .set({ change_summary: changeSummary, updated_at: new Date() })
        .where('id', '=', revisionId)
        .execute();
      return r.qms_document_id;
    });
    return this.document(ctx, docId);
  }

  /** Send a revision for approval. Its file must be attached. */
  async submitRevision(ctx: RequestContext, revisionId: string) {
    const companyId = ctx.companyId!;
    const docId = await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRevision(trx, companyId, revisionId);
      if (!['draft', 'rejected'].includes(r.status))
        throw new ConflictException(`Revision ${r.revision} is ${r.status.replace('_', ' ')}`);
      const d = await this.lockDocument(trx, companyId, r.qms_document_id);
      const file = await this.revisionFile(trx, companyId, r.id);
      if (!file)
        throw new UnprocessableEntityException(
          'Attach the document file (Word or PDF) to this revision first',
        );
      const round = r.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'controlled_document',
          documentId: r.id,
          documentNumber: `${d.code} rev ${r.revision}`,
          revision: round,
          title: `${d.code} ${d.title}, revision ${r.revision}: ${r.change_summary}`,
          materialFields: { code: d.code, revision: r.revision, file: file.sha256 },
          conflictedUserIds: r.prepared_by ? [r.prepared_by] : [],
        },
        trx,
      );
      await trx
        .updateTable('qms_document_revisions')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: 'in_review',
          updated_at: new Date(),
        })
        .where('id', '=', r.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'qms_revision.submitted',
        entityType: 'qms_document',
        entityId: d.id,
        after: { revision: r.revision, round },
      });
      if (request.status === 'approved') await this.makeEffective(trx, ctx, r.id);
      return d.id;
    });
    return this.document(ctx, docId);
  }

  /** Withdraw a revision in work (the document in force stays as it is). */
  async withdrawRevision(ctx: RequestContext, revisionId: string) {
    const companyId = ctx.companyId!;
    const docId = await this.db.transaction().execute(async (trx) => {
      const r = await this.lockRevision(trx, companyId, revisionId);
      if (!['draft', 'rejected'].includes(r.status))
        throw new ConflictException('Only a draft or rejected revision can be withdrawn');
      const d = await this.lockDocument(trx, companyId, r.qms_document_id);
      if (d.status === 'draft')
        throw new ConflictException('This is the first issue; make the document obsolete instead');
      await trx
        .updateTable('qms_document_revisions')
        .set({ status: 'withdrawn', updated_at: new Date() })
        .where('id', '=', r.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'qms_revision.withdrawn',
        entityType: 'qms_document',
        entityId: d.id,
        after: { revision: r.revision },
      });
      return d.id;
    });
    return this.document(ctx, docId);
  }

  async makeObsolete(ctx: RequestContext, id: string, reason: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const d = await this.lockDocument(trx, companyId, id);
      if (d.status === 'obsolete') return;
      const pending = await trx
        .selectFrom('qms_document_revisions')
        .select('id')
        .where('qms_document_id', '=', id)
        .where('status', '=', 'in_review')
        .executeTakeFirst();
      if (pending) throw new ConflictException('A revision is waiting for approval');
      await trx
        .updateTable('qms_document_revisions')
        .set({ status: 'withdrawn', updated_at: new Date() })
        .where('qms_document_id', '=', id)
        .where('status', 'in', ['draft', 'rejected'])
        .execute();
      await trx
        .updateTable('qms_documents')
        .set({
          status: 'obsolete',
          obsolete_reason: reason,
          next_review: null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'qms_document.obsolete',
        entityType: 'qms_document',
        entityId: id,
        before: { status: d.status },
        after: { status: 'obsolete', reason },
      });
    });
    return this.document(ctx, id);
  }

  private async makeEffective(trx: Kysely<DB>, ctx: RequestContext, revisionId: string) {
    const r = await trx
      .selectFrom('qms_document_revisions')
      .selectAll()
      .where('id', '=', revisionId)
      .executeTakeFirstOrThrow();
    const d = await trx
      .selectFrom('qms_documents')
      .selectAll()
      .where('id', '=', r.qms_document_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const s = await ensureQuality(trx, d.company_id);
    const today = await this.posting.today(trx, d.company_id);
    await trx
      .updateTable('qms_document_revisions')
      .set({ status: 'superseded', updated_at: new Date() })
      .where('qms_document_id', '=', d.id)
      .where('status', '=', 'effective')
      .execute();
    await trx
      .updateTable('qms_document_revisions')
      .set({
        status: 'effective',
        approved_at: new Date(),
        effective_from: today,
        updated_at: new Date(),
      })
      .where('id', '=', r.id)
      .execute();
    await trx
      .updateTable('qms_documents')
      .set({
        status: 'effective',
        current_revision: r.revision,
        effective_from: today,
        next_review: addMonths(today, d.review_months ?? s.doc_review_months),
        updated_at: new Date(),
      })
      .where('id', '=', d.id)
      .execute();
    await emitEvent(trx, {
      companyId: d.company_id,
      type: 'quality.document_effective',
      aggregateType: 'qms_document',
      aggregateId: d.id,
      payload: { code: d.code, revision: r.revision, effective_from: today },
    });
    if (d.owner_id)
      await this.notifications.notify(trx, {
        userIds: [d.owner_id, ...(r.prepared_by ? [r.prepared_by] : [])],
        companyId: d.company_id,
        type: 'quality.document_effective',
        title: `${d.code} revision ${r.revision} is approved and in force`,
        link: `/quality-documents/${d.id}`,
      });
    void ctx;
  }

  private async revisionFile(trx: Kysely<DB>, companyId: string, revisionId: string) {
    return trx
      .selectFrom('documents')
      .select(['id', 'sha256'])
      .where('company_id', '=', companyId)
      .where('entity_type', '=', 'qms_revision')
      .where('entity_id', '=', revisionId)
      .where('archived_at', 'is', null)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
  }

  private async nextDocCode(
    trx: Kysely<DB>,
    companyId: string,
    type: QmsDocType,
    prefixes: Record<string, string>,
  ) {
    const prefix = prefixes[type] ?? type.slice(0, 3).toUpperCase();
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`qms-code:${companyId}:${prefix}`}))`.execute(
      trx,
    );
    const row = await trx
      .selectFrom('qms_documents')
      .select(
        sql<number>`coalesce(max((regexp_match(code, ${`^${prefix}-(\\d+)$`}))[1]::int), 0)`.as(
          'n',
        ),
      )
      .where('company_id', '=', companyId)
      .executeTakeFirstOrThrow();
    return `${prefix}-${String(Number(row.n) + 1).padStart(3, '0')}`;
  }

  private async lockDocument(trx: Kysely<DB>, companyId: string, id: string) {
    const d = await trx
      .selectFrom('qms_documents')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!d) throw new NotFoundException('Document not found');
    return d;
  }

  private async lockRevision(trx: Kysely<DB>, companyId: string, id: string) {
    const r = await trx
      .selectFrom('qms_document_revisions')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!r) throw new NotFoundException('Revision not found');
    return r;
  }

  // -------------------------------------------------------------------------
  // NCR
  // -------------------------------------------------------------------------

  ncrs(
    ctx: RequestContext,
    f: {
      status?: string;
      open?: boolean;
      supplierId?: string;
      tenderId?: string;
      productId?: string;
    },
  ) {
    let q = this.db
      .selectFrom('ncrs as n')
      .leftJoin('suppliers as s', 's.id', 'n.supplier_id')
      .leftJoin('products as p', 'p.id', 'n.product_id')
      .leftJoin('tenders as t', 't.id', 'n.tender_id')
      .leftJoin('users as u', 'u.id', 'n.detected_by')
      .select([
        'n.id',
        'n.number',
        'n.title',
        'n.source',
        'n.severity',
        'n.status',
        'n.detected_on',
        'n.disposition',
        'n.cost_aed',
        'n.capa_required',
        'n.serial_no',
        's.name as supplier_name',
        'p.sku',
        'p.name as product_name',
        't.deal_no',
        'u.display_name as detected_by_name',
        (eb) =>
          eb
            .selectFrom('capas as c')
            .select('c.number')
            .whereRef('c.ncr_id', '=', 'n.id')
            .where('c.status', '!=', 'cancelled')
            .limit(1)
            .as('capa_number'),
      ])
      .where('n.company_id', '=', ctx.companyId!)
      .orderBy('n.created_at', 'desc')
      .limit(1000);
    if (f.status) q = q.where('n.status', '=', f.status as never);
    if (f.open) q = q.where('n.status', 'in', [...OPEN_NCR]);
    if (f.supplierId) q = q.where('n.supplier_id', '=', f.supplierId);
    if (f.tenderId) q = q.where('n.tender_id', '=', f.tenderId);
    if (f.productId) q = q.where('n.product_id', '=', f.productId);
    return q.execute();
  }

  async ncr(ctx: RequestContext, id: string) {
    const n = await this.db
      .selectFrom('ncrs as n')
      .leftJoin('suppliers as s', 's.id', 'n.supplier_id')
      .leftJoin('products as p', 'p.id', 'n.product_id')
      .leftJoin('tenders as t', 't.id', 'n.tender_id')
      .leftJoin('projects as pr', 'pr.id', 'n.project_id')
      .leftJoin('purchase_orders as po', 'po.id', 'n.purchase_order_id')
      .leftJoin('goods_receipts as g', 'g.id', 'n.goods_receipt_id')
      .leftJoin('customers as cu', 'cu.id', 'n.customer_id')
      .leftJoin('users as u', 'u.id', 'n.detected_by')
      .leftJoin('users as cb', 'cb.id', 'n.closed_by')
      .selectAll('n')
      .select([
        's.name as supplier_name',
        's.code as supplier_code',
        'p.sku',
        'p.name as product_name',
        't.deal_no',
        't.title as deal_title',
        'pr.code as project_code',
        'po.number as po_number',
        'g.number as grn_number',
        'cu.name as customer_name',
        'u.display_name as detected_by_name',
        'cb.display_name as closed_by_name',
      ])
      .where('n.id', '=', id)
      .where('n.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!n) throw new NotFoundException('NCR not found');
    const capas = await this.db
      .selectFrom('capas')
      .select(['id', 'number', 'title', 'status', 'due_date'])
      .where('ncr_id', '=', id)
      .orderBy('created_at')
      .execute();
    return { ...n, capas };
  }

  async createNcr(ctx: RequestContext, input: NcrInput) {
    const id = await this.db.transaction().execute((trx) => this.createNcrIn(trx, ctx, input));
    return this.ncr(ctx, id);
  }

  /** Open an NCR inside the caller's transaction (incoming inspection uses this). */
  async createNcrIn(trx: Kysely<DB>, ctx: RequestContext, input: NcrInput) {
    const companyId = ctx.companyId!;
    const s = await ensureQuality(trx, companyId);
    await this.checkRefs(trx, companyId, input);
    const ref = { ...input };
    // Fill the links that follow from what was given.
    if (ref.goodsReceiptId && (!ref.purchaseOrderId || !ref.supplierId)) {
      const g = await trx
        .selectFrom('goods_receipts')
        .select(['purchase_order_id', 'supplier_id'])
        .where('id', '=', ref.goodsReceiptId)
        .executeTakeFirstOrThrow();
      ref.purchaseOrderId ??= g.purchase_order_id;
      ref.supplierId ??= g.supplier_id;
    }
    if (ref.projectId && !ref.tenderId) {
      const p = await trx
        .selectFrom('projects')
        .select(['tender_id', 'customer_id'])
        .where('id', '=', ref.projectId)
        .executeTakeFirstOrThrow();
      ref.tenderId = p.tender_id;
      ref.customerId ??= p.customer_id;
    }
    const today = await this.posting.today(trx, companyId);
    const severity = input.severity ?? 'minor';
    const number = await this.sequences.next(trx, companyId, 'ncr');
    const row = await trx
      .insertInto('ncrs')
      .values({
        company_id: companyId,
        number,
        title: input.title,
        description: input.description ?? null,
        source: input.source,
        severity,
        detected_on: input.detectedOn ?? today,
        detected_by: ctx.user?.id ?? null,
        tender_id: ref.tenderId ?? null,
        project_id: ref.projectId ?? null,
        product_id: ref.productId ?? null,
        serial_no: ref.serialNo ?? null,
        supplier_id: ref.supplierId ?? null,
        purchase_order_id: ref.purchaseOrderId ?? null,
        goods_receipt_id: ref.goodsReceiptId ?? null,
        customer_id: ref.customerId ?? null,
        quantity: ref.quantity ?? null,
        containment: ref.containment ?? null,
        capa_required: s.capa_required_severities.includes(severity),
        created_by: ctx.user?.id ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(trx, ctx, {
      action: 'ncr.created',
      entityType: 'ncr',
      entityId: row.id,
      after: row,
    });
    await emitEvent(trx, {
      companyId,
      type: 'quality.ncr_raised',
      aggregateType: 'ncr',
      aggregateId: row.id,
      payload: { number, source: row.source, severity, product_id: row.product_id },
    });
    await this.notifications.notify(trx, {
      userIds: (await usersWithPermission(trx, companyId, 'quality.manage')).filter(
        (u) => u !== ctx.user?.id,
      ),
      companyId,
      type: 'quality.ncr_raised',
      title: `${number} (${severity}): ${input.title}`,
      link: `/ncrs/${row.id}`,
      email: severity === 'critical',
    });
    return row.id;
  }

  /**
   * Goods rejected at incoming inspection: open an NCR for the receipt line's
   * product (or add the quantity to the one already open). Off when the
   * setting auto_ncr_on_rejection is off.
   */
  async incomingRejection(
    trx: Kysely<DB>,
    ctx: RequestContext,
    input: {
      goodsReceiptId: string;
      grnNumber: string;
      productId: string;
      quantity: string;
      notes: string | null;
      serialNos: string[];
    },
  ) {
    const companyId = ctx.companyId!;
    const s = await ensureQuality(trx, companyId);
    if (!s.auto_ncr_on_rejection) return null;
    const serials = input.serialNos.length ? ` S/N ${input.serialNos.join(', ')}` : '';
    const existing = await trx
      .selectFrom('ncrs')
      .select(['id', 'quantity', 'description', 'status'])
      .where('goods_receipt_id', '=', input.goodsReceiptId)
      .where('product_id', '=', input.productId)
      .where('source', '=', 'incoming')
      .where('status', '!=', 'cancelled')
      .forUpdate()
      .executeTakeFirst();
    if (existing) {
      if (existing.status === 'closed') return existing.id;
      await trx
        .updateTable('ncrs')
        .set({
          quantity: sql`coalesce(quantity, 0) + ${input.quantity}::numeric`,
          description: [
            existing.description,
            `Rejected ${input.quantity}${serials}${input.notes ? `: ${input.notes}` : ''}`,
          ]
            .filter(Boolean)
            .join('\n'),
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .execute();
      return existing.id;
    }
    const p = await trx
      .selectFrom('products')
      .select(['sku', 'name'])
      .where('id', '=', input.productId)
      .executeTakeFirstOrThrow();
    return this.createNcrIn(trx, ctx, {
      title: `Rejected at incoming inspection: ${p.sku} ${p.name}`.slice(0, 300),
      description: `${input.grnNumber}: rejected ${input.quantity}${serials}${input.notes ? `. ${input.notes}` : ''}`,
      source: 'incoming',
      severity: 'minor',
      productId: input.productId,
      goodsReceiptId: input.goodsReceiptId,
      quantity: input.quantity,
      serialNo: input.serialNos.length === 1 ? input.serialNos[0] : null,
      containment: 'Held in the rejected location',
    });
  }

  async updateNcr(ctx: RequestContext, id: string, input: NcrUpdate) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lockNcr(trx, companyId, id);
      if (['closed', 'cancelled'].includes(before.status))
        throw new ConflictException(`${before.number} is ${before.status}`);
      const set: Record<string, unknown> = {};
      const map: Record<keyof NcrUpdate, string> = {
        title: 'title',
        description: 'description',
        severity: 'severity',
        containment: 'containment',
        rootCause: 'root_cause',
        disposition: 'disposition',
        dispositionNotes: 'disposition_notes',
        costAed: 'cost_aed',
        capaRequired: 'capa_required',
        serialNo: 'serial_no',
        quantity: 'quantity',
      };
      for (const [k, v] of Object.entries(input))
        if (v !== undefined) set[map[k as keyof NcrUpdate]] = v;
      if (input.severity && input.capaRequired === undefined) {
        const s = await ensureQuality(trx, companyId);
        set.capa_required =
          before.capa_required || s.capa_required_severities.includes(input.severity);
      }
      // Status follows the work: investigating once anything is recorded,
      // dispositioned once Quality has decided what happens to the product.
      const disposition = (set.disposition as string | null | undefined) ?? before.disposition;
      set.status = disposition
        ? 'dispositioned'
        : before.status === 'open' && Object.keys(set).length
          ? 'investigating'
          : before.status;
      const after = await trx
        .updateTable('ncrs')
        .set({ ...(set as object), updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'ncr.updated',
        entityType: 'ncr',
        entityId: id,
        before,
        after,
      });
    });
    return this.ncr(ctx, id);
  }

  async closeNcr(ctx: RequestContext, id: string, notes: string | null) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const n = await this.lockNcr(trx, companyId, id);
      if (['closed', 'cancelled'].includes(n.status))
        throw new ConflictException(`${n.number} is ${n.status}`);
      if (!n.disposition)
        throw new UnprocessableEntityException('Decide the disposition before closing');
      if (!n.root_cause?.trim())
        throw new UnprocessableEntityException('Record the root cause before closing');
      if (n.capa_required) {
        const capa = await trx
          .selectFrom('capas')
          .select('id')
          .where('ncr_id', '=', id)
          .where('status', '!=', 'cancelled')
          .executeTakeFirst();
        if (!capa)
          throw new UnprocessableEntityException(
            `${n.number} is ${n.severity}: raise a corrective action (CAPA) before closing`,
          );
      }
      await trx
        .updateTable('ncrs')
        .set({
          status: 'closed',
          closed_by: ctx.user!.id,
          closed_at: new Date(),
          closure_notes: notes,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'ncr.closed',
        entityType: 'ncr',
        entityId: id,
        before: { status: n.status },
        after: { status: 'closed', notes },
      });
    });
    return this.ncr(ctx, id);
  }

  async cancelNcr(ctx: RequestContext, id: string, reason: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const n = await this.lockNcr(trx, companyId, id);
      if (['closed', 'cancelled'].includes(n.status))
        throw new ConflictException(`${n.number} is ${n.status}`);
      await trx
        .updateTable('ncrs')
        .set({
          status: 'cancelled',
          closure_notes: reason,
          closed_by: ctx.user!.id,
          closed_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'ncr.cancelled',
        entityType: 'ncr',
        entityId: id,
        after: { reason },
      });
    });
    return this.ncr(ctx, id);
  }

  private async lockNcr(trx: Kysely<DB>, companyId: string, id: string) {
    const n = await trx
      .selectFrom('ncrs')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!n) throw new NotFoundException('NCR not found');
    return n;
  }

  // -------------------------------------------------------------------------
  // CAPA
  // -------------------------------------------------------------------------

  capas(ctx: RequestContext, f: { status?: string; open?: boolean; ownerId?: string }) {
    let q = this.db
      .selectFrom('capas as c')
      .innerJoin('users as u', 'u.id', 'c.owner_id')
      .leftJoin('ncrs as n', 'n.id', 'c.ncr_id')
      .leftJoin('quality_audits as a', 'a.id', 'c.audit_id')
      .select([
        'c.id',
        'c.number',
        'c.kind',
        'c.title',
        'c.status',
        'c.due_date',
        'c.effectiveness_due',
        'c.effectiveness_result',
        'u.display_name as owner_name',
        'n.number as ncr_number',
        'a.number as audit_number',
        (eb) =>
          eb
            .selectFrom('capa_actions as x')
            .select(sql<string>`count(*) FILTER (WHERE x.done_at IS NULL)::int`.as('n'))
            .whereRef('x.capa_id', '=', 'c.id')
            .as('open_actions'),
      ])
      .where('c.company_id', '=', ctx.companyId!)
      .orderBy('c.created_at', 'desc')
      .limit(1000);
    if (f.status) q = q.where('c.status', '=', f.status as never);
    if (f.open) q = q.where('c.status', 'in', [...OPEN_CAPA]);
    if (f.ownerId) q = q.where('c.owner_id', '=', f.ownerId);
    return q.execute();
  }

  async capa(ctx: RequestContext, id: string) {
    const c = await this.db
      .selectFrom('capas as c')
      .innerJoin('users as u', 'u.id', 'c.owner_id')
      .leftJoin('users as v', 'v.id', 'c.verified_by')
      .leftJoin('ncrs as n', 'n.id', 'c.ncr_id')
      .leftJoin('quality_audits as a', 'a.id', 'c.audit_id')
      .selectAll('c')
      .select([
        'u.display_name as owner_name',
        'v.display_name as verified_by_name',
        'n.number as ncr_number',
        'n.title as ncr_title',
        'a.number as audit_number',
        'a.title as audit_title',
      ])
      .where('c.id', '=', id)
      .where('c.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!c) throw new NotFoundException('CAPA not found');
    const [actions, findings] = await Promise.all([
      this.db
        .selectFrom('capa_actions as x')
        .leftJoin('users as u', 'u.id', 'x.owner_id')
        .leftJoin('users as d', 'd.id', 'x.done_by')
        .selectAll('x')
        .select(['u.display_name as owner_name', 'd.display_name as done_by_name'])
        .where('x.capa_id', '=', id)
        .orderBy('x.line_no')
        .execute(),
      this.db
        .selectFrom('audit_findings')
        .select(['id', 'line_no', 'kind', 'clause', 'description', 'status'])
        .where('capa_id', '=', id)
        .execute(),
    ]);
    return { ...c, actions, findings };
  }

  async createCapa(ctx: RequestContext, input: CapaInput) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const s = await ensureQuality(trx, companyId);
      await this.checkUser(trx, input.ownerId);
      let auditId: string | null = null;
      if (input.ncrId) {
        const n = await this.lockNcr(trx, companyId, input.ncrId);
        if (n.status === 'cancelled') throw new ConflictException(`${n.number} is cancelled`);
      }
      let finding: { id: string; capa_id: string | null; audit_id: string } | undefined;
      if (input.auditFindingId) {
        finding = await trx
          .selectFrom('audit_findings as f')
          .innerJoin('quality_audits as a', 'a.id', 'f.audit_id')
          .select(['f.id', 'f.capa_id', 'f.audit_id'])
          .where('f.id', '=', input.auditFindingId)
          .where('a.company_id', '=', companyId)
          .forUpdate()
          .executeTakeFirst();
        if (!finding) throw new UnprocessableEntityException('Unknown audit finding');
        if (finding.capa_id) throw new ConflictException('This finding already has a CAPA');
        auditId = finding.audit_id;
      }
      for (const a of input.actions ?? []) if (a.ownerId) await this.checkUser(trx, a.ownerId);
      const today = await this.posting.today(trx, companyId);
      const number = await this.sequences.next(trx, companyId, 'capa');
      const row = await trx
        .insertInto('capas')
        .values({
          company_id: companyId,
          number,
          kind: input.kind ?? 'corrective',
          title: input.title,
          problem: input.problem,
          ncr_id: input.ncrId ?? null,
          audit_id: auditId,
          owner_id: input.ownerId,
          due_date: input.dueDate ?? addDays(today, s.capa_due_days),
          created_by: ctx.user!.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      let line = 0;
      for (const a of input.actions ?? [])
        await trx
          .insertInto('capa_actions')
          .values({
            capa_id: row.id,
            line_no: ++line,
            description: a.description,
            owner_id: a.ownerId ?? input.ownerId,
            due_date: a.dueDate ?? row.due_date,
          })
          .execute();
      if (finding)
        await trx
          .updateTable('audit_findings')
          .set({ capa_id: row.id })
          .where('id', '=', finding.id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'capa.created',
        entityType: 'capa',
        entityId: row.id,
        after: row,
      });
      if (input.ownerId !== ctx.user!.id)
        await this.notifications.notify(trx, {
          userIds: [input.ownerId],
          companyId,
          type: 'quality.capa_assigned',
          title: `${number}: ${input.title} is yours, due ${row.due_date}`,
          link: `/capas/${row.id}`,
          email: true,
        });
      return row.id;
    });
    return this.capa(ctx, id);
  }

  async updateCapa(
    ctx: RequestContext,
    id: string,
    input: {
      title?: string;
      problem?: string;
      rootCause?: string | null;
      rootCauseMethod?: 'five_whys' | 'fishbone' | 'eight_d' | 'other' | null;
      ownerId?: string;
      dueDate?: string;
    },
    canManage: boolean,
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lockCapa(trx, companyId, id);
      if (!['open', 'in_progress'].includes(before.status))
        throw new ConflictException(`${before.number} is ${before.status.replace('_', ' ')}`);
      if (!canManage && before.owner_id !== ctx.user!.id)
        throw new ForbiddenException('Only the owner or Quality can update this CAPA');
      if (!canManage && (input.ownerId || input.dueDate))
        throw new ForbiddenException('Quality changes the owner or the due date');
      if (input.ownerId) await this.checkUser(trx, input.ownerId);
      const set: Record<string, unknown> = {};
      if (input.title !== undefined) set.title = input.title;
      if (input.problem !== undefined) set.problem = input.problem;
      if (input.rootCause !== undefined) set.root_cause = input.rootCause;
      if (input.rootCauseMethod !== undefined) set.root_cause_method = input.rootCauseMethod;
      if (input.ownerId !== undefined) set.owner_id = input.ownerId;
      if (input.dueDate !== undefined) set.due_date = input.dueDate;
      if (before.status === 'open') set.status = 'in_progress';
      const after = await trx
        .updateTable('capas')
        .set({ ...(set as object), updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'capa.updated',
        entityType: 'capa',
        entityId: id,
        before,
        after,
      });
    });
    return this.capa(ctx, id);
  }

  async addAction(
    ctx: RequestContext,
    id: string,
    input: { description: string; ownerId?: string | null; dueDate?: string | null },
    canManage: boolean,
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCapa(trx, companyId, id);
      if (!['open', 'in_progress'].includes(c.status))
        throw new ConflictException(`${c.number} is ${c.status.replace('_', ' ')}`);
      if (!canManage && c.owner_id !== ctx.user!.id)
        throw new ForbiddenException('Only the owner or Quality can add actions');
      if (input.ownerId) await this.checkUser(trx, input.ownerId);
      const last = await trx
        .selectFrom('capa_actions')
        .select(sql<number>`coalesce(max(line_no), 0)`.as('n'))
        .where('capa_id', '=', id)
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('capa_actions')
        .values({
          capa_id: id,
          line_no: Number(last.n) + 1,
          description: input.description,
          owner_id: input.ownerId ?? c.owner_id,
          due_date: input.dueDate ?? c.due_date,
        })
        .execute();
      if (c.status === 'open')
        await trx
          .updateTable('capas')
          .set({ status: 'in_progress', updated_at: new Date() })
          .where('id', '=', id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'capa.action_added',
        entityType: 'capa',
        entityId: id,
        after: input,
      });
    });
    return this.capa(ctx, id);
  }

  /** The action's owner, the CAPA owner or Quality marks an action done. */
  async completeAction(
    ctx: RequestContext,
    id: string,
    actionId: string,
    notes: string | null,
    canManage: boolean,
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCapa(trx, companyId, id);
      if (!['open', 'in_progress'].includes(c.status))
        throw new ConflictException(`${c.number} is ${c.status.replace('_', ' ')}`);
      const a = await trx
        .selectFrom('capa_actions')
        .selectAll()
        .where('id', '=', actionId)
        .where('capa_id', '=', id)
        .executeTakeFirst();
      if (!a) throw new NotFoundException('Action not found');
      if (a.done_at) throw new ConflictException('This action is already done');
      if (!canManage && ![a.owner_id, c.owner_id].includes(ctx.user!.id))
        throw new ForbiddenException('Only the action owner, the CAPA owner or Quality');
      await trx
        .updateTable('capa_actions')
        .set({ done_at: new Date(), done_by: ctx.user!.id, notes })
        .where('id', '=', actionId)
        .execute();
      if (c.status === 'open')
        await trx
          .updateTable('capas')
          .set({ status: 'in_progress', updated_at: new Date() })
          .where('id', '=', id)
          .execute();
      await this.audit.record(trx, ctx, {
        action: 'capa.action_done',
        entityType: 'capa',
        entityId: id,
        after: { line: a.line_no, notes },
      });
    });
    return this.capa(ctx, id);
  }

  /** All actions done and the root cause recorded: ready for Quality's effectiveness check. */
  async readyForVerification(ctx: RequestContext, id: string, canManage: boolean) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCapa(trx, companyId, id);
      if (!['open', 'in_progress'].includes(c.status))
        throw new ConflictException(`${c.number} is ${c.status.replace('_', ' ')}`);
      if (!canManage && c.owner_id !== ctx.user!.id)
        throw new ForbiddenException('Only the owner or Quality');
      if (!c.root_cause?.trim())
        throw new UnprocessableEntityException('Record the root cause first');
      const actions = await trx
        .selectFrom('capa_actions')
        .select(['done_at'])
        .where('capa_id', '=', id)
        .execute();
      if (!actions.length) throw new UnprocessableEntityException('Add at least one action');
      if (actions.some((a) => !a.done_at))
        throw new UnprocessableEntityException('Every action must be done first');
      const s = await ensureQuality(trx, companyId);
      const today = await this.posting.today(trx, companyId);
      await trx
        .updateTable('capas')
        .set({
          status: 'verification',
          effectiveness_due: addDays(today, s.capa_effectiveness_days),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'capa.ready_for_verification',
        entityType: 'capa',
        entityId: id,
        after: { status: 'verification' },
      });
      await this.notifications.notify(trx, {
        userIds: (await usersWithPermission(trx, companyId, 'quality.manage')).filter(
          (u) => u !== c.owner_id,
        ),
        companyId,
        type: 'quality.capa_to_verify',
        title: `${c.number}: actions done, check effectiveness by ${addDays(today, s.capa_effectiveness_days)}`,
        link: `/capas/${id}`,
      });
    });
    return this.capa(ctx, id);
  }

  /**
   * Quality checks whether the actions worked. Effective closes the CAPA
   * (and the audit findings it answers); not effective sends it back to the
   * owner. The CAPA owner cannot verify their own CAPA.
   */
  async verify(
    ctx: RequestContext,
    id: string,
    input: { result: 'effective' | 'not_effective'; notes: string },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCapa(trx, companyId, id);
      if (c.status !== 'verification')
        throw new ConflictException(`${c.number} is not waiting for verification`);
      if (c.owner_id === ctx.user!.id)
        throw new ForbiddenException('The CAPA owner cannot verify their own CAPA');
      const effective = input.result === 'effective';
      await trx
        .updateTable('capas')
        .set({
          status: effective ? 'closed' : 'in_progress',
          effectiveness_result: input.result,
          verification_notes: input.notes,
          verified_by: ctx.user!.id,
          verified_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (effective)
        await trx
          .updateTable('audit_findings')
          .set({ status: 'closed', closed_at: new Date() })
          .where('capa_id', '=', id)
          .where('status', '=', 'open')
          .execute();
      await this.audit.record(trx, ctx, {
        action: effective ? 'capa.closed' : 'capa.not_effective',
        entityType: 'capa',
        entityId: id,
        after: input,
      });
      if (!effective)
        await this.notifications.notify(trx, {
          userIds: [c.owner_id],
          companyId,
          type: 'quality.capa_not_effective',
          title: `${c.number} was not effective: add further actions`,
          body: input.notes,
          link: `/capas/${id}`,
        });
    });
    return this.capa(ctx, id);
  }

  async cancelCapa(ctx: RequestContext, id: string, reason: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lockCapa(trx, companyId, id);
      if (['closed', 'cancelled'].includes(c.status))
        throw new ConflictException(`${c.number} is ${c.status}`);
      await trx
        .updateTable('capas')
        .set({ status: 'cancelled', cancel_reason: reason, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await trx
        .updateTable('audit_findings')
        .set({ capa_id: null })
        .where('capa_id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'capa.cancelled',
        entityType: 'capa',
        entityId: id,
        after: { reason },
      });
    });
    return this.capa(ctx, id);
  }

  private async lockCapa(trx: Kysely<DB>, companyId: string, id: string) {
    const c = await trx
      .selectFrom('capas')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new NotFoundException('CAPA not found');
    return c;
  }

  // -------------------------------------------------------------------------
  // Checks
  // -------------------------------------------------------------------------

  async checkUser(trx: Kysely<DB>, userId: string) {
    const u = await trx
      .selectFrom('users')
      .select('id')
      .where('id', '=', userId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!u) throw new UnprocessableEntityException('Unknown or inactive user');
  }

  private async checkRefs(trx: Kysely<DB>, companyId: string, input: NcrInput) {
    const refs: [keyof NcrInput, keyof DB, string][] = [
      ['tenderId', 'tenders', 'deal'],
      ['projectId', 'projects', 'project'],
      ['productId', 'products', 'product'],
      ['supplierId', 'suppliers', 'supplier'],
      ['purchaseOrderId', 'purchase_orders', 'purchase order'],
      ['goodsReceiptId', 'goods_receipts', 'goods receipt'],
      ['customerId', 'customers', 'customer'],
    ];
    for (const [key, table, label] of refs) {
      const id = input[key];
      if (!id) continue;
      const row = await trx
        .selectFrom(table as 'tenders')
        .select('id')
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!row) throw new UnprocessableEntityException(`Unknown ${label}`);
    }
  }
}
