import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { usersWithPermission } from '../../common/permission-users';
import { DATABASE, Database } from '../../database/database';
import type {
  CertificateKind,
  DB,
  FindingKind,
  QualityAuditKind,
  SupplierQualityStatus,
} from '../../database/schema';
import { AuditService } from '../audit/audit.service';
import { PostingService } from '../finance/posting.service';
import { addDays } from '../hr/uae-labour';
import { NotificationsService } from '../notifications/notifications.service';
import { SequencesService } from '../organization/sequences.service';
import { addMonths, daysBetween, ensureQuality } from './quality-settings';

export interface CertificateInput {
  kind: CertificateKind;
  standard: string;
  title: string;
  certificateNo?: string | null;
  issuer?: string | null;
  scope?: string | null;
  productId?: string | null;
  productFamily?: string | null;
  score?: string | null;
  issuedOn?: string | null;
  expiresOn?: string | null;
  surveillanceMonths?: number | null;
  nextSurveillance?: string | null;
  ownerId?: string | null;
  notes?: string | null;
}

export interface AuditInput {
  kind: QualityAuditKind;
  standard?: string;
  title: string;
  scope?: string | null;
  processArea?: string | null;
  isoClauses?: string[];
  plannedDate: string;
  leadAuditorId?: string | null;
  externalAuditor?: string | null;
  auditeeId?: string | null;
  certificateId?: string | null;
  supplierId?: string | null;
}

export interface EvaluationInput {
  kind?: 'initial' | 'periodic' | 'triggered';
  periodFrom?: string | null;
  periodTo?: string | null;
  scores: { code: string; score: number }[];
  result?: 'approved' | 'conditional' | 'disapproved' | null;
  overrideReason?: string | null;
  notes?: string | null;
}

const EXTERNAL: QualityAuditKind[] = ['certification', 'surveillance', 'recertification'];
const NC: FindingKind[] = ['major_nc', 'minor_nc'];

/**
 * Certificates, the audit programme and supplier evaluation, plus the daily
 * reminders.
 *
 * - Certificates: the company's ISO certificates (with the yearly
 *   surveillance audit), product certificates (CE, RoHS, UL …) per product
 *   or product family, and the ICV certificate. Each has an expiry; the
 *   Quality Manager and the certificate's owner are reminded 90, 60, 30 and
 *   7 days before (configurable).
 * - Audits: internal audits (an auditor never audits their own area),
 *   external certification / surveillance audits and supplier audits.
 *   Nonconformities found need a CAPA before the audit can close. Closing
 *   a surveillance or recertification audit moves the certificate's next
 *   surveillance date on.
 * - Supplier evaluation (ISO 9001 8.4): weighted criteria scored 0–100,
 *   pre-filled from the ERP's own facts (on-time delivery, rejects at
 *   inspection, NCRs). The result sets the supplier's quality status,
 *   which new purchase orders check.
 */
