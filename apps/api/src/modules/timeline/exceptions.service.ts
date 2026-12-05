import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';

export interface ExceptionRow {
  id: string;
  kind: string;
  level: 'bad' | 'warn' | 'info';
  title: string;
  detail: string;
  path: string;
  amount: string | null;
  /** Days overdue (positive) or days left (negative). */
  days: number | null;
  at: Date | string | null;
}

const LIMIT = 200;
const n = (v: unknown) => Number(v ?? 0);

/**
 * The exception inbox: one list of the things that went wrong or are about
 * to, row by row, so nobody has to visit each register to find them. Each
 * kind is shown only to people with access to that register.
 */
@Injectable()
export class ExceptionsService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  async list(ctx: RequestContext): Promise<ExceptionRow[]> {
    const can = (p: string) => ctx.permissions?.has(p) ?? false;
    const company = ctx.companyId!;
    const out: ExceptionRow[] = [];

    // Mentions are personal: unread ones, whatever the person's role.
    const mentions = await this.db
      .selectFrom('notifications')
      .select(['id', 'title', 'body', 'link', 'created_at'])
      .where('user_id', '=', ctx.user!.id)
      .where('company_id', '=', company)
      .where('type', '=', 'mention')
      .where('read_at', 'is', null)
      .orderBy('created_at', 'desc')
      .limit(LIMIT)
      .execute();
    for (const m of mentions)
      out.push({
        id: `mention:${m.id}`,
        kind: 'mention',
        level: 'info',
        title: m.title,
        detail: m.body ?? '',
        path: m.link ?? '/',
        amount: null,
        days: null,
        at: m.created_at,
      });

    if (can('finance.read')) {
      const inv = await this.db
        .selectFrom('reporting.receivables_open as r')
        .innerJoin('customers as c', 'c.id', 'r.customer_id')
        .innerJoin('customer_invoices as i', 'i.id', 'r.invoice_id')
        .select(['r.invoice_id', 'r.number', 'r.days_overdue', 'r.due_date', 'c.name'])
        // Retention still held is not due, so only the rest can be overdue.
        .select(
          sql<string>`r.balance - CASE WHEN i.retention_released_at IS NULL THEN round(i.retention_amount * i.fx_rate, 2) ELSE 0 END`.as(
            'balance',
          ),
        )
        .where('r.company_id', '=', company)
        .where('r.days_overdue', '>', 0)
        .where(
          sql<boolean>`i.total - i.amount_paid > CASE WHEN i.retention_released_at IS NULL THEN i.retention_amount ELSE 0 END`,
        )
        .orderBy('r.days_overdue', 'desc')
        .limit(LIMIT)
        .execute();
      for (const r of inv)
        out.push({
          id: `invoice:${r.invoice_id}`,
          kind: 'invoice_overdue',
          level: n(r.days_overdue) > 60 ? 'bad' : 'warn',
          title: `${r.number ?? 'Invoice'} · ${r.name}`,
          detail: `Unpaid ${n(r.days_overdue)} days after the due date`,
          path: `/invoices/${r.invoice_id}`,
          amount: String(r.balance),
          days: n(r.days_overdue),
          at: r.due_date,
        });
      const bills = await this.db
        .selectFrom('reporting.payables_open as p')
        .innerJoin('suppliers as s', 's.id', 'p.supplier_id')
        .select([
          'p.bill_id',
          'p.number',
          'p.balance',
          'p.due_date',
          's.name',
          sql<number>`current_date - p.due_date`.as('days'),
        ])
        .where('p.company_id', '=', company)
        .where(sql<boolean>`p.due_date < current_date`)
        .orderBy('p.due_date')
        .limit(LIMIT)
        .execute();
      for (const b of bills)
        out.push({
          id: `bill:${b.bill_id}`,
          kind: 'bill_overdue',
          level: 'warn',
          title: `${b.number} · ${b.name}`,
          detail: `Supplier bill ${n(b.days)} days past due`,
          path: `/bills/${b.bill_id}`,
          amount: String(b.balance),
          days: n(b.days),
          at: b.due_date,
        });
      // Post-dated cheques whose date has come: take them to the bank (G21).
      const cheques = await this.db
        .selectFrom('customer_cheques as q')
        .innerJoin('customers as c', 'c.id', 'q.customer_id')
        .select([
          'q.id',
          'q.cheque_no',
          'q.amount',
          'q.cheque_date',
          'q.status',
          'c.name',
          sql<number>`current_date - q.cheque_date`.as('days'),
        ])
        .where('q.company_id', '=', company)
        .where((eb) =>
          eb.or([
            eb.and([
              eb('q.status', '=', 'held'),
              eb('q.cheque_date', '<=', sql<string>`current_date`),
            ]),
            eb('q.status', '=', 'bounced'),
          ]),
        )
        .orderBy('q.cheque_date')
        .limit(LIMIT)
        .execute();
      for (const q of cheques)
        out.push({
          id: `cheque:${q.id}`,
          kind: q.status === 'bounced' ? 'cheque_bounced' : 'cheque_due',
          level: q.status === 'bounced' ? 'bad' : 'warn',
          title: `Cheque ${q.cheque_no} · ${q.name}`,
          detail:
            q.status === 'bounced'
              ? 'Bounced: deposit again or agree another payment'
              : 'Dated today or earlier: deposit it',
          path: '/cheques',
          amount: String(q.amount),
          days: n(q.days),
          at: q.cheque_date,
        });
    }

