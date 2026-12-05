import { bankPending } from '../procurement/suppliers.service';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import Decimal from 'decimal.js';
import { sql, type Kysely } from 'kysely';
import { DATABASE, Database } from '../../database/database';
import type { DB, PaymentStatus } from '../../database/schema';
import type { RequestContext } from '../../common/auth-context';
import { emitEvent } from '../../common/domain-events';
import { isUuid, likePattern } from '../../common/columns';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { SequencesService } from '../organization/sequences.service';
import { fxToBase } from '../procurement/suppliers.service';
import { SalesSettingsService } from '../sales-settings/sales-settings.service';
import { PostingService, type PostingLine } from './posting.service';
import { settleBill, settleInvoice, toBase } from './settlement';

export interface AllocationInput {
  invoiceId?: string | null;
  billId?: string | null;
  amount: string;
}

export interface PaymentInput {
  direction?: 'in' | 'out';
  partyId?: string;
  bankAccountId?: string;
  paymentDate?: string | null;
  amount?: string;
  fxRate?: string | null;
  method?: 'bank_transfer' | 'cheque' | 'cash' | 'card';
  reference?: string | null;
  notes?: string | null;
  allocations?: AllocationInput[];
}

type Payment = Awaited<ReturnType<PaymentsService['lock']>>;

/**
 * Customer receipts and supplier payments.
 *
 * A receipt posts straight away: Dr bank, Cr receivable for each invoice it
 * settles (at the invoice's rate) and for any unallocated advance, with the
 * exchange difference to FX gain or loss. A supplier payment is approved
 * first ('payment_voucher': the blueprint DoA is Finance Manager plus
 * Operations Director, CEO above AED 250,000) and then posted the other way
 * round. Unallocated amounts can be allocated to documents later.
 */
