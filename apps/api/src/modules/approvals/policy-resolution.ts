/** A step as configured on a policy. */
export interface PolicyStepConfig {
  sequence: number;
  name: string;
  approver_kind: 'role' | 'user' | 'line_manager';
  approver_role_id: string | null;
  approver_user_id: string | null;
  /** Step applies only when the document amount is at or above this. */
  min_amount: string | null;
  /** Step also applies when the document's margin (%) is below this. */
  below_margin_pct?: string | null;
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
  marginPct: string | null = null,
): T[] {
  const sorted = [...steps].sort((a, b) => a.sequence - b.sequence);
  if (amount === null && marginPct === null) return sorted;
  const value = amount === null ? null : toCents(amount);
  const margin = marginPct === null ? null : Number(marginPct);
  return sorted.filter((s) => {
    const below = s.below_margin_pct ?? null;
    if (s.min_amount === null && below === null) return true;
    // A step with a threshold applies when the amount reaches it, or when
    // the margin is under its floor (whichever condition is set).
    const byAmount = s.min_amount !== null && (value === null || value >= toCents(s.min_amount));
    const byMargin = below !== null && margin !== null && margin < Number(below);
    return byAmount || byMargin;
  });
}

export function toCents(amount: string): bigint {
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) throw new Error(`Invalid amount: ${amount}`);
  const cents = BigInt(m[2]) * 100n + BigInt((m[3] ?? '').padEnd(2, '0') || '0');
  return m[1] ? -cents : cents;
}
