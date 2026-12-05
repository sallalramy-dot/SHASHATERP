import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import {
  addressText,
  cards,
  createDoc,
  day,
  finish,
  M,
  money,
  type Column,
  type Running,
  table,
  titleBand,
  totals,
} from '../../common/doc-kit';
import { PostingService } from './posting.service';

export interface StatementLine {
  date: string;
  type: 'invoice' | 'credit_note' | 'receipt';
  id: string;
  number: string;
  reference: string | null;
  due_date: string | null;
  debit: string;
  credit: string;
  balance: string;
  /** Invoices: what is still open, and the part held as retention. */
  open: string | null;
  retention_held: string | null;
  days_overdue: number | null;
}

const BUCKETS = ['current', '1_30', '31_60', '61_90', 'over_90'] as const;

/**
 * Statement of account (G21): every posted invoice, credit note and receipt
 * of a customer in AED with the running balance, open items with their age,
 * and retention held (not due until released). The same statement is the
 * payment reminder that is emailed to the customer.
 */
@Injectable()
export class StatementService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly posting: PostingService,
  ) {}

  async statement(ctx: RequestContext, customerId: string, f: { from?: string; to?: string } = {}) {
    const companyId = ctx.companyId!;
    const customer = await this.db
      .selectFrom('customers')
      .select(['id', 'code', 'name', 'vat_trn', 'billing_address', 'email'])
      .where('id', '=', customerId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!customer) throw new NotFoundException('Customer not found');
    const today = await this.posting.today(this.db, companyId);
    const to = f.to ?? today;
    const from = f.from ?? null;
    const invoices = await this.db
      .selectFrom('customer_invoices')
      .select([
        'id',
        'kind',
        'number',
        'invoice_date',
        'due_date',
        'customer_reference',
        'total',
        'total_base',
        'amount_paid',
        'fx_rate',
        'retention_amount',
        'retention_released_at',
      ])
      .where('company_id', '=', companyId)
      .where('customer_id', '=', customerId)
      .where('status', 'in', ['posted', 'partially_paid', 'paid'])
      .where('invoice_date', '<=', to)
      .execute();
    const receipts = await this.db
      .selectFrom('payments')
      .select(['id', 'number', 'payment_date', 'reference', 'amount_base'])
      .where('company_id', '=', companyId)
      .where('direction', '=', 'in')
      .where('party_type', '=', 'customer')
      .where('party_id', '=', customerId)
      .where('status', '=', 'posted')
      .where('payment_date', '<=', to)
      .execute();
    type Raw = Omit<StatementLine, 'balance'>;
    const raw: Raw[] = [];
    const ageing: Record<(typeof BUCKETS)[number], Decimal> = {
      current: new Decimal(0),
      '1_30': new Decimal(0),
      '31_60': new Decimal(0),
      '61_90': new Decimal(0),
      over_90: new Decimal(0),
    };
    let retention = new Decimal(0);
    for (const i of invoices) {
      const credit = i.kind === 'credit_note';
      const fx = new Decimal(i.fx_rate);
      const open = new Decimal(i.total).minus(i.amount_paid).times(fx);
      const held = i.retention_released_at
        ? new Decimal(0)
        : Decimal.min(open.abs(), new Decimal(i.retention_amount).times(fx));
      const due = credit ? new Decimal(0) : Decimal.max(0, open.minus(held));
      const daysOver =
        !credit && i.due_date && due.gt(0)
          ? Math.max(0, Math.floor((Date.parse(to) - Date.parse(i.due_date)) / 864e5))
          : null;
      if (!credit) {
        retention = retention.plus(held);
        const b =
          daysOver === null || daysOver === 0
            ? 'current'
            : daysOver <= 30
              ? '1_30'
              : daysOver <= 60
                ? '31_60'
                : daysOver <= 90
                  ? '61_90'
                  : 'over_90';
        ageing[b] = ageing[b].plus(due);
      } else if (open.gt(0)) ageing.current = ageing.current.minus(open);
      raw.push({
        date: String(i.invoice_date),
        type: credit ? 'credit_note' : 'invoice',
        id: i.id,
        number: i.number ?? '',
        reference: i.customer_reference,
        due_date: i.due_date ? String(i.due_date) : null,
        debit: credit ? '0.00' : new Decimal(i.total_base).toFixed(2),
        credit: credit ? new Decimal(i.total_base).toFixed(2) : '0.00',
        open: credit ? null : open.toFixed(2),
        retention_held: !credit && held.gt(0) ? held.toFixed(2) : null,
        days_overdue: daysOver,
      });
    }
    for (const p of receipts)
      raw.push({
        date: String(p.payment_date),
        type: 'receipt',
        id: p.id,
        number: p.number,
        reference: p.reference,
        due_date: null,
        debit: '0.00',
        credit: new Decimal(p.amount_base).toFixed(2),
        open: null,
        retention_held: null,
        days_overdue: null,
      });
    raw.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
    let balance = new Decimal(0);
    let opening = new Decimal(0);
    const lines: StatementLine[] = [];
    for (const l of raw) {
      balance = balance.plus(l.debit).minus(l.credit);
      if (from && l.date < from) {
        opening = balance;
        continue;
      }
      lines.push({ ...l, balance: balance.toFixed(2) });
    }
    const overdue = ageing['1_30'].plus(ageing['31_60']).plus(ageing['61_90']).plus(ageing.over_90);
    const company = await this.db
      .selectFrom('companies')
      .select(['legal_name', 'vat_trn', 'address', 'base_currency'])
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    return {
      customer,
      company,
      currency: company.base_currency,
      from,
      to,
      opening_balance: opening.toFixed(2),
      closing_balance: balance.toFixed(2),
      retention_held: retention.toFixed(2),
      due_now: Decimal.max(0, balance.minus(retention)).toFixed(2),
      overdue: overdue.toFixed(2),
      ageing: Object.fromEntries(BUCKETS.map((b) => [b, ageing[b].toFixed(2)])),
      lines,
    };
  }

  async pdf(ctx: RequestContext, customerId: string) {
    const s = await this.statement(ctx, customerId);
    const number = `SOA-${s.customer.code}-${s.to}`;
    const { doc, done } = createDoc(
      `STATEMENT OF ACCOUNT ${s.customer.name}`,
      s.company.legal_name,
    );
    const r: Running = { ref: `Statement of account · ${s.customer.name}` };
    const width = doc.page.width - 2 * M;
    const y = titleBand(doc, {
      title: 'Statement of Account',
      number: s.customer.code,
      facts: [
        ['As of', day(s.to)],
        ['Currency', s.currency],
      ],
    });
    cards(doc, y, [
      {
        label: 'From',
        lines: [
          s.company.legal_name,
          ...(addressText(s.company.address) ? [addressText(s.company.address)] : []),
          ...(s.company.vat_trn ? [`TRN ${s.company.vat_trn}`] : []),
        ],
      },
      {
        label: 'Customer',
        lines: [
          s.customer.name,
          ...(addressText(s.customer.billing_address)
            ? [addressText(s.customer.billing_address)]
            : []),
          ...(s.customer.vat_trn ? [`TRN ${s.customer.vat_trn}`] : []),
        ],
      },
      {
        label: 'Summary',
        rows: [
          ['Balance', money(s.closing_balance)],
          ['Overdue', money(s.overdue)],
          ['Retention held', s.retention_held === '0.00' ? null : money(s.retention_held)],
          ['Due now', money(s.due_now)],
        ],
      },
    ]);
    const cols: Column[] = [
      { key: 'date', title: 'Date', w: 66 },
      { key: 'desc', title: 'Document', w: width - 66 - 66 - 74 - 74 - 80 },
      { key: 'due', title: 'Due', w: 66 },
      { key: 'debit', title: 'Debit', w: 74, align: 'right' },
      { key: 'credit', title: 'Credit', w: 74, align: 'right' },
      { key: 'balance', title: 'Balance', w: 80, align: 'right' },
    ];
    const label = { invoice: 'Invoice', credit_note: 'Credit note', receipt: 'Payment received' };
    table(
      doc,
      cols,
      s.lines.map((l) => ({
        cells: {
          date: day(l.date),
          desc:
            `${label[l.type]} ${l.number}` +
            (l.reference ? ` · ${l.reference}` : '') +
            (l.days_overdue ? ` · ${l.days_overdue} days overdue` : '') +
            (l.retention_held ? ` · retention ${money(l.retention_held)}` : ''),
          due: l.due_date ? day(l.due_date) : '',
          debit: l.debit === '0.00' ? '' : money(l.debit),
          credit: l.credit === '0.00' ? '' : money(l.credit),
          balance: money(l.balance),
        },
      })),
      r,
    );
    totals(
      doc,
      [
        ['Current', money(s.ageing.current)],
        ['1–30 days overdue', money(s.ageing['1_30'])],
        ['31–60 days overdue', money(s.ageing['31_60'])],
        ['61–90 days overdue', money(s.ageing['61_90'])],
        ['Over 90 days overdue', money(s.ageing.over_90)],
        ...(s.retention_held !== '0.00'
          ? [
              ['Retention held (due at the end of the DLP)', money(s.retention_held)] as [
                string,
                string,
              ],
            ]
          : []),
      ],
      ['Balance due now', `${s.currency} ${money(s.due_now)}`],
      r,
    );
    finish(doc, done, { company: s.company });
    return { buffer: await done, fileName: `${number}.pdf`, statement: s };
  }
}