@Injectable()
export class PaymentsService implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
    private readonly sequences: SequencesService,
    private readonly approvals: ApprovalsService,
    private readonly posting: PostingService,
    private readonly salesSettings: SalesSettingsService,
  ) {}

  onModuleInit() {
    this.approvals.onOutcome('payment_voucher', async (trx, ctx, outcome) => {
      if (!isUuid(outcome.documentId)) return;
      const p = await trx
        .selectFrom('payments')
        .select(['id', 'status', 'approval_round'])
        .where('id', '=', outcome.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (!p || p.status !== 'pending_approval' || p.approval_round !== outcome.revision) return;
      const status: PaymentStatus =
        outcome.status === 'approved'
          ? 'approved'
          : outcome.status === 'rejected'
            ? 'rejected'
            : 'draft';
      await trx
        .updateTable('payments')
        .set({ status, updated_at: new Date() })
        .where('id', '=', p.id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: `payment.${outcome.status}`,
        entityType: 'payment',
        entityId: p.id,
        after: { status, comment: outcome.comment },
      });
    });
  }

  // -------------------------------------------------------------------------

  async list(
    ctx: RequestContext,
    f: { direction?: string; status?: string; partyId?: string; search?: string },
  ) {
    let q = this.db
      .selectFrom('payments as p')
      .innerJoin('bank_accounts as b', 'b.id', 'p.bank_account_id')
      .leftJoin('customers as c', (j) =>
        j.onRef('c.id', '=', 'p.party_id').on('p.party_type', '=', 'customer'),
      )
      .leftJoin('suppliers as s', (j) =>
        j.onRef('s.id', '=', 'p.party_id').on('p.party_type', '=', 'supplier'),
      )
      .selectAll('p')
      .select((eb) => [
        'b.code as bank_code',
        'b.name as bank_name',
        eb.fn.coalesce('c.name', 's.name').as('party_name'),
      ])
      .where('p.company_id', '=', ctx.companyId!)
      .orderBy('p.payment_date', 'desc')
      .orderBy('p.created_at', 'desc')
      .limit(500);
    if (f.direction) q = q.where('p.direction', '=', f.direction as 'in' | 'out');
    if (f.status) q = q.where('p.status', '=', f.status as PaymentStatus);
    if (f.partyId) q = q.where('p.party_id', '=', f.partyId);
    if (f.search) {
      const like = likePattern(f.search);
      q = q.where((eb) =>
        eb.or([
          eb('p.number', 'ilike', like),
          eb('p.reference', 'ilike', like),
          eb('c.name', 'ilike', like),
          eb('s.name', 'ilike', like),
        ]),
      );
    }
    return q.execute();
  }

  async get(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    const p = await this.db
      .selectFrom('payments as p')
      .innerJoin('bank_accounts as b', 'b.id', 'p.bank_account_id')
      .leftJoin('customers as c', (j) =>
        j.onRef('c.id', '=', 'p.party_id').on('p.party_type', '=', 'customer'),
      )
      .leftJoin('suppliers as s', (j) =>
        j.onRef('s.id', '=', 'p.party_id').on('p.party_type', '=', 'supplier'),
      )
      .leftJoin('journals as j', 'j.id', 'p.journal_id')
      .selectAll('p')
      .select((eb) => [
        'b.code as bank_code',
        'b.name as bank_name',
        'j.number as journal_number',
        eb.fn.coalesce('c.name', 's.name').as('party_name'),
        eb.fn.coalesce('c.code', 's.code').as('party_code'),
      ])
      .where('p.id', '=', id)
      .where('p.company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) throw new NotFoundException('Payment not found');
    const allocations = await this.db
      .selectFrom('payment_allocations as a')
      .leftJoin('customer_invoices as i', 'i.id', 'a.invoice_id')
      .leftJoin('vendor_bills as v', 'v.id', 'a.bill_id')
      .select((eb) => [
        'a.id',
        'a.invoice_id',
        'a.bill_id',
        'a.amount',
        'a.applied',
        'a.fx_difference',
        eb.fn.coalesce('i.number', 'v.number').as('document_number'),
        'v.supplier_invoice_no',
        eb.fn.coalesce('i.total', 'v.total').as('document_total'),
        eb.fn.coalesce('i.amount_paid', 'v.amount_paid').as('document_paid'),
      ])
      .where('a.payment_id', '=', id)
      .execute();
    return {
      ...p,
      unallocated: new Decimal(p.amount).minus(p.allocated).toFixed(2),
      allocations,
      approval: await this.approvals.summary(companyId, p.approval_request_id),
    };
  }

  async create(
    ctx: RequestContext,
    input: PaymentInput & {
      direction: 'in' | 'out';
      partyId: string;
      bankAccountId: string;
      amount: string;
    },
  ) {
    const companyId = ctx.companyId!;
    await this.posting.ensureSetup(this.db, companyId);
    const id = await this.db.transaction().execute(async (trx) => {
      const partyType = input.direction === 'in' ? 'customer' : 'supplier';
      await this.party(trx, companyId, partyType, input.partyId);
      const bank = await this.bank(trx, companyId, input.bankAccountId);
      const fx =
        input.fxRate ??
        (await fxToBase(this.salesSettings, trx, companyId, bank.currency)).toString();
      const number = await this.sequences.next(
        trx,
        companyId,
        input.direction === 'in' ? 'receipt_voucher' : 'payment_voucher',
      );
      const row = await trx
        .insertInto('payments')
        .values({
          company_id: companyId,
          number,
          direction: input.direction,
          party_type: partyType,
          party_id: input.partyId,
          bank_account_id: bank.id,
          ...(input.paymentDate && { payment_date: input.paymentDate }),
          currency: bank.currency,
          fx_rate: fx,
          amount: input.amount,
          amount_base: toBase(input.amount, fx).toFixed(2),
          method: input.method ?? 'bank_transfer',
          reference: input.reference ?? null,
          notes: input.notes ?? null,
          created_by: ctx.user!.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const p = await this.lock(trx, companyId, row.id);
      await this.writeAllocations(trx, p, input.allocations ?? []);
      await this.audit.record(trx, ctx, {
        action: 'payment.created',
        entityType: 'payment',
        entityId: row.id,
        after: {
          number,
          direction: input.direction,
          amount: input.amount,
          currency: bank.currency,
        },
      });
      return row.id;
    });
    return this.get(ctx, id);
  }

  async update(ctx: RequestContext, id: string, input: PaymentInput) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (!['draft', 'rejected', 'approved'].includes(p.status))
        throw new ConflictException(`A ${p.status.replace('_', ' ')} payment cannot be edited`);
      if (input.partyId) await this.party(trx, companyId, p.party_type, input.partyId);
      let currency = p.currency;
      if (input.bankAccountId)
        currency = (await this.bank(trx, companyId, input.bankAccountId)).currency;
      const fx =
        input.fxRate ??
        (currency !== p.currency
          ? (await fxToBase(this.salesSettings, trx, companyId, currency)).toString()
          : p.fx_rate);
      const amount = input.amount ?? p.amount;
      const set = {
        ...(input.partyId && { party_id: input.partyId }),
        ...(input.bankAccountId && { bank_account_id: input.bankAccountId, currency }),
        ...(input.paymentDate && { payment_date: input.paymentDate }),
        ...(input.method && { method: input.method }),
        ...(input.reference !== undefined && { reference: input.reference }),
        ...(input.notes !== undefined && { notes: input.notes }),
        amount,
        fx_rate: fx,
        amount_base: toBase(amount, fx).toFixed(2),
        status: 'draft' as const,
        updated_at: new Date(),
      };
      await trx.updateTable('payments').set(set).where('id', '=', id).execute();
      const current = await this.lock(trx, companyId, id);
      if (input.allocations) await this.writeAllocations(trx, current, input.allocations);
      else await this.checkAllocationTotal(trx, current);
      await this.audit.record(trx, ctx, {
        action: 'payment.updated',
        entityType: 'payment',
        entityId: id,
        after: { ...set, updated_at: undefined },
      });
    });
    return this.get(ctx, id);
  }

  async submit(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (p.direction !== 'out')
        throw new ConflictException('Customer receipts are posted directly');
      if (!['draft', 'rejected'].includes(p.status))
        throw new ConflictException(`This payment is ${p.status}`);
      const party = await this.party(trx, companyId, p.party_type, p.party_id);
      await this.assertBankVerified(trx, companyId, p);
      const round = p.approval_round + 1;
      const request = await this.approvals.submit(
        ctx,
        {
          documentType: 'payment_voucher',
          documentId: id,
          documentNumber: p.number,
          revision: round,
          title: `${p.number}: pay ${party.name} ${p.currency} ${new Decimal(p.amount).toFixed(2)}`,
          amount: new Decimal(p.amount_base).toFixed(2),
          currency: 'AED',
          materialFields: await this.materialFields(trx, p),
        },
        trx,
      );
      await trx
        .updateTable('payments')
        .set({
          approval_round: round,
          approval_request_id: request.id,
          status: request.status === 'approved' ? 'approved' : 'pending_approval',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payment.submitted',
        entityType: 'payment',
        entityId: id,
        after: { round, request_id: request.id },
      });
    });
    return this.get(ctx, id);
  }

  async withdraw(ctx: RequestContext, id: string) {
    const p = await this.lock(this.db, ctx.companyId!, id);
    if (p.status !== 'pending_approval' || !p.approval_request_id)
      throw new ConflictException('Only a payment waiting for approval can be withdrawn');
    await this.approvals.cancel(ctx, p.approval_request_id, 'Withdrawn for changes');
    return this.get(ctx, id);
  }

  async post(ctx: RequestContext, id: string) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (p.direction === 'in' && p.status !== 'draft')
        throw new ConflictException(`This receipt is ${p.status}`);
      if (p.direction === 'out') {
        if (p.status !== 'approved')
          throw new ConflictException('Only an approved payment can be posted');
        const check = await this.approvals.check(
          companyId,
          'payment_voucher',
          id,
          await this.materialFields(trx, p),
          trx,
        );
        if (!check.approved)
          throw new ConflictException(
            check.reason === 'changed_since_approval'
              ? 'The payment changed after approval; submit it again'
              : `The payment is not approved (${check.reason.replace(/_/g, ' ')})`,
          );
        await this.assertBankVerified(trx, companyId, p);
      }
      const party = await this.party(trx, companyId, p.party_type, p.party_id);
      const bank = await this.bank(trx, companyId, p.bank_account_id);
      const allocations = await this.allocations(trx, id);
      const journal = await this.posting.post(trx, ctx, {
        date: p.payment_date,
        sourceType: 'payment',
        sourceId: id,
        sourceNumber: p.number,
        description: `${p.direction === 'in' ? 'Receipt from' : 'Payment to'} ${party.name}: ${p.number}`,
        reference: p.reference,
        lines: await this.glLines(
          trx,
          p,
          bank.account_id,
          party.name,
          allocations,
          new Decimal(p.amount),
        ),
      });
      let allocated = new Decimal(0);
      for (const a of allocations) {
        if (a.invoice_id) await settleInvoice(trx, a.invoice_id, new Decimal(a.amount));
        if (a.bill_id) await settleBill(trx, a.bill_id, new Decimal(a.amount));
        await trx
          .updateTable('payment_allocations')
          .set({ applied: true, fx_difference: (await this.fxDiff(trx, p, a)).toFixed(2) })
          .where('id', '=', a.id)
          .execute();
        allocated = allocated.plus(a.amount);
      }
      await trx
        .updateTable('payments')
        .set({
          status: 'posted',
          allocated: allocated.toFixed(2),
          journal_id: journal?.id ?? null,
          posted_at: new Date(),
          posted_by: ctx.user!.id,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payment.posted',
        entityType: 'payment',
        entityId: id,
        after: { journal: journal?.number, allocated: allocated.toFixed(2) },
      });
      await emitEvent(trx, {
        companyId,
        type: p.direction === 'in' ? 'receipt.posted' : 'payment.posted',
        aggregateType: 'payment',
        aggregateId: id,
        payload: {
          number: p.number,
          party_id: p.party_id,
          amount: p.amount,
          currency: p.currency,
          date: p.payment_date,
        },
      });
    });
    return this.get(ctx, id);
  }

  /** Allocate the unallocated part of a posted payment to open documents. */
  async allocate(ctx: RequestContext, id: string, list: AllocationInput[]) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (p.status !== 'posted') throw new ConflictException('Post the payment first');
      const free = new Decimal(p.amount).minus(p.allocated);
      const total = list.reduce((s, a) => s.plus(a.amount), new Decimal(0));
      if (total.gt(free))
        throw new UnprocessableEntityException(`Only ${free.toFixed(2)} is unallocated`);
      const party = await this.party(trx, companyId, p.party_type, p.party_id);
      const ids: string[] = [];
      for (const a of list) {
        await this.checkDocument(trx, p, a);
        const row = await trx
          .insertInto('payment_allocations')
          .values({
            company_id: companyId,
            payment_id: id,
            invoice_id: a.invoiceId ?? null,
            bill_id: a.billId ?? null,
            amount: a.amount,
            applied: true,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        ids.push(row.id);
      }
      const rows = (await this.allocations(trx, id)).filter((a) => ids.includes(a.id));
      // The advance was posted at the payment's rate; settling documents at
      // their own rate leaves an exchange difference.
      const lines: PostingLine[] = [];
      const key = p.direction === 'in' ? 'receivable' : 'payable';
      for (const a of rows) {
        const atPay = toBase(a.amount, p.fx_rate);
        const atDoc = toBase(a.amount, a.doc_fx_rate!);
        const advanceSide = p.direction === 'in' ? 'debit' : 'credit';
        const docSide = p.direction === 'in' ? 'credit' : 'debit';
        lines.push({
          account: { key },
          [advanceSide]: atPay,
          partyType: p.party_type,
          partyId: p.party_id,
          description: `Advance ${p.number} applied`,
        });
        lines.push({
          account: { key },
          [docSide]: atDoc,
          partyType: p.party_type,
          partyId: p.party_id,
          description: `${a.document_number}`,
        });
        if (a.invoice_id) await settleInvoice(trx, a.invoice_id, new Decimal(a.amount));
        if (a.bill_id) await settleBill(trx, a.bill_id, new Decimal(a.amount));
        await trx
          .updateTable('payment_allocations')
          .set({ fx_difference: (await this.fxDiff(trx, p, a)).toFixed(2) })
          .where('id', '=', a.id)
          .execute();
      }
      const residual = lines.reduce(
        (s, l) => s.plus(l.debit ?? 0).minus(l.credit ?? 0),
        new Decimal(0),
      );
      if (!residual.isZero()) {
        lines.push(
          residual.gt(0)
            ? { account: { key: 'fx_gain' }, credit: residual, description: 'Exchange difference' }
            : {
                account: { key: 'fx_loss' },
                debit: residual.neg(),
                description: 'Exchange difference',
              },
        );
        await this.posting.post(trx, ctx, {
          sourceType: 'payment',
          sourceId: id,
          sourceNumber: p.number,
          description: `Allocation of ${p.number} (${party.name})`,
          lines,
        });
      }
      await trx
        .updateTable('payments')
        .set({ allocated: new Decimal(p.allocated).plus(total).toFixed(2), updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: 'payment.allocated',
        entityType: 'payment',
        entityId: id,
        after: { allocations: list },
      });
    });
    return this.get(ctx, id);
  }

  /** Cancel a payment that is not posted, or void a posted one (bounced cheque, wrong entry). */
  async cancel(ctx: RequestContext, id: string, reason?: string | null) {
    const companyId = ctx.companyId!;
    await this.db.transaction().execute(async (trx) => {
      const p = await this.lock(trx, companyId, id);
      if (p.status === 'cancelled') throw new ConflictException('Already cancelled');
      if (p.status === 'pending_approval')
        throw new ConflictException('Withdraw it from approval first');
      if (p.status === 'posted') {
        const matched = await trx
          .selectFrom('bank_matches as m')
          .innerJoin('gl_entries as e', 'e.id', 'm.gl_entry_id')
          .select('m.statement_line_id')
          .where('e.source_type', '=', 'payment')
          .where('e.source_id', '=', id)
          .executeTakeFirst();
        if (matched)
          throw new ConflictException(
            'The payment is reconciled with the bank statement; unmatch it first',
          );
        const journals = await trx
          .selectFrom('journals')
          .select('id')
          .where('source_type', '=', 'payment')
          .where('source_id', '=', id)
          .where('reversal_of', 'is', null)
          .where('reversed_by', 'is', null)
          .execute();
        for (const j of journals)
          await this.posting.reverse(trx, ctx, j.id, { reason: reason ?? 'Payment voided' });
        for (const a of await this.allocations(trx, id))
          if (a.applied) {
            if (a.invoice_id) await settleInvoice(trx, a.invoice_id, new Decimal(a.amount).neg());
            if (a.bill_id) await settleBill(trx, a.bill_id, new Decimal(a.amount).neg());
          }
        await trx
          .updateTable('payment_allocations')
          .set({ applied: false })
          .where('payment_id', '=', id)
          .execute();
      }
      await trx
        .updateTable('payments')
        .set({ status: 'cancelled', allocated: '0', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, {
        action: p.status === 'posted' ? 'payment.voided' : 'payment.cancelled',
        entityType: 'payment',
        entityId: id,
        before: { status: p.status },
        after: { reason: reason ?? null },
      });
    });
    return this.get(ctx, id);
  }

  // -------------------------------------------------------------------------

  private async glLines(
    trx: Kysely<DB>,
    p: Payment,
    bankAccountId: string,
    partyName: string,
    allocations: Awaited<ReturnType<PaymentsService['allocations']>>,
    amount: Decimal,
  ): Promise<PostingLine[]> {
    const into = p.direction === 'in';
    const key = into ? 'receivable' : 'payable';
    const bankBase = toBase(amount, p.fx_rate);
    const lines: PostingLine[] = [
      {
        account: bankAccountId,
        [into ? 'debit' : 'credit']: bankBase,
        description: `${partyName}${p.reference ? ` (${p.reference})` : ''}`,
        currency: p.currency,
        amountCurrency: into ? amount : amount.neg(),
        fxRate: p.fx_rate,
      },
    ];
    let allocated = new Decimal(0);
    for (const a of allocations) {
      allocated = allocated.plus(a.amount);
      lines.push({
        account: { key },
        [into ? 'credit' : 'debit']: toBase(a.amount, a.doc_fx_rate!),
        description: `${a.document_number}`,
        partyType: p.party_type,
        partyId: p.party_id,
        currency: p.currency,
        amountCurrency: a.amount,
        fxRate: a.doc_fx_rate,
      });
    }
    const advance = amount.minus(allocated);
    if (advance.gt(0))
      lines.push({
        account: { key },
        [into ? 'credit' : 'debit']: toBase(advance, p.fx_rate),
        description: `Unallocated ${into ? 'receipt' : 'payment'} ${p.number}`,
        partyType: p.party_type,
        partyId: p.party_id,
        currency: p.currency,
        amountCurrency: advance,
        fxRate: p.fx_rate,
      });
    const residual = lines.reduce(
      (s, l) => s.plus(l.debit ?? 0).minus(l.credit ?? 0),
      new Decimal(0),
    );
    if (!residual.isZero())
      lines.push(
        residual.gt(0)
          ? { account: { key: 'fx_gain' }, credit: residual, description: 'Exchange difference' }
          : {
              account: { key: 'fx_loss' },
              debit: residual.neg(),
              description: 'Exchange difference',
            },
      );
    return lines;
  }

  private async fxDiff(
    _trx: Kysely<DB>,
    p: Payment,
    a: { amount: string; doc_fx_rate: string | null },
  ) {
    const diff = toBase(a.amount, p.fx_rate).minus(toBase(a.amount, a.doc_fx_rate ?? p.fx_rate));
    return p.direction === 'in' ? diff : diff.neg();
  }

  private async materialFields(trx: Kysely<DB>, p: Payment) {
    const allocations = await this.allocations(trx, p.id);
    return {
      party: p.party_id,
      bank: p.bank_account_id,
      date: p.payment_date,
      currency: p.currency,
      amount: new Decimal(p.amount).toFixed(2),
      fx_rate: new Decimal(p.fx_rate).toString(),
      allocations: allocations.map((a) => [
        a.invoice_id ?? a.bill_id,
        new Decimal(a.amount).toFixed(2),
      ]),
    };
  }

  private allocations(executor: Kysely<DB>, paymentId: string) {
    return executor
      .selectFrom('payment_allocations as a')
      .leftJoin('customer_invoices as i', 'i.id', 'a.invoice_id')
      .leftJoin('vendor_bills as v', 'v.id', 'a.bill_id')
      .select((eb) => [
        'a.id',
        'a.invoice_id',
        'a.bill_id',
        'a.amount',
        'a.applied',
        eb.fn.coalesce('i.fx_rate', 'v.fx_rate').as('doc_fx_rate'),
        eb.fn.coalesce('i.number', 'v.number').as('document_number'),
      ])
      .where('a.payment_id', '=', paymentId)
      .orderBy('a.created_at')
      .execute();
  }

  private async writeAllocations(trx: Kysely<DB>, p: Payment, list: AllocationInput[]) {
    for (const a of list) await this.checkDocument(trx, p, a);
    const total = list.reduce((s, a) => s.plus(a.amount), new Decimal(0));
    if (total.gt(p.amount))
      throw new UnprocessableEntityException(
        `Allocations (${total.toFixed(2)}) exceed the payment (${new Decimal(p.amount).toFixed(2)})`,
      );
    await trx.deleteFrom('payment_allocations').where('payment_id', '=', p.id).execute();
    if (list.length)
      await trx
        .insertInto('payment_allocations')
        .values(
          list.map((a) => ({
            company_id: p.company_id,
            payment_id: p.id,
            invoice_id: a.invoiceId ?? null,
            bill_id: a.billId ?? null,
            amount: a.amount,
          })),
        )
        .execute();
  }

  private async checkAllocationTotal(trx: Kysely<DB>, p: Payment) {
    const rows = await this.allocations(trx, p.id);
    const total = rows.reduce((s, a) => s.plus(a.amount), new Decimal(0));
    if (total.gt(p.amount))
      throw new UnprocessableEntityException('Allocations exceed the payment amount');
  }

  private async checkDocument(trx: Kysely<DB>, p: Payment, a: AllocationInput) {
    if (!!a.invoiceId === !!a.billId)
      throw new UnprocessableEntityException('Allocate to one invoice or one bill');
    if (p.direction === 'in' && !a.invoiceId)
      throw new UnprocessableEntityException('Receipts settle customer invoices');
    if (p.direction === 'out' && !a.billId)
      throw new UnprocessableEntityException('Payments settle supplier bills');
    const doc = a.invoiceId
      ? await trx
          .selectFrom('customer_invoices')
          .select([
            'number',
            'kind',
            'status',
            'currency',
            'total',
            'amount_paid',
            'customer_id as party_id',
            sql<string>`CASE WHEN retention_released_at IS NULL THEN retention_amount ELSE 0 END`.as(
              'held',
            ),
          ])
          .where('id', '=', a.invoiceId)
          .where('company_id', '=', p.company_id)
          .executeTakeFirst()
      : await trx
          .selectFrom('vendor_bills')
          .select([
            'number',
            'kind',
            'status',
            'currency',
            'total',
            'amount_paid',
            'supplier_id as party_id',
            sql<string>`0`.as('held'),
          ])
          .where('id', '=', a.billId!)
          .where('company_id', '=', p.company_id)
          .executeTakeFirst();
    if (!doc) throw new UnprocessableEntityException('Unknown document to allocate to');
    if (doc.kind === 'credit_note')
      throw new UnprocessableEntityException('Credit notes are applied to invoices, not paid');
    if (doc.party_id !== p.party_id)
      throw new UnprocessableEntityException(`${doc.number} belongs to another ${p.party_type}`);
    if (!['posted', 'partially_paid'].includes(doc.status))
      throw new UnprocessableEntityException(`${doc.number ?? 'The document'} is not open`);
    if (doc.currency !== p.currency)
      throw new UnprocessableEntityException(
        `${doc.number} is in ${doc.currency}; pay it from a ${doc.currency} account`,
      );
    // Retention the customer holds is not due until it is released.
    const open = new Decimal(doc.total).minus(doc.amount_paid).minus(doc.held ?? 0);
    if (new Decimal(a.amount).gt(open))
      throw new UnprocessableEntityException(
        new Decimal(doc.held ?? 0).gt(0)
          ? `${doc.number}: only ${open.toFixed(2)} is due; ${new Decimal(doc.held).toFixed(2)} retention is held until it is released`
          : `${doc.number}: only ${open.toFixed(2)} is open`,
      );
  }

  /** A supplier whose bank details changed is not paid until a second person verifies them. */
  private async assertBankVerified(
    executor: Kysely<DB>,
    companyId: string,
    p: { party_type: 'customer' | 'supplier'; party_id: string },
  ) {
    if (p.party_type !== 'supplier') return;
    const s = await executor
      .selectFrom('suppliers')
      .select(['name', 'bank_changed_at', 'bank_verified_at'])
      .where('id', '=', p.party_id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (s && bankPending(s))
      throw new ConflictException(
        `${s.name}'s bank details were changed and have not been verified yet. A finance manager must verify them (call-back) before the supplier is paid.`,
      );
  }

  private async party(
    executor: Kysely<DB>,
    companyId: string,
    type: 'customer' | 'supplier',
    id: string,
  ) {
    const row =
      type === 'customer'
        ? await executor
            .selectFrom('customers')
            .select(['id', 'name'])
            .where('id', '=', id)
            .where('company_id', '=', companyId)
            .executeTakeFirst()
        : await executor
            .selectFrom('suppliers')
            .select(['id', 'name'])
            .where('id', '=', id)
            .where('company_id', '=', companyId)
            .executeTakeFirst();
    if (!row) throw new UnprocessableEntityException(`Unknown ${type}`);
    return row;
  }

  private async bank(executor: Kysely<DB>, companyId: string, id: string) {
    const b = await executor
      .selectFrom('bank_accounts')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!b) throw new UnprocessableEntityException('Unknown bank account');
    if (!b.is_active) throw new UnprocessableEntityException(`Bank account ${b.code} is inactive`);
    return b;
  }

  async lock(executor: Kysely<DB>, companyId: string, id: string) {
    const p = await executor
      .selectFrom('payments')
      .selectAll()
      .where('id', '=', id)
      .where('company_id', '=', companyId)
      .$if(executor !== this.db, (q) => q.forUpdate())
      .executeTakeFirst();
    if (!p) throw new NotFoundException('Payment not found');
    return p;
  }
}
