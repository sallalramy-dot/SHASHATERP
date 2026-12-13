import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { VariationsService } from './variations.service';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type {
  DB,
  ProofKind,
  ProjectStage,
  ProjectStatus,
  WbsCategory,
} from '../../database/schema';
import { toBase } from '../finance/settlement';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { isUuid, likePattern } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { PostingService } from '../finance/posting.service';
import { SequencesService } from '../organization/sequences.service';
import { PurchaseOrdersService } from '../procurement/purchase-orders.service';
import { MILESTONE_TEMPLATES, milestonesFromTerms } from './payment-terms';
import { assertDrawingsApproved } from './drawing-gate';
import { DEAL_REF } from '../tenders/deal-activity';

export interface ProjectInput {
  code?: string;
  name?: string;
  customerId?: string | null;
  salesOrderId?: string | null;
  projectManagerId?: string | null;
  siteId?: string | null;
  location?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  contractValue?: string;
  description?: string | null;
  /** Installation and T&C are in the deal's terms (stage 6 applies). */
  includesInstallation?: boolean;
  /** Share of each milestone invoice the customer holds until the DLP ends. */
  retentionPct?: string;
}

export interface WbsInput {
  id?: string;
  code: string;
  name: string;
  parentCode?: string | null;
  category?: WbsCategory;
  budgetCost?: string;
}

export interface MilestoneInput {
  id?: string;
  name: string;
  wbsCode?: string | null;
  dueDate?: string | null;
  billingPct?: string | null;
  amount?: string | null;
  notes?: string | null;
  /** The project stage that earns the milestone (1–9). */
  stage?: number | null;
  /** What proves it; defaults from the stage. */
  proofKind?: ProofKind | null;
}

/** Document categories that prove each kind of milestone (G6, 2026-12-05). */
export const PROOF_CATEGORIES: Record<Exclude<ProofKind, 'any' | 'delivery'>, string[]> = {
  contract: ['contract'],
  drawing: ['drawing'],
  tc_certificate: ['tc_certificate'],
  handover_certificate: ['handover_certificate'],
  dlp_certificate: ['dlp_certificate'],
};
export const PROOF_LABELS: Record<ProofKind, string> = {
  contract: 'the customer PO or contract',
  drawing: 'the approved drawings / submittals',
  delivery: 'a delivery note signed by the customer',
  tc_certificate: 'the testing and commissioning (SAT) certificate',
  handover_certificate: 'the handover / acceptance certificate',
  dlp_certificate: 'the final acceptance (end of DLP) certificate',
  any: 'a document filed on the project',
};

/** The proof a milestone at this stage needs by default. */
export function proofKindForStage(stage: number | null): ProofKind {
  switch (stage) {
    case 1:
      return 'contract';
    case 2:
      return 'drawing';
    case 5:
      return 'delivery';
    case 6:
      return 'tc_certificate';
    case 7:
      return 'handover_certificate';
    case 8:
      return 'dlp_certificate';
    default:
      return 'any';
  }
}

/** The 9 project stages (docs/standards.md). */
/** Starter installation checklist (G8); a project may start with its own list. */
export const INSTALLATION_CHECKLIST = [
  'Site ready (civil works, power, network)',
  'Structure and mounting installed',
  'Equipment installed',
  'Cabling and terminations',
  'Configuration and calibration',
  'Site acceptance test (SAT) passed',
  'Customer training given',
  'As-built drawings and manuals handed over',
];

export const PROJECT_STAGES: Record<ProjectStage, string> = {
  1: 'Kick-off / PO received',
  2: 'Engineering / submittals',
  3: 'Procurement',
  4: 'Production / assembly',
  5: 'Delivery',
  6: 'Installation and T&C',
  7: 'Handover',
  8: 'Warranty / DLP',
  9: 'Closed',
};

/**
 * Default billing milestones (Rami, 2026-12-03): 30 % advance with the PO,
 * 60 % on delivery, 5 % on T&C, 5 % on handover. Without installation the
 * T&C share moves to handover.
 */
export function defaultMilestones(includesInstallation: boolean, deliveryDate?: string | null) {
  const out: MilestoneInput[] = [
    { name: 'Advance payment on purchase order', billingPct: '30', stage: 1 },
    { name: 'Delivery (signed delivery note)', billingPct: '60', stage: 5, dueDate: deliveryDate },
  ];
  if (includesInstallation) {
    out.push({ name: 'Testing and commissioning certificate', billingPct: '5', stage: 6 });
    out.push({ name: 'Handover certificate', billingPct: '5', stage: 7 });
  } else out.push({ name: 'Handover certificate', billingPct: '10', stage: 7 });
  return out;
}

const TRANSITIONS: Partial<Record<ProjectStatus, ProjectStatus[]>> = {
  draft: ['cancelled'],
  active: ['on_hold', 'completed'],
  on_hold: ['active', 'completed'],
  completed: ['active', 'closed'],
};

/** Budget and cost fields hidden without `projects.costs.read`. */
const COST_FIELDS = ['budget_cost', 'approved_budget_cost'] as const;

/**
 * Projects. A project is opened from a sales order (or on its own), gets a
 * work breakdown structure with budgets and billing milestones, and its
 * budget is approved ('project_budget') before work starts. The approved
 * budget becomes the baseline; later budget changes are approved again as
 * a new budget revision while the project carries on.
 *
 * The project code is the project reference the rest of the ERP already
 * carries (requisitions, POs, goods issues), so costs find their project
 * without retyping: stock issued to the project, services received, bills
 * and journals tagged with it all land in the project cost report.
 */