@Injectable()
export class QualityRegisterService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly notifications: NotificationsService,
    private readonly posting: PostingService,
  ) {}

  // -------------------------------------------------------------------------
  // Certificates
  // -------------------------------------------------------------------------

  async certificates(ctx: RequestContext, f: { kind?: string; productId?: string }) {
    const today = await this.posting.today(this.db, ctx.companyId!);
    let q = this.db
      .selectFrom('certificates as c')
      .leftJoin('products as p', 'p.id', 'c.product_id')
      .leftJoin('users as u', 'u.id', 'c.owner_id')
      .selectAll('c')
      .select([
        'p.sku',
        'p.name as product_name',
        'u.display_name as owner_name',
        (eb) =>
          eb
            .selectFrom('documents as d')
            .select('d.id')
            .where('d.entity_type', '=', 'certificate')
            .whereRef('d.entity_id', '=', sql<string>`c.id::text`)
            .where('d.archived_at', 'is', null)
            .orderBy('d.created_at', 'desc')
            .limit(1)
            .as('file_id'),
      ])
      .where('c.company_id', '=', ctx.companyId!)
      .orderBy('c.code');
    if (f.kind) q = q.where('c.kind', '=', f.kind as never);
    if (f.productId) q = q.where('c.product_id', '=', f.productId);
    const rows = await q.execute();
    return rows.map((r) => ({ ...r, validity: validity(r, today) }));
  }

  async certificate(ctx: RequestContext, id: string) {
    const rows = await this.certificates(ctx, {});
    const c = rows.find((r) => r.id === id);
    if (!c) throw new NotFoundException('Certificate not found');
    const audits = await this.db
      .selectFrom('quality_audits')
      .select(['id', 'number', 'kind', 'title', 'planned_date', 'status', 'conducted_on'])
      .where('certificate_id', '=', id)
      .orderBy('planned_date', 'desc')
      .execute();
    return { ...c, audits };
  }

  async saveCertificate(ctx: RequestContext, id: string | null, input: CertificateInput) {
    const companyId = ctx.companyId!;
    const certId = await this.db.transaction().execute(async (trx) => {
      await ensureQuality(trx, companyId);
      if (input.productId) await this.own(trx, 'products', input.productId, companyId, 'product');
      if (input.ownerId) await this.checkUser(trx, input.ownerId);
      if (input.kind === 'product' && !input.productId && !input.productFamily)
        throw new UnprocessableEntityException('Name the product or the product family it covers');
      const nextSurveillance =
        input.nextSurveillance ??
        (input.surveillanceMonths && input.issuedOn
          ? addMonths(input.issuedOn, input.surveillanceMonths)
          : null);
      const values = {
        kind: input.kind,
        standard: input.standard,
        title: input.title,
        certificate_no: input.certificateNo ?? null,
        issuer: input.issuer ?? null,
        scope: input.scope ?? null,
        product_id: input.productId ?? null,
        product_family: input.productFamily?.toUpperCase() ?? null,
        score: input.score ?? null,
        issued_on: input.issuedOn ?? null,
        expires_on: input.expiresOn ?? null,
        surveillance_months: input.surveillanceMonths ?? null,
        next_surveillance: nextSurveillance,
        owner_id: input.ownerId ?? null,
        notes: input.notes ?? null,
      };
      if (id) {
        const before = await this.lockCert(trx, companyId, id);
        const after = await trx
          .updateTable('certificates')
          .set({ ...values, updated_at: new Date() })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        // A renewed certificate warns again before its new expiry.
        if (String(before.expires_on ?? '') !== String(after.expires_on ?? ''))
          await trx
            .deleteFrom('quality_reminders')
            .where('entity_type', '=', 'certificate')
            .where('entity_id', '=', id)
            .execute();
        await this.audit.record(trx, ctx, {
          action: 'certificate.updated',
          entityType: 'certificate',
          entityId: id,
          before,
          after,
        });
        return id;
      }
      const code = await this.sequences.next(trx, companyId, 'certificate');
      const row = await trx
        .insertInto('certificates')
        .values({ ...values, company_id: companyId, code, created_by: ctx.user!.id })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'certificate.created',
        entityType: 'certificate',
        entityId: row.id,
        after: row,
      });
      return row.id;
    });
    return this.certificate(ctx, certId);
  }

  async setCertificateStatus(
    ctx: RequestContext,
    id: string,
    status: 'active' | 'suspended' | 'withdrawn' | 'superseded',
    reason: string | null,
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const before = await this.lockCert(trx, companyId, id);
      if (status !== 'active' && !reason?.trim())
        throw new UnprocessableEntityException('Give the reason');
      await trx
        .updateTable('certificates')
        .set({ status, status_reason: reason, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'certificate.status_changed',
        entityType: 'certificate',
        entityId: id,
        before: { status: before.status },
        after: { status, reason },
      });
      if (status === 'suspended' && before.kind === 'management_system')
        await this.notifications.notify(trx, {
          userIds: await usersWithPermission(trx, companyId, 'quality.manage'),
          companyId,
          type: 'quality.certificate_suspended',
          title: `${before.standard} certificate ${before.code} is suspended`,
          body: reason ?? undefined,
          link: `/certificates/${id}`,
          email: true,
        });
    });
    return this.certificate(ctx, id);
  }

  private async lockCert(trx: Kysely<DB>, companyId: string, id: string) {
    const c = await trx
      .selectFrom('certificates')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new NotFoundException('Certificate not found');
    return c;
  }

  // -------------------------------------------------------------------------
  // Audits
  // -------------------------------------------------------------------------

  audits(ctx: RequestContext, f: { status?: string; kind?: string; year?: string }) {
    let q = this.db
      .selectFrom('quality_audits as a')
      .leftJoin('users as l', 'l.id', 'a.lead_auditor_id')
      .leftJoin('users as e', 'e.id', 'a.auditee_id')
      .leftJoin('suppliers as s', 's.id', 'a.supplier_id')
      .selectAll('a')
      .select([
        'l.display_name as lead_auditor_name',
        'e.display_name as auditee_name',
        's.name as supplier_name',
        (eb) =>
          eb
            .selectFrom('audit_findings as f')
            .select(sql<number>`count(*)::int`.as('n'))
            .whereRef('f.audit_id', '=', 'a.id')
            .as('findings'),
        (eb) =>
          eb
            .selectFrom('audit_findings as f')
            .select(sql<number>`count(*)::int`.as('n'))
            .whereRef('f.audit_id', '=', 'a.id')
            .where('f.status', '=', 'open')
            .as('open_findings'),
      ])
      .where('a.company_id', '=', ctx.companyId!)
      .orderBy('a.planned_date');
    if (f.status) q = q.where('a.status', '=', f.status as never);
    if (f.kind) q = q.where('a.kind', '=', f.kind as never);
    if (f.year && /^\d{4}$/.test(f.year))
      q = q
        .where('a.planned_date', '>=', `${f.year}-01-01`)
        .where('a.planned_date', '<=', `${f.year}-12-31`);
    return q.execute();
  }

  async auditRecord(ctx: RequestContext, id: string) {
    const a = await this.db
      .selectFrom('quality_audits as a')
      .leftJoin('users as l', 'l.id', 'a.lead_auditor_id')
      .leftJoin('users as e', 'e.id', 'a.auditee_id')
      .leftJoin('suppliers as s', 's.id', 'a.supplier_id')
      .leftJoin('certificates as c', 'c.id', 'a.certificate_id')
      .selectAll('a')
      .select([
        'l.display_name as lead_auditor_name',
        'e.display_name as auditee_name',
        's.name as supplier_name',
        'c.code as certificate_code',
        'c.standard as certificate_standard',
      ])
      .where('a.id', '=', id)
      .where('a.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!a) throw new NotFoundException('Audit not found');
    const findings = await this.db
      .selectFrom('audit_findings as f')
      .leftJoin('capas as c', 'c.id', 'f.capa_id')
      .selectAll('f')
      .select(['c.number as capa_number', 'c.status as capa_status'])
      .where('f.audit_id', '=', id)
      .orderBy('f.line_no')
      .execute();
    return { ...a, findings };
  }

  async saveAudit(ctx: RequestContext, id: string | null, input: AuditInput) {
    const companyId = ctx.companyId!;
    const auditId = await this.db.transaction().execute(async (trx) => {
      await ensureQuality(trx, companyId);
      for (const u of [input.leadAuditorId, input.auditeeId]) if (u) await this.checkUser(trx, u);
      if (input.leadAuditorId && input.leadAuditorId === input.auditeeId)
        throw new UnprocessableEntityException(
          'An auditor cannot audit their own area (ISO 9001 9.2.2): choose another auditor',
        );
      if (input.certificateId)
        await this.own(trx, 'certificates', input.certificateId, companyId, 'certificate');
      if (input.supplierId)
        await this.own(trx, 'suppliers', input.supplierId, companyId, 'supplier');
      if (input.kind === 'supplier' && !input.supplierId)
        throw new UnprocessableEntityException('Choose the supplier being audited');
      if (input.kind === 'internal' && !input.leadAuditorId)
        throw new UnprocessableEntityException('Choose the internal auditor');
      if (EXTERNAL.includes(input.kind) && !input.externalAuditor)
        throw new UnprocessableEntityException('Name the certification body');
      const values = {
        kind: input.kind,
        standard: input.standard ?? 'ISO 9001:2015',
        title: input.title,
        scope: input.scope ?? null,
        process_area: input.processArea ?? null,
        iso_clauses: input.isoClauses ?? [],
        planned_date: input.plannedDate,
        lead_auditor_id: input.leadAuditorId ?? null,
        external_auditor: input.externalAuditor ?? null,
        auditee_id: input.auditeeId ?? null,
        certificate_id: input.certificateId ?? null,
        supplier_id: input.supplierId ?? null,
      };
      if (id) {
        const before = await this.lockAudit(trx, companyId, id);
        if (['closed', 'cancelled'].includes(before.status))
          throw new ConflictException(`${before.number} is ${before.status}`);
        const after = await trx
          .updateTable('quality_audits')
          .set({ ...values, updated_at: new Date() })
          .where('id', '=', id)
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(trx, ctx, {
          action: 'quality_audit.updated',
          entityType: 'quality_audit',
          entityId: id,
          before,
          after,
        });
        return id;
      }
      const number = await this.sequences.next(trx, companyId, 'quality_audit');
      const row = await trx
        .insertInto('quality_audits')
        .values({ ...values, company_id: companyId, number, created_by: ctx.user!.id })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'quality_audit.planned',
        entityType: 'quality_audit',
        entityId: row.id,
        after: row,
      });
      const notify = [input.leadAuditorId, input.auditeeId].filter(
        (u): u is string => !!u && u !== ctx.user!.id,
      );
      if (notify.length)
        await this.notifications.notify(trx, {
          userIds: notify,
          companyId,
          type: 'quality.audit_planned',
          title: `${number}: ${input.title} on ${input.plannedDate}`,
          link: `/quality-audits/${row.id}`,
        });
      return row.id;
    });
    return this.auditRecord(ctx, auditId);
  }

  async startAudit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lockAudit(trx, companyId, id);
      if (a.status !== 'planned') throw new ConflictException(`${a.number} is ${a.status}`);
      const today = await this.posting.today(trx, companyId);
      await trx
        .updateTable('quality_audits')
        .set({ status: 'in_progress', conducted_on: today, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quality_audit.started',
        entityType: 'quality_audit',
        entityId: id,
        after: { conducted_on: today },
      });
    });
    return this.auditRecord(ctx, id);
  }

  async addFinding(
    ctx: RequestContext,
    id: string,
    input: {
      kind: FindingKind;
      clause?: string | null;
      description: string;
      evidence?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lockAudit(trx, companyId, id);
      if (!['in_progress', 'completed'].includes(a.status))
        throw new ConflictException('Start the audit before recording findings');
      const last = await trx
        .selectFrom('audit_findings')
        .select(sql<number>`coalesce(max(line_no), 0)`.as('n'))
        .where('audit_id', '=', id)
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('audit_findings')
        .values({
          audit_id: id,
          line_no: Number(last.n) + 1,
          kind: input.kind,
          clause: input.clause ?? null,
          description: input.description,
          evidence: input.evidence ?? null,
          // Observations and opportunities need no action to close.
          status: NC.includes(input.kind) ? 'open' : 'closed',
          closed_at: NC.includes(input.kind) ? null : new Date(),
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quality_audit.finding_added',
        entityType: 'quality_audit',
        entityId: id,
        after: input,
      });
    });
    return this.auditRecord(ctx, id);
  }

  async completeAudit(ctx: RequestContext, id: string, summary: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lockAudit(trx, companyId, id);
      if (a.status !== 'in_progress') throw new ConflictException(`${a.number} is ${a.status}`);
      await trx
        .updateTable('quality_audits')
        .set({ status: 'completed', summary, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      // A surveillance or recertification audit done moves the certificate's
      // next surveillance on by its interval.
      if (
        a.certificate_id &&
        ['surveillance', 'recertification', 'certification'].includes(a.kind)
      ) {
        const c = await this.lockCert(trx, companyId, a.certificate_id);
        if (c.surveillance_months) {
          const next = addMonths(String(a.conducted_on ?? a.planned_date), c.surveillance_months);
          const capped = c.expires_on && next > String(c.expires_on) ? null : next;
          await trx
            .updateTable('certificates')
            .set({ next_surveillance: capped, updated_at: new Date() })
            .where('id', '=', c.id)
            .execute();
          await trx
            .deleteFrom('quality_reminders')
            .where('entity_type', '=', 'certificate_surveillance')
            .where('entity_id', '=', c.id)
            .execute();
        }
      }
      await this.audit.record(trx, ctx, {
        action: 'quality_audit.completed',
        entityType: 'quality_audit',
        entityId: id,
        after: { summary },
      });
    });
    return this.auditRecord(ctx, id);
  }

  /** Close the audit once every nonconformity has a CAPA (the CAPA closes the finding). */
  async closeAudit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lockAudit(trx, companyId, id);
      if (a.status !== 'completed') throw new ConflictException('Complete the audit first');
      const missing = await trx
        .selectFrom('audit_findings')
        .select('line_no')
        .where('audit_id', '=', id)
        .where('kind', 'in', NC)
        .where('capa_id', 'is', null)
        .execute();
      if (missing.length)
        throw new UnprocessableEntityException(
          `Raise a CAPA for finding ${missing.map((m) => m.line_no).join(', ')} first`,
        );
      await trx
        .updateTable('quality_audits')
        .set({ status: 'closed', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quality_audit.closed',
        entityType: 'quality_audit',
        entityId: id,
        after: { status: 'closed' },
      });
    });
    return this.auditRecord(ctx, id);
  }

  async cancelAudit(ctx: RequestContext, id: string, reason: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const a = await this.lockAudit(trx, companyId, id);
      if (a.status !== 'planned')
        throw new ConflictException('Only a planned audit can be cancelled');
      await trx
        .updateTable('quality_audits')
        .set({ status: 'cancelled', summary: reason, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'quality_audit.cancelled',
        entityType: 'quality_audit',
        entityId: id,
        after: { reason },
      });
    });
    return this.auditRecord(ctx, id);
  }

  private async lockAudit(trx: Kysely<DB>, companyId: string, id: string) {
    const a = await trx
      .selectFrom('quality_audits')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!a) throw new NotFoundException('Audit not found');
    return a;
  }

  // -------------------------------------------------------------------------
  // Supplier evaluation
  // -------------------------------------------------------------------------

  async supplierRatings(ctx: RequestContext) {
    const today = await this.posting.today(this.db, ctx.companyId!);
    const rows = await this.db
      .selectFrom('suppliers as s')
      .select([
        's.id',
        's.code',
        's.name',
        's.status',
        's.category',
        's.country',
        's.quality_status',
        's.quality_score',
        's.quality_evaluated_on',
        's.quality_next_review',
        (eb) =>
          eb
            .selectFrom('purchase_orders as po')
            .select(sql<string>`coalesce(sum(po.total_base), 0)::text`.as('n'))
            .whereRef('po.supplier_id', '=', 's.id')
            .where('po.status', 'in', ['issued', 'partially_received', 'received', 'closed'])
            .where('po.order_date', '>=', addMonths(today, -12))
            .as('spend_12m'),
        (eb) =>
          eb
            .selectFrom('ncrs as n')
            .select(sql<number>`count(*)::int`.as('n'))
            .whereRef('n.supplier_id', '=', 's.id')
            .where('n.status', '!=', 'cancelled')
            .where('n.detected_on', '>=', addMonths(today, -12))
            .as('ncrs_12m'),
      ])
      .where('s.company_id', '=', ctx.companyId!)
      .orderBy('s.code')
      .execute();
    return rows.map((r) => ({
      ...r,
      review_due: !!r.quality_next_review && String(r.quality_next_review) <= today,
    }));
  }

  /** Facts for an evaluation: the ERP's record of the supplier in the period. */
  async supplierFacts(ctx: RequestContext, supplierId: string, from?: string, to?: string) {
    const companyId = ctx.companyId!;
    await this.own(this.db, 'suppliers', supplierId, companyId, 'supplier');
    const today = await this.posting.today(this.db, companyId);
    const periodTo = to ?? today;
    const periodFrom = from ?? addMonths(periodTo, -12);
    const [receipts, inspection, ncrs, orders, history] = await Promise.all([
      this.db
        .selectFrom('goods_receipts as g')
        .innerJoin('purchase_orders as po', 'po.id', 'g.purchase_order_id')
        .select([
          sql<number>`count(*)::int`.as('receipts'),
          sql<number>`count(*) FILTER (WHERE po.expected_delivery IS NOT NULL)::int`.as('with_due'),
          sql<number>`count(*) FILTER (WHERE po.expected_delivery IS NOT NULL AND g.received_at::date <= po.expected_delivery)::int`.as(
            'on_time',
          ),
        ])
        .where('g.supplier_id', '=', supplierId)
        .where(sql`g.received_at::date`, '>=', periodFrom)
        .where(sql`g.received_at::date`, '<=', periodTo)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('goods_receipt_lines as l')
        .innerJoin('goods_receipts as g', 'g.id', 'l.goods_receipt_id')
        .select([
          sql<string>`coalesce(sum(l.accepted_qty + l.rejected_qty) FILTER (WHERE l.inspection_status <> 'not_required'), 0)::text`.as(
            'inspected',
          ),
          sql<string>`coalesce(sum(l.rejected_qty), 0)::text`.as('rejected'),
        ])
        .where('g.supplier_id', '=', supplierId)
        .where(sql`g.received_at::date`, '>=', periodFrom)
        .where(sql`g.received_at::date`, '<=', periodTo)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('ncrs')
        .select([
          sql<number>`count(*)::int`.as('total'),
          sql<number>`count(*) FILTER (WHERE severity <> 'minor')::int`.as('major'),
          sql<string>`coalesce(sum(cost_aed), 0)::text`.as('cost'),
        ])
        .where('supplier_id', '=', supplierId)
        .where('status', '!=', 'cancelled')
        .where('detected_on', '>=', periodFrom)
        .where('detected_on', '<=', periodTo)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('purchase_orders')
        .select([
          sql<number>`count(*)::int`.as('orders'),
          sql<string>`coalesce(sum(total_base), 0)::text`.as('spend'),
        ])
        .where('supplier_id', '=', supplierId)
        .where('status', 'in', ['issued', 'partially_received', 'received', 'closed'])
        .where('order_date', '>=', periodFrom)
        .where('order_date', '<=', periodTo)
        .executeTakeFirstOrThrow(),
      this.db
        .selectFrom('supplier_evaluations as e')
        .innerJoin('users as u', 'u.id', 'e.evaluated_by')
        .select([
          'e.id',
          'e.number',
          'e.evaluated_on',
          'e.total_score',
          'e.result',
          'e.kind',
          'e.override_reason',
          'u.display_name as evaluated_by_name',
        ])
        .where('e.supplier_id', '=', supplierId)
        .orderBy('e.evaluated_on', 'desc')
        .execute(),
    ]);
    const inspected = new Decimal(inspection.inspected);
    const onTimePct = receipts.with_due
      ? Number(new Decimal(receipts.on_time).div(receipts.with_due).times(100).toFixed(1))
      : null;
    const rejectPct = inspected.gt(0)
      ? Number(new Decimal(inspection.rejected).div(inspected).times(100).toFixed(1))
      : null;
    // Suggested scores: delivery = on-time %, quality = 100 − 10 × reject %
    // − 10 per major NCR − 5 per minor NCR. Price and service are judgement.
    const qualitySuggested =
      rejectPct === null && !ncrs.total
        ? null
        : Math.max(
            0,
            Math.round(
              100 - 10 * (rejectPct ?? 0) - 10 * ncrs.major - 5 * (ncrs.total - ncrs.major),
            ),
          );
    return {
      period_from: periodFrom,
      period_to: periodTo,
      metrics: {
        orders: orders.orders,
        spend_aed: new Decimal(orders.spend).toFixed(2),
        receipts: receipts.receipts,
        on_time_pct: onTimePct,
        inspected_qty: inspected.toString(),
        rejected_qty: new Decimal(inspection.rejected).toString(),
        reject_pct: rejectPct,
        ncrs: ncrs.total,
        major_ncrs: ncrs.major,
        ncr_cost_aed: new Decimal(ncrs.cost).toFixed(2),
      },
      suggested: {
        delivery: onTimePct === null ? null : Math.round(onTimePct),
        quality: qualitySuggested,
      },
      history,
    };
  }

  async evaluate(ctx: RequestContext, supplierId: string, input: EvaluationInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const s = await ensureQuality(trx, companyId);
      const supplier = await trx
        .selectFrom('suppliers')
        .select(['id', 'code', 'name', 'quality_status'])
        .where('id', '=', supplierId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!supplier) throw new NotFoundException('Supplier not found');
      const criteria = s.supplier_criteria;
      const scores = criteria.map((c) => {
        const given = input.scores.find((x) => x.code === c.code);
        if (!given) throw new UnprocessableEntityException(`Score "${c.label}"`);
        return { ...c, score: given.score };
      });
      const total = new Decimal(
        scores.reduce((sum, c) => sum.plus(new Decimal(c.score).times(c.weight)), new Decimal(0)),
      )
        .div(100)
        .toDecimalPlaces(2);
      const byScore: 'approved' | 'conditional' | 'disapproved' = total.gte(s.supplier_approved_min)
        ? 'approved'
        : total.gte(s.supplier_conditional_min)
          ? 'conditional'
          : 'disapproved';
      const result = input.result ?? byScore;
      if (result !== byScore && !input.overrideReason?.trim())
        throw new UnprocessableEntityException(
          `The score ${total.toFixed(1)} gives "${byScore}". Give the reason for "${result}".`,
        );
      const facts = await this.supplierFacts(
        ctx,
        supplierId,
        input.periodFrom ?? undefined,
        input.periodTo ?? undefined,
      );
      const today = await this.posting.today(trx, companyId);
      // Conditional suppliers are looked at again in half the time.
      const next = addMonths(
        today,
        result === 'conditional'
          ? Math.max(1, Math.round(s.supplier_review_months / 2))
          : s.supplier_review_months,
      );
      const number = await this.sequences.next(trx, companyId, 'supplier_evaluation');
      const row = await trx
        .insertInto('supplier_evaluations')
        .values({
          company_id: companyId,
          number,
          supplier_id: supplierId,
          kind:
            input.kind ?? (supplier.quality_status === 'not_evaluated' ? 'initial' : 'periodic'),
          period_from: facts.period_from,
          period_to: facts.period_to,
          scores: JSON.stringify(scores),
          metrics: JSON.stringify(facts.metrics),
          total_score: total.toFixed(2),
          result,
          override_reason: result !== byScore ? input.overrideReason!.trim() : null,
          notes: input.notes ?? null,
          next_review: next,
          evaluated_by: ctx.user!.id,
          evaluated_on: today,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('suppliers')
        .set({
          quality_status: result,
          quality_score: total.toFixed(2),
          quality_evaluated_on: today,
          quality_next_review: next,
          updated_at: new Date(),
        })
        .where('id', '=', supplierId)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'supplier.quality_evaluated',
        entityType: 'supplier',
        entityId: supplierId,
        before: { quality_status: supplier.quality_status },
        after: { number, total: total.toFixed(2), result },
      });
      await emitEvent(trx, {
        companyId,
        type: 'quality.supplier_evaluated',
        aggregateType: 'supplier',
        aggregateId: supplierId,
        payload: { number, result, score: total.toFixed(2) },
      });
      if (result === 'disapproved' && supplier.quality_status !== 'disapproved')
        await this.notifications.notify(trx, {
          userIds: await usersWithPermission(trx, companyId, 'procurement.orders.manage'),
          companyId,
          type: 'quality.supplier_disapproved',
          title: `${supplier.code} ${supplier.name} is disapproved by Quality (${row.number})`,
          link: `/suppliers/${supplierId}`,
        });
    });
    return this.supplierFacts(ctx, supplierId);
  }

  /**
   * Quality's view of a supplier for a new purchase order. Blocks a
   * disapproved supplier when the setting says so, otherwise returns the
   * flag to show. Called by purchase orders.
   */
  async supplierCheck(executor: Kysely<DB>, companyId: string, supplierId: string) {
    const s = await executor
      .selectFrom('suppliers')
      .select(['code', 'name', 'quality_status', 'quality_score', 'quality_next_review'])
      .where('id', '=', supplierId)
      .executeTakeFirst();
    if (!s) return null;
    const settings = await ensureQuality(executor, companyId);
    if (s.quality_status === 'disapproved' && settings.po_disapproved_supplier === 'block')
      throw new UnprocessableEntityException(
        `${s.name} is disapproved by Quality. Ask the Quality Manager to re-evaluate the supplier before ordering.`,
      );
    return qualityFlag(s.quality_status, s.quality_next_review);
  }

  // -------------------------------------------------------------------------
  // Reminders (daily job 'quality.reminders')
  // -------------------------------------------------------------------------

  async reminders(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const s = await ensureQuality(trx, companyId);
      const today = await this.posting.today(trx, companyId);
      const quality = await usersWithPermission(trx, companyId, 'quality.manage');
      const sent: Record<string, number> = {};
      const once = async (
        entityType: string,
        entityId: string,
        key: string,
        msg: { userIds: (string | null)[]; title: string; link: string; email?: boolean },
      ) => {
        const ins = await trx
          .insertInto('quality_reminders')
          .values({
            company_id: companyId,
            entity_type: entityType,
            entity_id: entityId,
            reminder_key: key,
          })
          .onConflict((oc) => oc.doNothing())
          .returning('entity_id')
          .executeTakeFirst();
        if (!ins) return;
        await this.notifications.notify(trx, {
          userIds: msg.userIds.filter((u): u is string => !!u),
          companyId,
          type: `quality.${entityType}_reminder`,
          title: msg.title,
          link: msg.link,
          email: msg.email ?? false,
        });
        sent[entityType] = (sent[entityType] ?? 0) + 1;
      };

      // Certificates: expiry at each warning threshold, and once expired.
      const thresholds = [...s.cert_warn_days].sort((a, b) => b - a);
      const certs = await trx
        .selectFrom('certificates')
        .selectAll()
        .where('company_id', '=', companyId)
        .where('status', '=', 'active')
        .execute();
      for (const c of certs) {
        const who = [...quality, c.owner_id];
        if (c.expires_on) {
          const left = daysBetween(today, String(c.expires_on));
          if (left < 0)
            await once('certificate', c.id, `expired:${c.expires_on}`, {
              userIds: who,
              title: `${c.standard} certificate ${c.code} expired on ${c.expires_on}`,
              link: `/certificates/${c.id}`,
              email: true,
            });
          else {
            const step = thresholds.filter((d) => left <= d).pop();
            if (step !== undefined)
              await once('certificate', c.id, `expiry:${c.expires_on}:${step}`, {
                userIds: who,
                title: `${c.standard} certificate ${c.code} expires in ${left} days (${c.expires_on})`,
                link: `/certificates/${c.id}`,
                email: true,
              });
          }
        }
        if (c.next_surveillance) {
          const left = daysBetween(today, String(c.next_surveillance));
          if (left <= s.surveillance_warn_days)
            await once('certificate_surveillance', c.id, `surveillance:${c.next_surveillance}`, {
              userIds: who,
              title: `${c.standard} surveillance audit due ${c.next_surveillance}: book it with ${c.issuer ?? 'the certification body'}`,
              link: `/certificates/${c.id}`,
              email: true,
            });
        }
      }

      // Documents due for their periodic review.
      const docs = await trx
        .selectFrom('qms_documents')
        .select(['id', 'code', 'title', 'next_review', 'owner_id'])
        .where('company_id', '=', companyId)
        .where('status', '=', 'effective')
        .where('next_review', '<=', addDays(today, s.doc_review_warn_days))
        .execute();
      for (const d of docs)
        await once('qms_document', d.id, `review:${d.next_review}`, {
          userIds: [d.owner_id, ...quality],
          title: `${d.code} ${d.title} is due for review on ${d.next_review}`,
          link: `/quality-documents/${d.id}`,
        });

      // CAPAs past their due date, and effectiveness checks due.
      const capas = await trx
        .selectFrom('capas')
        .select(['id', 'number', 'title', 'due_date', 'owner_id', 'status', 'effectiveness_due'])
        .where('company_id', '=', companyId)
        .where((eb) =>
          eb.or([
            eb.and([eb('status', 'in', ['open', 'in_progress']), eb('due_date', '<', today)]),
            eb.and([eb('status', '=', 'verification'), eb('effectiveness_due', '<=', today)]),
          ]),
        )
        .execute();
      for (const c of capas)
        if (c.status === 'verification')
          await once('capa', c.id, `verify:${c.effectiveness_due}`, {
            userIds: quality,
            title: `${c.number}: effectiveness check due ${c.effectiveness_due}`,
            link: `/capas/${c.id}`,
          });
        else
          await once('capa', c.id, `overdue:${c.due_date}`, {
            userIds: [c.owner_id, ...quality],
            title: `${c.number} ${c.title} is overdue (due ${c.due_date})`,
            link: `/capas/${c.id}`,
            email: true,
          });

      // Audits coming up.
      const audits = await trx
        .selectFrom('quality_audits')
        .select(['id', 'number', 'title', 'planned_date', 'lead_auditor_id', 'auditee_id'])
        .where('company_id', '=', companyId)
        .where('status', '=', 'planned')
        .where('planned_date', '<=', addDays(today, s.audit_warn_days))
        .execute();
      for (const a of audits)
        await once('quality_audit', a.id, `planned:${a.planned_date}`, {
          userIds: [a.lead_auditor_id, a.auditee_id, ...quality],
          title: `${a.number} ${a.title} on ${a.planned_date}`,
          link: `/quality-audits/${a.id}`,
        });

      // Suppliers due for re-evaluation.
      const suppliers = await trx
        .selectFrom('suppliers')
        .select(['id', 'code', 'name', 'quality_next_review'])
        .where('company_id', '=', companyId)
        .where('status', '!=', 'blocked')
        .where('quality_next_review', '<=', today)
        .execute();
      for (const sp of suppliers)
        await once('supplier', sp.id, `review:${sp.quality_next_review}`, {
          userIds: quality,
          title: `${sp.code} ${sp.name} is due for re-evaluation`,
          link: `/supplier-ratings`,
        });
      return { sent };
    });
  }

  // -------------------------------------------------------------------------

  private async own(
    executor: Kysely<DB>,
    table: 'products' | 'suppliers' | 'certificates',
    id: string,
    companyId: string,
    label: string,
  ) {
    const row = await executor
      .selectFrom(table)
      .select('id')
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!row) throw new UnprocessableEntityException(`Unknown ${label}`);
  }

  private async checkUser(trx: Kysely<DB>, userId: string) {
    const u = await trx
      .selectFrom('users')
      .select('id')
      .where('id', '=', userId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (!u) throw new UnprocessableEntityException('Unknown or inactive user');
  }
}

/** valid / expiring (90 days) / expired, or the status when not active. */
export function validity(
  c: { status: string; expires_on: string | null },
  today: string,
): 'valid' | 'expiring' | 'expired' | 'no_expiry' | 'suspended' | 'withdrawn' | 'superseded' {
  if (c.status !== 'active') return c.status as 'suspended';
  if (!c.expires_on) return 'no_expiry';
  const left = daysBetween(today, String(c.expires_on));
  return left < 0 ? 'expired' : left <= 90 ? 'expiring' : 'valid';
}

/** What a buyer sees about a supplier's quality status on a PO. */
export function qualityFlag(status: SupplierQualityStatus, nextReview: string | null) {
  const message =
    status === 'approved'
      ? null
      : status === 'conditional'
        ? 'Conditionally approved by Quality: check the evaluation conditions'
        : status === 'disapproved'
          ? 'Disapproved by Quality'
          : 'Not yet evaluated by Quality';
  return { quality_status: status, quality_next_review: nextReview, message };
}
