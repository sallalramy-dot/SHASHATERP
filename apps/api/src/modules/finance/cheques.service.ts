import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DATABASE, Database } from '../../database/database';
import type { RequestContext } from '../../common/auth-context';
import { AuditService } from '../audit/audit.service';

type ChequeStatus = 'held' | 'deposited' | 'cleared' | 'bounced' | 'returned';
const NEXT: Record<ChequeStatus, ChequeStatus[]> = {
  held: ['deposited', 'returned'],
  deposited: ['cleared', 'bounced'],
  cleared: [],
  bounced: ['deposited', 'returned'],
  returned: [],
};

/**
 * Post-dated cheques register (G21). Customers in the UAE often pay with
 * cheques dated in the future: they are recorded when received, held until
 * their date, deposited, then cleared (linked to the receipt that records
 * the money) or bounced. Cheques due for deposit show in Needs attention.
 */
@Injectable()
export class ChequesService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  list(ctx: RequestContext, f: { status?: string; customerId?: string }) {
    let q = this.db
      .selectFrom('customer_cheques as c')
      .innerJoin('customers as cu', 'cu.id', 'c.customer_id')
      .leftJoin('payments as p', 'p.id', 'c.payment_id')
      .selectAll('c')
      .select(['cu.name as customer_name', 'p.number as payment_number'])
      .where('c.company_id', '=', ctx.companyId!)
      .orderBy('c.cheque_date')
      .limit(500);
    if (f.status === 'open') q = q.where('c.status', 'in', ['held', 'deposited', 'bounced']);
    else if (f.status) q = q.where('c.status', '=', f.status as ChequeStatus);
    if (f.customerId) q = q.where('c.customer_id', '=', f.customerId);
    return q.execute();
  }

  async create(
    ctx: RequestContext,
    input: {
      customerId: string;
      chequeNo: string;
      bankName: string;
      chequeDate: string;
      amount: string;
      currency?: string;
      invoiceIds?: string[];
      notes?: string | null;
    },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const c = await trx
        .selectFrom('customers')
        .select('id')
        .where('id', '=', input.customerId)
        .where('company_id', '=', companyId)
        .executeTakeFirst();
      if (!c) throw new UnprocessableEntityException('Unknown customer');
      if (input.invoiceIds?.length) {
        const found = await trx
          .selectFrom('customer_invoices')
          .select('id')
          .where('company_id', '=', companyId)
          .where('customer_id', '=', input.customerId)
          .where('id', 'in', input.invoiceIds)
          .execute();
        if (found.length !== input.invoiceIds.length)
          throw new UnprocessableEntityException("An invoice is not this customer's");
      }
      const dup = await trx
        .selectFrom('customer_cheques')
        .select('id')
        .where('company_id', '=', companyId)
        .where('customer_id', '=', input.customerId)
        .where('bank_name', '=', input.bankName)
        .where('cheque_no', '=', input.chequeNo)
        .executeTakeFirst();
      if (dup) throw new ConflictException('That cheque is already registered');
      const row = await trx
        .insertInto('customer_cheques')
        .values({
          company_id: companyId,
          customer_id: input.customerId,
          cheque_no: input.chequeNo,
          bank_name: input.bankName,
          cheque_date: input.chequeDate,
          amount: input.amount,
          currency: input.currency ?? 'AED',
          invoice_ids: input.invoiceIds ?? [],
          notes: input.notes ?? null,
          received_by: ctx.user!.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: 'customer_cheque.received',
        entityType: 'customer_cheque',
        entityId: row.id,
        after: { cheque_no: row.cheque_no, amount: row.amount, cheque_date: row.cheque_date },
      });
      return row;
    });
  }

  async setStatus(
    ctx: RequestContext,
    id: string,
    input: { status: ChequeStatus; paymentId?: string | null; notes?: string | null },
  ) {
    const companyId = ctx.companyId!;
    return this.db.transaction().execute(async (trx) => {
      const c = await trx
        .selectFrom('customer_cheques')
        .selectAll()
        .where('id', '=', id)
        .where('company_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst();
      if (!c) throw new NotFoundException('Cheque not found');
      if (!NEXT[c.status].includes(input.status))
        throw new ConflictException(`A ${c.status} cheque cannot become ${input.status}`);
      const today = new Date().toISOString().slice(0, 10);
      if (input.status === 'deposited' && String(c.cheque_date) > today)
        throw new ConflictException(
          `The cheque is dated ${c.cheque_date}: deposit it from that day`,
        );
      if (input.status === 'bounced' && !input.notes?.trim())
        throw new UnprocessableEntityException("Give the bank's reason for the bounce");
      if (input.status === 'cleared') {
        if (!input.paymentId)
          throw new UnprocessableEntityException('Link the receipt that records this money');
        const p = await trx
          .selectFrom('payments')
          .select(['id', 'party_id', 'direction', 'status'])
          .where('id', '=', input.paymentId)
          .where('company_id', '=', companyId)
          .executeTakeFirst();
        if (!p || p.direction !== 'in' || p.party_id !== c.customer_id)
          throw new UnprocessableEntityException('That is not a receipt from this customer');
      }
      const row = await trx
        .updateTable('customer_cheques')
        .set({
          status: input.status,
          payment_id: input.paymentId ?? c.payment_id,
          notes: input.notes ? [c.notes, input.notes].filter(Boolean).join('\n') : c.notes,
          status_at: new Date(),
          status_by: ctx.user!.id,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, {
        action: `customer_cheque.${input.status}`,
        entityType: 'customer_cheque',
        entityId: id,
        before: { status: c.status },
        after: { status: input.status, notes: input.notes ?? null },
      });
      return row;
    });
  }
}
