import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, InvoiceStatus } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { isUuid, likePattern } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { DocumentsService } from '../documents/documents.service';
import { SequencesService, dealNoFor } from '../organization/sequences.service';
import { ProjectsService } from '../projects/projects.service';
import { fxToBase } from '../procurement/suppliers.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { renderInvoicePdf } from './invoice-pdf';
import { PostingService, type PostingLine } from './posting.service';
import { lineAmounts, settleInvoice, toBase } from './settlement';

export interface InvoiceLineInput {
  description: string;
  quantity: string;
  uom?: string | null;
  unitPrice: string;
  taxCodeId?: string | null;
  accountId?: string | null;
  projectId?: string | null;
  wbsId?: string | null;
  salesOrderLineId?: string | null;
}

export interface InvoiceInput {
  customerId?: string;
  salesOrderId?: string | null;
  projectId?: string | null;
  invoiceDate?: string | null;
  dueDate?: string | null;
  currency?: string;
  fxRate?: string | null;
  emirate?: string | null;
  customerReference?: string | null;
  paymentTerms?: string | null;
  notes?: string | null;
  reason?: string | null;
  lines?: InvoiceLineInput[];
}

type Invoice = Awaited<ReturnType<InvoicesService['lock']>>;

/**
 * Customer invoices and credit notes (accounts receivable).
 *
 * An invoice is prepared as a draft (by hand, from a sales order's
 * uninvoiced quantities, or from a project billing milestone) and posted:
 * posting gives it the next tax invoice number, posts Dr receivable / Cr
 * revenue and VAT output, and stores the PDF. A posted invoice is never
 * edited; it is corrected with a credit note, which is approved
 * ('credit_note') before it posts and is applied to the invoice it credits.
 */
