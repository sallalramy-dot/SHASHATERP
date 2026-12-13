/**
 * Order review (gate G3, gap SO-1): before a sales order is created, the
 * reviewer compares the customer's PO with the accepted quote point by
 * point. The amount is checked separately against the PO tolerance, and the
 * customer's credit by the credit check.
 */
export const ORDER_REVIEW_ITEMS = [
  { key: 'quantities', label: 'Items and quantities' },
  { key: 'payment_terms', label: 'Payment terms' },
  { key: 'delivery_date', label: 'Delivery date' },
  { key: 'penalties', label: 'Penalties (liquidated damages)' },
  { key: 'retention', label: 'Retention' },
] as const;

export type OrderReviewKey = (typeof ORDER_REVIEW_ITEMS)[number]['key'];

/** One answer: the PO matches the quote on this point, or what differs. */
export interface OrderReviewAnswer {
  key: OrderReviewKey;
  matches: boolean;
  /** Required when the PO differs from the quote. */
  note?: string | null;
}
