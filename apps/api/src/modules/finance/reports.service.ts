import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { PostingService } from './posting.service';

const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);

const SECTION_LABELS: Record<string, string> = {
  bank: 'Cash and bank',
  receivable: 'Trade receivables',
  inventory: 'Inventory',
  tax: 'VAT',
  current_asset: 'Other current assets',
  fixed_asset: 'Property, plant and equipment',
  accumulated_depreciation: 'Accumulated depreciation',
  payable: 'Trade payables',
  current_liability: 'Other current liabilities',
  non_current_liability: 'Non-current liabilities',
  equity: 'Share capital and reserves',
  retained_earnings: 'Retained earnings',
  revenue: 'Revenue',
  other_income: 'Other income',
  cost_of_sales: 'Cost of sales',
  operating_expense: 'Operating expenses',
};

/**
 * Financial statements and ledgers, all computed from `gl_entries`.
 *
 * Profit and loss accounts are not closed with year-end journals: the
 * balance sheet shows prior years' results as retained earnings and the
 * current fiscal year's result as profit for the year.
 */
@Injectable()
export class ReportsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly posting: PostingService,
  ) {}

  private async fyStart(companyId: string, date: string) {
    const c = await this.db
      .selectFrom('companies')
      .select('fiscal_year_start_month')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow();
    const [y, m] = date.split('-').map(Number);
    const start = c.fiscal_year_start_month;
    const fy = m >= start ? y : y - 1;
    return `${fy}-${String(start).padStart(2, '0')}-01`;
  }

  private balances(
    companyId: string,
    opts: { from?: string; to: string; projectId?: string | null },
  ) {
    const q = this.db
      .selectFrom('accounts as a')
      .leftJoin('gl_entries as e', (j) => {
        let jj = j.onRef('e.account_id', '=', 'a.id').on('e.posting_date', '<=', opts.to);
        if (opts.from) jj = jj.on('e.posting_date', '>=', opts.from);
        if (opts.projectId) jj = jj.on('e.project_id', '=', opts.projectId);
        return jj;
      })
      .select([
        'a.id',
        'a.code',
        'a.name',
        'a.type',
        'a.subtype',
        'a.is_postable',
        (eb) => eb.fn.coalesce(eb.fn.sum<string>('e.debit'), sql<string>`0`).as('debit'),
        (eb) => eb.fn.coalesce(eb.fn.sum<string>('e.credit'), sql<string>`0`).as('credit'),
      ])
      .where('a.company_id', '=', companyId)
      .groupBy(['a.id', 'a.code', 'a.name', 'a.type', 'a.subtype', 'a.is_postable'])
      .orderBy('a.code');
    return q.execute();
  }

  async trialBalance(ctx: RequestContext, asOf?: string) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    const to = asOf ?? (await this.posting.today(this.db, companyId));
    const fyStart = await this.fyStart(companyId, to);
    const bs = await this.balances(companyId, { to });
    const pl = await this.balances(companyId, { from: fyStart, to });
    const prior = await this.balances(companyId, { to: dayBefore(fyStart) });
    const priorResult = prior
      .filter((a) => a.type === 'revenue' || a.type === 'expense')
      .reduce((s, a) => s.plus(D(a.credit).minus(a.debit)), D(0));
    const rows = bs
      .map((a) => {
        const src =
          a.type === 'revenue' || a.type === 'expense' ? pl.find((p) => p.id === a.id)! : a;
        const net = D(src.debit).minus(src.credit);
        return {
          account_id: a.id,
          code: a.code,
          name: a.name,
          type: a.type,
          debit: net.gt(0) ? net.toFixed(2) : '0.00',
          credit: net.lt(0) ? net.neg().toFixed(2) : '0.00',
        };
      })
      .filter((r) => r.debit !== '0.00' || r.credit !== '0.00');
    if (!priorResult.isZero())
      rows.push({
        account_id: null as unknown as string,
        code: '—',
        name: "Prior years' results (not yet closed to retained earnings)",
        type: 'equity',
        debit: priorResult.lt(0) ? priorResult.neg().toFixed(2) : '0.00',
        credit: priorResult.gt(0) ? priorResult.toFixed(2) : '0.00',
      });
    const totalDr = rows.reduce((s, r) => s.plus(r.debit), D(0));
    const totalCr = rows.reduce((s, r) => s.plus(r.credit), D(0));
    return {
      as_of: to,
      fiscal_year_start: fyStart,
      rows,
      total_debit: totalDr.toFixed(2),
      total_credit: totalCr.toFixed(2),
      balanced: totalDr.eq(totalCr),
    };
  }

  async profitAndLoss(
    ctx: RequestContext,
    f: { from?: string; to?: string; projectId?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    const to = f.to ?? (await this.posting.today(this.db, companyId));
    const from = f.from ?? (await this.fyStart(companyId, to));
    const rows = (await this.balances(companyId, { from, to, projectId: f.projectId })).filter(
      (a) => a.type === 'revenue' || a.type === 'expense',
    );
    const section = (subtypes: string[], sign: 1 | -1) => {
      const accounts = rows
        .filter((a) => subtypes.includes(a.subtype))
        .map((a) => ({
          code: a.code,
          name: a.name,
          amount: D(a.credit).minus(a.debit).times(sign),
        }))
        .filter((a) => !a.amount.isZero());
      return {
        accounts: accounts.map((a) => ({ ...a, amount: a.amount.toFixed(2) })),
        total: accounts.reduce((s, a) => s.plus(a.amount), D(0)),
      };
    };
    const revenue = section(['revenue'], 1);
    const cos = section(['cost_of_sales'], -1);
    const opex = section(['operating_expense'], -1);
    const other = section(['other_income'], 1);
    const otherExp = rows.filter(
      (a) => a.type === 'expense' && !['cost_of_sales', 'operating_expense'].includes(a.subtype),
    );
    const misc = otherExp.reduce((s, a) => s.plus(D(a.debit).minus(a.credit)), D(0));
    const gross = revenue.total.minus(cos.total);
    const net = gross.minus(opex.total).plus(other.total).minus(misc);
    return {
      from,
      to,
      project_id: f.projectId ?? null,
      sections: [
        { key: 'revenue', label: 'Revenue', ...revenue, total: revenue.total.toFixed(2) },
        { key: 'cost_of_sales', label: 'Cost of sales', ...cos, total: cos.total.toFixed(2) },
        {
          key: 'operating_expense',
          label: 'Operating expenses',
          ...opex,
          total: opex.total.toFixed(2),
        },
        { key: 'other_income', label: 'Other income', ...other, total: other.total.toFixed(2) },
      ],
      gross_profit: gross.toFixed(2),
      gross_margin_pct: revenue.total.gt(0) ? gross.div(revenue.total).times(100).toFixed(1) : null,
      net_profit: net.toFixed(2),
    };
  }

  async balanceSheet(ctx: RequestContext, asOf?: string) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    const to = asOf ?? (await this.posting.today(this.db, companyId));
    const fyStart = await this.fyStart(companyId, to);
    const all = await this.balances(companyId, { to });
    const ytd = await this.balances(companyId, { from: fyStart, to });
    const pnl = (rows: typeof all) =>
      rows
        .filter((a) => a.type === 'revenue' || a.type === 'expense')
        .reduce((s, a) => s.plus(D(a.credit).minus(a.debit)), D(0));
    const yearProfit = pnl(ytd);
    const priorProfit = pnl(all).minus(yearProfit);
    const group = (type: 'asset' | 'liability' | 'equity') => {
      const sign = type === 'asset' ? 1 : -1;
      const bySub = new Map<string, { code: string; name: string; amount: Decimal }[]>();
      for (const a of all.filter((x) => x.type === type)) {
        const amt = D(a.debit).minus(a.credit).times(sign);
        if (amt.isZero()) continue;
        bySub.set(a.subtype, [
          ...(bySub.get(a.subtype) ?? []),
          { code: a.code, name: a.name, amount: amt },
        ]);
      }
      const sections = [...bySub.entries()].map(([sub, accounts]) => ({
        key: sub,
        label: SECTION_LABELS[sub] ?? sub,
        accounts: accounts.map((a) => ({ ...a, amount: a.amount.toFixed(2) })),
        total: accounts.reduce((s, a) => s.plus(a.amount), D(0)),
      }));
      return sections;
    };
    const assets = group('asset');
    const liabilities = group('liability');
    const equity = group('equity');
    equity.push({
      key: 'result',
      label: 'Results',
      accounts: [
        ...(priorProfit.isZero()
          ? []
          : [{ code: '—', name: "Prior years' results", amount: priorProfit.toFixed(2) }]),
        { code: '—', name: 'Profit for the year to date', amount: yearProfit.toFixed(2) },
      ],
      total: priorProfit.plus(yearProfit),
    });
    const sum = (s: { total: Decimal }[]) => s.reduce((t, x) => t.plus(x.total), D(0));
    const totalAssets = sum(assets);
    const totalLiab = sum(liabilities);
    const totalEq = sum(equity);
    const fmt = (s: typeof assets) => s.map((x) => ({ ...x, total: x.total.toFixed(2) }));
    return {
      as_of: to,
      assets: fmt(assets),
      liabilities: fmt(liabilities),
      equity: fmt(equity),
      total_assets: totalAssets.toFixed(2),
      total_liabilities: totalLiab.toFixed(2),
      total_equity: totalEq.toFixed(2),
      balanced: totalAssets.eq(totalLiab.plus(totalEq)),
    };
  }

  /** Open receivables or payables by age of the due date. */
  async aging(ctx: RequestContext, kind: 'ar' | 'ap', asOf?: string) {
    const companyId = ctx.companyId!;
    const today = asOf ?? (await this.posting.today(this.db, companyId));
    const docs =
      kind === 'ar'
        ? await this.db
            .selectFrom('customer_invoices as d')
            .innerJoin('customers as p', 'p.id', 'd.customer_id')
            .select([
              'd.id',
              'd.number',
              'd.kind',
              'd.invoice_date as date',
              'd.due_date',
              'd.currency',
              'd.fx_rate',
              'd.total',
              'd.amount_paid',
              'p.id as party_id',
              'p.name as party_name',
              'p.code as party_code',
            ])
            .where('d.company_id', '=', companyId)
            .where('d.status', 'in', ['posted', 'partially_paid'])
            .execute()
        : await this.db
            .selectFrom('vendor_bills as d')
            .innerJoin('suppliers as p', 'p.id', 'd.supplier_id')
            .select([
              'd.id',
              'd.number',
              'd.kind',
              'd.bill_date as date',
              'd.due_date',
              'd.currency',
              'd.fx_rate',
              'd.total',
              'd.amount_paid',
              'd.supplier_invoice_no',
              'p.id as party_id',
              'p.name as party_name',
              'p.code as party_code',
            ])
            .where('d.company_id', '=', companyId)
            .where('d.status', 'in', ['posted', 'partially_paid'])
            .execute();
    const unapplied = await this.db
      .selectFrom('payments as u')
      .leftJoin('customers as c', (j) =>
        j.onRef('c.id', '=', 'u.party_id').on('u.party_type', '=', 'customer'),
      )
      .leftJoin('suppliers as s', (j) =>
        j.onRef('s.id', '=', 'u.party_id').on('u.party_type', '=', 'supplier'),
      )
      .select([
        'u.id',
        'u.number',
        'u.party_id',
        'u.payment_date',
        'u.currency',
        'u.fx_rate',
        'u.amount',
        'u.allocated',
        sql<string>`COALESCE(c.name, s.name, '')`.as('party_name'),
        sql<string>`COALESCE(c.code, s.code, '')`.as('party_code'),
      ])
      .where('u.company_id', '=', companyId)
      .where('u.direction', '=', kind === 'ar' ? 'in' : 'out')
      .where('u.status', '=', 'posted')
      .where(sql<boolean>`u.amount > u.allocated`)
      .execute();
    const buckets = ['current', '1_30', '31_60', '61_90', 'over_90'] as const;
    const bucket = (due: string | null) => {
      const days = due
        ? Math.floor(
            (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000,
          )
        : 0;
      return {
        days,
        b:
          days <= 0
            ? 'current'
            : days <= 30
              ? '1_30'
              : days <= 60
                ? '31_60'
                : days <= 90
                  ? '61_90'
                  : 'over_90',
      };
    };
    const parties = new Map<
      string,
      { party_id: string; party_name: string; party_code: string; total: Decimal } & Record<
        string,
        unknown
      >
    >();
    const items = docs.map((d) => {
      const sign = d.kind === 'credit_note' ? -1 : 1;
      const open = D(d.total).minus(d.amount_paid).times(sign);
      const base = open.times(d.fx_rate).toDecimalPlaces(2);
      // No due date: due on the invoice date, as the home page counts it.
      const { days, b } = bucket(d.due_date ?? d.date);
      const p = parties.get(d.party_id) ?? {
        party_id: d.party_id,
        party_name: d.party_name,
        party_code: d.party_code,
        total: D(0),
        ...Object.fromEntries(buckets.map((x) => [x, D(0)])),
      };
      p[b] = (p[b] as Decimal).plus(base);
      p.total = p.total.plus(base);
      parties.set(d.party_id, p);
      return {
        ...d,
        open: open.toFixed(2),
        open_base: base.toFixed(2),
        days_overdue: Math.max(0, days),
        bucket: b,
      };
    });
    // Money received (or paid) and not yet applied is its own column, for every
    // party, so the buckets plus unapplied always add up to the total.
    for (const u of unapplied) {
      const p = parties.get(u.party_id) ?? {
        party_id: u.party_id,
        party_name: u.party_name,
        party_code: u.party_code,
        total: D(0),
        ...Object.fromEntries(buckets.map((x) => [x, D(0)])),
      };
      const base = D(u.amount).minus(u.allocated).times(u.fx_rate).toDecimalPlaces(2).neg();
      p.unapplied = ((p.unapplied as Decimal | undefined) ?? D(0)).plus(base);
      p.total = p.total.plus(base);
      parties.set(u.party_id, p);
    }
    const summary = [...parties.values()]
      .map((p) =>
        Object.fromEntries(
          Object.entries(p).map(([k, v]) => [k, v instanceof Decimal ? v.toFixed(2) : v]),
        ),
      )
      .sort((a, b) => Number(b.total) - Number(a.total));
    const totals = Object.fromEntries(
      [...buckets, 'unapplied', 'total'].map((b) => [
        b,
        summary.reduce((s, p) => s.plus((p[b] as string) ?? 0), D(0)).toFixed(2),
      ]),
    );
    return {
      as_of: today,
      kind,
      parties: summary,
      totals,
      items: items.sort((a, b) => b.days_overdue - a.days_overdue),
      unapplied,
    };
  }

  async accountLedger(ctx: RequestContext, accountId: string, f: { from?: string; to?: string }) {
    const companyId = ctx.companyId!;
    const acc = await this.db
      .selectFrom('accounts')
      .selectAll()
      .where('id', '=', accountId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!acc) throw new NotFoundException('Account not found');
    const to = f.to ?? (await this.posting.today(this.db, companyId));
    const from = f.from ?? (await this.fyStart(companyId, to));
    const opening = await this.db
      .selectFrom('gl_entries')
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<string>(sql`debit - credit`), sql<string>`0`).as('b'),
      ])
      .where('account_id', '=', accountId)
      .where('posting_date', '<', from)
      .executeTakeFirstOrThrow();
    const entries = await this.db
      .selectFrom('gl_entries as e')
      .innerJoin('journals as j', 'j.id', 'e.journal_id')
      .leftJoin('projects as p', 'p.id', 'e.project_id')
      .leftJoin('customers as c', (jn) =>
        jn.onRef('c.id', '=', 'e.party_id').on('e.party_type', '=', 'customer'),
      )
      .leftJoin('suppliers as s', (jn) =>
        jn.onRef('s.id', '=', 'e.party_id').on('e.party_type', '=', 'supplier'),
      )
      .select((eb) => [
        'e.id',
        'e.posting_date',
        'e.description',
        'e.debit',
        'e.credit',
        'e.journal_id',
        'j.number as journal_number',
        'j.source_type',
        'j.source_id',
        'j.source_number',
        'p.code as project_code',
        eb.fn.coalesce('c.name', 's.name').as('party_name'),
      ])
      .where('e.account_id', '=', accountId)
      .where('e.posting_date', '>=', from)
      .where('e.posting_date', '<=', to)
      .orderBy('e.posting_date')
      .orderBy('j.number')
      .orderBy('e.line_no')
      .limit(5000)
      .execute();
    let running = D(opening.b);
    return {
      account: acc,
      from,
      to,
      opening_balance: running.toFixed(2),
      entries: entries.map((e) => {
        running = running.plus(e.debit).minus(e.credit);
        return { ...e, balance: running.toFixed(2) };
      }),
      closing_balance: running.toFixed(2),
    };
  }

  /** Headline figures for the finance home page. */
  async dashboard(ctx: RequestContext) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    const today = await this.posting.today(this.db, companyId);
    const [ar, ap, pl, banks] = await Promise.all([
      this.aging(ctx, 'ar', today),
      this.aging(ctx, 'ap', today),
      this.profitAndLoss(ctx, { to: today }),
      this.db
        .selectFrom('bank_accounts as b')
        .select([
          'b.id',
          'b.code',
          'b.name',
          'b.currency',
          sql<string>`(SELECT coalesce(sum(e.debit - e.credit), 0)::numeric(18,2) FROM gl_entries e WHERE e.account_id = b.account_id)`.as(
            'balance',
          ),
        ])
        .where('b.company_id', '=', companyId)
        .where('b.is_active', '=', true)
        .execute(),
    ]);
    return {
      today,
      receivables: ar.totals,
      payables: ap.totals,
      revenue_ytd: pl.sections[0].total,
      gross_profit_ytd: pl.gross_profit,
      net_profit_ytd: pl.net_profit,
      banks,
    };
  }
}

function dayBefore(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
