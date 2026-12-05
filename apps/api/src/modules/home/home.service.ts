import { dealPipeline } from '../tenders/tenders.service';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { RequestContext } from '../../common/auth-context';
import { DATABASE, Database } from '../../database/database';
import { ApprovalsService } from '../approvals/approvals.service';
import { GovernanceService } from '../governance/governance.service';

const n = (v: unknown) => Number(v ?? 0);

/** Pages that show the document behind an approval (mirrors the web app). */
const DOCUMENT_PATH: Record<string, string> = {
  quotation: '/quotations',
  bom: '/boms',
  purchase_requisition: '/purchase-requisitions',
  purchase_order: '/purchase-orders',
  stock_adjustment: '/stock-adjustments',
  project_budget: '/projects',
  journal_entry: '/journals',
  payment_voucher: '/payments',
  credit_note: '/invoices',
};

export interface Alert {
  /** Stable code, so the web app can show the alert in the user's language. */
  kind:
    'sod_blocking' | 'sod_review' | 'calibration_due' | 'access_review' | 'sla_breach' | 'po_late';
  count?: number;
  level: 'bad' | 'warn' | 'info';
  title: string;
  detail: string;
  path: string;
}

/**
 * The home dashboard and global search. Every figure is included only when
 * the user holds the permission for the screen it comes from, so the home
 * page never shows more than the user could find elsewhere.
 */
