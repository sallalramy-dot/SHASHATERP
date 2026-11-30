import type { SlaTargets, TicketPriority } from '../../database/schema';

const HOUR = 3_600_000;
/** Gulf Standard Time has no daylight saving: UTC+4 all year. */
const GST_OFFSET = 4 * HOUR;

/**
 * Add SLA hours to a start time. With `workingDaysOnly`, hours that fall on
 * weekend days (in UAE time) do not count; otherwise the clock runs 24/7.
 *
 * ASSUMPTION: working-day SLAs count all 24 hours of a working day (no
 * business-hours window); public holidays are not excluded yet.
 */
export function addSlaHours(
  start: Date,
  hours: number,
  workingDaysOnly: boolean,
  weekendDays: number[],
): Date {
  if (!workingDaysOnly || weekendDays.length === 0 || weekendDays.length >= 7)
    return new Date(start.getTime() + hours * HOUR);
  let t = start.getTime();
  let left = hours * HOUR;
  const isWeekend = (ms: number) => weekendDays.includes(new Date(ms + GST_OFFSET).getUTCDay());
  while (left > 0) {
    // Jump to the next local midnight, counting the time only on working days.
    const local = t + GST_OFFSET;
    const nextMidnight = Math.floor(local / (24 * HOUR)) * 24 * HOUR + 24 * HOUR - GST_OFFSET;
    const chunk = Math.min(nextMidnight - t, left);
    if (!isWeekend(t)) left -= chunk;
    t += isWeekend(t) ? nextMidnight - t : chunk;
  }
  return new Date(t);
}

export function slaDueDates(
  createdAt: Date,
  priority: TicketPriority,
  targets: SlaTargets | null | undefined,
  workingDaysOnly: boolean,
  weekendDays: number[],
) {
  const t = targets?.[priority];
  if (!t) return { responseDue: null, resolutionDue: null };
  return {
    responseDue: addSlaHours(createdAt, t.response, workingDaysOnly, weekendDays),
    resolutionDue: addSlaHours(createdAt, t.resolution, workingDaysOnly, weekendDays),
  };
}

/** Warranty cover of an installed asset on a date. */
export function coverageOn(
  asset: { warranty_end: string | null; extended_warranty_end: string | null } | null,
  onDate: string,
): 'warranty' | 'extended_warranty' | 'chargeable' {
  if (!asset) return 'chargeable';
  if (asset.warranty_end && onDate <= asset.warranty_end) return 'warranty';
  if (asset.extended_warranty_end && onDate <= asset.extended_warranty_end)
    return 'extended_warranty';
  return 'chargeable';
}

/** Add calendar months to a date, clamping to the month end (24 months from 31 Jan…). */
export function addMonths(d: string, months: number) {
  const y = +d.slice(0, 4);
  const m = +d.slice(5, 7) - 1 + months;
  const day = +d.slice(8, 10);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last))).toISOString().slice(0, 10);
}