    if (can('procurement.orders.read')) {
      const pos = await this.db
        .selectFrom('purchase_orders as po')
        .innerJoin('suppliers as s', 's.id', 'po.supplier_id')
        .select([
          'po.id',
          'po.number',
          'po.total_base',
          'po.expected_delivery',
          's.name',
          sql<number>`current_date - po.expected_delivery`.as('days'),
        ])
        .where('po.company_id', '=', company)
        .where('po.status', 'in', ['issued', 'partially_received'])
        .where(sql<boolean>`po.expected_delivery < current_date`)
        .orderBy('po.expected_delivery')
        .limit(LIMIT)
        .execute();
      for (const p of pos)
        out.push({
          id: `po:${p.id}`,
          kind: 'po_late',
          level: n(p.days) > 14 ? 'bad' : 'warn',
          title: `${p.number} · ${p.name}`,
          detail: `Delivery ${n(p.days)} days late`,
          path: `/purchase-orders/${p.id}`,
          amount: p.total_base === null ? null : String(p.total_base),
          days: n(p.days),
          at: p.expected_delivery,
        });
    }

    if (can('sales.quotations.read')) {
      const quotes = await this.db
        .selectFrom('quotations as q')
        .innerJoin('customers as c', 'c.id', 'q.customer_id')
        .select([
          'q.id',
          'q.number',
          'q.revision',
          'q.project_name',
          'c.name',
          sql<Date>`q.quote_date + q.validity_days`.as('valid_until'),
          sql<number>`current_date - (q.quote_date + q.validity_days)`.as('days'),
        ])
        .where('q.company_id', '=', company)
        .where('q.status', '=', 'sent')
        .where(sql<boolean>`q.quote_date + q.validity_days <= current_date + 7`)
        .orderBy(sql`q.quote_date + q.validity_days`)
        .limit(LIMIT)
        .execute();
      for (const q of quotes) {
        const d = n(q.days);
        out.push({
          id: `quote:${q.id}`,
          kind: 'quote_expiring',
          level: d > 0 ? 'warn' : 'info',
          title: `${q.number}${q.revision > 1 ? ` rev ${q.revision}` : ''} · ${q.name}`,
          detail:
            d > 0
              ? `Sent, no answer, expired ${d} days ago: follow up or revise`
              : d === 0
                ? 'Sent, no answer, expires today'
                : `Sent, no answer, expires in ${-d} days`,
          path: `/quotations/${q.id}`,
          amount: null,
          days: d,
          at: q.valid_until,
        });
      }
    }

