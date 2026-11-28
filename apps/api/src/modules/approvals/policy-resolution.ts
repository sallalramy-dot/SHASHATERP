/** A step as configured on a policy. */
export interface PolicyStepConfig {
  sequence: number;
  name: string;
  approver_kind: 'role' | 'user' | 'line_manager';
  approver_role_id: string | null;
  approver_user_id: string | null;
  /** Step applies only when the document amount is at or above this. */
  min_amount: string | null;
}

/**
 * Which steps apply to a document of this amount.
 *
 * Amounts are compared as fixed-point (2 decimals) integers to avoid float
 * errors. ASSUMPTION: when a document has no amount (e.g. a leave request),
 * every step applies, including thresholded ones, because skipping
 * approval levels by accident is the riskier failure.
 */
export function applicableSteps<T extends PolicyStepConfig>(
  steps: T[],
  amount: string | null,
): T[] {
  const sorted = [...steps].sort((a, b) => a.sequence - b.sequence);
  if (amount === null) return sorted;
  const value = toCents(amount);
  return sorted.filter((s) => s.min_amount === null || value >= toCents(s.min_amount));
}

export function toCents(amount: string): bigint {
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) throw new Error(`Invalid amount: ${amount}`);
  const cents = BigInt(m[2]) * 100n + BigInt((m[3] ?? '').padEnd(2, '0') || '0');
  return m[1] ? -cents : cents;
}
