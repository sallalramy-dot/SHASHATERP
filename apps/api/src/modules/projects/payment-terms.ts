import type { MilestoneInput } from './projects.service';

/**
 * Billing milestones from the payment terms of the winning quote, e.g.
 * "50% in advance (upon P.O.); 50% prior to pickup" → 50 % at stage 1,
 * 50 % at stage 5. Each part needs a percentage; the parts must add up to
 * 100. Returns null when the text cannot be read that way, so the caller
 * falls back to a template.
 */
export function milestonesFromTerms(
  terms: string | null | undefined,
  deliveryDate?: string | null,
): MilestoneInput[] | null {
  if (!terms?.trim()) return null;
  const parts = terms
    .split(/[;\n]|,(?=\s*\d)|\band\b(?=\s*\d)/i)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: MilestoneInput[] = [];
  let total = 0;
  for (const part of parts) {
    const m = /(\d{1,3}(?:\.\d{1,2})?)\s*%/.exec(part);
    if (!m) continue;
    const pct = Number(m[1]);
    if (!(pct > 0 && pct <= 100)) return null;
    total += pct;
    const stage = stageOf(part);
    const label = part
      .replace(m[0], '')
      .replace(/^[\s:,-]+|[\s.,;-]+$/g, '')
      .replace(/\s+/g, ' ');
    out.push({
      name: label ? label[0]!.toUpperCase() + label.slice(1) : `${pct}%`,
      billingPct: String(pct),
      stage,
      ...(stage === 5 && deliveryDate ? { dueDate: deliveryDate } : {}),
    });
  }
  if (!out.length || Math.abs(total - 100) > 0.001) return null;
  return out;
}

/** The project stage a payment term is earned at, from its wording. */
function stageOf(text: string): number | null {
  const t = text.toLowerCase();
  if (
    /advance|down ?payment|upon (the )?(p\.?o|order|purchase order)|with (the )?(p\.?o|order)|on order|signing/.test(
      t,
    )
  )
    return 1;
  if (/submittal|approval of (drawings|submittals)|engineering/.test(t)) return 2;
  if (/(testing|t\s?&\s?c|commissioning|installation)/.test(t)) return 6;
  if (/handover|hand over|completion|final acceptance|retention|dlp|warranty/.test(t))
    return /retention|dlp|warranty/.test(t) ? 8 : 7;
  if (
    /deliver|pick ?up|dispatch|shipment|shipping|ex[- ]?works|readiness|before (loading|collection)|\bdn\b/.test(
      t,
    )
  )
    return 5;
  return null;
}

/** Billing templates a project manager can apply (docs/standards.md). */
export const MILESTONE_TEMPLATES: Record<string, { label: string; milestones: MilestoneInput[] }> =
  {
    standard: {
      label: '30 / 60 / 5 / 5 (supply and install)',
      milestones: [
        { name: 'Advance payment on purchase order', billingPct: '30', stage: 1 },
        { name: 'Delivery (signed delivery note)', billingPct: '60', stage: 5 },
        { name: 'Testing and commissioning certificate', billingPct: '5', stage: 6 },
        { name: 'Handover certificate', billingPct: '5', stage: 7 },
      ],
    },
    supply: {
      label: '30 / 60 / 10 (supply, no installation)',
      milestones: [
        { name: 'Advance payment on purchase order', billingPct: '30', stage: 1 },
        { name: 'Delivery (signed delivery note)', billingPct: '60', stage: 5 },
        { name: 'Handover certificate', billingPct: '10', stage: 7 },
      ],
    },
    half: {
      label: '50 / 50 (advance, balance before pickup)',
      milestones: [
        { name: 'Advance on purchase order', billingPct: '50', stage: 1 },
        { name: 'Balance before pickup', billingPct: '50', stage: 5 },
      ],
    },
    advance: {
      label: '100 % in advance',
      milestones: [{ name: 'Full payment in advance', billingPct: '100', stage: 1 }],
    },
  };
