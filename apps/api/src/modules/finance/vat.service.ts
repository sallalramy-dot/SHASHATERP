import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';
import { EMIRATES } from './chart-template';
import { PostingService, type PostingLine } from './posting.service';

export interface VatBox {
  box: string;
  label: string;
  amount: string;
  vat: string;
}

const EMIRATE_LABEL: Record<string, string> = {
  abu_dhabi: 'Abu Dhabi',
  dubai: 'Dubai',
  sharjah: 'Sharjah',
  ajman: 'Ajman',
  umm_al_quwain: 'Umm Al Quwain',
  ras_al_khaimah: 'Ras Al Khaimah',
  fujairah: 'Fujairah',
};

/**
 * UAE VAT return (FTA form VAT 201), computed from the general ledger: the
 * net amounts carry their tax code, the VAT lines are flagged, and sales
 * invoices carry the emirate for box 1. Filing freezes the figures, posts
 * the settlement (output VAT and recoverable VAT into VAT payable or
 * refundable) and blocks further VAT postings dated inside the period.
 *
 * ASSUMPTIONS: one VAT registration (no tax group); no tourist refunds
 * (box 2) or profit-margin scheme; box 7 adjustments are made with
 * journals carrying a tax code.
 */
@Injectable()
export class VatService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly posting: PostingService,
  ) {}

  async compute(executor: Kysely<DB>, companyId: string, start: string, end: string) {
    const settings = await this.posting.settings(executor, companyId);
    const outputAcc = await this.posting.mapping(executor, companyId, 'vat_output');
    const inputAcc = await this.posting.mapping(executor, companyId, 'vat_input');
    const rows = await executor
      .selectFrom('gl_entries as e')
      .innerJoin('tax_codes as t', 't.id', 'e.tax_code_id')
      .leftJoin('customer_invoices as ci', (j) =>
        j.onRef('ci.id', '=', 'e.source_id').on('e.source_type', '=', 'customer_invoice'),
      )
      .select([
        't.kind',
        't.direction',
        'e.is_tax',
        'e.account_id',
        'ci.emirate',
        (eb) => eb.fn.sum<string>('e.debit').as('debit'),
        (eb) => eb.fn.sum<string>('e.credit').as('credit'),
      ])
      .where('e.company_id', '=', companyId)
      .where('e.posting_date', '>=', start)
      .where('e.posting_date', '<=', end)
      .groupBy(['t.kind', 't.direction', 'e.is_tax', 'e.account_id', 'ci.emirate'])
      .execute();
    const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
    const box = new Map<string, { amount: Decimal; vat: Decimal }>();
    const add = (k: string, amount: Decimal, vat: Decimal) => {
      const cur = box.get(k) ?? { amount: D(0), vat: D(0) };
      box.set(k, { amount: cur.amount.plus(amount), vat: cur.vat.plus(vat) });
    };
    for (const row of rows) {
      const r = { ...row, emirate: row.emirate ?? settings.default_emirate };
      const cr = D(r.credit).minus(D(r.debit));
      const dr = cr.neg();
      if (r.direction === 'output') {
        if (r.kind === 'standard')
          add(`1:${r.emirate}`, r.is_tax ? D(0) : cr, r.is_tax ? cr : D(0));
        else if (r.kind === 'zero' && !r.is_tax) add('4', cr, D(0));
        else if (r.kind === 'exempt' && !r.is_tax) add('5', cr, D(0));
      } else {
        const rc = r.kind === 'reverse_charge' ? '3' : r.kind === 'import' ? '6' : null;
        if (r.kind === 'standard')
          add('9', r.is_tax ? D(0) : dr, r.is_tax && r.account_id === inputAcc ? dr : D(0));
        else if (rc) {
          if (!r.is_tax) {
            add(rc, dr, D(0));
            add('10', dr, D(0));
          } else if (r.account_id === outputAcc) add(rc, D(0), cr);
          else if (r.account_id === inputAcc) add('10', D(0), dr);
        }
      }
    }
    const get = (k: string) => box.get(k) ?? { amount: D(0), vat: D(0) };
    const boxes: VatBox[] = [];
    const push = (b: string, label: string, v: { amount: Decimal; vat: Decimal }) =>
      boxes.push({ box: b, label, amount: v.amount.toFixed(2), vat: v.vat.toFixed(2) });
    let outAmount = D(0);
    let outVat = D(0);
    EMIRATES.forEach((em, i) => {
      const v = get(`1:${em}`);
      outAmount = outAmount.plus(v.amount);
      outVat = outVat.plus(v.vat);
      push(`1${'abcdefg'[i]}`, `Standard rated supplies in ${EMIRATE_LABEL[em]}`, v);
    });
    push('2', 'Tax refunds provided to tourists', { amount: D(0), vat: D(0) });
    for (const [b, label] of [
      ['3', 'Supplies subject to the reverse charge provisions'],
      ['4', 'Zero rated supplies'],
      ['5', 'Supplies of goods and services which are exempt'],
      ['6', 'Goods imported into the UAE'],
    ] as const) {
      const v = get(b);
      outAmount = outAmount.plus(v.amount);
      outVat = outVat.plus(v.vat);
      push(b, label, v);
    }
    push('7', 'Adjustments to goods imported into the UAE', { amount: D(0), vat: D(0) });
    push('8', 'Totals (outputs)', { amount: outAmount, vat: outVat });
    const b9 = get('9');
    const b10 = get('10');
    push('9', 'Standard rated expenses', b9);
    push('10', 'Supplies subject to the reverse charge provisions (recoverable)', b10);
    const inAmount = b9.amount.plus(b10.amount);
    const inVat = b9.vat.plus(b10.vat);
    push('11', 'Totals (inputs)', { amount: inAmount, vat: inVat });
    push('12', 'Total value of due tax for the period', { amount: D(0), vat: outVat });
    push('13', 'Total value of recoverable tax for the period', { amount: D(0), vat: inVat });
    push('14', 'Payable tax for the period', { amount: D(0), vat: outVat.minus(inVat) });
    return {
      boxes,
      output_vat: outVat.toFixed(2),
      input_vat: inVat.toFixed(2),
      net_vat: outVat.minus(inVat).toFixed(2),
    };
  }

  list(ctx: RequestContext) {
    return this.db
      .selectFrom('vat_returns as v')
      .leftJoin('journals as j', 'j.id', 'v.journal_id')
      .selectAll('v')
      .select('j.number as journal_number')
      .where('v.company_id', '=', ctx.companyId!)
      .orderBy('v.period_start', 'desc')
      .execute();
  }

  async get(ctx: RequestContext, id: string) {
    const v = await this.lock(this.db, ctx.companyId!, id);
    if (v.status === 'draft') {
      const fresh = await this.compute(this.db, v.company_id, v.period_start, v.period_end);
      return { ...v, ...fresh, live: true };
    }
    return { ...v, live: false };
  }

  /** Preview any period without saving. */
  preview(ctx: RequestContext, start: string, end: string) {
    if (end < start) throw new UnprocessableEntityException('The period ends before it starts');
    return this.compute(this.db, ctx.companyId!, start, end);
  }

  async create(ctx: RequestContext, input: { periodStart: string; periodEnd: string }) {
    const companyId = ctx.companyId!;
    if (input.periodEnd < input.periodStart)
      throw new UnprocessableEntityException('The period ends before it starts');
    const id = await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`vat:${companyId}`}))`.execute(trx);
      const overlap = await trx
        .selectFrom('vat_returns')
        .select(['period_start', 'period_end'])
        .where('company_id', '=', companyId)
        .where('period_start', '<=', input.periodEnd)
        .where('period_end', '>=', input.periodStart)
        .executeTakeFirst();
      if (overlap)
        throw new ConflictException(
          `A return for ${overlap.period_start} to ${overlap.period_end} overlaps this period`,
        );
      const c = await this.compute(trx, companyId, input.periodStart, input.periodEnd);
      const row = await trx
        .insertInto('vat_returns')
        .values({
          company_id: companyId,
          period_start: input.periodStart,
          period_end: input.periodEnd,
          boxes: JSON.stringify(c.boxes),
          output_vat: c.output_vat,
          input_vat: c.input_vat,
          net_vat: c.net_vat,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'vat_return.created',
        entityType: 'vat_return',
        entityId: row.id,
        after: input,
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async remove(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const v = await this.lock(trx, ctx.companyId!, id);
      if (v.status !== 'draft') throw new ConflictException('A filed return cannot be deleted');
      await trx.deleteFrom('vat_returns').where('id', '=', id).execute();
      await this.audit.record(trx, ctx, {
        action: 'vat_return.deleted',
        entityType: 'vat_return',
        entityId: id,
        before: { period_start: v.period_start, period_end: v.period_end },
      });
    });
    return { ok: true };
  }

  /** Mark the return as filed with the FTA: freeze the boxes, post the settlement. */
  async file(ctx: RequestContext, id: string, input: { filingReference?: string | null }) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const v = await this.lock(trx, companyId, id);
      if (v.status !== 'draft') throw new ConflictException('The return is already filed');
      const c = await this.compute(trx, companyId, v.period_start, v.period_end);
      const out = new Decimal(c.output_vat);
      const inp = new Decimal(c.input_vat);
      const net = out.minus(inp);
      const lines: PostingLine[] = [
        { account: { key: 'vat_output' }, debit: out, description: 'Output VAT for the period' },
        {
          account: { key: 'vat_input' },
          credit: inp,
          description: 'Recoverable VAT for the period',
        },
        net.gte(0)
          ? { account: { key: 'vat_payable' }, credit: net, description: 'VAT payable to the FTA' }
          : {
              account: { key: 'vat_refundable' },
              debit: net.neg(),
              description: 'VAT refundable by the FTA',
            },
      ];
      const j = await this.posting.post(trx, ctx, {
        date: v.period_end,
        sourceType: 'vat_return',
        sourceId: v.id,
        sourceNumber: `VAT ${v.period_start}–${v.period_end}`,
        description: `VAT return ${v.period_start} to ${v.period_end}`,
        reference: input.filingReference ?? null,
        lines,
      });
      await trx
        .updateTable('vat_returns')
        .set({
          status: 'filed',
          boxes: JSON.stringify(c.boxes),
          output_vat: c.output_vat,
          input_vat: c.input_vat,
          net_vat: c.net_vat,
          filing_reference: input.filingReference ?? null,
          filed_at: new Date(),
          filed_by: ctx.user!.id,
          journal_id: j?.id ?? null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'vat_return.filed',
        entityType: 'vat_return',
        entityId: id,
        after: { net_vat: c.net_vat, reference: input.filingReference ?? null, journal: j?.number },
      });
    });
    return this.get(ctx, id);
  }

  private async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const v = await executor
      .selectFrom('vat_returns')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!v) throw new NotFoundException('VAT return not found');
    return v;
  }
}