@Injectable()
export class InvoicesService implements OnModuleInit {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly posting: PostingService,
    private readonly projects: ProjectsService,
    private readonly documents: DocumentsService,
    private readonly salesSettings: SalesSettingsService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('credit_note', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const cn = await trx
        .selectFrom('customer_invoices')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!cn || cn.status !== 'pending_approval' || cn.approval_round !== outcome.revision) return;
      const status: InvoiceStatus =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('customer_invoices')
        .set({ status, updated_at: new Date() })
        .where('id', '=', cn.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `credit_note.${outcome.status}`,
        entityType: 'customer_invoice',
        entityId: cn.id,
        after: { status, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  list(
    ctx: RequestContext,
    f: {
      status?: string;
      kind?: string;
      customerId?: string;
      projectId?: string;
      search?: string;
      open?: boolean;
    },
  ) {
    let q = this.db
      .selectFrom('customer_invoices as i')
      .innerJoin('customers as c', 'c.id', 'i.customer_id')
      .leftJoin('projects as p', 'p.id', 'i.project_id')
      .selectAll('i')
      .select(['c.name as customer_name', 'c.code as customer_code', 'p.code as project_code'])
      .where('i.company_id', '=', ctx.companyId!)
      .orderBy('i.invoice_date', 'desc')
      .orderBy('i.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('i.status', '=', f.status as InvoiceStatus);
    if (f.kind) q = q.where('i.kind', '=', f.kind as never);
    if (f.customerId) q = q.where('i.customer_id', '=', f.customerId);
    if (f.projectId) q = q.where('i.project_id', '=', f.projectId);
    if (f.open) q = q.where('i.status', 'in', ['posted', 'partially_paid']);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('i.number', 'ilike', like),
          eb('c.name', 'ilike', like),
          eb('i.customer_reference', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const inv = await this.db
      .selectFrom('customer_invoices as i')
      .innerJoin('customers as c', 'c.id', 'i.customer_id')
      .leftJoin('projects as p', 'p.id', 'i.project_id')
      .leftJoin('sales_orders as so', 'so.id', 'i.sales_order_id')
      .leftJoin('customer_invoices as o', 'o.id', 'i.original_invoice_id')
      .leftJoin('project_milestones as m', 'm.id', 'i.milestone_id')
      .leftJoin('journals as j', 'j.id', 'i.journal_id')
      .selectAll('i')
      .select([
        'c.name as customer_name',
        'c.code as customer_code',
        'c.vat_trn as customer_vat_trn',
        'p.code as project_code',
        'so.number as sales_order_number',
        'o.number as original_invoice_number',
        'm.name as milestone_name',
        'j.number as journal_number',
      ])
      .where('i.id', '=', id)
      .where('i.company_id', '=', companyId)
      .executeTakeFirst();
    if (!inv) throw new NotFoundException('Invoice not found');
    const lines = await this.db
      .selectFrom('customer_invoice_lines as l')
      .innerJoin('tax_codes as t', 't.id', 'l.tax_code_id')
      .innerJoin('accounts as a', 'a.id', 'l.account_id')
      .leftJoin('projects as p', 'p.id', 'l.project_id')
      .leftJoin('project_wbs as w', 'w.id', 'l.wbs_id')
      .selectAll('l')
      .select([
        't.code as tax_code',
        't.rate as vat_rate',
        'a.code as account_code',
        'a.name as account_name',
        'p.code as project_code',
        'w.code as wbs_code',
      ])
      .where('l.invoice_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    const allocations = await this.db
      .selectFrom('payment_allocations as pa')
      .leftJoin('payments as pay', 'pay.id', 'pa.payment_id')
      .leftJoin('customer_invoices as cn', 'cn.id', 'pa.credit_note_id')
      .leftJoin('customer_invoices as inv', 'inv.id', 'pa.invoice_id')
      .select([
        'pa.id',
        'pa.amount',
        'pa.applied',
        'pa.created_at',
        'pay.id as payment_id',
        'pay.number as payment_number',
        'pay.payment_date',
        'cn.id as credit_note_id',
        'cn.number as credit_note_number',
        'inv.id as invoice_id',
        'inv.number as invoice_number',
      ])
      .where((eb) => eb.or([eb('pa.invoice_id', '=', id), eb('pa.credit_note_id', '=', id)]))
      .where('pa.applied', '=', true)
      .orderBy('pa.created_at')
      .execute();
    const credits = await this.db
      .selectFrom('customer_invoices')
      .select(['id', 'number', 'status', 'total'])
      .where('original_invoice_id', '=', id)
      .execute();
    return {
      ...inv,
      balance: new Decimal(inv.total).minus(inv.amount_paid).toFixed(2),
      lines,
      allocations,
      credit_notes: credits,
      approval: await this.approvals.summary(companyId, inv.approval_request_id),
    };
  }

  // -------------------------------------------------------------------------
  // Create
  // -------------------------------------------------------------------------

  async create(ctx: RequestContext, input: InvoiceInput & { customerId: string }) {
    const id = await this.db
      .transaction()
      .execute((trx) => this.createIn(trx, ctx, 'invoice', input));
    return this.get(ctx, id);
  }

  /** Draft invoice for what a sales order has delivered (or ordered) but not yet invoiced. */
  async fromSalesOrder(
    ctx: RequestContext,
    salesOrderId: string,
    opts: { basis?: 'delivered' | 'ordered'; lineIds?: string[]; goodsIssueId?: string | null },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const so = await trx
        .selectFrom('sales_orders')
        .selectAll()
        .where('id', '=', salesOrderId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!so) throw new NotFoundException('Sales order not found');
      if (so.status === 'cancelled') throw new ConflictException('The sales order is cancelled');
      const soLines = await trx
        .selectFrom('sales_order_lines')
        .selectAll()
        .where('sales_order_id', '=', so.id)
        .orderBy('line_no')
        .execute();
      const basis = opts.basis ?? 'ordered';
      const lines: InvoiceLineInput[] = [];
      let gross = new Decimal(0);
      for (const l of soLines) {
        if (opts.lineIds && !opts.lineIds.includes(l.id)) continue;
        const cap = basis === 'delivered' ? new Decimal(l.delivered_qty) : new Decimal(l.quantity);
        const qty = cap.minus(l.invoiced_qty);
        if (qty.lte(0) || new Decimal(l.unit_price).isZero()) continue;
        lines.push({
          description: [l.model, l.description].filter(Boolean).join(' – '),
          quantity: qty.toString(),
          uom: l.uom,
          unitPrice: l.unit_price,
          salesOrderLineId: l.id,
        });
        gross = gross.plus(qty.times(l.unit_price));
      }
      if (!lines.length)
        throw new UnprocessableEntityException('Nothing left to invoice on this order');
      // The order's project discount, in proportion to what is invoiced now.
      if (new Decimal(so.discount_amount).gt(0) && new Decimal(so.subtotal).gt(0)) {
        const share = new Decimal(so.discount_amount)
          .times(gross)
          .div(so.subtotal)
          .toDecimalPlaces(2);
        if (share.gt(0))
          lines.push({
            description: 'Special project discount',
            quantity: '1',
            unitPrice: share.neg().toFixed(2),
          });
      }
      const projectId = await this.posting.projectFor(trx, companyId, {
        projectReference: so.project_reference,
        salesOrderId: so.id,
      });
      if (opts.goodsIssueId) {
        const gi = await trx
          .selectFrom('goods_issues')
          .select('sales_order_id')
          .where('id', '=', opts.goodsIssueId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!gi || gi.sales_order_id !== so.id)
          throw new UnprocessableEntityException('That delivery note is not on this order');
      }
      const invId = await this.createIn(trx, ctx, 'invoice', {
        customerId: so.customer_id,
        salesOrderId: so.id,
        projectId,
        currency: so.currency,
        customerReference: so.customer_po_number,
        paymentTerms: so.payment_terms,
        lines,
      });
      if (opts.goodsIssueId)
        await trx
          .updateTable('customer_invoices')
          .set({ goods_issue_id: opts.goodsIssueId })
          .where('id', '=', invId)
          .execute();
      return invId;
    });
    return this.get(ctx, id);
  }

  /** Draft invoice for a project billing milestone. */
  async fromMilestone(ctx: RequestContext, milestoneId: string) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const { milestone: m, amount } = await this.projects.milestoneForInvoice(
        trx,
        companyId,
        milestoneId,
      );
      const so = m.sales_order_id
        ? await trx
            .selectFrom('sales_orders')
            .select(['customer_po_number', 'payment_terms', 'currency'])
            .where('id', '=', m.sales_order_id)
            .executeTakeFirst()
        : undefined;
      const invoiceId = await this.createIn(trx, ctx, 'invoice', {
        customerId: m.customer_id!,
        salesOrderId: m.sales_order_id,
        projectId: m.project_id,
        customerReference: so?.customer_po_number ?? null,
        paymentTerms: so?.payment_terms ?? null,
        lines: [
          {
            description: `${m.project_name} (${m.project_code}): ${m.name}${m.billing_pct ? ` – ${Number(m.billing_pct)}% of contract value` : ''}`,
            quantity: '1',
            unitPrice: amount.toFixed(2),
            projectId: m.project_id,
            wbsId: m.wbs_id,
          },
        ],
      });
      await trx
        .updateTable('customer_invoices')
        // A delivery milestone's invoice bills the signed delivery note.
        .set({ milestone_id: m.id, goods_issue_id: m.proof_goods_issue_id })
        .where('id', '=', invoiceId)
        .execute();
      await this.projects.linkMilestoneInvoice(trx, m.id, invoiceId);
      return invoiceId;
    });
    return this.get(ctx, id);
  }

