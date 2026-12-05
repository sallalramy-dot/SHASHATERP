import { UnprocessableEntityException } from '@nestjs/common';
import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import type { BillStatus, DB, InvoiceStatus } from '../../database/schema';

/** Paid status from total and amount settled. */
export function paidStatus<T extends InvoiceStatus | BillStatus>(
  total: Decimal.Value,
  paid: Decimal.Value,
): T {
  const p = new Decimal(paid);
  if (p.lte(0)) return 'posted' as T;
  if (p.gte(total)) return 'paid' as T;
  return 'partially_paid' as T;
}

/**
 * Add (or with a negative amount, remove) a settlement on a posted
 * customer invoice or credit note, in its own currency.
 */
export async function settleInvoice(trx: Kysely<DB>, invoiceId: string, amount: Decimal) {
  const inv = await trx
    .selectFrom('customer_invoices')
    .select([
      'id',
      'number',
      'total',
      'amount_paid',
      'status',
      'retention_amount',
      'retention_released_at',
    ])
    .where('id', '=', invoiceId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (!['posted', 'partially_paid', 'paid'].includes(inv.status))
    throw new UnprocessableEntityException(`${inv.number ?? 'The invoice'} is not posted`);
  const paid = new Decimal(inv.amount_paid).plus(amount);
  // Retention the customer holds is not due until it is released.
  const held = inv.retention_released_at ? new Decimal(0) : new Decimal(inv.retention_amount);
  const payable = new Decimal(inv.total).minus(held);
  if (amount.gt(0) && paid.gt(payable))
    throw new UnprocessableEntityException(
      held.gt(0)
        ? `${inv.number}: only ${payable.minus(inv.amount_paid).toFixed(2)} is open; ${held.toFixed(2)} retention is held until it is released`
        : `${inv.number}: only ${new Decimal(inv.total).minus(inv.amount_paid).toFixed(2)} is open`,
    );
  if (paid.gt(inv.total))
    throw new UnprocessableEntityException(
      `${inv.number}: only ${new Decimal(inv.total).minus(inv.amount_paid).toFixed(2)} is open`,
    );
  if (paid.lt(0)) throw new UnprocessableEntityException(`${inv.number}: settlement below zero`);
  await trx
    .updateTable('customer_invoices')
    .set({
      amount_paid: paid.toFixed(2),
      status: paidStatus<InvoiceStatus>(inv.total, paid),
      updated_at: new Date(),
    })
    .where('id', '=', inv.id)
    .execute();
}

export async function settleBill(trx: Kysely<DB>, billId: string, amount: Decimal) {
  const bill = await trx
    .selectFrom('vendor_bills')
    .select(['id', 'number', 'total', 'amount_paid', 'status'])
    .where('id', '=', billId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (!['posted', 'partially_paid', 'paid'].includes(bill.status))
    throw new UnprocessableEntityException(`${bill.number} is not posted`);
  const paid = new Decimal(bill.amount_paid).plus(amount);
  if (paid.gt(bill.total))
    throw new UnprocessableEntityException(
      `${bill.number}: only ${new Decimal(bill.total).minus(bill.amount_paid).toFixed(2)} is open`,
    );
  if (paid.lt(0)) throw new UnprocessableEntityException(`${bill.number}: settlement below zero`);
  await trx
    .updateTable('vendor_bills')
    .set({
      amount_paid: paid.toFixed(2),
      status: paidStatus<BillStatus>(bill.total, paid),
      updated_at: new Date(),
    })
    .where('id', '=', bill.id)
    .execute();
}

/** Line net and VAT rounded to fils, as on the tax invoice. */
export function lineAmounts(
  quantity: Decimal.Value,
  unitPrice: Decimal.Value,
  ratePct: Decimal.Value,
) {
  const net = new Decimal(quantity).times(unitPrice).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const vat = net.times(ratePct).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { net, vat };
}

export const toBase = (amount: Decimal.Value, fx: Decimal.Value) =>
  new Decimal(amount).times(fx).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