@Injectable()
export class ProjectsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly posting: PostingService,
    private readonly orders: PurchaseOrdersService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('project_budget', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const p = await trx
        .selectFrom('projects')
        .selectAll()
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!p || p.approval_round !== outcome.revision) return;
      if (outcome.status === 'approved') {
        await trx
          .updateTable('project_wbs')
          .set((eb) => ({ approved_budget_cost: eb.ref('budget_cost') }))
          .where('project_id', '=', p.id)
          .execute();
        await trx
          .updateTable('projects')
          .set({
            approved_budget_cost: p.budget_cost,
            budget_revision: outcome.revision,
            budget_approved_at: new Date(),
            status: p.status === 'pending_approval' ? 'active' : p.status,
            updated_at: new Date(),
          })
          .where('id', '=', p.id)
          .execute();
        await emitEvent(trx, {
          companyId: p.company_id,
          type: 'project.budget_approved',
          aggregateType: 'project',
          aggregateId: p.id,
          payload: { code: p.code, budget_cost: p.budget_cost, revision: outcome.revision },
        });
      } else if (p.status === 'pending_approval') {
        await trx
          .updateTable('projects')
          .set({ status: 'draft', updated_at: new Date() })
          .where('id', '=', p.id)
          .execute();
      }
      await this.audit.record(trx, ctx, {
        action: `project.budget_${outcome.status}`,
        entityType: 'project',
        entityId: p.id,
        after: { revision: outcome.revision, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async list(ctx: RequestContext, f: { status?: string; search?: string }) {
    let q = this.db
      .selectFrom('projects as p')
      .leftJoin('customers as c', 'c.id', 'p.customer_id')
      .leftJoin('users as pm', 'pm.id', 'p.project_manager_id')
      .leftJoin('sales_orders as so', 'so.id', 'p.sales_order_id')
      .leftJoin('tenders as t', 't.id', 'p.tender_id')
      .selectAll('p')
      .select([
        'c.name as customer_name',
        'pm.display_name as project_manager_name',
        'so.number as sales_order_number',
        't.deal_no',
      ])
      .where('p.company_id', '=', ctx.companyId!)
      .orderBy('p.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('p.status', '=', f.status as ProjectStatus);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('p.code', 'ilike', like),
          eb('p.name', 'ilike', like),
          eb('t.deal_no', '=', f.search!.trim()),
          eb('c.name', 'ilike', like),
        ]),
      );
    }
    const rows = await q.execute();
    return rows.map((r) => this.redact(ctx, r));
  }

  async get(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const p = await this.db
      .selectFrom('projects as p')
      .leftJoin('customers as c', 'c.id', 'p.customer_id')
      .leftJoin('users as pm', 'pm.id', 'p.project_manager_id')
      .leftJoin('sales_orders as so', 'so.id', 'p.sales_order_id')
      .leftJoin('sites as s', 's.id', 'p.site_id')
      .leftJoin('tenders as t', 't.id', 'p.tender_id')
      .selectAll('p')
      .select([
        'c.name as customer_name',
        'c.code as customer_code',
        'pm.display_name as project_manager_name',
        'so.number as sales_order_number',
        's.name as site_name',
        't.deal_no',
        't.title as deal_title',
      ])
      .where('p.id', '=', id)
      .where('p.company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) throw new NotFoundException('Project not found');
    const wbs = await this.db
      .selectFrom('project_wbs')
      .selectAll()
      .where('project_id', '=', id)
      .orderBy('sort_order')
      .orderBy('code')
      .execute();
    const milestones = await this.db
      .selectFrom('project_milestones as m')
      .leftJoin('project_wbs as w', 'w.id', 'm.wbs_id')
      .leftJoin('customer_invoices as i', 'i.id', 'm.invoice_id')
      .leftJoin('documents as d', 'd.id', 'm.proof_document_id')
      .leftJoin('goods_issues as gi', 'gi.id', 'm.proof_goods_issue_id')
      .selectAll('m')
      .select([
        'w.code as wbs_code',
        'i.number as invoice_number',
        'i.status as invoice_status',
        'd.file_name as proof_file_name',
        'gi.number as proof_delivery_note',
      ])
      .where('m.project_id', '=', id)
      .orderBy('m.sort_order')
      .execute();
    const showCosts = this.canSeeCosts(ctx);
    return {
      ...this.redact(ctx, p),
      budget_changed:
        showCosts &&
        p.approved_budget_cost !== null &&
        !new Decimal(p.approved_budget_cost).eq(p.budget_cost),
      wbs: wbs.map((w) =>
        showCosts ? w : { ...w, budget_cost: null, approved_budget_cost: null },
      ),
      milestones: milestones.map((m) => ({
        ...m,
        billing_amount: this.milestoneAmount(p.contract_value, m).toFixed(2),
      })),
      approval: await this.approvals.summary(companyId, p.approval_request_id),
      stages: PROJECT_STAGES,
      documents: await this.linkedDocuments(p),
      installation: await this.installationOf(this.db, id),
      variations: await this.variationsOf(id, showCosts),
      // PRJ-2: what a variation can change.
      order_lines: p.sales_order_id
        ? await this.db
            .selectFrom('sales_order_lines')
            .select([
              'id',
              'line_no',
              'section_title',
              'product_id',
              'model',
              'description',
              'quantity',
              'uom',
              'unit_price',
              'delivered_qty',
              'invoiced_qty',
              'variation_order_id',
            ])
            .where('sales_order_id', '=', p.sales_order_id)
            .orderBy('line_no')
            .execute()
        : [],
      retention: await this.db
        .selectFrom('customer_invoices')
        .select((eb) => [
          eb.fn
            .coalesce(
              eb.fn.sum<string>(
                sql<string>`CASE WHEN retention_released_at IS NULL THEN retention_amount * fx_rate ELSE 0 END`,
              ),
              eb.val('0'),
            )
            .as('held'),
          eb.fn
            .coalesce(
              eb.fn.sum<string>(
                sql<string>`CASE WHEN retention_released_at IS NOT NULL THEN retention_amount * fx_rate ELSE 0 END`,
              ),
              eb.val('0'),
            )
            .as('released'),
        ])
        .where('project_id', '=', id)
        .where('kind', '=', 'invoice')
        .where('status', 'in', ['posted', 'partially_paid', 'paid'])
        .executeTakeFirst(),
      production: p.sales_order_id
        ? await this.db
            .selectFrom('production_orders as o')
            .innerJoin('products as pr', 'pr.id', 'o.product_id')
            .select(['o.id', 'o.number', 'o.status', 'o.quantity', 'o.fat_result', 'pr.sku'])
            .where('o.sales_order_id', '=', p.sales_order_id)
            .orderBy('o.created_at')
            .execute()
        : [],
    };
  }

  /** Live variation orders with their item lines (costs only for those who see costs). */
  private async variationsOf(projectId: string, showCosts: boolean) {
    const rows = await this.db
      .selectFrom('variation_orders')
      .select([
        'id',
        'number',
        'title',
        'price_change',
        'cost_change',
        'status',
        'customer_reference',
        'customer_document_id',
        'approval_request_id',
        'approved_at',
      ])
      .where('project_id', '=', projectId)
      .where('status', '!=', 'cancelled')
      .orderBy('created_at')
      .execute();
    const lines = await VariationsService.linesOf(
      this.db,
      rows.map((r) => r.id),
    );
    return rows.map((r) => ({
      ...r,
      cost_change: showCosts ? r.cost_change : null,
      lines: lines
        .filter((l) => l.variation_order_id === r.id)
        .map((l) => (showCosts ? l : { ...l, unit_cost: null })),
    }));
  }

  /**
   * Every document of the project in one place: the deal's quotations, the
   * sales order, supplier POs and goods received, delivery notes, invoices
   * and credit notes.
   */
  private async linkedDocuments(p: {
    id: string;
    tender_id: string | null;
    sales_order_id: string | null;
  }) {
    const db = this.db;
    const [quotations, purchaseOrders, receipts, deliveries, invoices] = await Promise.all([
      p.tender_id
        ? db
            .selectFrom('quotations as q')
            .innerJoin('customers as c', 'c.id', 'q.customer_id')
            .select(['q.id', 'q.number', 'q.revision', 'q.status', 'c.name as party'])
            .where('q.tender_id', '=', p.tender_id)
            .where('q.status', '!=', 'superseded')
            .orderBy('q.number')
            .execute()
        : [],
      db
        .selectFrom('purchase_orders as po')
        .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
        .select(['po.id', 'po.number', 'po.status', 'po.total', 'po.currency', 's.name as party'])
        .where((eb) =>
          eb.or([
            eb('po.project_id', '=', p.id),
            ...(p.sales_order_id ? [eb('po.sales_order_id', '=', p.sales_order_id)] : []),
          ]),
        )
        .orderBy('po.created_at')
        .execute(),
      db
        .selectFrom('goods_receipts as gr')
        .innerJoin('purchase_orders as po', 'po.id', 'gr.purchase_order_id')
        .select(['gr.id', 'gr.number', 'po.number as purchase_order_number'])
        .select(sql<string>`to_char(gr.received_at, 'YYYY-MM-DD')`.as('date'))
        .where((eb) =>
          eb.or([
            eb('po.project_id', '=', p.id),
            ...(p.sales_order_id ? [eb('po.sales_order_id', '=', p.sales_order_id)] : []),
          ]),
        )
        .orderBy('gr.received_at')
        .execute(),
      p.sales_order_id
        ? db
            .selectFrom('goods_issues')
            .select(['id', 'number', 'received_on', 'pod_document_id'])
            .where('sales_order_id', '=', p.sales_order_id)
            .orderBy('posted_at')
            .execute()
        : [],
      db
        .selectFrom('customer_invoices as i')
        .leftJoin('goods_issues as gi', 'gi.id', 'i.goods_issue_id')
        .select([
          'i.id',
          'i.kind',
          'i.number',
          'i.status',
          'i.total',
          'i.currency',
          'i.milestone_id',
          'gi.number as delivery_note',
        ])
        .where((eb) =>
          eb.or([
            eb('i.project_id', '=', p.id),
            ...(p.sales_order_id ? [eb('i.sales_order_id', '=', p.sales_order_id)] : []),
          ]),
        )
        .orderBy('i.created_at')
        .execute(),
    ]);
    // Supplier bills booked to the project or its POs, and the money position (G22).
    const poIds = purchaseOrders.map((po) => po.id);
    const bills = await db
      .selectFrom('vendor_bills as b')
      .innerJoin('suppliers as s', 's.id', 'b.supplier_id')
      .select([
        'b.id',
        'b.number',
        'b.status',
        'b.total',
        'b.amount_paid',
        'b.currency',
        'b.total_base',
        'b.fx_rate',
        'b.supplier_invoice_no',
        's.name as party',
      ])
      .where('b.status', '!=', 'cancelled')
      .where((eb) =>
        eb.or([
          eb('b.project_id', '=', p.id),
          ...(poIds.length ? [eb('b.purchase_order_id', 'in', poIds)] : []),
        ]),
      )
      .orderBy('b.created_at')
      .execute();
    const live = invoices.filter((i) => ['posted', 'partially_paid', 'paid'].includes(i.status));
    const signed = (i: { kind: string; total: string }) =>
      i.kind === 'credit_note' ? new Decimal(i.total).neg() : new Decimal(i.total);
    const invoiced = live.reduce((n, i) => n.plus(signed(i)), new Decimal(0));
    const paid = await (live.length
      ? db
          .selectFrom('payment_allocations as a')
          .innerJoin('payments as pay', 'pay.id', 'a.payment_id')
          .select((eb) => eb.fn.sum<string>('a.amount').as('s'))
          .where(
            'a.invoice_id',
            'in',
            live.map((i) => i.id),
          )
          .where('pay.status', '=', 'posted')
          .executeTakeFirst()
      : Promise.resolve({ s: '0' }));
    const received = new Decimal(paid?.s ?? 0);
    const overdue = live.length
      ? await db
          .selectFrom('customer_invoices')
          .select((eb) => eb.fn.sum<string>(sql`total - amount_paid`).as('s'))
          .where(
            'id',
            'in',
            live.map((i) => i.id),
          )
          .where('kind', '=', 'invoice')
          .where('due_date', '<', sql<string>`(now() AT TIME ZONE 'Asia/Dubai')::date`)
          .where('status', 'in', ['posted', 'partially_paid'])
          .executeTakeFirst()
      : null;
    const billsTotal = bills
      .filter((b) => b.status !== 'draft')
      .reduce((n, b) => n.plus(b.total_base ?? 0), new Decimal(0));
    const money = {
      invoiced: invoiced.toFixed(2),
      received: received.toFixed(2),
      outstanding: Decimal.max(invoiced.minus(received), 0).toFixed(2),
      overdue: new Decimal(overdue?.s ?? 0).toFixed(2),
      supplier_bills: billsTotal.toFixed(2),
      supplier_paid: bills
        .filter((b) => b.status !== 'draft')
        .reduce((n, b) => n.plus(new Decimal(b.amount_paid).times(b.fx_rate)), new Decimal(0))
        .toFixed(2),
    };
    return {
      quotations,
      purchase_orders: purchaseOrders,
      receipts,
      deliveries,
      invoices,
      bills,
      money,
    };
  }

  // -------------------------------------------------------------------------
  // Create and edit
  // -------------------------------------------------------------------------

  async create(ctx: RequestContext, input: ProjectInput & { name: string }) {
    const id = await this.db.transaction().execute((trx) => this.createIn(trx, ctx, input));
    return this.get(ctx, id);
  }

  /**
   * Open a project for a sales order: contract value, customer and project
   * reference come from the order, with a starter WBS (materials budget =
   * the order's cost) and starter billing milestones.
   */
  async fromSalesOrder(ctx: RequestContext, salesOrderId: string, input: ProjectInput = {}) {
    const companyId = ctx.companyId!;
    const id = await this.db.transaction().execute(async (trx) => {
      const so = await trx
        .selectFrom('sales_orders')
        .selectAll()
        .where('id', '=', salesOrderId)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!so) throw new NotFoundException('Sales order not found');
      if (so.status === 'cancelled') throw new ConflictException('The sales order is cancelled');
      const existing = await trx
        .selectFrom('projects')
        .select('code')
        .where('sales_order_id', '=', so.id)
        .where('status', '!=', 'cancelled')
        .executeTakeFirst();
      if (existing) throw new ConflictException(`Project ${existing.code} already exists`);
      // Order review (G4): no kick-off without the customer's signed PO or
      // contract on file (on the order, its quote or its deal).
      const contract = await trx
        .selectFrom('documents as d')
        .select('d.id')
        .where('d.company_id', '=', companyId)
        .where('d.category', '=', 'contract')
        .where('d.archived_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb.and([eb('d.entity_type', '=', 'sales_order'), eb('d.entity_id', '=', so.id)]),
            ...(so.quotation_id
              ? [
                  eb.and([
                    eb('d.entity_type', '=', 'quotation'),
                    eb('d.entity_id', '=', so.quotation_id),
                  ]),
                ]
              : []),
          ]),
        )
        .executeTakeFirst();
      if (!contract)
        throw new UnprocessableEntityException(
          `Attach the customer's PO or signed contract to ${so.number} (category "Contract / PO") before kicking off the project.`,
        );
      // The project reference is the deal's: SHA-YY-DEAL (docs/standards.md).
      const deal = so.quotation_id
        ? await trx
            .selectFrom('quotations as q')
            .innerJoin('tenders as t', 't.id', 'q.tender_id')
            .select(['t.id', 't.deal_no', DEAL_REF.as('ref')])
            .where('q.id', '=', so.quotation_id)
            .executeTakeFirst()
        : undefined;
      const dealCode =
        deal &&
        !(await trx
          .selectFrom('projects')
          .select('id')
          .where('company_id', '=', companyId)
          .where('code', '=', deal.ref)
          .executeTakeFirst())
          ? deal.ref
          : undefined;
      const projectId = await this.createIn(trx, ctx, {
        code: input.code ?? dealCode ?? so.project_reference ?? undefined,
        name: input.name ?? so.project_name,
        customerId: so.customer_id,
        salesOrderId: so.id,
        projectManagerId: input.projectManagerId ?? null,
        startDate: input.startDate ?? so.order_date,
        endDate: input.endDate ?? so.requested_delivery,
        contractValue: input.contractValue ?? so.net_total,
        description: input.description ?? null,
        location: input.location ?? null,
        siteId: input.siteId ?? null,
        includesInstallation: input.includesInstallation ?? so.includes_installation,
      });
      if (deal)
        await trx
          .updateTable('projects')
          .set({ tender_id: deal.id })
          .where('id', '=', projectId)
          .execute();
      const project = await this.lock(trx, companyId, projectId);
      if (!so.project_reference)
        await trx
          .updateTable('sales_orders')
          .set({ project_reference: project.code, updated_at: new Date() })
          .where('id', '=', so.id)
          .execute();
      // ASSUMPTION: starter structure; the project manager edits it before
      // submitting the budget. The order's cost is split by line (G16):
      // ex-works cost of goods to materials, service lines to installation,
      // freight and duty (delivered less ex-works) to logistics.
      const budget = await this.budgetSplit(trx, so.id, so.cost_total);
      await this.writeWbs(trx, project, [
        { code: '1', name: 'Engineering, submittals and approvals', category: 'engineering' },
        {
          code: '2',
          name: 'Materials and equipment',
          category: 'materials',
          budgetCost: budget.materials,
        },
        {
          code: '3',
          name: 'Installation and commissioning',
          category: 'subcontract',
          ...(budget.installation !== '0.00' && { budgetCost: budget.installation }),
        },
        {
          code: '4',
          name: 'Logistics, freight and duty',
          category: 'logistics',
          ...(budget.logistics !== '0.00' && { budgetCost: budget.logistics }),
        },
        { code: '5', name: 'Project management and site costs', category: 'other' },
      ]);
      // Billing follows the winning quote's payment terms; when they can't
      // be read as percentages, the 30/60/5/5 template. Edit per contract.
      await this.writeMilestones(
        trx,
        project,
        milestonesFromTerms(so.payment_terms, so.requested_delivery) ??
          defaultMilestones(project.includes_installation, so.requested_delivery),
      );
      return projectId;
    });
    return this.get(ctx, id);
  }

  /** The order's cost split into materials, installation and logistics (G16). */
  private async budgetSplit(trx: Kysely<DB>, salesOrderId: string, costTotal: string) {
    const lines = await trx
      .selectFrom('sales_order_lines')
      .select(['line_type', 'quantity', 'line_cost', 'unit_cost_ex_works'])
      .where('sales_order_id', '=', salesOrderId)
      .execute();
    let materials = new Decimal(0);
    let installation = new Decimal(0);
    let logistics = new Decimal(0);
    for (const l of lines) {
      const cost = new Decimal(l.line_cost ?? 0);
      if (l.line_type === 'service') {
        installation = installation.plus(cost);
        continue;
      }
      const exWorks =
        l.unit_cost_ex_works === null
          ? cost
          : Decimal.min(cost, new Decimal(l.unit_cost_ex_works).times(l.quantity));
      materials = materials.plus(exWorks);
      logistics = logistics.plus(cost.minus(exWorks));
    }
    // Orders without costed lines: everything under materials, as before.
    if (!lines.length || materials.plus(installation).plus(logistics).isZero())
      materials = new Decimal(costTotal);
    return {
      materials: materials.toFixed(2),
      installation: installation.toFixed(2),
      logistics: logistics.toFixed(2),
    };
  }

  private async createIn(
    trx: Kysely<DB>,
    ctx: RequestContext,
    input: ProjectInput & { name: string },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(trx, companyId);
    await this.checkRefs(trx, companyId, input);
    const code = input.code?.trim() || (await this.sequences.next(trx, companyId, 'project'));
    const clash = await trx
      .selectFrom('projects')
      .select('id')
      .where('company_id', '=', companyId)
      .where('code', '=', code)
      .executeTakeFirst();
    if (clash) throw new ConflictException(`Project code ${code} is already used`);
    const row = await trx
      .insertInto('projects')
      .values({
        company_id: companyId,
        code,
        name: input.name,
        customer_id: input.customerId ?? null,
        sales_order_id: input.salesOrderId ?? null,
        project_manager_id: input.projectManagerId ?? ctx.user!.id,
        site_id: input.siteId ?? null,
        location: input.location ?? null,
        start_date: input.startDate ?? null,
        end_date: input.endDate ?? null,
        contract_value: input.contractValue ?? '0',
        description: input.description ?? null,
        includes_installation: input.includesInstallation ?? true,
        stage_changed_at: new Date(),
        created_by: ctx.user!.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(trx, ctx, {
      action: 'project.created',
      entityType: 'project',
      entityId: row.id,
      after: { code, name: input.name, sales_order_id: input.salesOrderId ?? null },
    });
    await emitEvent(trx, {
      companyId,
      type: 'project.created',
      aggregateType: 'project',
      aggregateId: row.id,
      payload: { code, name: input.name, sales_order_id: input.salesOrderId ?? null },
    });
    return row.id;
  }

  async update(ctx: RequestContext, id: string, input: ProjectInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (['closed', 'cancelled'].includes(p.status))
        throw new ConflictException(`A ${p.status} project cannot be changed`);
      if (input.code && input.code !== p.code)
        throw new UnprocessableEntityException('The project code cannot change');
      await this.checkRefs(trx, companyId, input);
      if (input.contractValue !== undefined && p.status === 'pending_approval')
        throw new ConflictException('Withdraw the budget from approval first');
      if (
        input.retentionPct !== undefined &&
        !new Decimal(input.retentionPct).eq(p.retention_pct)
      ) {
        const posted = await trx
          .selectFrom('customer_invoices')
          .select('id')
          .where('project_id', '=', id)
          .where('kind', '=', 'invoice')
          .where('status', 'in', ['posted', 'partially_paid', 'paid'])
          .executeTakeFirst();
        if (posted)
          throw new ConflictException(
            'Retention cannot change once the project has posted invoices; agree a variation instead',
          );
      }
      const set = {
        ...(input.retentionPct !== undefined && { retention_pct: input.retentionPct }),
        ...(input.name !== undefined && { name: input.name }),
        ...(input.customerId !== undefined && { customer_id: input.customerId }),
        ...(input.projectManagerId !== undefined && { project_manager_id: input.projectManagerId }),
        ...(input.siteId !== undefined && { site_id: input.siteId }),
        ...(input.location !== undefined && { location: input.location }),
        ...(input.startDate !== undefined && { start_date: input.startDate }),
        ...(input.endDate !== undefined && { end_date: input.endDate }),
        ...(input.contractValue !== undefined && { contract_value: input.contractValue }),
        ...(input.description !== undefined && { description: input.description }),
        ...(input.includesInstallation !== undefined && {
          includes_installation: input.includesInstallation,
        }),
      };
      if (!Object.keys(set).length) return;
      await trx
        .updateTable('projects')
        .set({ ...set, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.updated',
        entityType: 'project',
        entityId: id,
        after: set,
      });
    });
    return this.get(ctx, id);
  }

  async replaceWbs(ctx: RequestContext, id: string, nodes: WbsInput[]) {
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, ctx.companyId!, id);
      if (!['draft', 'active', 'on_hold'].includes(p.status))
        throw new ConflictException(`The WBS of a ${p.status.replace('_', ' ')} project is fixed`);
      await this.writeWbs(trx, p, nodes);
      await this.audit.record(trx, ctx, {
        action: 'project.wbs_updated',
        entityType: 'project',
        entityId: id,
        after: { nodes: nodes.map((n) => ({ code: n.code, budget: n.budgetCost ?? '0' })) },
      });
    });
    return this.get(ctx, id);
  }

  /** The billing templates, and the plan read from the order's payment terms. */
  async milestoneTemplates(ctx: RequestContext, id: string) {
    const p = await this.lock(this.db, ctx.companyId!, id);
    const so = p.sales_order_id
      ? await this.db
          .selectFrom('sales_orders')
          .select(['payment_terms', 'requested_delivery'])
          .where('id', '=', p.sales_order_id)
          .executeTakeFirst()
      : undefined;
    const fromTerms = milestonesFromTerms(so?.payment_terms, so?.requested_delivery);
    return [
      ...(fromTerms
        ? [
            {
              key: 'terms',
              label: `From the payment terms: ${so!.payment_terms}`,
              milestones: fromTerms,
            },
          ]
        : []),
      ...Object.entries(MILESTONE_TEMPLATES).map(([key, t]) => ({ key, ...t })),
    ];
  }

  async replaceMilestones(ctx: RequestContext, id: string, list: MilestoneInput[]) {
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, ctx.companyId!, id);
      if (['closed', 'cancelled'].includes(p.status))
        throw new ConflictException(`A ${p.status} project cannot be changed`);
      await this.writeMilestones(trx, p, list);
      await this.audit.record(trx, ctx, {
        action: 'project.milestones_updated',
        entityType: 'project',
        entityId: id,
        after: { milestones: list.length },
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Mark a billing milestone done. It needs its stage reached and proof: a
   * document filed on the project (certificate, customer PO) or, for
   * delivery, a delivery note signed by the customer.
   */
  async achieveMilestone(
    ctx: RequestContext,
    id: string,
    milestoneId: string,
    input: {
      date?: string | null;
      proofDocumentId?: string | null;
      proofGoodsIssueId?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (!['active', 'on_hold', 'completed'].includes(p.status))
        throw new ConflictException('Milestones are achieved on an active project');
      const m = await trx
        .selectFrom('project_milestones')
        .selectAll()
        .where('id', '=', milestoneId)
        .where('project_id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!m) throw new NotFoundException('Milestone not found');
      if (m.status !== 'planned') throw new ConflictException(`The milestone is ${m.status}`);
      if (m.stage && p.stage < m.stage)
        throw new ConflictException(
          `"${m.name}" is earned at stage ${m.stage} (${PROJECT_STAGES[m.stage as ProjectStage]}); the project is at stage ${p.stage}`,
        );
      const kind: ProofKind = m.proof_kind ?? proofKindForStage(m.stage);
      if (!input.proofDocumentId && !input.proofGoodsIssueId)
        throw new UnprocessableEntityException(`Attach the proof: ${PROOF_LABELS[kind]}`);
      if (kind === 'delivery' && !input.proofGoodsIssueId)
        throw new UnprocessableEntityException(`"${m.name}" is proven by ${PROOF_LABELS.delivery}`);
      if (input.proofGoodsIssueId && kind !== 'delivery' && kind !== 'any')
        throw new UnprocessableEntityException(
          `"${m.name}" is proven by ${PROOF_LABELS[kind]}, not a delivery note`,
        );
      // PRJ-4: drawings count as approved once the submittal register says so.
      if (kind === 'drawing') await assertDrawingsApproved(trx, id, `"${m.name}"`);
      if (input.proofDocumentId) {
        if (kind === 'delivery')
          throw new UnprocessableEntityException(
            `"${m.name}" is proven by ${PROOF_LABELS.delivery}, not a file`,
          );
        const used = await trx
          .selectFrom('project_milestones')
          .select('name')
          .where('proof_document_id', '=', input.proofDocumentId)
          .where('id', '!=', m.id)
          .executeTakeFirst();
        if (used)
          throw new UnprocessableEntityException(
            `That document already proves "${used.name}"; each milestone needs its own proof`,
          );
        const doc = await trx
          .selectFrom('documents')
          .select(['id', 'category'])
          .where('id', '=', input.proofDocumentId)
          .where('company_id', '=', companyId)
          .where('archived_at', 'is', null)
          .where((eb) =>
            eb.or([
              eb.and([eb('entity_type', '=', 'project'), eb('entity_id', '=', id)]),
              ...(p.sales_order_id
                ? [
                    eb.and([
                      eb('entity_type', '=', 'sales_order'),
                      eb('entity_id', '=', p.sales_order_id),
                    ]),
                  ]
                : []),
            ]),
          )
          .executeTakeFirst();
        if (!doc)
          throw new UnprocessableEntityException(
            'The proof must be a document filed on this project or its sales order',
          );
        if (kind !== 'any' && !PROOF_CATEGORIES[kind].includes(doc.category ?? ''))
          throw new UnprocessableEntityException(
            `"${m.name}" is proven by ${PROOF_LABELS[kind]}: file it under that type first`,
          );
      }
      if (input.proofGoodsIssueId) {
        const gi = await trx
          .selectFrom('goods_issues')
          .select(['id', 'number', 'sales_order_id', 'pod_recorded_at'])
          .where('id', '=', input.proofGoodsIssueId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!gi || !p.sales_order_id || gi.sales_order_id !== p.sales_order_id)
          throw new UnprocessableEntityException(
            "The delivery note must be one of this project's sales order",
          );
        if (!gi.pod_recorded_at)
          throw new UnprocessableEntityException(
            `Delivery note ${gi.number} has no signed copy yet: record the proof of delivery first`,
          );
      }
      const achievedAt = input.date ?? (await this.posting.today(trx, companyId));
      await trx
        .updateTable('project_milestones')
        .set({
          status: 'achieved',
          achieved_at: achievedAt,
          achieved_by: ctx.user!.id,
          proof_document_id: input.proofDocumentId ?? null,
          proof_goods_issue_id: input.proofGoodsIssueId ?? null,
        })
        .where('id', '=', m.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.milestone_achieved',
        entityType: 'project',
        entityId: id,
        after: {
          milestone: m.name,
          achieved_at: achievedAt,
          proof_document_id: input.proofDocumentId ?? null,
          proof_goods_issue_id: input.proofGoodsIssueId ?? null,
        },
      });
      // Delivery proven: what was billed in advance becomes revenue.
      if (input.proofGoodsIssueId || (m.stage ?? 0) >= 5)
        await this.releaseAdvanceRevenue(trx, ctx, id);
      await emitEvent(trx, {
        companyId,
        type: 'project.milestone_achieved',
        aggregateType: 'project',
        aggregateId: id,
        payload: { milestone_id: m.id, name: m.name, achieved_at: achievedAt },
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Move the project to another stage. Stage 6 is skipped when the terms have
   * no installation. Closing (9) needs every milestone invoiced and every
   * invoice of the project paid. Going back needs a reason.
   */
  private stageListeners: ((
    trx: Kysely<DB>,
    ctx: RequestContext,
    project: { id: string; sales_order_id: string | null; dlp_ends_on: string | null },
    to: number,
  ) => Promise<void>)[] = [];

  /** Other modules act when a project moves forward (e.g. installed base at handover). */
  onStage(listener: (typeof this.stageListeners)[number]) {
    this.stageListeners.push(listener);
  }

  async setStage(
    ctx: RequestContext,
    id: string,
    input: { stage: number; note?: string | null; dlpEndsOn?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      const to = input.stage as ProjectStage;
      if (p.status === 'cancelled' || (p.status === 'closed' && to >= p.stage))
        throw new ConflictException(`The project is ${p.status}`);
      if (!PROJECT_STAGES[to]) throw new UnprocessableEntityException('Unknown stage');
      if (to === p.stage) return;
      if (to === 6 && !p.includes_installation)
        throw new UnprocessableEntityException(
          'Installation and T&C are not in this contract: go to handover (7)',
        );
      if (to < p.stage && !input.note?.trim())
        throw new UnprocessableEntityException('Say why the project goes back a stage');
      if (to > p.stage) await this.checkStageGates(trx, p, to, input.dlpEndsOn ?? p.dlp_ends_on);
      if (to === 9) {
        const open = await trx
          .selectFrom('project_milestones')
          .select('name')
          .where('project_id', '=', id)
          .where('status', '!=', 'invoiced')
          .execute();
        if (open.length)
          throw new ConflictException(`Not invoiced yet: ${open.map((m) => m.name).join(', ')}`);
        const unpaid = await trx
          .selectFrom('customer_invoices')
          .select('number')
          .where('project_id', '=', id)
          .where('kind', '=', 'invoice')
          .where('status', 'in', ['posted', 'partially_paid'])
          .execute();
        if (unpaid.length)
          throw new ConflictException(
            `Waiting for payment: ${unpaid.map((i) => i.number).join(', ')}`,
          );
      }
      // Handed over: anything still billed in advance becomes revenue.
      if (to >= 7) await this.releaseAdvanceRevenue(trx, ctx, id);
      await trx
        .updateTable('projects')
        .set({
          stage: to,
          stage_changed_at: new Date(),
          ...(input.dlpEndsOn !== undefined && { dlp_ends_on: input.dlpEndsOn }),
          // G5: stage 9 closes the project; reopening returns it to active.
          ...(to === 9 && { status: 'closed', closed_at: new Date() }),
          ...(p.stage === 9 && to < 9 && { status: 'active', closed_at: null }),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      // Closed: the sales order is complete too.
      if (to === 9 && p.sales_order_id) {
        const so = await trx
          .updateTable('sales_orders')
          .set({ status: 'completed', updated_at: new Date() })
          .where('id', '=', p.sales_order_id)
          .where('status', 'in', ['confirmed', 'in_progress'])
          .returning(['id', 'number'])
          .executeTakeFirst();
        if (so)
          await this.audit.record(trx, ctx, {
            action: 'sales_order.completed',
            entityType: 'sales_order',
            entityId: so.id,
            after: { status: 'completed', by: `project ${p.code} closed` },
          });
      }
      if (to > p.stage)
        for (const l of this.stageListeners)
          await l(
            trx,
            ctx,
            {
              id,
              sales_order_id: p.sales_order_id,
              dlp_ends_on: input.dlpEndsOn ?? p.dlp_ends_on,
            },
            to,
          );
      await this.audit.record(trx, ctx, {
        action: 'project.stage_changed',
        entityType: 'project',
        entityId: id,
        before: { stage: p.stage },
        after: { stage: to, note: input.note ?? null },
      });
      await emitEvent(trx, {
        companyId,
        type: 'project.stage_changed',
        aggregateType: 'project',
        aggregateId: id,
        payload: { code: p.code, from: p.stage, to, name: PROJECT_STAGES[to] },
      });
    });
    return this.get(ctx, id);
  }

  /**
   * Entry checks for moving a project forward (G5). Each stage passed on the
   * way is checked, so skipping ahead cannot dodge a gate.
   */
  private async checkStageGates(
    trx: Kysely<DB>,
    p: {
      id: string;
      stage: number;
      approved_budget_cost: string | null;
      sales_order_id: string | null;
      includes_installation: boolean;
    },
    to: number,
    dlpEndsOn: string | null,
  ) {
    const passing = (s: number) => p.stage < s && to >= s;
    if (passing(3) && p.approved_budget_cost === null)
      throw new ConflictException('Approve the project budget before procurement starts (stage 3)');
    // Stage 2 is done when the customer approves the shop drawings (PRJ-4).
    if (passing(3)) await assertDrawingsApproved(trx, p.id, 'Procurement (stage 3)');
    if (passing(5) && p.sales_order_id) {
      const open = await trx
        .selectFrom('production_orders')
        .select('number')
        .where('sales_order_id', '=', p.sales_order_id)
        .where('status', 'in', ['planned', 'released', 'in_progress'])
        .execute();
      if (open.length)
        throw new ConflictException(
          `Production is not finished: ${open.map((o) => o.number).join(', ')}`,
        );
    }
    if (passing(7)) {
      if (p.sales_order_id) {
        const undelivered = await trx
          .selectFrom('sales_order_lines as l')
          .innerJoin('products as pr', 'pr.id', 'l.product_id')
          .select(['l.line_no', 'pr.sku'])
          .where('l.sales_order_id', '=', p.sales_order_id)
          .where('pr.kind', '!=', 'service')
          .where(sql<boolean>`l.delivered_qty < l.quantity`)
          .execute();
        if (undelivered.length)
          throw new ConflictException(
            `Not delivered yet: ${undelivered.map((l) => l.sku).join(', ')}`,
          );
      }
      if (p.includes_installation) {
        const inst = await trx
          .selectFrom('project_installations')
          .select('signed_off_at')
          .where('project_id', '=', p.id)
          .executeTakeFirst();
        if (!inst?.signed_off_at)
          throw new ConflictException(
            'The installation is not signed off by the customer (installation record)',
          );
      }
    }
    if (passing(8)) {
      const handover = await trx
        .selectFrom('project_milestones')
        .select('name')
        .where('project_id', '=', p.id)
        .where('stage', '=', 7)
        .where('status', '=', 'planned')
        .executeTakeFirst();
      if (handover)
        throw new ConflictException(
          `Mark "${handover.name}" done with the handover certificate first`,
        );
      if (!dlpEndsOn)
        throw new UnprocessableEntityException('Give the date the defects liability period ends');
    }
    if (passing(9)) {
      const today = new Date().toISOString().slice(0, 10);
      if (dlpEndsOn && dlpEndsOn > today)
        throw new ConflictException(
          `The defects liability period runs until ${dlpEndsOn}: close the project after it ends`,
        );
    }
  }

  // -------------------------------------------------------------------------
  // Installation record (G8)
  // -------------------------------------------------------------------------

  private async installationOf(executor: Kysely<DB>, projectId: string) {
    const rec = await executor
      .selectFrom('project_installations as i')
      .leftJoin('users as u', 'u.id', 'i.signed_off_by')
      .leftJoin('documents as d', 'd.id', 'i.sign_off_document_id')
      .selectAll('i')
      .select(['u.display_name as signed_off_by_name', 'd.file_name as sign_off_file_name'])
      .where('i.project_id', '=', projectId)
      .executeTakeFirst();
    if (!rec) return null;
    const snags = await executor
      .selectFrom('project_snags as s')
      .leftJoin('users as r', 'r.id', 's.raised_by')
      .selectAll('s')
      .select('r.display_name as raised_by_name')
      .where('s.project_id', '=', projectId)
      .orderBy('s.raised_at')
      .execute();
    return { ...rec, snags };
  }

  private async installationFor(trx: Kysely<DB>, ctx: RequestContext, projectId: string) {
    const p = await this.lock(trx, ctx.companyId!, projectId);
    if (!p.includes_installation)
      throw new UnprocessableEntityException('Installation is not in this contract (supply only)');
    const rec = await trx
      .selectFrom('project_installations')
      .selectAll()
      .where('project_id', '=', projectId)
      .forUpdate()
      .executeTakeFirst();
    return { p, rec };
  }

  async startInstallation(ctx: RequestContext, projectId: string, items?: string[]) {
    await this.db.transaction().execute(async (trx) => {
      const { p, rec } = await this.installationFor(trx, ctx, projectId);
      if (rec) throw new ConflictException('The installation record is already open');
      if (p.stage < 4)
        throw new ConflictException('Start the installation record from production / delivery on');
      const list = (items?.length ? items : INSTALLATION_CHECKLIST).map((item) => ({
        item,
        done: false,
      }));
      await trx
        .insertInto('project_installations')
        .values({
          project_id: projectId,
          checklist: JSON.stringify(list),
          started_by: ctx.user!.id,
        })
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.installation_started',
        entityType: 'project',
        entityId: projectId,
        after: { items: list.length },
      });
    });
    return this.get(ctx, projectId);
  }

  async tickInstallation(
    ctx: RequestContext,
    projectId: string,
    input: { index: number; done: boolean; note?: string | null },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const { rec } = await this.installationFor(trx, ctx, projectId);
      if (!rec) throw new NotFoundException('Start the installation record first');
      if (rec.signed_off_at) throw new ConflictException('The installation is already signed off');
      const list = rec.checklist;
      if (!list[input.index]) throw new NotFoundException('No such checklist item');
      list[input.index] = {
        ...list[input.index],
        done: input.done,
        by: input.done ? ctx.user!.id : null,
        at: input.done ? new Date().toISOString() : null,
        note: input.note ?? list[input.index].note ?? null,
      };
      await trx
        .updateTable('project_installations')
        .set({ checklist: JSON.stringify(list), updated_at: new Date() })
        .where('project_id', '=', projectId)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.installation_checked',
        entityType: 'project',
        entityId: projectId,
        after: { item: list[input.index].item, done: input.done },
      });
    });
    return this.get(ctx, projectId);
  }

  async raiseSnag(
    ctx: RequestContext,
    projectId: string,
    input: { description: string; location?: string | null },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const { rec } = await this.installationFor(trx, ctx, projectId);
      if (!rec) throw new NotFoundException('Start the installation record first');
      if (rec.signed_off_at) throw new ConflictException('The installation is already signed off');
      const row = await trx
        .insertInto('project_snags')
        .values({
          project_id: projectId,
          description: input.description,
          location: input.location ?? null,
          raised_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'project.snag_raised',
        entityType: 'project',
        entityId: projectId,
        after: { snag: row.id, description: input.description },
      });
    });
    return this.get(ctx, projectId);
  }

  async closeSnag(ctx: RequestContext, projectId: string, snagId: string, note: string) {
    await this.db.transaction().execute(async (trx) => {
      await this.installationFor(trx, ctx, projectId);
      const res = await trx
        .updateTable('project_snags')
        .set({
          status: 'closed',
          closed_by: ctx.user!.id,
          closed_at: new Date(),
          closing_note: note,
        })
        .where('id', '=', snagId)
        .where('project_id', '=', projectId)
        .where('status', '=', 'open')
        .executeTakeFirst();
      if (res.numUpdatedRows === 0n) throw new NotFoundException('Open snag not found');
      await this.audit.record(trx, ctx, {
        action: 'project.snag_closed',
        entityType: 'project',
        entityId: projectId,
        after: { snag: snagId, note },
      });
    });
    return this.get(ctx, projectId);
  }

  /**
   * The customer signs the installation off: every checklist item done, no
   * open snag, and the signed T&C / SAT certificate filed on the project.
   */
  async signOffInstallation(
    ctx: RequestContext,
    projectId: string,
    input: { customerSignatory: string; documentId: string },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const { rec } = await this.installationFor(trx, ctx, projectId);
      if (!rec) throw new NotFoundException('Start the installation record first');
      if (rec.signed_off_at) throw new ConflictException('The installation is already signed off');
      const open = rec.checklist.filter((c) => !c.done).map((c) => c.item);
      if (open.length) throw new ConflictException(`Not done yet: ${open.join(', ')}`);
      const snags = await trx
        .selectFrom('project_snags')
        .select('description')
        .where('project_id', '=', projectId)
        .where('status', '=', 'open')
        .execute();
      if (snags.length)
        throw new ConflictException(
          `${snags.length} snag(s) still open: ${snags.map((x) => x.description).join('; ')}`,
        );
      const doc = await trx
        .selectFrom('documents')
        .select(['id', 'category'])
        .where('id', '=', input.documentId)
        .where('company_id', '=', ctx.companyId!)
        .where('entity_type', '=', 'project')
        .where('entity_id', '=', projectId)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (!doc || doc.category !== 'tc_certificate')
        throw new UnprocessableEntityException(
          'File the signed T&C / SAT certificate on the project (category "T&C / SAT certificate")',
        );
      await trx
        .updateTable('project_installations')
        .set({
          signed_off_at: new Date(),
          signed_off_by: ctx.user!.id,
          customer_signatory: input.customerSignatory,
          sign_off_document_id: doc.id,
          updated_at: new Date(),
        })
        .where('project_id', '=', projectId)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.installation_signed_off',
        entityType: 'project',
        entityId: projectId,
        after: { customer_signatory: input.customerSignatory, document: doc.id },
      });
    });
    return this.get(ctx, projectId);
  }

  /**
   * The project a customer invoice bills, if any: the invoice's own project,
   * else the open project of its sales order.
   */
  async projectOfInvoice(
    trx: Kysely<DB>,
    inv: { project_id: string | null; sales_order_id: string | null },
  ) {
    if (inv.project_id) return inv.project_id;
    if (!inv.sales_order_id) return null;
    const p = await trx
      .selectFrom('projects')
      .select('id')
      .where('sales_order_id', '=', inv.sales_order_id)
      .where('status', '!=', 'cancelled')
      .executeTakeFirst();
    return p?.id ?? null;
  }

  /**
   * Whether an invoice bills a milestone earned before delivery while the
   * project's revenue is not yet released: its net is billing in advance.
   */
  async isAdvanceBilling(trx: Kysely<DB>, inv: { milestone_id: string | null }) {
    if (!inv.milestone_id) return false;
    const m = await trx
      .selectFrom('project_milestones as m')
      .innerJoin('projects as p', 'p.id', 'm.project_id')
      .select(['m.stage', 'p.revenue_released_at'])
      .where('m.id', '=', inv.milestone_id)
      .executeTakeFirst();
    return !!m && m.stage !== null && m.stage < 5 && !m.revenue_released_at;
  }

  /** The contract value billing may reach (approved variations included). */
  async contractValue(trx: Kysely<DB>, projectId: string) {
    const p = await trx
      .selectFrom('projects')
      .select(['contract_value', 'sales_order_id'])
      .where('id', '=', projectId)
      .executeTakeFirstOrThrow();
    const vo = await this.approvedVariations(trx, projectId);
    return {
      value: new Decimal(p.contract_value ?? 0).plus(vo),
      salesOrderId: p.sales_order_id,
    };
  }

  /** Net contract price change from approved variation orders. */
  async approvedVariations(trx: Kysely<DB>, projectId: string) {
    return VariationsService.approvedPrice(trx, projectId);
  }

  /**
   * Move what the project billed in advance to revenue, once delivery is
   * proven: Dr billing in advance / Cr each line's revenue account. Runs once
   * per invoice; later advance invoices of the project go straight to revenue.
   */
  async releaseAdvanceRevenue(trx: Kysely<DB>, ctx: RequestContext, projectId: string) {
    const companyId = ctx.companyId!;
    const invoices = await trx
      .selectFrom('customer_invoices')
      .select(['id', 'number', 'kind', 'currency', 'fx_rate', 'project_id'])
      .where('project_id', '=', projectId)
      .where('revenue_deferred', '=', true)
      .where('revenue_released_at', 'is', null)
      .where('status', 'in', ['posted', 'partially_paid', 'paid'])
      .execute();
    const date = await this.posting.today(trx, companyId);
    for (const inv of invoices) {
      const credit = inv.kind === 'credit_note';
      const lines = await trx
        .selectFrom('customer_invoice_lines')
        .select(['account_id', 'line_total', 'description', 'project_id', 'wbs_id'])
        .where('invoice_id', '=', inv.id)
        .execute();
      const fx = new Decimal(inv.fx_rate);
      const gl = [];
      for (const l of lines) {
        const net = toBase(l.line_total, fx);
        if (net.isZero()) continue;
        const common = {
          description: `Revenue on delivery: ${l.description}`.slice(0, 300),
          projectId: l.project_id ?? inv.project_id,
          wbsId: l.wbs_id,
          currency: inv.currency,
          amountCurrency: l.line_total,
          fxRate: fx,
        };
        gl.push({
          account: { key: 'billing_in_advance' as const },
          ...(credit ? { credit: net } : { debit: net }),
          ...common,
        });
        gl.push({
          account: l.account_id,
          ...(credit ? { debit: net } : { credit: net }),
          ...common,
        });
      }
      const journal = gl.length
        ? await this.posting.post(trx, ctx, {
            date,
            sourceType: 'revenue_release',
            sourceId: inv.id,
            sourceNumber: inv.number,
            description: `Revenue released on delivery: ${inv.number}`,
            lines: gl,
          })
        : null;
      await trx
        .updateTable('customer_invoices')
        .set({ revenue_released_at: new Date(), revenue_release_journal_id: journal?.id ?? null })
        .where('id', '=', inv.id)
        .execute();
    }
    await trx
      .updateTable('projects')
      .set({ revenue_released_at: new Date() })
      .where('id', '=', projectId)
      .where('revenue_released_at', 'is', null)
      .execute();
  }

  /** Whether the project bills by milestones (it has any). */
  async billsByMilestone(trx: Kysely<DB>, projectId: string) {
    const m = await trx
      .selectFrom('project_milestones')
      .select('id')
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    return !!m;
  }

  // -------------------------------------------------------------------------
  // Budget approval and status
  // -------------------------------------------------------------------------

  async submitBudget(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (!['draft', 'active', 'on_hold'].includes(p.status))
        throw new ConflictException(`A ${p.status.replace('_', ' ')} project cannot be submitted`);
      const wbs = await this.wbs(trx, id);
      if (!wbs.length) throw new UnprocessableEntityException('Add the WBS and budgets first');
      if (new Decimal(p.budget_cost).lte(0))
        throw new UnprocessableEntityException('The budget is zero');
      if (
        p.status !== 'draft' &&
        p.approved_budget_cost !== null &&
        new Decimal(p.approved_budget_cost).eq(p.budget_cost) &&
        wbs.every(
          (w) =>
            w.approved_budget_cost !== null &&
            new Decimal(w.approved_budget_cost).eq(w.budget_cost),
        )
      )
        throw new ConflictException('The budget has not changed since it was approved');
      const round = p.approval_round + 1;
      const margin = new Decimal(p.contract_value).minus(p.budget_cost);
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'project_budget',
          documentId: id,
          documentNumber: p.code,
          revision: round,
          title: `${p.code}: ${p.name} budget${round > 1 ? ` (revision ${round})` : ''}`,
          amount: new Decimal(p.budget_cost).toFixed(2),
          currency: 'AED',
          materialFields: this.materialFields(p, wbs),
        },
        trx,
      );
      const approved = request.status === 'approved';
      await trx
        .updateTable('projects')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: p.status === 'draft' ? (approved ? 'active' : 'pending_approval') : p.status,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'project.budget_submitted',
        entityType: 'project',
        entityId: id,
        after: {
          round,
          budget_cost: p.budget_cost,
          contract_value: p.contract_value,
          margin: margin.toFixed(2),
        },
      });
    });
    return this.get(ctx, id);
  }

  async withdrawBudget(ctx: RequestContext, id: string) {
    const p = await this.lock(this.db, ctx.companyId!, id);
    if (!p.approval_request_id) throw new ConflictException('Nothing is waiting for approval');
    const summary = await this.approvals.summary(p.company_id, p.approval_request_id);
    if (summary?.status !== 'pending')
      throw new ConflictException('Nothing is waiting for approval');
    await this.approvals.cancel(ctx, p.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  async setStatus(ctx: RequestContext, id: string, status: ProjectStatus, reason?: string | null) {
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, ctx.companyId!, id);
      if (!(TRANSITIONS[p.status] ?? []).includes(status))
        throw new ConflictException(
          `A ${p.status.replace('_', ' ')} project cannot become ${status.replace('_', ' ')}`,
        );
      await trx
        .updateTable('projects')
        .set({ status, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `project.${status}`,
        entityType: 'project',
        entityId: id,
        before: { status: p.status },
        after: { status, reason: reason ?? null },
      });
      await emitEvent(trx, {
        companyId: p.company_id,
        type: 'project.status_changed',
        aggregateType: 'project',
        aggregateId: id,
        payload: { code: p.code, from: p.status, to: status },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------
  // Costs and progress
  // -------------------------------------------------------------------------

  /**
   * Budget, actual, committed and forecast cost per WBS node and category,
   * revenue and billing, and cost-to-cost progress (IFRS 15 over time):
   * progress = actual ÷ forecast cost, earned revenue = contract × progress,
   * and the difference to billing is a contract asset (under-billed) or a
   * contract liability (over-billed). The figures are a report; nothing is
   * posted automatically.
   */
  async costs(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const p = await this.lock(this.db, companyId, id);
    const wbs = await this.wbs(this.db, id);
    const entries = await this.db
      .selectFrom('gl_entries as e')
      .innerJoin('accounts as a', 'a.id', 'e.account_id')
      .select([
        'e.wbs_id',
        'e.cost_category',
        'a.type',
        'a.code',
        'a.name',
        (eb) => eb.fn.sum<string>('e.debit').as('debit'),
        (eb) => eb.fn.sum<string>('e.credit').as('credit'),
      ])
      .where('e.company_id', '=', companyId)
      .where('e.project_id', '=', id)
      .where('a.type', 'in', ['expense', 'revenue'])
      .groupBy(['e.wbs_id', 'e.cost_category', 'a.type', 'a.code', 'a.name'])
      .execute();
    const commitments = await this.orders.openCommitments(companyId, {
      projectReference: p.code,
      salesOrderId: p.sales_order_id,
    });
    const invoices = await this.db
      .selectFrom('customer_invoices')
      .select([
        'kind',
        (eb) => eb.fn.sum<string>('subtotal').as('net'),
        (eb) => eb.fn.sum<string>('total_base').as('gross'),
      ])
      .where('company_id', '=', companyId)
      .where('project_id', '=', id)
      .where('status', 'in', ['posted', 'partially_paid', 'paid'])
      .groupBy('kind')
      .execute();
    const received = await this.db
      .selectFrom('payment_allocations as pa')
      .innerJoin('customer_invoices as i', 'i.id', 'pa.invoice_id')
      .select((eb) => eb.fn.sum<string>('pa.amount').as('amount'))
      .where('i.project_id', '=', id)
      .where('pa.applied', '=', true)
      .where('pa.payment_id', 'is not', null)
      .executeTakeFirst();

    const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
    const actualBy = new Map<string, Decimal>();
    const byCategory = new Map<string, Decimal>();
    const byAccount: { code: string; name: string; amount: string }[] = [];
    let actual = D(0);
    let revenue = D(0);
    for (const e of entries) {
      if (e.type === 'expense') {
        const amt = D(e.debit).minus(D(e.credit));
        actual = actual.plus(amt);
        const k = e.wbs_id ?? 'unassigned';
        actualBy.set(k, (actualBy.get(k) ?? D(0)).plus(amt));
        const cat = e.cost_category ?? 'other';
        byCategory.set(cat, (byCategory.get(cat) ?? D(0)).plus(amt));
        const acc = byAccount.find((a) => a.code === e.code);
        if (acc) acc.amount = D(acc.amount).plus(amt).toFixed(2);
        else byAccount.push({ code: e.code, name: e.name, amount: amt.toFixed(2) });
      } else revenue = revenue.plus(D(e.credit).minus(D(e.debit)));
    }
    const committed = commitments.reduce((s, c) => s.plus(c.open_value_base), D(0));
    const budget = D(p.budget_cost);
    const approved = p.approved_budget_cost === null ? null : D(p.approved_budget_cost);
    const baseline = approved ?? budget;
    const forecast = Decimal.max(baseline, actual.plus(committed));
    const contract = D(p.contract_value);
    const progress = forecast.gt(0) ? Decimal.min(1, actual.div(forecast)) : D(0);
    const earned = contract.times(progress);
    const net = (kind: string) => D(invoices.find((i) => i.kind === kind)?.net);
    const invoiced = net('invoice').minus(net('credit_note'));
    const nodes = wbs.map((w) => {
      const a = actualBy.get(w.id) ?? D(0);
      const b = D(w.approved_budget_cost ?? w.budget_cost);
      return {
        id: w.id,
        code: w.code,
        name: w.name,
        category: w.category,
        budget_cost: D(w.budget_cost).toFixed(2),
        approved_budget_cost: w.approved_budget_cost,
        actual_cost: a.toFixed(2),
        remaining: b.minus(a).toFixed(2),
        used_pct: b.gt(0) ? a.div(b).times(100).toFixed(1) : null,
      };
    });
    const unassigned = actualBy.get('unassigned') ?? D(0);
    return {
      project_id: id,
      code: p.code,
      contract_value: contract.toFixed(2),
      budget_cost: budget.toFixed(2),
      approved_budget_cost: approved?.toFixed(2) ?? null,
      actual_cost: actual.toFixed(2),
      committed_cost: committed.toFixed(2),
      forecast_cost: forecast.toFixed(2),
      variance: baseline.minus(forecast).toFixed(2),
      budget_margin: contract.minus(baseline).toFixed(2),
      forecast_margin: contract.minus(forecast).toFixed(2),
      forecast_margin_pct: contract.gt(0)
        ? contract.minus(forecast).div(contract).times(100).toFixed(1)
        : null,
      progress_pct: progress.times(100).toFixed(1),
      earned_revenue: earned.toFixed(2),
      invoiced: invoiced.toFixed(2),
      revenue_posted: revenue.toFixed(2),
      cash_received: D(received?.amount).toFixed(2),
      // Positive: earned but not yet billed (contract asset); negative:
      // billed ahead of progress (contract liability).
      unbilled_revenue: earned.minus(invoiced).toFixed(2),
      wbs: [
        ...nodes,
        ...(unassigned.isZero()
          ? []
          : [
              {
                id: null,
                code: '—',
                name: 'Not assigned to a WBS element',
                category: 'other',
                budget_cost: '0.00',
                approved_budget_cost: null,
                actual_cost: unassigned.toFixed(2),
                remaining: unassigned.neg().toFixed(2),
                used_pct: null,
              },
            ]),
      ],
      by_category: [...byCategory.entries()].map(([category, amount]) => ({
        category,
        amount: amount.toFixed(2),
      })),
      by_account: byAccount,
      commitments,
    };
  }

  /** Cost entries of a project (drill-down). */
  async ledger(ctx: RequestContext, id: string) {
    await this.lock(this.db, ctx.companyId!, id);
    return this.db
      .selectFrom('gl_entries as e')
      .innerJoin('accounts as a', 'a.id', 'e.account_id')
      .innerJoin('journals as j', 'j.id', 'e.journal_id')
      .leftJoin('project_wbs as w', 'w.id', 'e.wbs_id')
      .select([
        'e.id',
        'e.posting_date',
        'j.number as journal_number',
        'j.source_type',
        'j.source_number',
        'a.code as account_code',
        'a.name as account_name',
        'a.type as account_type',
        'w.code as wbs_code',
        'e.cost_category',
        'e.description',
        'e.debit',
        'e.credit',
      ])
      .where('e.company_id', '=', ctx.companyId!)
      .where('e.project_id', '=', id)
      .orderBy('e.posting_date', 'desc')
      .orderBy('j.number', 'desc')
      .limit(1000)
      .execute();
  }

  // -------------------------------------------------------------------------
  // Used by finance
  // -------------------------------------------------------------------------

  /** A milestone ready to invoice, with the amount to bill (ex VAT). */
  async milestoneForInvoice(trx: Kysely<DB>, companyId: string, milestoneId: string) {
    const m = await trx
      .selectFrom('project_milestones as m')
      .innerJoin('projects as p', 'p.id', 'm.project_id')
      .selectAll('m')
      .select([
        'p.code as project_code',
        'p.name as project_name',
        'p.customer_id',
        'p.sales_order_id',
        'p.contract_value',
        'p.status as project_status',
        'p.company_id',
      ])
      .where('m.id', '=', milestoneId)
      .where('p.company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!m) throw new NotFoundException('Milestone not found');
    if (m.invoice_id) throw new ConflictException('This milestone is already invoiced');
    if (m.status !== 'achieved')
      throw new ConflictException(`Mark "${m.name}" done, with its proof, before invoicing it`);
    if (['draft', 'pending_approval', 'cancelled', 'closed'].includes(m.project_status))
      throw new ConflictException(`The project is ${m.project_status.replace('_', ' ')}`);
    if (!m.customer_id) throw new UnprocessableEntityException('The project has no customer');
    const amount = this.milestoneAmount(m.contract_value, m);
    if (amount.lte(0)) throw new UnprocessableEntityException('The milestone has no amount');
    return { milestone: m, amount };
  }

  async linkMilestoneInvoice(trx: Kysely<DB>, milestoneId: string, invoiceId: string | null) {
    const m = await trx
      .selectFrom('project_milestones')
      .select(['status', 'achieved_at'])
      .where('id', '=', milestoneId)
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('project_milestones')
      .set({
        invoice_id: invoiceId,
        status: invoiceId ? 'invoiced' : m.achieved_at ? 'achieved' : 'planned',
      })
      .where('id', '=', milestoneId)
      .execute();
  }

  /** Check that a WBS element belongs to a project of the company. */
  async assertWbs(executor: Kysely<DB>, projectId: string, wbsId: string) {
    const w = await executor
      .selectFrom('project_wbs')
      .select('id')
      .where('id', '=', wbsId)
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    if (!w) throw new UnprocessableEntityException('That WBS element is not on the project');
  }

  async assertOpenProject(executor: Kysely<DB>, companyId: string, projectId: string) {
    const p = await executor
      .selectFrom('projects')
      .select(['code', 'status'])
      .where('id', '=', projectId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) throw new UnprocessableEntityException('Unknown project');
    if (['closed', 'cancelled'].includes(p.status))
      throw new UnprocessableEntityException(`Project ${p.code} is ${p.status}`);
    return p;
  }

  // -------------------------------------------------------------------------

  private canSeeCosts(ctx: RequestContext) {
    return !!ctx.permissions?.has('projects.costs.read');
  }

  private redact<T extends Record<string, unknown>>(ctx: RequestContext, row: T): T {
    if (this.canSeeCosts(ctx)) return row;
    const out: Record<string, unknown> = { ...row };
    for (const f of COST_FIELDS) out[f] = null;
    return out as T;
  }

  private milestoneAmount(
    contractValue: string,
    m: { amount: string | null; billing_pct: string | null },
  ) {
    if (m.amount) return new Decimal(m.amount);
    if (m.billing_pct)
      return new Decimal(contractValue).times(m.billing_pct).div(100).toDecimalPlaces(2);
    return new Decimal(0);
  }

  private materialFields(
    p: { contract_value: string; budget_cost: string },
    wbs: { code: string; budget_cost: string }[],
  ) {
    return {
      contract_value: new Decimal(p.contract_value).toFixed(2),
      budget_cost: new Decimal(p.budget_cost).toFixed(2),
      wbs: wbs.map((w) => [w.code, new Decimal(w.budget_cost).toFixed(2)]),
    };
  }

  private wbs(executor: Kysely<DB>, projectId: string) {
    return executor
      .selectFrom('project_wbs')
      .selectAll()
      .where('project_id', '=', projectId)
      .orderBy('sort_order')
      .orderBy('code')
      .execute();
  }

  private async writeWbs(
    trx: Kysely<DB>,
    p: { id: string; status: ProjectStatus },
    nodes: WbsInput[],
  ) {
    const codes = new Set<string>();
    for (const n of nodes) {
      if (codes.has(n.code))
        throw new UnprocessableEntityException(`WBS code ${n.code} is repeated`);
      codes.add(n.code);
      if (n.parentCode && !nodes.some((x) => x.code === n.parentCode))
        throw new UnprocessableEntityException(`WBS ${n.code}: unknown parent ${n.parentCode}`);
      if (n.parentCode === n.code)
        throw new UnprocessableEntityException(`WBS ${n.code} cannot be its own parent`);
    }
    const existing = await this.wbs(trx, p.id);
    const keep = new Set(nodes.map((n) => n.id).filter(Boolean));
    for (const e of existing.filter((e) => !keep.has(e.id))) {
      const used = await trx
        .selectFrom('gl_entries')
        .select('id')
        .where('wbs_id', '=', e.id)
        .limit(1)
        .executeTakeFirst();
      const usedElsewhere =
        used ??
        (await trx
          .selectFrom('project_milestones')
          .select('id')
          .where('wbs_id', '=', e.id)
          .where('project_id', '=', p.id)
          .limit(1)
          .executeTakeFirst());
      if (usedElsewhere)
        throw new ConflictException(`WBS ${e.code} has costs or milestones and cannot be removed`);
    }
    // Clear parents first so nodes can be re-parented or removed freely.
    await trx
      .updateTable('project_wbs')
      .set({ parent_id: null })
      .where('project_id', '=', p.id)
      .execute();
    const removed = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
    if (removed.length) await trx.deleteFrom('project_wbs').where('id', 'in', removed).execute();
    // Temporarily free codes so they can be swapped between nodes.
    await trx
      .updateTable('project_wbs')
      .set({ code: sql<string>`'~' || id::text` })
      .where('project_id', '=', p.id)
      .execute();
    const ids = new Map<string, string>();
    for (const [i, n] of nodes.entries()) {
      const values = {
        code: n.code,
        name: n.name,
        category: n.category ?? 'other',
        budget_cost: new Decimal(n.budgetCost ?? 0).toFixed(2),
        sort_order: (i + 1) * 10,
      };
      if (n.id && existing.some((e) => e.id === n.id)) {
        await trx.updateTable('project_wbs').set(values).where('id', '=', n.id).execute();
        ids.set(n.code, n.id);
      } else {
        const row = await trx
          .insertInto('project_wbs')
          .values({ project_id: p.id, ...values })
          .returning('id')
          .executeTakeFirstOrThrow();
        ids.set(n.code, row.id);
      }
    }
    for (const n of nodes)
      if (n.parentCode)
        await trx
          .updateTable('project_wbs')
          .set({ parent_id: ids.get(n.parentCode)! })
          .where('id', '=', ids.get(n.code)!)
          .execute();
    const total = nodes.reduce((s, n) => s.plus(n.budgetCost ?? 0), new Decimal(0));
    await trx
      .updateTable('projects')
      .set({ budget_cost: total.toFixed(2), updated_at: new Date() })
      .where('id', '=', p.id)
      .execute();
  }

  private async writeMilestones(trx: Kysely<DB>, p: { id: string }, list: MilestoneInput[]) {
    const existing = await trx
      .selectFrom('project_milestones')
      .selectAll()
      .where('project_id', '=', p.id)
      .execute();
    const keep = new Set(list.map((m) => m.id).filter(Boolean));
    for (const e of existing)
      if (!keep.has(e.id) && e.status === 'invoiced')
        throw new ConflictException(`"${e.name}" is invoiced and cannot be removed`);
    const removed = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
    if (removed.length)
      await trx.deleteFrom('project_milestones').where('id', 'in', removed).execute();
    const pct = list.reduce((s, m) => s.plus(m.billingPct ?? 0), new Decimal(0));
    if (pct.gt(100))
      throw new UnprocessableEntityException(`Billing milestones add up to ${pct.toString()}%`);
    for (const [i, m] of list.entries()) {
      if (m.billingPct && m.amount)
        throw new UnprocessableEntityException(`"${m.name}": give a percentage or an amount`);
      let wbsId: string | null = null;
      if (m.wbsCode) {
        const w = await trx
          .selectFrom('project_wbs')
          .select('id')
          .where('project_id', '=', p.id)
          .where('code', '=', m.wbsCode)
          .executeTakeFirst();
        if (!w) throw new UnprocessableEntityException(`"${m.name}": unknown WBS ${m.wbsCode}`);
        wbsId = w.id;
      }
      const values = {
        name: m.name,
        wbs_id: wbsId,
        due_date: m.dueDate ?? null,
        billing_pct: m.billingPct ?? null,
        amount: m.amount ?? null,
        notes: m.notes ?? null,
        stage: m.stage ?? null,
        proof_kind: m.proofKind ?? proofKindForStage(m.stage ?? null),
        sort_order: (i + 1) * 10,
      };
      const prior = m.id ? existing.find((e) => e.id === m.id) : undefined;
      if (prior) {
        if (
          prior.status === 'invoiced' &&
          (prior.billing_pct !== values.billing_pct || prior.amount !== values.amount)
        ) {
          const same =
            new Decimal(prior.billing_pct ?? 0).eq(values.billing_pct ?? 0) &&
            new Decimal(prior.amount ?? 0).eq(values.amount ?? 0);
          if (!same)
            throw new ConflictException(`"${prior.name}" is invoiced; its amount cannot change`);
        }
        await trx
          .updateTable('project_milestones')
          .set(values)
          .where('id', '=', prior.id)
          .execute();
      } else {
        await trx
          .insertInto('project_milestones')
          .values({ project_id: p.id, ...values })
          .execute();
      }
    }
  }

  private async checkRefs(executor: Kysely<DB>, companyId: string, input: ProjectInput) {
    const check = async (
      table: 'customers' | 'sales_orders' | 'sites',
      id: string,
      label: string,
    ) => {
      const row = await executor
        .selectFrom(table)
        .select('id')
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!row) throw new UnprocessableEntityException(`Unknown ${label}`);
    };
    if (input.customerId) await check('customers', input.customerId, 'customer');
    if (input.salesOrderId) await check('sales_orders', input.salesOrderId, 'sales order');
    if (input.siteId) await check('sites', input.siteId, 'site');
    if (input.projectManagerId) {
      const u = await executor
        .selectFrom('users')
        .select(['id', 'status'])
        .where('id', '=', input.projectManagerId)
        .executeTakeFirst();
      if (!u || u.status !== 'active')
        throw new UnprocessableEntityException('Unknown project manager');
    }
  }

  async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const p = await executor
      .selectFrom('projects')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!p) throw new NotFoundException('Project not found');
    return p;
  }
}
