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
import { PostingService } from './posting.service';
import { FinanceSetupService } from './setup.service';

export interface StatementLineInput {
  date: string;
  description: string;
  reference?: string | null;
  amount: string;
}

/** Days either side of the statement date in which a ledger entry may match. */
const MATCH_WINDOW_DAYS = 7;

/**
 * Bank statements and reconciliation. Statements come in as CSV (the
 * format every UAE bank's online banking exports; MT940 and host-to-host
 * feeds can come later) and are matched to the ledger entries on the
 * bank's GL account: automatically by amount, date and reference, or by
 * hand. A statement line with no entry (bank charges, interest) can be
 * booked from the line itself.
 */
@Injectable()
export class BankingService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly posting: PostingService,
    private readonly setup: FinanceSetupService,
  ) {}

  /** Parse a bank CSV: date, description, reference, amount (or debit and credit columns). */
  parseCsv(csv: string): StatementLineInput[] {
    const rows = csv
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter(Boolean)
      .map(splitCsvRow);
    if (rows.length < 2) throw new UnprocessableEntityException('The file has no statement lines');
    const header = rows[0].map((h) => h.toLowerCase().replace(/[^a-z]/g, ''));
    const col = (...names: string[]) => header.findIndex((h) => names.some((n) => h.includes(n)));
    const iDate = col('date', 'valuedate', 'transactiondate');
    const iDesc = col('description', 'narrative', 'details', 'particulars', 'remarks');
    const iRef = col('reference', 'ref', 'cheque');
    const iAmount = header.findIndex((h) => h === 'amount');
    const iDebit = col('debit', 'withdrawal', 'moneyout');
    const iCredit = col('credit', 'deposit', 'moneyin');
    if (iDate < 0 || iDesc < 0 || (iAmount < 0 && (iDebit < 0 || iCredit < 0)))
      throw new UnprocessableEntityException(
        'The CSV needs a header row with Date, Description and Amount (or Debit and Credit) columns',
      );
    const num = (v: string | undefined) => {
      const s = (v ?? '').replace(/[, ]/g, '').replace(/^\((.*)\)$/, '-$1');
      return s ? new Decimal(s) : new Decimal(0);
    };
    return rows.slice(1).map((r, i) => {
      const date = toIsoDate(r[iDate]);
      if (!date)
        throw new UnprocessableEntityException(`Row ${i + 2}: cannot read the date "${r[iDate]}"`);
      let amount: Decimal;
      try {
        amount = iAmount >= 0 ? num(r[iAmount]) : num(r[iCredit]).minus(num(r[iDebit]));
      } catch {
        throw new UnprocessableEntityException(`Row ${i + 2}: cannot read the amount`);
      }
      return {
        date,
        description: (r[iDesc] ?? '').slice(0, 500) || '(no description)',
        reference: iRef >= 0 ? r[iRef] || null : null,
        amount: amount.toFixed(2),
      };
    });
  }

  async importStatement(
    ctx: RequestContext,
    bankAccountId: string,
    input: {
      csv?: string;
      lines?: StatementLineInput[];
      statementDate?: string | null;
      openingBalance?: string | null;
      closingBalance?: string | null;
      fileName?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    const bank = await this.setup.bankAccount(companyId, bankAccountId);
    const lines = (input.lines ?? (input.csv ? this.parseCsv(input.csv) : [])).filter(
      (l) => !new Decimal(l.amount).isZero(),
    );
    if (!lines.length) throw new UnprocessableEntityException('No statement lines with an amount');
    const id = await this.db.transaction().execute(async (trx) => {
      const statementDate =
        input.statementDate ??
        lines
          .map((l) => l.date)
          .sort()
          .at(-1)!;
      const st = await trx
        .insertInto('bank_statements')
        .values({
          company_id: companyId,
          bank_account_id: bank.id,
          statement_date: statementDate,
          opening_balance: input.openingBalance ?? null,
          closing_balance: input.closingBalance ?? null,
          file_name: input.fileName ?? null,
          line_count: lines.length,
          imported_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('bank_statement_lines')
        .values(
          lines.map((l) => ({
            statement_id: st.id,
            bank_account_id: bank.id,
            line_date: l.date,
            description: l.description,
            reference: l.reference ?? null,
            amount: new Decimal(l.amount).toFixed(2),
          })),
        )
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'bank_statement.imported',
        entityType: 'bank_statement',
        entityId: st.id,
        after: { bank: bank.code, lines: lines.length, file: input.fileName ?? null },
      });
      return st.id;
    });
    const matched = await this.autoMatch(ctx, bankAccountId);
    return { statementId: id, lines: lines.length, matched: matched.matched };
  }

  /** Statement lines and ledger entries of a bank account, with the reconciliation summary. */
  async reconciliation(
    ctx: RequestContext,
    bankAccountId: string,
    opts: { includeMatched?: boolean } = {},
  ) {
    const companyId = ctx.companyId!;
    const bank = await this.setup.bankAccount(companyId, bankAccountId);
    const lines = await this.db
      .selectFrom('bank_statement_lines as l')
      .leftJoin('users as u', 'u.id', 'l.matched_by')
      .selectAll('l')
      .select([
        'u.display_name as matched_by_name',
        sql<
          string[]
        >`ARRAY(SELECT gl_entry_id::text FROM bank_matches m WHERE m.statement_line_id = l.id)`.as(
          'entry_ids',
        ),
      ])
      .where('l.bank_account_id', '=', bank.id)
      .$if(!opts.includeMatched, (q) => q.where('l.status', '=', 'unmatched'))
      .orderBy('l.line_date', 'desc')
      .limit(1000)
      .execute();
    const entries = await this.db
      .selectFrom('gl_entries as e')
      .innerJoin('journals as j', 'j.id', 'e.journal_id')
      .leftJoin('bank_matches as m', 'm.gl_entry_id', 'e.id')
      .select([
        'e.id',
        'e.posting_date',
        'e.description',
        'e.debit',
        'e.credit',
        'j.number as journal_number',
        'j.source_type',
        'j.source_number',
        'j.reference',
        'm.statement_line_id',
      ])
      .where('e.account_id', '=', bank.account_id)
      .$if(!opts.includeMatched, (q) => q.where('m.statement_line_id', 'is', null))
      .orderBy('e.posting_date', 'desc')
      .limit(1000)
      .execute();
    const totals = await this.db
      .selectFrom('gl_entries')
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<string>(sql`debit - credit`), sql<string>`0`).as('book'),
      ])
      .where('account_id', '=', bank.account_id)
      .executeTakeFirstOrThrow();
    const statement = await this.db
      .selectFrom('bank_statement_lines')
      .select((eb) => [eb.fn.coalesce(eb.fn.sum<string>('amount'), sql<string>`0`).as('total')])
      .where('bank_account_id', '=', bank.id)
      .where('status', '!=', 'ignored')
      .executeTakeFirstOrThrow();
    const last = await this.db
      .selectFrom('bank_statements')
      .select(['statement_date', 'closing_balance'])
      .where('bank_account_id', '=', bank.id)
      .orderBy('statement_date', 'desc')
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    const unreconciled = await this.db
      .selectFrom('gl_entries as e')
      .leftJoin('bank_matches as m', 'm.gl_entry_id', 'e.id')
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<string>(sql`e.debit - e.credit`), sql<string>`0`).as('amount'),
        eb.fn.countAll<string>().as('count'),
      ])
      .where('e.account_id', '=', bank.account_id)
      .where('m.statement_line_id', 'is', null)
      .executeTakeFirstOrThrow();
    const unmatchedLines = await this.db
      .selectFrom('bank_statement_lines')
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<string>('amount'), sql<string>`0`).as('amount'),
        eb.fn.countAll<string>().as('count'),
      ])
      .where('bank_account_id', '=', bank.id)
      .where('status', '=', 'unmatched')
      .executeTakeFirstOrThrow();
    return {
      bank,
      summary: {
        book_balance: new Decimal(totals.book).toFixed(2),
        statement_movements: new Decimal(statement.total).toFixed(2),
        last_statement_date: last?.statement_date ?? null,
        last_closing_balance: last?.closing_balance ?? null,
        unreconciled_entries: new Decimal(unreconciled.amount).toFixed(2),
        unreconciled_entry_count: Number(unreconciled.count),
        unmatched_lines: new Decimal(unmatchedLines.amount).toFixed(2),
        unmatched_line_count: Number(unmatchedLines.count),
      },
      lines,
      entries: entries.map((e) => ({
        ...e,
        amount: new Decimal(e.debit).minus(e.credit).toFixed(2),
      })),
    };
  }

  /** Match each unmatched line to one unmatched entry with the same amount near its date (reference first). */
  async autoMatch(ctx: RequestContext, bankAccountId: string) {
    const companyId = ctx.companyId!;
    const bank = await this.setup.bankAccount(companyId, bankAccountId);
    let matched = 0;
    await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`bank-rec:${bank.id}`}))`.execute(trx);
      const lines = await trx
        .selectFrom('bank_statement_lines')
        .selectAll()
        .where('bank_account_id', '=', bank.id)
        .where('status', '=', 'unmatched')
        .orderBy('line_date')
        .execute();
      const entries = await trx
        .selectFrom('gl_entries as e')
        .innerJoin('journals as j', 'j.id', 'e.journal_id')
        .leftJoin('bank_matches as m', 'm.gl_entry_id', 'e.id')
        .leftJoin('payments as p', (j) =>
          j.onRef('p.id', '=', 'e.source_id').on('e.source_type', '=', 'payment'),
        )
        .select([
          'e.id',
          'e.posting_date',
          'e.debit',
          'e.credit',
          'e.description',
          'j.number',
          'j.source_number',
          'p.reference',
        ])
        .where('e.account_id', '=', bank.account_id)
        .where('m.statement_line_id', 'is', null)
        .execute();
      const used = new Set<string>();
      for (const l of lines) {
        const amt = new Decimal(l.amount);
        const text = `${l.description} ${l.reference ?? ''}`.toLowerCase();
        const candidates = entries
          .filter((e) => !used.has(e.id) && new Decimal(e.debit).minus(e.credit).eq(amt))
          .map((e) => ({ e, days: Math.abs(daysBetween(e.posting_date, l.line_date)) }))
          .filter((c) => c.days <= MATCH_WINDOW_DAYS)
          .map((c) => {
            const refs = [c.e.reference, c.e.source_number, c.e.number].filter(
              (x): x is string => !!x && x.length >= 4,
            );
            return { ...c, ref: refs.some((r) => text.includes(r.toLowerCase())) };
          })
          .sort((a, b) => Number(b.ref) - Number(a.ref) || a.days - b.days);
        const best = candidates[0];
        if (!best) continue;
        // Two equally good candidates without a reference: leave it to a person.
        if (!best.ref && candidates[1] && !candidates[1].ref && candidates[1].days === best.days)
          continue;
        used.add(best.e.id);
        await trx
          .insertInto('bank_matches')
          .values({ statement_line_id: l.id, gl_entry_id: best.e.id })
          .execute();
        await trx
          .updateTable('bank_statement_lines')
          .set({ status: 'matched', matched_by: ctx.user!.id, matched_at: new Date() })
          .where('id', '=', l.id)
          .execute();
        matched++;
      }
      if (matched)
        await this.audit.record(trx, ctx, {
          action: 'bank_reconciliation.auto_matched',
          entityType: 'bank_account',
          entityId: bank.id,
          after: { matched },
        });
    });
    return { matched };
  }

  async match(ctx: RequestContext, lineId: string, entryIds: string[]) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const { line, bank } = await this.lockLine(trx, companyId, lineId);
      if (line.status !== 'unmatched') throw new ConflictException(`The line is ${line.status}`);
      const entries = await trx
        .selectFrom('gl_entries as e')
        .leftJoin('bank_matches as m', 'm.gl_entry_id', 'e.id')
        .select(['e.id', 'e.debit', 'e.credit', 'e.account_id', 'm.statement_line_id'])
        .where('e.id', 'in', entryIds)
        .execute();
      if (
        entries.length !== entryIds.length ||
        entries.some((e) => e.account_id !== bank.account_id)
      )
        throw new UnprocessableEntityException("Choose entries on this bank's ledger account");
      if (entries.some((e) => e.statement_line_id))
        throw new ConflictException('An entry is already reconciled');
      const sum = entries.reduce((s, e) => s.plus(e.debit).minus(e.credit), new Decimal(0));
      if (!sum.eq(line.amount))
        throw new UnprocessableEntityException(
          `The entries add up to ${sum.toFixed(2)}, the statement line is ${new Decimal(line.amount).toFixed(2)}`,
        );
      await trx
        .insertInto('bank_matches')
        .values(entries.map((e) => ({ statement_line_id: line.id, gl_entry_id: e.id })))
        .execute();
      await trx
        .updateTable('bank_statement_lines')
        .set({ status: 'matched', matched_by: ctx.user!.id, matched_at: new Date() })
        .where('id', '=', line.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'bank_reconciliation.matched',
        entityType: 'bank_statement_line',
        entityId: line.id,
        after: { entries: entryIds },
      });
    });
    return { ok: true };
  }

  async unmatch(ctx: RequestContext, lineId: string) {
    await this.db.transaction().execute(async (trx) => {
      const { line } = await this.lockLine(trx, ctx.companyId!, lineId);
      if (line.status === 'unmatched') return;
      await trx.deleteFrom('bank_matches').where('statement_line_id', '=', line.id).execute();
      await trx
        .updateTable('bank_statement_lines')
        .set({ status: 'unmatched', matched_by: null, matched_at: null })
        .where('id', '=', line.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'bank_reconciliation.unmatched',
        entityType: 'bank_statement_line',
        entityId: line.id,
        before: { status: line.status },
      });
    });
    return { ok: true };
  }

  async ignore(ctx: RequestContext, lineId: string) {
    await this.db.transaction().execute(async (trx) => {
      const { line } = await this.lockLine(trx, ctx.companyId!, lineId);
      if (line.status !== 'unmatched') throw new ConflictException(`The line is ${line.status}`);
      await trx
        .updateTable('bank_statement_lines')
        .set({ status: 'ignored', matched_by: ctx.user!.id, matched_at: new Date() })
        .where('id', '=', line.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'bank_reconciliation.ignored',
        entityType: 'bank_statement_line',
        entityId: line.id,
      });
    });
    return { ok: true };
  }

  /** Book a statement line that has no ledger entry yet (bank charges, interest) and match it. */
  async bookLine(
    ctx: RequestContext,
    lineId: string,
    input: { accountId: string; description?: string | null; taxCodeId?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const { line, bank } = await this.lockLine(trx, companyId, lineId);
      if (line.status !== 'unmatched') throw new ConflictException(`The line is ${line.status}`);
      const amt = new Decimal(line.amount);
      const description = input.description ?? line.description;
      const journal = await this.posting.post(trx, ctx, {
        date: line.line_date,
        sourceType: 'bank_statement_line',
        sourceId: line.id,
        sourceNumber: line.reference,
        description: `Bank ${bank.code}: ${description}`.slice(0, 500),
        lines: [
          { account: bank.account_id, [amt.gt(0) ? 'debit' : 'credit']: amt.abs(), description },
          {
            account: input.accountId,
            [amt.gt(0) ? 'credit' : 'debit']: amt.abs(),
            description,
            taxCodeId: input.taxCodeId ?? null,
          },
        ],
      });
      const entry = await trx
        .selectFrom('gl_entries')
        .select('id')
        .where('journal_id', '=', journal!.id)
        .where('account_id', '=', bank.account_id)
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('bank_matches')
        .values({ statement_line_id: line.id, gl_entry_id: entry.id })
        .execute();
      await trx
        .updateTable('bank_statement_lines')
        .set({ status: 'matched', matched_by: ctx.user!.id, matched_at: new Date() })
        .where('id', '=', line.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'bank_reconciliation.booked',
        entityType: 'bank_statement_line',
        entityId: line.id,
        after: { journal: journal!.number, account_id: input.accountId },
      });
    });
    return { ok: true };
  }

  private async lockLine(trx: Kysely<DB>, companyId: string, lineId: string) {
    const line = await trx
      .selectFrom('bank_statement_lines as l')
      .innerJoin('bank_accounts as b', 'b.id', 'l.bank_account_id')
      .selectAll('l')
      .select(['b.account_id', 'b.code', 'b.company_id'])
      .where('l.id', '=', lineId)
      .where('b.company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!line) throw new NotFoundException('Statement line not found');
    return { line, bank: { account_id: line.account_id, code: line.code } };
  }
}

function splitCsvRow(row: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < row.length; i++) {
    const c = row[i];
    if (quoted) {
      if (c === '"' && row[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',' || c === ';' || c === '\t') {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** YYYY-MM-DD, DD/MM/YYYY (UAE banks), DD-MM-YYYY or DD-Mon-YYYY → YYYY-MM-DD. */
export function toIsoDate(v: string | undefined): string | null {
  const s = (v ?? '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s);
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  m = /^(\d{1,2})[ /-]([A-Za-z]{3})[a-z]*[ /-](\d{2,4})$/.exec(s);
  if (m) {
    const mo = MONTHS.indexOf(m[2].toLowerCase()) + 1;
    if (!mo) return null;
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${String(mo).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return null;
}

function daysBetween(a: string, b: string) {
  return (Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}