    // Orders not yet acknowledged to the customer two days after they came in (G17).
    if (can('sales.orders.read')) {
      const orders = await this.db
        .selectFrom('sales_orders as so')
        .innerJoin('customers as c', 'c.id', 'so.customer_id')
        .select([
          'so.id',
          'so.number',
          'so.customer_po_number',
          'c.name',
          'so.created_at',
          sql<number>`current_date - so.created_at::date`.as('days'),
        ])
        .where('so.company_id', '=', company)
        .where('so.acknowledged_at', 'is', null)
        .where('so.status', 'not in', ['cancelled', 'completed'])
        .where(sql<boolean>`so.created_at < now() - interval '2 days'`)
        // Orders converted from the archive were acknowledged outside the ERP.
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('migration_promotions as mp')
                .select('mp.id')
                .where('mp.target_type', '=', 'sales_order')
                .whereRef('mp.target_id', '=', 'so.id'),
            ),
          ),
        )
        .orderBy('so.created_at')
        .limit(LIMIT)
        .execute();
      for (const o of orders)
        out.push({
          id: `oa:${o.id}`,
          kind: 'oa_not_sent',
          level: 'warn',
          title: `${o.number} · ${o.name}`,
          detail: `Order acknowledgement not sent yet${o.customer_po_number ? ` (PO ${o.customer_po_number})` : ''}`,
          path: `/sales-orders/${o.id}`,
          amount: null,
          days: n(o.days),
          at: o.created_at,
        });
    }

    if (can('inventory.stock.read')) {
      const low = await this.db
        .selectFrom('reorder_rules as r')
        .innerJoin('products as p', 'p.id', 'r.product_id')
        .innerJoin('warehouses as w', 'w.id', 'r.warehouse_id')
        .select([
          'r.id',
          'p.id as product_id',
          'p.sku',
          'p.name',
          'w.code as warehouse',
          'r.min_qty',
          sql<string>`COALESCE((
            SELECT sum(b.quantity) FROM stock_balances b
            JOIN locations l ON l.id = b.location_id
            WHERE b.product_id = r.product_id AND l.warehouse_id = r.warehouse_id
          ), 0)`.as('on_hand'),
        ])
        .where('r.company_id', '=', company)
        .where('r.is_active', '=', true)
        .limit(1000)
        .execute();
      for (const l of low.filter((x) => n(x.on_hand) < n(x.min_qty)).slice(0, LIMIT))
        out.push({
          id: `stock:${l.id}`,
          kind: 'below_reorder',
          level: n(l.on_hand) <= 0 ? 'bad' : 'warn',
          title: `${l.sku} · ${l.name}`,
          detail: `${n(l.on_hand)} on hand in ${l.warehouse}, minimum ${n(l.min_qty)}`,
          path: `/products/${l.product_id}`,
          amount: null,
          days: null,
          at: null,
        });
      // G18: goods left in the receiving area more than two days.
      const waiting = await this.db
        .selectFrom('stock_balances as b')
        .innerJoin('locations as l', 'l.id', 'b.location_id')
        .innerJoin('warehouses as w', 'w.id', 'l.warehouse_id')
        .innerJoin('products as p', 'p.id', 'b.product_id')
        .select([
          'b.id',
          'p.sku',
          'p.name',
          'b.quantity',
          'w.code as warehouse',
          'b.updated_at',
          sql<string>`floor(extract(epoch from now() - b.updated_at) / 86400)`.as('days'),
        ])
        .where('b.company_id', '=', company)
        .where('l.kind', '=', 'receiving')
        .where('b.quantity', '>', '0')
        .where('b.updated_at', '<', sql<Date>`now() - interval '2 days'`)
        .orderBy('b.updated_at')
        .limit(LIMIT)
        .execute();
      for (const b of waiting)
        out.push({
          id: `putaway:${b.id}`,
          kind: 'not_put_away',
          level: 'warn',
          title: `${b.sku} · ${b.name}`,
          detail: `${n(b.quantity)} waiting in receiving at ${b.warehouse}: put away`,
          path: '/goods-receipts',
          amount: null,
          days: n(b.days),
          at: b.updated_at,
        });
    }

    if (can('service.read')) {
      const tickets = await this.db
        .selectFrom('service_tickets as t')
        .innerJoin('customers as c', 'c.id', 't.customer_id')
        .select([
          't.id',
          't.number',
          't.subject',
          't.resolution_due',
          'c.name',
          't.response_breached',
        ])
        .where('t.company_id', '=', company)
        .where('t.status', 'not in', ['resolved', 'closed', 'cancelled'])
        .where((eb) =>
          eb.or([eb('t.response_breached', '=', true), eb('t.resolution_breached', '=', true)]),
        )
        .limit(LIMIT)
        .execute();
      for (const t of tickets)
        out.push({
          id: `ticket:${t.id}`,
          kind: 'sla_breach',
          level: 'bad',
          title: `${t.number} · ${t.name}`,
          detail: `${t.response_breached ? 'Response' : 'Resolution'} time missed: ${t.subject}`,
          path: `/service-tickets/${t.id}`,
          amount: null,
          days: null,
          at: t.resolution_due,
        });
    }

    if (can('maintenance.read')) {
      const eq = await this.db
        .selectFrom('equipment')
        .select([
          'id',
          'code',
          'name',
          'calibration_due',
          sql<number>`current_date - calibration_due`.as('days'),
        ])
        .where('company_id', '=', company)
        .where('requires_calibration', '=', true)
        .where('status', '!=', 'retired')
        .where(sql<boolean>`calibration_due <= current_date + 7`)
        .limit(LIMIT)
        .execute();
      for (const e of eq)
        out.push({
          id: `calibration:${e.id}`,
          kind: 'calibration_due',
          level: n(e.days) > 0 ? 'bad' : 'warn',
          title: `${e.code} · ${e.name}`,
          detail:
            n(e.days) > 0
              ? `Calibration ${n(e.days)} days overdue`
              : 'Calibration due within 7 days',
          path: `/equipment/${e.id}`,
          amount: null,
          days: n(e.days),
          at: e.calibration_due,
        });
    }

    if (can('governance.read')) {
      const jobs = await this.db
        .selectFrom('scheduled_job_runs')
        .select(['id', 'job', 'started_at', 'result'])
        .where((eb) => eb.or([eb('company_id', '=', company), eb('company_id', 'is', null)]))
        .where('status', '=', 'failed')
        .where('started_at', '>', sql<Date>`now() - interval '7 days'`)
        .orderBy('started_at', 'desc')
        .limit(20)
        .execute();
      for (const j of jobs)
        out.push({
          id: `job:${j.id}`,
          kind: 'job_failed',
          level: 'bad',
          title: `Scheduled job failed: ${j.job}`,
          detail: String((j.result as Record<string, unknown>)?.error ?? 'See the job log'),
          path: '/jobs',
          amount: null,
          days: null,
          at: j.started_at,
        });
    }

    const rank = { bad: 0, warn: 1, info: 2 };
    return out.sort((a, b) => rank[a.level] - rank[b.level] || (b.days ?? 0) - (a.days ?? 0));
  }
}