  /** Draft credit note against a posted invoice (whole invoice unless lines are given). */
  async creditNote(
    ctx: RequestContext,
    invoiceId: string,
    input: { reason: string; lines?: InvoiceLineInput[] },
  ) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const inv = await this.lock(trx, companyId, invoiceId);
      if (inv.kind !== 'invoice' || !['posted', 'partially_paid', 'paid'].includes(inv.status))
        throw new ConflictException('Credit notes are raised against a posted invoice');
      const lines =
        input.lines ??
        (await this.lines(trx, invoiceId)).map((l) => ({
          description: l.description,
          quantity: l.quantity,
          uom: l.uom,
          unitPrice: l.unit_price,
          taxCodeId: l.tax_code_id,
          accountId: l.account_id,
          projectId: l.project_id,
          wbsId: l.wbs_id,
          salesOrderLineId: l.sales_order_line_id,
        }));
      const cnId = await this.createIn(trx, ctx, 'credit_note', {
        customerId: inv.customer_id,
        salesOrderId: inv.sales_order_id,
        projectId: inv.project_id,
        currency: inv.currency,
        fxRate: inv.fx_rate,
        emirate: inv.emirate,
        customerReference: inv.customer_reference,
        reason: input.reason,
        lines,
      });
      await trx
        .updateTable('customer_invoices')
        .set({ original_invoice_id: inv.id })
        .where('id', '=', cnId)
        .execute();
      const cn = await this.lock(trx, companyId, cnId);
      if (new Decimal(cn.total).gt(inv.total))
        throw new UnprocessableEntityException('A credit note cannot exceed the invoice');
      return cnId;
    });
    return this.get(ctx, id);
  }

  private async createIn(
    trx: Kysely<DB>,
    ctx: RequestContext,
    kind: 'invoice' | 'credit_note',
    input: InvoiceInput & { customerId: string },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(trx, companyId);
    const customer = await trx
      .selectFrom('customers')
      .select(['id', 'status', 'name', 'currency', 'payment_terms'])
      .where('id', '=', input.customerId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!customer) throw new UnprocessableEntityException('Unknown customer');
    if (customer.status === 'inactive')
      throw new UnprocessableEntityException(`${customer.name} is inactive`);
    if (input.projectId) await this.projects.assertOpenProject(trx, companyId, input.projectId);
    const settings = await this.posting.settings(trx, companyId);
    const currency = input.currency ?? customer.currency ?? 'AED';
    const fx =
      input.fxRate ?? (await this.fx(trx, companyId, currency, input.invoiceDate ?? undefined));
    const row = await trx
      .insertInto('customer_invoices')
      .values({
        company_id: companyId,
        kind,
        customer_id: customer.id,
        sales_order_id: input.salesOrderId ?? null,
        project_id: input.projectId ?? null,
        ...(input.invoiceDate && { invoice_date: input.invoiceDate }),
        due_date: input.dueDate ?? null,
        currency,
        fx_rate: fx,
        emirate: input.emirate ?? settings.default_emirate,
        customer_reference: input.customerReference ?? null,
        payment_terms: input.paymentTerms ?? customer.payment_terms,
        notes: input.notes ?? null,
        reason: input.reason ?? null,
        created_by: ctx.user!.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const inv = await this.lock(trx, companyId, row.id);
    await this.writeLines(trx, inv, input.lines ?? []);
    await this.audit.record(trx, ctx, {
      action: `${kind}.created`,
      entityType: 'customer_invoice',
      entityId: row.id,
      after: {
        customer: customer.name,
        lines: input.lines?.length ?? 0,
        sales_order_id: input.salesOrderId ?? null,
      },
    });
    return row.id;
  }

  async update(ctx: RequestContext, id: string, input: InvoiceInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const inv = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected', 'approved'].includes(inv.status))
        throw new ConflictException(
          `A ${inv.status.replace('_', ' ')} ${this.label(inv)} cannot be edited`,
        );
      if (input.customerId && input.customerId !== inv.customer_id) {
        if (inv.sales_order_id || inv.original_invoice_id)
          throw new ConflictException('The customer comes from the order or invoice');
        const c = await trx
          .selectFrom('customers')
          .select('id')
          .where('id', '=', input.customerId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!c) throw new UnprocessableEntityException('Unknown customer');
      }
      if (input.projectId) await this.projects.assertOpenProject(trx, companyId, input.projectId);
      const set = {
        ...(input.customerId !== undefined && { customer_id: input.customerId }),
        ...(input.projectId !== undefined && { project_id: input.projectId }),
        ...(input.invoiceDate && { invoice_date: input.invoiceDate }),
        ...(input.dueDate !== undefined && { due_date: input.dueDate }),
        ...(input.currency !== undefined && { currency: input.currency }),
        ...(input.fxRate && { fx_rate: input.fxRate }),
        ...(input.emirate !== undefined && { emirate: input.emirate }),
        ...(input.customerReference !== undefined && {
          customer_reference: input.customerReference,
        }),
        ...(input.paymentTerms !== undefined && { payment_terms: input.paymentTerms }),
        ...(input.notes !== undefined && { notes: input.notes }),
        ...(input.reason !== undefined && { reason: input.reason }),
        // A credit note changed after approval needs approval again.
        status: 'draft' as const,
        updated_at: new Date(),
      };
      if (input.currency && input.currency !== inv.currency && !input.fxRate)
        set.fx_rate = await this.fx(trx, companyId, input.currency);
      await trx.updateTable('customer_invoices').set(set).where('id', '=', id).execute();
      const current = await this.lock(trx, companyId, id);
      if (input.lines) await this.writeLines(trx, current, input.lines);
      else await this.recalc(trx, current);
      await this.audit.record(trx, ctx, {
        action: `${inv.kind}.updated`,
        entityType: 'customer_invoice',
        entityId: id,
        after: { ...set, updated_at: undefined, lines: input.lines?.length },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Approve (credit notes), post, cancel
  // -------------------------------------------------------------------------

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const cn = await this.lock(trx, companyId, id);
      if (cn.kind !== 'credit_note')
        throw new ConflictException('Invoices are posted directly; only credit notes are approved');
      if (!['draft', 'rejected'].includes(cn.status))
        throw new ConflictException(`This credit note is ${cn.status}`);
      const lines = await this.lines(trx, id);
      if (!lines.length) throw new UnprocessableEntityException('Add at least one line first');
      const round = cn.approval_round + 1;
      const customer = await trx
        .selectFrom('customers')
        .select('name')
        .where('id', '=', cn.customer_id)
        .executeTakeFirstOrThrow();
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'credit_note',
          documentId: id,
          documentNumber: null,
          revision: round,
          title: `Credit note to ${customer.name}${cn.reason ? `: ${cn.reason}` : ''}`,
          amount: new Decimal(cn.total_base).toFixed(2),
          currency: 'AED',
          materialFields: this.materialFields(cn, lines),
        },
        trx,
      );
      await trx
        .updateTable('customer_invoices')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'credit_note.submitted',
        entityType: 'customer_invoice',
        entityId: id,
        after: { round, request_id: request.id, amount_base: cn.total_base },
      });
    });
    return this.get(ctx, id);
  }

  async withdraw(ctx: RequestContext, id: string) {
    const cn = await this.lock(this.db, ctx.companyId!, id);
    if (cn.status !== 'pending_approval' || !cn.approval_request_id)
      throw new ConflictException('Only a credit note waiting for approval can be withdrawn');
    await this.approvals.cancel(ctx, cn.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  /**
   * Let a project invoice through without a milestone (an exception to
   * milestone billing). A project manager gives the reason; it cannot be the
   * person who drafted the invoice.
   */
  async allowWithoutMilestone(ctx: RequestContext, id: string, reason: string) {
    await this.db.transaction().execute(async (trx) => {
      const inv = await this.lock(trx, ctx.companyId!, id);
      if (inv.kind !== 'invoice' || inv.status !== 'draft')
        throw new ConflictException('Only a draft invoice can be allowed');
      if (inv.milestone_id) throw new ConflictException('This invoice bills a milestone');
      if (inv.created_by === ctx.user!.id)
        throw new ForbiddenException('Someone other than the person who drafted it must allow it');
      await trx
        .updateTable('customer_invoices')
        .set({
          milestone_exception: reason,
          milestone_exception_by: ctx.user!.id,
          milestone_exception_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'invoice.milestone_exception',
        entityType: 'customer_invoice',
        entityId: id,
        after: { reason },
      });
    });
    return this.get(ctx, id);
  }

  async post(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const inv = await this.lock(trx, companyId, id);
      const credit = inv.kind === 'credit_note';
      if (credit ? inv.status !== 'approved' : inv.status !== 'draft')
        throw new ConflictException(
          credit
            ? 'Only an approved credit note can be posted'
            : `This invoice is ${inv.status.replace('_', ' ')}`,
        );
      const lines = await this.lines(trx, id);
      if (!lines.length) throw new UnprocessableEntityException('Add at least one line first');
      if (!credit && !inv.milestone_id && !inv.milestone_exception) {
        // Project work is billed from milestones marked done (docs/standards.md).
        const projectId = await this.projects.projectOfInvoice(trx, inv);
        if (projectId && (await this.projects.billsByMilestone(trx, projectId)))
          throw new ConflictException(
            'This order is a project billed by milestones: invoice a milestone marked done, or ask the project manager to allow this invoice',
          );
      }
      if (new Decimal(inv.total).lte(0))
        throw new UnprocessableEntityException(`The ${this.label(inv)} total must be above zero`);
      if (!credit) await this.checkContractCap(trx, inv);
      // Milestones earned before delivery are billing in advance, not sales
      // (docs/assumptions.md): their net waits on the liability account until
      // the project's delivery is proven.
      let deferRevenue = false;
      if (!credit) deferRevenue = await this.projects.isAdvanceBilling(trx, inv);
      else if (inv.original_invoice_id) {
        const orig = await trx
          .selectFrom('customer_invoices')
          .select(['revenue_deferred', 'revenue_released_at'])
          .where('id', '=', inv.original_invoice_id)
          .executeTakeFirst();
        deferRevenue = !!orig?.revenue_deferred && !orig.revenue_released_at;
      }
      if (credit) {
        const check = await this.approvals.check(
          companyId,
          'credit_note',
          id,
          this.materialFields(inv, lines),
          trx,
        );
        if (!check.approved)
          throw new ConflictException(
            check.reason === 'changed_since_approval'
              ? 'The credit note changed after approval; submit it again'
              : `The credit note is not approved (${check.reason.replace(/_/g, ' ')})`,
          );
      }
      const customer = await trx
        .selectFrom('customers')
        .select(['id', 'name', 'vat_trn'])
        .where('id', '=', inv.customer_id)
        .executeTakeFirstOrThrow();
      const settings = await this.posting.settings(trx, companyId);
      const deal = await this.dealOf(trx, inv);
      const number = await this.sequences.next(
        trx,
        companyId,
        credit ? 'credit_note' : 'customer_invoice',
        new Date(),
        deal,
      );
      const dueDate = inv.due_date ?? addDays(inv.invoice_date, settings.customer_terms_days);

      // Journal: Dr receivable / Cr revenue and VAT (credit notes the other way round).
      const fx = new Decimal(inv.fx_rate);
      const side = (amount: Decimal, natural: 'debit' | 'credit') => {
        const flip = credit ? (natural === 'debit' ? 'credit' : 'debit') : natural;
        return { [flip]: amount } as { debit?: Decimal; credit?: Decimal };
      };
      const glLines: PostingLine[] = [];
      let base = new Decimal(0);
      for (const l of lines) {
        const net = toBase(l.line_total, fx);
        const vat = toBase(l.vat_amount, fx);
        base = base.plus(net).plus(vat);
        glLines.push({
          account: deferRevenue ? { key: 'billing_in_advance' } : l.account_id,
          ...side(net, 'credit'),
          description: l.description,
          projectId: l.project_id ?? inv.project_id,
          wbsId: l.wbs_id,
          taxCodeId: l.tax_code_id,
          currency: inv.currency,
          amountCurrency: l.line_total,
          fxRate: fx,
        });
        if (!vat.isZero())
          glLines.push({
            account: { key: 'vat_output' },
            ...side(vat, 'credit'),
            description: `VAT: ${l.description}`.slice(0, 300),
            taxCodeId: l.tax_code_id,
            isTax: true,
            currency: inv.currency,
            amountCurrency: l.vat_amount,
            fxRate: fx,
          });
      }
      // Retention (docs/assumptions.md): on a milestone invoice of a project
      // that holds retention, that share of the total is a separate
      // receivable, not due until it is released after the DLP.
      const retention = credit ? new Decimal(0) : await this.retentionFor(trx, inv);
      const retentionBase = toBase(retention.toFixed(2), fx);
      if (retention.gt(0))
        glLines.unshift({
          account: { key: 'retention_receivable' },
          debit: retentionBase,
          description: `Retention held: ${number}`,
          partyType: 'customer',
          partyId: customer.id,
          projectId: inv.project_id,
          currency: inv.currency,
          amountCurrency: retention.toFixed(2),
          fxRate: fx,
        });
      glLines.unshift({
        account: { key: 'receivable' },
        ...side(base.minus(retentionBase), 'debit'),
        description: `${customer.name}: ${number}`,
        partyType: 'customer',
        partyId: customer.id,
        projectId: inv.project_id,
        currency: inv.currency,
        amountCurrency: new Decimal(inv.total).minus(retention).toFixed(2),
        fxRate: fx,
      });
      const journal = await this.posting.post(trx, ctx, {
        date: inv.invoice_date,
        sourceType: 'customer_invoice',
        sourceId: id,
        sourceNumber: number,
        description: `${credit ? 'Credit note' : 'Invoice'} ${number}: ${customer.name}`,
        reference: inv.customer_reference,
        lines: glLines,
      });
      await trx
        .updateTable('customer_invoices')
        .set({
          number,
          status: 'posted',
          due_date: dueDate,
          customer_trn: customer.vat_trn,
          total_base: base.toFixed(2),
          journal_id: journal?.id ?? null,
          revenue_deferred: deferRevenue,
          retention_amount: retention.toFixed(2),
          posted_at: new Date(),
          posted_by: ctx.user!.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      for (const l of lines)
        if (l.sales_order_line_id) {
          const delta = credit ? new Decimal(l.quantity).neg() : new Decimal(l.quantity);
          await trx
            .updateTable('sales_order_lines')
            .set((eb) => ({ invoiced_qty: eb('invoiced_qty', '+', delta.toString()) }))
            .where('id', '=', l.sales_order_line_id)
            .execute();
        }
      // A credit note settles the invoice it credits, as far as it is open.
      if (credit && inv.original_invoice_id) {
        const orig = await this.lock(trx, companyId, inv.original_invoice_id);
        // Crediting an invoice that holds retention: the held part comes back
        // to the receivable first, so the credit can settle it.
        if (new Decimal(orig.retention_amount).gt(0) && !orig.retention_released_at) {
          await this.releaseHeld(trx, ctx, orig, `Retention reversed by ${number}`);
          orig.retention_released_at = new Date();
        }
        const open = new Decimal(orig.total).minus(orig.amount_paid);
        const apply = Decimal.min(open, inv.total);
        if (apply.gt(0)) {
          await trx
            .insertInto('payment_allocations')
            .values({
              company_id: companyId,
              credit_note_id: id,
              invoice_id: orig.id,
              amount: apply.toFixed(2),
              applied: true,
            })
            .execute();
          await settleInvoice(trx, orig.id, apply);
          await settleInvoice(trx, id, apply);
        }
      }
      await this.audit.record(trx, ctx, {
        action: `${inv.kind}.posted`,
        entityType: 'customer_invoice',
        entityId: id,
        after: { number, total: inv.total, total_base: base.toFixed(2), journal: journal?.number },
      });
      await emitEvent(trx, {
        companyId,
        type: `${inv.kind}.posted`,
        aggregateType: 'customer_invoice',
        aggregateId: id,
        payload: {
          number,
          customer_id: inv.customer_id,
          project_id: inv.project_id,
          total: inv.total,
          currency: inv.currency,
        },
      });
    });
    await this.storePdf(ctx, id);
    return this.get(ctx, id);
  }

  /**
   * An order is never billed beyond its contract (G1, 2026-12-05): posted
   * invoices less credit notes, plus this one, must stay within the contract
   * value (the project's, including approved variations, else the sales
   * order's net). Going over needs a variation order, not an override.
   */
  private async checkContractCap(
    trx: Kysely<DB>,
    inv: {
      id: string;
      project_id: string | null;
      sales_order_id: string | null;
      subtotal: string;
      currency: string;
    },
  ) {
    const projectId = await this.projects.projectOfInvoice(trx, inv);
    let contract: Decimal | null = null;
    let orderId = inv.sales_order_id;
    if (projectId) {
      const c = await this.projects.contractValue(trx, projectId);
      contract = c.value;
      orderId = orderId ?? c.salesOrderId;
    } else if (orderId) {
      const so = await trx
        .selectFrom('sales_orders')
        .select(['net_total', 'currency'])
        .where('id', '=', orderId)
        .executeTakeFirst();
      if (so && so.currency === inv.currency) contract = new Decimal(so.net_total);
    }
    if (contract === null || contract.lte(0)) return;
    const rows = await trx
      .selectFrom('customer_invoices')
      .select(['kind', 'subtotal'])
      .where('id', '!=', inv.id)
      .where('currency', '=', inv.currency)
      .where('status', 'in', ['posted', 'partially_paid', 'paid'])
      .where((eb) =>
        eb.or([
          ...(projectId ? [eb('project_id', '=', projectId)] : []),
          ...(orderId ? [eb('sales_order_id', '=', orderId)] : []),
        ]),
      )
      .execute();
    const billed = rows.reduce(
      (n, r) => (r.kind === 'credit_note' ? n.minus(r.subtotal) : n.plus(r.subtotal)),
      new Decimal(0),
    );
    const after = billed.plus(inv.subtotal);
    if (after.gt(contract.plus('0.01'))) {
      const f = (d: Decimal) =>
        d
          .toNumber()
          .toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      throw new ConflictException(
        `This invoice would bill ${inv.currency} ${f(after)} against a contract of ${inv.currency} ${f(contract)} ` +
          `(already billed ${inv.currency} ${f(billed)}). Approve a variation order or issue a credit note first.`,
      );
    }
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const inv = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'rejected', 'approved'].includes(inv.status))
        throw new ConflictException(
          inv.status === 'pending_approval'
            ? 'Withdraw it from approval first'
            : `A posted ${this.label(inv)} is corrected with a credit note, not cancelled`,
        );
      await trx
        .updateTable('customer_invoices')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      if (inv.milestone_id) await this.projects.linkMilestoneInvoice(trx, inv.milestone_id, null);
      await this.audit.record(trx, ctx, {
        action: `${inv.kind}.cancelled`,
        entityType: 'customer_invoice',
        entityId: id,
      });
    });
    return this.get(ctx, id);
  }

  async pdf(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const inv = await this.get(ctx, id);
    const company = await this.db
      .selectFrom('companies')
      .select(['legal_name', 'vat_trn', 'address'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const customer = await this.db
      .selectFrom('customers')
      .select(['code', 'name', 'vat_trn', 'billing_address'])
      .where('id', '=', inv.customer_id)
      .executeTakeFirstOrThrow();
    const settings = await this.posting.settings(this.db, companyId);
    const buffer = await renderInvoicePdf({
      watermark: ['posted', 'partially_paid', 'paid'].includes(inv.status)
        ? null
        : inv.status === 'cancelled'
          ? 'CANCELLED'
          : 'DRAFT',
      company,
      invoice: {
        ...inv,
        kind: inv.kind,
        project_code: inv.project_code,
        sales_order_number: inv.sales_order_number,
        original_invoice_number: inv.original_invoice_number,
      },
      customer: { ...customer, vat_trn: inv.customer_trn ?? customer.vat_trn },
      lines: inv.lines.map((l) => ({ ...l, vat_rate: l.vat_rate })),
      footer: settings.invoice_footer,
      bankDetails: settings.bank_details,
    });
    return { buffer, fileName: `${inv.number ?? `draft-${inv.kind}`}.pdf` };
  }

  // -------------------------------------------------------------------------

  /**
   * The deal an invoice or credit note belongs to, from its sales order or
   * project; a credit note follows the invoice it credits.
   */
  private async dealOf(
    trx: Kysely<DB>,
    inv: {
      sales_order_id: string | null;
      project_id: string | null;
      original_invoice_id: string | null;
    },
  ): Promise<string | null> {
    const deal = await dealNoFor(trx, {
      salesOrderId: inv.sales_order_id,
      projectId: inv.project_id,
    });
    if (deal || !inv.original_invoice_id) return deal;
    const orig = await trx
      .selectFrom('customer_invoices')
      .select(['sales_order_id', 'project_id'])
      .where('id', '=', inv.original_invoice_id)
      .executeTakeFirst();
    return orig
      ? dealNoFor(trx, { salesOrderId: orig.sales_order_id, projectId: orig.project_id })
      : null;
  }

  private label(inv: { kind: string }) {
    return inv.kind === 'credit_note' ? 'credit note' : 'invoice';
  }

  /** Keep the issued PDF with the invoice (best effort: posting never fails on storage). */
  private async storePdf(ctx: RequestContext, id: string) {
    try {
      const { buffer, fileName } = await this.pdf(ctx, id);
      const doc = await this.documents.upload(
        ctx,
        { originalname: fileName, mimetype: 'application/pdf', size: buffer.length, buffer },
        { entityType: 'customer_invoice', entityId: id, category: 'tax_invoice' },
      );
      await this.db
        .updateTable('customer_invoices')
        .set({ document_id: doc.id })
        .where('id', '=', id)
        .execute();
    } catch (e) {
      this.logger.warn(`Could not store the PDF of invoice ${id}: ${(e as Error).message}`);
    }
  }

  private async fx(executor: Kysely<DB>, companyId: string, currency: string, onDate?: string) {
    return (await fxToBase(this.salesSettings, executor, companyId, currency, onDate)).toString();
  }

  private materialFields(
    inv: {
      customer_id: string;
      currency: string;
      fx_rate: string;
      invoice_date: string;
      original_invoice_id: string | null;
    },
    lines: {
      description: string;
      quantity: string;
      unit_price: string;
      tax_code_id: string;
      account_id: string;
    }[],
  ) {
    return {
      customer: inv.customer_id,
      currency: inv.currency,
      fx_rate: new Decimal(inv.fx_rate).toString(),
      date: inv.invoice_date,
      original: inv.original_invoice_id,
      lines: lines.map((l) => [
        l.description,
        new Decimal(l.quantity).toString(),
        new Decimal(l.unit_price).toString(),
        l.tax_code_id,
        l.account_id,
      ]),
    };
  }

  private lines(executor: Kysely<DB>, invoiceId: string) {
    return executor
      .selectFrom('customer_invoice_lines')
      .selectAll()
      .where('invoice_id', '=', invoiceId)
      .orderBy('line_no')
      .execute();
  }

  private async writeLines(trx: Kysely<DB>, inv: Invoice, lines: InvoiceLineInput[]) {
    const companyId = inv.company_id;
    const revenue = await this.posting.mapping(trx, companyId, 'revenue');
    const defaultTax = await this.posting.taxCode(trx, companyId, 'SR');
    const prepared = [];
    for (const [i, l] of lines.entries()) {
      const tax = l.taxCodeId
        ? await this.posting.taxCode(trx, companyId, l.taxCodeId)
        : defaultTax;
      if (tax.direction !== 'output')
        throw new UnprocessableEntityException(`Line ${i + 1}: ${tax.code} is a purchase tax code`);
      if (!tax.is_active)
        throw new UnprocessableEntityException(`Line ${i + 1}: ${tax.code} is inactive`);
      const accountId = l.accountId ?? revenue;
      const acc = await trx
        .selectFrom('accounts')
        .select(['code', 'type', 'is_postable', 'is_active'])
        .where('id', '=', accountId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!acc || !acc.is_postable || !acc.is_active)
        throw new UnprocessableEntityException(
          `Line ${i + 1}: the account does not accept postings`,
        );
      const projectId = l.projectId ?? inv.project_id;
      if (l.projectId) await this.projects.assertOpenProject(trx, companyId, l.projectId);
      if (l.wbsId) {
        if (!projectId)
          throw new UnprocessableEntityException(`Line ${i + 1}: a WBS element needs its project`);
        await this.projects.assertWbs(trx, projectId, l.wbsId);
      }
      if (l.salesOrderLineId) {
        const sol = await trx
          .selectFrom('sales_order_lines')
          .select(['id', 'sales_order_id'])
          .where('id', '=', l.salesOrderLineId)
          .executeTakeFirst();
        if (!sol || (inv.sales_order_id && sol.sales_order_id !== inv.sales_order_id))
          throw new UnprocessableEntityException(`Line ${i + 1}: not a line of the sales order`);
      }
      const { net, vat } = lineAmounts(l.quantity, l.unitPrice, tax.rate);
      prepared.push({
        invoice_id: inv.id,
        line_no: (i + 1) * 10,
        description: l.description,
        quantity: l.quantity,
        uom: l.uom ?? 'EA',
        unit_price: l.unitPrice,
        line_total: net.toFixed(2),
        tax_code_id: tax.id,
        vat_amount: vat.toFixed(2),
        account_id: accountId,
        project_id: projectId ?? null,
        wbs_id: l.wbsId ?? null,
        sales_order_line_id: l.salesOrderLineId ?? null,
      });
    }
    await trx.deleteFrom('customer_invoice_lines').where('invoice_id', '=', inv.id).execute();
    if (prepared.length) await trx.insertInto('customer_invoice_lines').values(prepared).execute();
    await this.recalc(trx, inv);
  }

  private async recalc(trx: Kysely<DB>, inv: Invoice) {
    const lines = await this.lines(trx, inv.id);
    const subtotal = lines.reduce((s, l) => s.plus(l.line_total), new Decimal(0));
    const vat = lines.reduce((s, l) => s.plus(l.vat_amount), new Decimal(0));
    const total = subtotal.plus(vat);
    await trx
      .updateTable('customer_invoices')
      .set({
        subtotal: subtotal.toFixed(2),
        vat_amount: vat.toFixed(2),
        total: total.toFixed(2),
        total_base: toBase(total, inv.fx_rate).toFixed(2),
        updated_at: new Date(),
      })
      .where('id', '=', inv.id)
      .execute();
  }

  /** The retention a milestone invoice holds back, in invoice currency. */
  private async retentionFor(trx: Kysely<DB>, inv: { milestone_id: string | null; total: string }) {
    if (!inv.milestone_id) return new Decimal(0);
    const p = await trx
      .selectFrom('project_milestones as m')
      .innerJoin('projects as p', 'p.id', 'm.project_id')
      .select('p.retention_pct')
      .where('m.id', '=', inv.milestone_id)
      .executeTakeFirst();
    const pct = new Decimal(p?.retention_pct ?? 0);
    if (pct.lte(0)) return new Decimal(0);
    return new Decimal(inv.total).times(pct).div(100).toDecimalPlaces(2);
  }

  /**
   * Release the retention a project's customer holds, once the defects
   * liability period has ended or the final acceptance (end of DLP)
   * certificate is filed: Dr receivable / Cr retention receivable, and the
   * retention becomes due on each invoice.
   */
  async releaseRetention(ctx: RequestContext, projectId: string) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'code', 'dlp_ends_on', 'customer_id'])
        .where('id', '=', projectId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!project) throw new NotFoundException('Project not found');
      const today = new Date().toISOString().slice(0, 10);
      const ended = !!project.dlp_ends_on && String(project.dlp_ends_on) <= today;
      if (!ended) {
        const cert = await trx
          .selectFrom('documents')
          .select('id')
          .where('company_id', '=', companyId)
          .where('entity_type', '=', 'project')
          .where('entity_id', '=', projectId)
          .where('category', '=', 'dlp_certificate')
          .where('archived_at', 'is', null)
          .executeTakeFirst();
        if (!cert)
          throw new ConflictException(
            'Retention is released when the DLP has ended or the final acceptance certificate is filed on the project',
          );
      }
      const invoices = await trx
        .selectFrom('customer_invoices')
        .selectAll()
        .where('company_id', '=', companyId)
        .where('project_id', '=', projectId)
        .where('kind', '=', 'invoice')
        .where('status', 'in', ['posted', 'partially_paid', 'paid'])
        .where('retention_amount', '>', '0')
        .where('retention_released_at', 'is', null)
        .forUpdate()
        .execute();
      if (!invoices.length) throw new ConflictException('No retention is held on this project');
      let total = new Decimal(0);
      for (const inv of invoices)
        total = total.plus(await this.releaseHeld(trx, ctx, inv, 'Retention released'));
      return { project_id: projectId, invoices: invoices.length, released_base: total.toFixed(2) };
    });
  }

  /** Move one invoice's held retention back to the receivable. */
  private async releaseHeld(
    trx: Kysely<DB>,
    ctx: RequestContext,
    inv: {
      id: string;
      number: string | null;
      fx_rate: string;
      retention_amount: string;
      customer_id: string;
      project_id: string | null;
      currency: string;
    },
    why: string,
  ) {
    const fx = new Decimal(inv.fx_rate);
    const amount = toBase(inv.retention_amount, fx);
    const common = {
      partyType: 'customer' as const,
      partyId: inv.customer_id,
      projectId: inv.project_id,
      currency: inv.currency,
      amountCurrency: inv.retention_amount,
      fxRate: fx,
    };
    const journal = await this.posting.post(trx, ctx, {
      date: new Date().toISOString().slice(0, 10),
      sourceType: 'customer_invoice',
      sourceId: inv.id,
      sourceNumber: inv.number ?? undefined,
      description: `${why}: ${inv.number}`,
      lines: [
        {
          account: { key: 'receivable' },
          debit: amount,
          description: `${why}: ${inv.number}`,
          ...common,
        },
        {
          account: { key: 'retention_receivable' },
          credit: amount,
          description: `${why}: ${inv.number}`,
          ...common,
        },
      ],
    });
    await trx
      .updateTable('customer_invoices')
      .set({
        retention_released_at: new Date(),
        retention_release_journal_id: journal?.id ?? null,
        updated_at: new Date(),
      })
      .where('id', '=', inv.id)
      .execute();
    await this.audit.record(trx, ctx, {
      action: 'invoice.retention_released',
      entityType: 'customer_invoice',
      entityId: inv.id,
      after: { amount: inv.retention_amount, currency: inv.currency, reason: why },
    });
    return amount;
  }

  async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const inv = await executor
      .selectFrom('customer_invoices')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!inv) throw new NotFoundException('Invoice not found');
    return inv;
  }
}

export function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
