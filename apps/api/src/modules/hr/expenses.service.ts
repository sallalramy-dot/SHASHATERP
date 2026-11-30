import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, ExpenseCategory } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { isUuid } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { CLAIM_CATEGORY_ACCOUNTS } from '../finance/chart-template';
import { PostingService, type PostingLine } from '../finance/posting.service';
import { SequencesService } from '../organization/sequences.service';
import { EmployeesService } from './employees.service';
import { hrApprovalContext, LeaveService } from './leave.service';

export interface ClaimLineInput {
  expenseDate: string;
  category: ExpenseCategory;
  description: string;
  amount: string;
  vatAmount?: string;
  accountId?: string | null;
  projectId?: string | null;
  receiptDocumentId?: string | null;
}

/**
 * Employee expense claims. The employee (or HR) prepares a claim with its
 * receipts, the line manager and the finance thresholds approve it
 * ('expense_claim'), and finance posts it: Dr expense (tagged to a project
 * if given) and recoverable VAT, Cr employee claims payable. The claim is
 * then reimbursed with the next payroll run, or paid by finance.
 */
@Injectable()
export class ExpensesService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly posting: PostingService,
    private readonly employees: EmployeesService,
    private readonly leave: LeaveService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('expense_claim', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const c = await trx
        .selectFrom('expense_claims')
        .select(['id', 'status', 'approval_round', 'number'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!c || c.approval_round !== outcome.revision || c.status !== 'pending_approval') return;
      const status =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('expense_claims')
        .set({ status, updated_at: new Date() })
        .where('id', '=', c.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `expense_claim.${outcome.status}`,
        entityType: 'expense_claim',
        entityId: c.id,
        after: { number: c.number, comment: outcome.comment },
      });
    });
  }

  async list(ctx: RequestContext, f: { status?: string; employeeId?: string }) {
    let q = this.db
      .selectFrom('expense_claims as c')
      .innerJoin('employees as e', 'e.id', 'c.employee_id')
      .leftJoin('employees as m', 'm.id', 'e.manager_id')
      .selectAll('c')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
      ])
      .where('c.company_id', '=', ctx.companyId!)
      .orderBy('c.created_at', 'desc')
      .limit(500);
    if (f.status) q = q.where('c.status', '=', f.status as never);
    if (f.employeeId) q = q.where('c.employee_id', '=', f.employeeId);
    if (
      !ctx.permissions?.has('hr.employees.read') &&
      !ctx.permissions?.has('finance.expenses.manage')
    )
      q = q.where((eb) =>
        eb.or([eb('e.user_id', '=', ctx.user!.id), eb('m.user_id', '=', ctx.user!.id)]),
      );
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const c = await this.db
      .selectFrom('expense_claims as c')
      .innerJoin('employees as e', 'e.id', 'c.employee_id')
      .leftJoin('journals as j', 'j.id', 'c.journal_id')
      .selectAll('c')
      .select([
        'e.employee_no',
        sql<string>`e.first_name || ' ' || e.last_name`.as('employee_name'),
        'j.number as journal_number',
      ])
      .where('c.id', '=', id)
      .where('c.company_id', '=', ctx.companyId!)
      .executeTakeFirst();
    if (!c) throw new NotFoundException('Expense claim not found');
    if (!ctx.permissions?.has('finance.expenses.manage'))
      await this.employees.assertAccess(ctx, c.employee_id, 'hr.employees.read');
    const lines = await this.db
      .selectFrom('expense_claim_lines as l')
      .leftJoin('accounts as a', 'a.id', 'l.account_id')
      .leftJoin('projects as p', 'p.id', 'l.project_id')
      .selectAll('l')
      .select(['a.code as account_code', 'a.name as account_name', 'p.code as project_code'])
      .where('l.claim_id', '=', id)
      .orderBy('l.line_no')
      .execute();
    return {
      ...c,
      lines,
      approval: await this.approvals.summary(ctx.companyId!, c.approval_request_id),
    };
  }

  async create(
    ctx: RequestContext,
    input: {
      employeeId?: string | null;
      title: string;
      claimDate?: string | null;
      payVia?: 'payroll' | 'finance';
      notes?: string | null;
      lines: ClaimLineInput[];
    },
  ) {
    const companyId = ctx.companyId!;
    const employeeId = await this.leave.resolveEmployee(ctx, input.employeeId);
    const id = await this.db.transaction().execute(async (trx) => {
      const e = await this.employees.lock(trx, companyId, employeeId);
      if (e.status === 'terminated') throw new ConflictException('The employee has left');
      await this.posting.ensureSetup(trx, companyId);
      const number = await this.sequences.next(trx, companyId, 'expense_claim');
      const row = await trx
        .insertInto('expense_claims')
        .values({
          company_id: companyId,
          number,
          employee_id: employeeId,
          title: input.title,
          ...(input.claimDate && { claim_date: input.claimDate }),
          pay_via: input.payVia ?? 'payroll',
          notes: input.notes ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.writeLines(trx, companyId, row.id, input.lines);
      await this.audit.record(trx, ctx, {
        action: 'expense_claim.created',
        entityType: 'expense_claim',
        entityId: row.id,
        after: { number, lines: input.lines.length },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async update(
    ctx: RequestContext,
    id: string,
    input: {
      title?: string;
      payVia?: 'payroll' | 'finance';
      notes?: string | null;
      lines?: ClaimLineInput[];
    },
  ) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lock(trx, ctx.companyId!, id);
      await this.assertOwnerOrHr(ctx, c.employee_id);
      if (c.status !== 'draft') throw new ConflictException('Only a draft claim can be changed');
      await trx
        .updateTable('expense_claims')
        .set({
          ...(input.title !== undefined && { title: input.title }),
          ...(input.payVia !== undefined && { pay_via: input.payVia }),
          ...(input.notes !== undefined && { notes: input.notes }),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      if (input.lines) await this.writeLines(trx, ctx.companyId!, id, input.lines);
      await this.audit.record(trx, ctx, {
        action: 'expense_claim.updated',
        entityType: 'expense_claim',
        entityId: id,
        after: { lines: input.lines?.length },
      });
    });
    return this.get(ctx, id);
  }

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lock(trx, companyId, id);
      await this.assertOwnerOrHr(ctx, c.employee_id);
      if (c.status !== 'draft') throw new ConflictException(`The claim is ${c.status}`);
      const lines = await trx
        .selectFrom('expense_claim_lines')
        .selectAll()
        .where('claim_id', '=', id)
        .orderBy('line_no')
        .execute();
      if (!lines.length) throw new UnprocessableEntityException('Add the expenses first');
      const e = await this.employees.lock(trx, companyId, c.employee_id);
      const round = c.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'expense_claim',
          documentId: c.id,
          documentNumber: c.number,
          revision: round,
          title: `${c.number}: ${c.title} (${e.first_name} ${e.last_name}), AED ${new Decimal(c.total).toFixed(2)}`,
          amount: new Decimal(c.total).toFixed(2),
          currency: 'AED',
          materialFields: {
            employee: e.employee_no,
            pay_via: c.pay_via,
            lines: lines.map((l) => ({
              date: l.expense_date,
              category: l.category,
              description: l.description,
              amount: new Decimal(l.amount).toFixed(2),
              vat: new Decimal(l.vat_amount).toFixed(2),
              project: l.project_id,
              receipt: !!l.receipt_document_id,
            })),
          },
          ...(await hrApprovalContext(trx, e)),
        },
        trx,
      );
      await trx
        .updateTable('expense_claims')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
    });
    return this.get(ctx, id);
  }

  /** Finance posts an approved claim to the ledger. */
  async post(ctx: RequestContext, id: string, date?: string | null) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lock(trx, companyId, id);
      if (c.status !== 'approved')
        throw new ConflictException('Only an approved claim can be posted');
      const e = await this.employees.lock(trx, companyId, c.employee_id);
      if (e.user_id === ctx.user!.id)
        throw new ForbiddenException('You cannot post your own expense claim');
      const lines = await trx
        .selectFrom('expense_claim_lines')
        .selectAll()
        .where('claim_id', '=', id)
        .orderBy('line_no')
        .execute();
      const check = await this.approvals.check(
        companyId,
        'expense_claim',
        id,
        {
          employee: e.employee_no,
          pay_via: c.pay_via,
          lines: lines.map((l) => ({
            date: l.expense_date,
            category: l.category,
            description: l.description,
            amount: new Decimal(l.amount).toFixed(2),
            vat: new Decimal(l.vat_amount).toFixed(2),
            project: l.project_id,
            receipt: !!l.receipt_document_id,
          })),
        },
        trx,
      );
      if (!check.approved)
        throw new ConflictException(
          `The claim is not approved as it stands (${check.reason.replace(/_/g, ' ')})`,
        );
      const sr = await this.posting.taxCode(trx, companyId, 'SR-P');
      const gl: PostingLine[] = [];
      for (const l of lines) {
        const vat = new Decimal(l.vat_amount);
        const net = new Decimal(l.amount).minus(vat);
        const label = `${c.number}/${l.line_no} ${l.description}`.slice(0, 300);
        gl.push({
          account: l.account_id!,
          debit: net,
          description: label,
          projectId: l.project_id,
          costCategory: l.project_id ? 'other' : null,
          ...(vat.gt(0) && { taxCodeId: sr.id }),
        });
        if (vat.gt(0))
          gl.push({
            account: { key: 'vat_input' },
            debit: vat,
            taxCodeId: sr.id,
            isTax: true,
            description: `VAT: ${label}`.slice(0, 300),
          });
      }
      gl.push({
        account: { key: 'employee_claims' },
        credit: c.total,
        description: `${c.number}: ${e.first_name} ${e.last_name}`,
      });
      const journal = await this.posting.post(trx, ctx, {
        date: date ?? null,
        sourceType: 'expense_claim',
        sourceId: c.id,
        sourceNumber: c.number,
        description: `Expense claim ${c.number}: ${c.title}`,
        lines: gl,
      });
      await trx
        .updateTable('expense_claims')
        .set({ status: 'posted', journal_id: journal?.id ?? null, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'expense_claim.posted',
        entityType: 'expense_claim',
        entityId: id,
        after: { journal: journal?.number, total: c.total },
      });
    });
    return this.get(ctx, id);
  }

  /** A posted claim paid outside payroll: Dr claims payable, Cr bank. */
  async markPaid(
    ctx: RequestContext,
    id: string,
    input: { date?: string | null; bankAccountId?: string | null },
  ) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lock(trx, companyId, id);
      if (c.status !== 'posted') throw new ConflictException('Only a posted claim can be paid');
      if (c.pay_via !== 'finance')
        throw new ConflictException('This claim is reimbursed through payroll');
      let bank: string | { key: 'default_bank' } = { key: 'default_bank' };
      if (input.bankAccountId) {
        const b = await trx
          .selectFrom('bank_accounts')
          .select('account_id')
          .where('id', '=', input.bankAccountId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!b) throw new UnprocessableEntityException('Unknown bank account');
        bank = b.account_id;
      }
      await this.posting.post(trx, ctx, {
        date: input.date ?? null,
        sourceType: 'expense_claim_payment',
        sourceId: c.id,
        sourceNumber: c.number,
        description: `Payment of expense claim ${c.number}`,
        lines: [
          { account: { key: 'employee_claims' }, debit: c.total, description: c.number },
          { account: bank, credit: c.total, description: c.number },
        ],
      });
      await trx
        .updateTable('expense_claims')
        .set({ status: 'paid', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'expense_claim.paid',
        entityType: 'expense_claim',
        entityId: id,
        after: { total: c.total },
      });
    });
    return this.get(ctx, id);
  }

  async cancel(ctx: RequestContext, id: string) {
    await this.db.transaction().execute(async (trx) => {
      const c = await this.lock(trx, ctx.companyId!, id);
      await this.assertOwnerOrHr(ctx, c.employee_id);
      if (!['draft', 'rejected'].includes(c.status))
        throw new ConflictException('Withdraw the claim from approval first');
      await trx
        .updateTable('expense_claims')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'expense_claim.cancelled',
        entityType: 'expense_claim',
        entityId: id,
      });
    });
    return this.get(ctx, id);
  }

  private async writeLines(
    trx: Kysely<DB>,
    companyId: string,
    claimId: string,
    lines: ClaimLineInput[],
  ) {
    if (!lines.length) throw new UnprocessableEntityException('A claim needs at least one expense');
    await trx.deleteFrom('expense_claim_lines').where('claim_id', '=', claimId).execute();
    let total = new Decimal(0);
    let vat = new Decimal(0);
    for (const [i, l] of lines.entries()) {
      let accountId = l.accountId ?? null;
      if (accountId) {
        const a = await trx
          .selectFrom('accounts')
          .select(['type', 'is_postable'])
          .where('id', '=', accountId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!a || a.type !== 'expense' || !a.is_postable)
          throw new UnprocessableEntityException(
            `Line ${i + 1}: choose a postable expense account`,
          );
      } else {
        // ASSUMPTION: each category has a default expense account (by code).
        const code = CLAIM_CATEGORY_ACCOUNTS[l.category] ?? '6900';
        const a = await trx
          .selectFrom('accounts')
          .select('id')
          .where('company_id', '=', companyId)
          .where('code', '=', code)
          .executeTakeFirst();
        accountId = a?.id ?? (await this.posting.mapping(trx, companyId, 'default_expense'));
      }
      if (l.projectId) {
        const p = await trx
          .selectFrom('projects')
          .select('status')
          .where('id', '=', l.projectId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!p || ['closed', 'cancelled'].includes(p.status))
          throw new UnprocessableEntityException(`Line ${i + 1}: the project is not open`);
      }
      const amount = new Decimal(l.amount);
      const v = new Decimal(l.vatAmount ?? 0);
      if (v.gte(amount))
        throw new UnprocessableEntityException(`Line ${i + 1}: VAT must be below the amount`);
      total = total.plus(amount);
      vat = vat.plus(v);
      await trx
        .insertInto('expense_claim_lines')
        .values({
          claim_id: claimId,
          line_no: i + 1,
          expense_date: l.expenseDate,
          category: l.category,
          description: l.description,
          amount: amount.toFixed(2),
          vat_amount: v.toFixed(2),
          account_id: accountId,
          project_id: l.projectId ?? null,
          receipt_document_id: l.receiptDocumentId ?? null,
        })
        .execute();
    }
    await trx
      .updateTable('expense_claims')
      .set({ total: total.toFixed(2), vat_total: vat.toFixed(2) })
      .where('id', '=', claimId)
      .execute();
  }

  private async assertOwnerOrHr(ctx: RequestContext, employeeId: string) {
    if (ctx.permissions?.has('hr.leave.manage')) return;
    if (await this.employees.isSelf(ctx, employeeId)) return;
    throw new ForbiddenException('This claim belongs to another employee');
  }

  private async lock(trx: Kysely<DB>, companyId: string, id: string) {
    const c = await trx
      .selectFrom('expense_claims')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!c) throw new NotFoundException('Expense claim not found');
    return c;
  }
}