@Injectable()
export class HomeService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly approvals: ApprovalsService,
    private readonly governance: GovernanceService,
  ) {}

  async summary(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    const can = (p: string) => !!ctx.permissions?.has(p);
    const company = await this.db
      .selectFrom('companies')
      .select(['base_currency', 'legal_name'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();

    const kpis: Record<string, Record<string, number | string>> = {};
    const out: {
      currency: string;
      kpis: typeof kpis;
      revenueByMonth?: { month: string; revenue: number; legacy?: number }[];
      pipelineByStage?: { stage: string; count: number; value: number; weighted: number }[];
      receivablesAgeing?: Record<'current' | 'd30' | 'd60' | 'd90' | 'over90', number>;
      approvals?: unknown[];
      approvalsTotal?: number;
      alerts: Alert[];
    } = { currency: company.base_currency, kpis, alerts: [] };

    if (can('finance.read')) {
      const months = await this.db
        .selectFrom('reporting.revenue_monthly')
        .select(['month', 'revenue'])
        .where('company_id', '=', companyId)
        .where(
          'month',
          '>=',
          sql<string>`(date_trunc('month', current_date) - interval '5 months')::date`,
        )
        .orderBy('month')
        .execute();
      // Invoices from before the ERP (archived, never posted) still count as revenue here.
      const legacy = await this.db
        .selectFrom('legacy_documents')
        .select([
          sql<string>`to_char(date_trunc('month', document_date), 'YYYY-MM-DD')`.as('month'),
          sql<string>`sum((data->>'net')::numeric)`.as('revenue'),
        ])
        .where('company_id', '=', companyId)
        .where('document_type', '=', 'customer_invoice')
        .where('currency', '=', company.base_currency)
        // Latest revision only; cancelled or removed invoices are not revenue.
        .where(sql<boolean>`COALESCE(data->>'voided', '') <> 'true'`)
        .where(sql<boolean>`COALESCE(data->>'cancelled', '') <> 'true'`)
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('legacy_documents as n')
                .select('n.id')
                .whereRef('n.company_id', '=', 'legacy_documents.company_id')
                .whereRef('n.document_type', '=', 'legacy_documents.document_type')
                .whereRef('n.number', '=', 'legacy_documents.number')
                .whereRef('n.revision', '>', 'legacy_documents.revision'),
            ),
          ),
        )
        .where(sql<boolean>`data->>'net' ~ '^-?[0-9.]+$'`)
        // Ones brought live at go-live are already in the ERP's own invoices.
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('customer_invoices as ci')
                .select('ci.id')
                .whereRef('ci.company_id', '=', 'legacy_documents.company_id')
                .whereRef('ci.number', '=', 'legacy_documents.number'),
            ),
          ),
        )
        .where(
          'document_date',
          '>=',
          sql<string>`(date_trunc('month', current_date) - interval '5 months')::date`,
        )
        .groupBy(sql`date_trunc('month', document_date)`)
        .execute();
      const series: { month: string; revenue: number; legacy?: number }[] = [];
      const start = new Date();
      start.setUTCDate(1);
      for (let i = 5; i >= 0; i--) {
        const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - i, 1));
        const key = d.toISOString().slice(0, 10);
        const old = n(legacy.find((m) => m.month === key)?.revenue);
        series.push({
          month: key,
          revenue: n(months.find((m) => m.month === key)?.revenue) + old,
          ...(old ? { legacy: old } : {}),
        });
      }
      out.revenueByMonth = series;
      kpis.revenueMonth = {
        value: series[5]!.revenue,
        previous: series[4]!.revenue,
      };

      const ageing = await this.db
        .selectFrom('reporting.receivables_open')
        .select([
          sql<string>`COALESCE(sum(balance) FILTER (WHERE days_overdue = 0), 0)`.as('current'),
          sql<string>`COALESCE(sum(balance) FILTER (WHERE days_overdue BETWEEN 1 AND 30), 0)`.as(
            'd30',
          ),
          sql<string>`COALESCE(sum(balance) FILTER (WHERE days_overdue BETWEEN 31 AND 60), 0)`.as(
            'd60',
          ),
          sql<string>`COALESCE(sum(balance) FILTER (WHERE days_overdue BETWEEN 61 AND 90), 0)`.as(
            'd90',
          ),
          sql<string>`COALESCE(sum(balance) FILTER (WHERE days_overdue > 90), 0)`.as('over90'),
          sql<string>`count(*) FILTER (WHERE days_overdue > 0)`.as('overdue_count'),
        ])
        .where('company_id', '=', companyId)
        .executeTakeFirstOrThrow();
      out.receivablesAgeing = {
        current: n(ageing.current),
        d30: n(ageing.d30),
        d60: n(ageing.d60),
        d90: n(ageing.d90),
        over90: n(ageing.over90),
      };
      kpis.overdueReceivables = {
        value: n(ageing.d30) + n(ageing.d60) + n(ageing.d90) + n(ageing.over90),
        count: n(ageing.overdue_count),
      };

      const payables = await this.db
        .selectFrom('reporting.payables_open')
        .select([
          sql<string>`COALESCE(sum(balance), 0)`.as('value'),
          sql<string>`count(*)`.as('count'),
        ])
        .where('company_id', '=', companyId)
        .where(sql<boolean>`COALESCE(due_date, bill_date) <= current_date + 30`)
        .executeTakeFirstOrThrow();
      kpis.payablesDue = { value: n(payables.value), count: n(payables.count) };
    }

    if (can('crm.opportunities.read')) {
      // One entry per deal, not per quote or bidder (docs/standards.md).
      out.pipelineByStage = await dealPipeline(this.db, companyId);
      const open = out.pipelineByStage.filter((s) => s.stage !== 'won');
      kpis.pipeline = {
        value: open.reduce((a, s) => a + s.value, 0),
        weighted: open.reduce((a, s) => a + s.weighted, 0),
        count: open.reduce((a, s) => a + s.count, 0),
      };
    }

    if (can('sales.orders.read')) {
      // Backlog: what is still to invoice on open orders, not their full value.
      const b = await this.db
        .selectFrom('reporting.order_backlog as o')
        .select([
          sql<string>`COALESCE(sum(GREATEST(0, o.order_value - COALESCE((
            SELECT sum(CASE WHEN i.kind = 'credit_note' THEN -1 ELSE 1 END * i.subtotal)
              FROM customer_invoices i
             WHERE i.sales_order_id = o.sales_order_id
               AND i.status IN ('posted', 'partially_paid', 'paid')), 0))), 0)`.as('value'),
          sql<string>`count(*)`.as('count'),
        ])
        .where('o.company_id', '=', companyId)
        .executeTakeFirstOrThrow();
      kpis.backlog = { value: n(b.value), count: n(b.count) };
    }

    if (can('sales.quotations.read')) {
      const q = await this.db
        .selectFrom('quotations')
        .select([
          sql<string>`count(*)`.as('count'),
          sql<string>`COALESCE(sum(approval_amount), 0)`.as('value'),
        ])
        .where('company_id', '=', companyId)
        .where('status', '=', 'pending_approval')
        .executeTakeFirstOrThrow();
      kpis.quotesPending = { count: n(q.count), value: n(q.value) };
    }

    if (can('procurement.orders.read')) {
      const p = await this.db
        .selectFrom('purchase_orders')
        .select([
          sql<string>`count(*)`.as('count'),
          sql<string>`COALESCE(sum(total_base), 0)`.as('value'),
          sql<string>`count(*) FILTER (WHERE expected_delivery < current_date AND status IN ('issued', 'partially_received'))`.as(
            'late',
          ),
        ])
        .where('company_id', '=', companyId)
        .where('status', 'in', ['pending_approval', 'approved', 'issued', 'partially_received'])
        .executeTakeFirstOrThrow();
      kpis.openPurchaseOrders = { count: n(p.count), value: n(p.value), late: n(p.late) };
    }

    if (can('inventory.stock.read')) {
      const r = await this.db
        .selectFrom('reorder_rules as r')
        .select(sql<string>`count(*)`.as('count'))
        .where('r.company_id', '=', companyId)
        .where('r.is_active', '=', true)
        .where(
          sql<boolean>`COALESCE((
            SELECT sum(b.quantity) FROM stock_balances b
            JOIN locations l ON l.id = b.location_id
            WHERE b.product_id = r.product_id AND l.warehouse_id = r.warehouse_id
          ), 0) < r.min_qty`,
        )
        .executeTakeFirstOrThrow();
      kpis.belowReorder = { count: n(r.count) };
    }

    if (can('service.read')) {
      const t = await this.db
        .selectFrom('service_tickets')
        .select([
          sql<string>`count(*)`.as('count'),
          sql<string>`count(*) FILTER (WHERE response_breached OR resolution_breached)`.as(
            'breached',
          ),
        ])
        .where('company_id', '=', companyId)
        .where('status', 'not in', ['resolved', 'closed', 'cancelled'])
        .executeTakeFirstOrThrow();
      kpis.openTickets = { count: n(t.count), breached: n(t.breached) };
    }

    if (can('maintenance.read')) {
      const w = await this.db
        .selectFrom('work_orders')
        .select([
          sql<string>`count(*)`.as('count'),
          sql<string>`count(*) FILTER (WHERE due_date < current_date)`.as('overdue'),
        ])
        .where('company_id', '=', companyId)
        .where('status', 'in', ['open', 'in_progress', 'on_hold'])
        .executeTakeFirstOrThrow();
      kpis.openWorkOrders = { count: n(w.count), overdue: n(w.overdue) };
      const cal = await this.db
        .selectFrom('equipment')
        .select(sql<string>`count(*)`.as('count'))
        .where('company_id', '=', companyId)
        .where('requires_calibration', '=', true)
        .where('status', '!=', 'retired')
        .where(sql<boolean>`calibration_due <= current_date + 7`)
        .executeTakeFirstOrThrow();
      if (n(cal.count))
        out.alerts.push({
          kind: 'calibration_due',
          count: n(cal.count),
          level: 'warn',
          title: `${n(cal.count)} instrument${n(cal.count) === 1 ? '' : 's'} due for calibration`,
          detail: 'Within 7 days or overdue',
          path: '/equipment',
        });
    }

    if (can('hr.employees.read')) {
      const e = await this.db
        .selectFrom('employees')
        .select(sql<string>`count(*)`.as('count'))
        .where('company_id', '=', companyId)
        .where('status', 'in', ['onboarding', 'active', 'on_notice'])
        .executeTakeFirstOrThrow();
      kpis.employees = { count: n(e.count) };
    }

    if (can('approvals.requests.act')) {
      const inbox = await this.approvals.inbox(ctx);
      out.approvalsTotal = inbox.length;
      out.approvals = inbox.slice(0, 5).map((r) => ({
        id: r.id,
        title: r.title,
        document_type: r.document_type,
        document_number: r.document_number,
        path: DOCUMENT_PATH[r.document_type]
          ? `${DOCUMENT_PATH[r.document_type]}/${r.document_id}`
          : '/inbox',
        amount: r.amount,
        currency: r.currency,
        step_name: r.step_name,
        initiator_name: r.initiator_name,
        submitted_at: r.submitted_at,
      }));
    }

    if (can('governance.read')) {
      const sod = await this.governance.sodReport(ctx);
      if (sod.unresolved_blocking)
        out.alerts.unshift({
          kind: 'sod_blocking',
          count: sod.unresolved_blocking,
          level: 'bad',
          title: `${sod.unresolved_blocking} blocking duty conflict${sod.unresolved_blocking === 1 ? '' : 's'}`,
          detail: 'Users hold roles that should be split',
          path: '/sod',
        });
      else if (sod.total_conflicts)
        out.alerts.push({
          kind: 'sod_review',
          count: sod.total_conflicts,
          level: 'warn',
          title: `${sod.total_conflicts} duty conflict${sod.total_conflicts === 1 ? '' : 's'} to review`,
          detail: 'Warnings or approved exceptions',
          path: '/sod',
        });
      const reviews = await this.db
        .selectFrom('access_reviews')
        .select(['title', 'due_date'])
        .where('company_id', '=', companyId)
        .where('status', '=', 'open')
        .orderBy('due_date')
        .limit(2)
        .execute();
      for (const r of reviews)
        out.alerts.push({
          kind: 'access_review',
          level: r.due_date < new Date().toISOString().slice(0, 10) ? 'bad' : 'info',
          title: r.title,
          detail: `Access review due ${r.due_date}`,
          path: '/access-reviews',
        });
    }
    if (kpis.openTickets && n(kpis.openTickets.breached))
      out.alerts.push({
        kind: 'sla_breach',
        count: n(kpis.openTickets.breached),
        level: 'bad',
        title: `${kpis.openTickets.breached} service ticket${n(kpis.openTickets.breached) === 1 ? '' : 's'} past SLA`,
        detail: 'Response or resolution time missed',
        path: '/service-tickets',
      });
    if (kpis.openPurchaseOrders && n(kpis.openPurchaseOrders.late))
      out.alerts.push({
        kind: 'po_late',
        count: n(kpis.openPurchaseOrders.late),
        level: 'warn',
        title: `${kpis.openPurchaseOrders.late} purchase order${n(kpis.openPurchaseOrders.late) === 1 ? '' : 's'} late`,
        detail: 'Past the expected delivery date',
        path: '/purchase-orders',
      });
    return out;
  }

  /**
   * Find records by number or name across the areas the user can read.
   * Used by the Ctrl K command bar; the same rules would apply to an
   * assistant searching on the user's behalf.
   */
  async search(ctx: RequestContext, term: string) {
    const companyId = ctx.companyId!;
    const can = (p: string) => !!ctx.permissions?.has(p);
    const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const limit = 5;
    const hits: {
      kind: string;
      id: string;
      title: string;
      subtitle: string | null;
      path: string;
    }[] = [];
    const jobs: Promise<void>[] = [];

    if (can('crm.customers.read'))
      jobs.push(
        this.db
          .selectFrom('customers')
          .select(['id', 'code', 'name'])
          .where('company_id', '=', companyId)
          .where((eb) =>
            eb.or([
              eb('name', 'ilike', like),
              eb('code', 'ilike', like),
              eb('name_ar', 'ilike', like),
            ]),
          )
          .orderBy('name')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'customer',
                id: r.id,
                title: r.name,
                subtitle: `Customer · ${r.code}`,
                path: `/customers/${r.id}`,
              });
          }),
      );
    if (can('sales.quotations.read'))
      jobs.push(
        this.db
          .selectFrom('quotations')
          .select(['id', 'number', 'project_name', 'status'])
          .where('company_id', '=', companyId)
          .where((eb) => eb.or([eb('number', 'ilike', like), eb('project_name', 'ilike', like)]))
          .orderBy('created_at', 'desc')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'quotation',
                id: r.id,
                title: `${r.number} · ${r.project_name}`,
                subtitle: 'Quotation',
                path: `/quotations/${r.id}`,
              });
          }),
      );
    if (can('sales.orders.read'))
      jobs.push(
        this.db
          .selectFrom('sales_orders')
          .select(['id', 'number', 'project_name'])
          .where('company_id', '=', companyId)
          .where((eb) =>
            eb.or([
              eb('number', 'ilike', like),
              eb('project_name', 'ilike', like),
              eb('customer_po_number', 'ilike', like),
            ]),
          )
          .orderBy('created_at', 'desc')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'sales_order',
                id: r.id,
                title: `${r.number} · ${r.project_name}`,
                subtitle: 'Sales order',
                path: `/sales-orders/${r.id}`,
              });
          }),
      );
    if (can('procurement.orders.read'))
      jobs.push(
        this.db
          .selectFrom('purchase_orders as p')
          .innerJoin('suppliers as s', 's.id', 'p.supplier_id')
          .select(['p.id', 'p.number', 's.name'])
          .where('p.company_id', '=', companyId)
          .where((eb) => eb.or([eb('p.number', 'ilike', like), eb('s.name', 'ilike', like)]))
          .orderBy('p.created_at', 'desc')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'purchase_order',
                id: r.id,
                title: r.number,
                subtitle: `Purchase order · ${r.name}`,
                path: `/purchase-orders/${r.id}`,
              });
          }),
      );
    if (can('procurement.suppliers.read'))
      jobs.push(
        this.db
          .selectFrom('suppliers')
          .select(['id', 'code', 'name'])
          .where('company_id', '=', companyId)
          .where((eb) =>
            eb.or([
              eb('name', 'ilike', like),
              eb('code', 'ilike', like),
              eb('name_ar', 'ilike', like),
            ]),
          )
          .orderBy('name')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'supplier',
                id: r.id,
                title: r.name,
                subtitle: `Supplier · ${r.code}`,
                path: `/suppliers/${r.id}`,
              });
          }),
      );
    if (can('engineering.products.read'))
      jobs.push(
        this.db
          .selectFrom('products')
          .select(['id', 'sku', 'name'])
          .where('company_id', '=', companyId)
          .where((eb) => eb.or([eb('name', 'ilike', like), eb('sku', 'ilike', like)]))
          .orderBy('sku')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'product',
                id: r.id,
                title: `${r.sku} · ${r.name}`,
                subtitle: 'Product',
                path: `/products/${r.id}`,
              });
          }),
      );
    if (can('projects.read'))
      jobs.push(
        this.db
          .selectFrom('projects')
          .select(['id', 'code', 'name'])
          .where('company_id', '=', companyId)
          .where((eb) => eb.or([eb('name', 'ilike', like), eb('code', 'ilike', like)]))
          .orderBy('code')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'project',
                id: r.id,
                title: `${r.code} · ${r.name}`,
                subtitle: 'Project',
                path: `/projects/${r.id}`,
              });
          }),
      );
    if (can('finance.read'))
      jobs.push(
        this.db
          .selectFrom('customer_invoices as i')
          .innerJoin('customers as c', 'c.id', 'i.customer_id')
          .select(['i.id', 'i.number', 'i.kind', 'c.name'])
          .where('i.company_id', '=', companyId)
          .where('i.number', 'ilike', like)
          .orderBy('i.created_at', 'desc')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'invoice',
                id: r.id,
                title: r.number ?? '',
                subtitle: `${r.kind === 'credit_note' ? 'Credit note' : 'Invoice'} · ${r.name}`,
                path: `/invoices/${r.id}`,
              });
          }),
      );
    if (can('hr.employees.read'))
      jobs.push(
        this.db
          .selectFrom('employees')
          .select(['id', 'employee_no', 'first_name', 'last_name'])
          .where('company_id', '=', companyId)
          .where((eb) =>
            eb.or([
              eb('employee_no', 'ilike', like),
              eb(sql<string>`first_name || ' ' || last_name`, 'ilike', like),
              eb('full_name_ar', 'ilike', like),
            ]),
          )
          .orderBy('first_name')
          .limit(limit)
          .execute()
          .then((rows) => {
            for (const r of rows)
              hits.push({
                kind: 'employee',
                id: r.id,
                title: `${r.first_name} ${r.last_name}`,
                subtitle: `Employee · ${r.employee_no}`,
                path: `/employees/${r.id}`,
              });
          }),
      );
    await Promise.all(jobs);
    return hits.slice(0, 20);
  }
}
