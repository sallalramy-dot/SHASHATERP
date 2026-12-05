import Decimal from 'decimal.js';
import type { Kysely } from 'kysely';
import type { DB } from '../../database/schema';
import { fxToBase } from '../procurement/suppliers.service';
import type { SalesSettingsService } from '../sales-settings/sales-settings.service';

/** Days past due after which open invoices put a customer on hold, unless set per customer. */
export const DEFAULT_OVERDUE_DAYS = 30;

export interface CreditCheck {
  customer_id: string;
  base_currency: string;
  status: string;
  credit_limit: string | null;
  /** True when the customer has no limit of their own and the company default applies. */
  limit_is_default: boolean;
  /** Open receivables in the base currency (posted invoices less payments and credit notes). */
  open_receivables: string;
  /** Open receivables more than the allowed days past due. */
  overdue_amount: string;
  overdue_days_allowed: number;
  /** This order in the base currency. */
  order_amount: string;
  /** Open receivables plus this order. */
  exposure: string;
  available: string | null;
  blocked: boolean;
  reasons: string[];
}

/**
 * Credit check for a customer and a new order amount. Blocks when the
 * customer is on hold, when the order takes them over their credit limit,
 * or when invoices are overdue by more than the allowed days.
 */
export async function creditCheck(
  executor: Kysely<DB>,
  settings: SalesSettingsService,
  companyId: string,
  customerId: string,
  order: { amount: Decimal.Value; currency: string } | null,
): Promise<CreditCheck> {
  const c = await executor
    .selectFrom('customers')
    .innerJoin('companies as co', 'co.id', 'customers.company_id')
    .select([
      'customers.id',
      'customers.status',
      'customers.credit_limit',
      'customers.credit_overdue_days',
      'co.base_currency',
    ])
    .where('customers.id', '=', customerId)
    .where('customers.company_id', '=', companyId)
    .executeTakeFirstOrThrow();
  const allowed = c.credit_overdue_days ?? DEFAULT_OVERDUE_DAYS;
  // No limit of their own: the company default applies (null there = no limit).
  const limit = c.credit_limit ?? (await settings.get(companyId, executor)).default_credit_limit;
  const cutoff = new Date(Date.now() - allowed * 864e5).toISOString().slice(0, 10);
  const open = await executor
    .selectFrom('customer_invoices')
    .select([
      'kind',
      'total',
      'amount_paid',
      'fx_rate',
      'due_date',
      'retention_amount',
      'retention_released_at',
    ])
    .where('company_id', '=', companyId)
    .where('customer_id', '=', customerId)
    .where('status', 'in', ['posted', 'partially_paid'])
    .execute();
  let receivables = new Decimal(0);
  let overdue = new Decimal(0);
  for (const i of open) {
    const left = new Decimal(i.total).minus(i.amount_paid).times(i.fx_rate);
    const signed = i.kind === 'credit_note' ? left.neg() : left;
    receivables = receivables.plus(signed);
    // Retention still held is owed but not yet due, so it is never overdue.
    const held = i.retention_released_at
      ? new Decimal(0)
      : Decimal.min(left, new Decimal(i.retention_amount).times(i.fx_rate));
    if (i.kind !== 'credit_note' && i.due_date && i.due_date < cutoff)
      overdue = overdue.plus(left.minus(held));
  }
  const orderBase = order
    ? new Decimal(order.amount).times(await fxToBase(settings, executor, companyId, order.currency))
    : new Decimal(0);
  const exposure = receivables.plus(orderBase);
  const reasons: string[] = [];
  if (c.status === 'on_hold') reasons.push('The customer is on credit hold.');
  if (limit !== null && exposure.gt(limit))
    reasons.push(
      `This order takes the customer to ${c.base_currency} ${exposure.toFixed(2)}, over their ${c.credit_limit === null ? 'default ' : ''}credit limit of ${c.base_currency} ${new Decimal(limit).toFixed(2)}.`,
    );
  if (overdue.gt(0))
    reasons.push(
      `${c.base_currency} ${overdue.toFixed(2)} of invoices are more than ${allowed} days past due.`,
    );
  return {
    customer_id: c.id,
    base_currency: c.base_currency,
    status: c.status,
    credit_limit: limit,
    limit_is_default: c.credit_limit === null && limit !== null,
    open_receivables: receivables.toFixed(2),
    overdue_amount: overdue.toFixed(2),
    overdue_days_allowed: allowed,
    order_amount: orderBase.toFixed(2),
    exposure: exposure.toFixed(2),
    available: limit === null ? null : new Decimal(limit).minus(exposure).toFixed(2),
    blocked: reasons.length > 0,
    reasons,
  };
}
