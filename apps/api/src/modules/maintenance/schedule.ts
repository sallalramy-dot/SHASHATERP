import { addDays } from '../hr/uae-labour';

/**
 * Next due date of a time-based maintenance or calibration plan after work
 * is done. Fixed schedules keep their rhythm (the next slot after the one
 * that was due, skipping slots already passed); floating schedules count
 * from the day the work was done.
 */
export function nextDueDate(
  plan: {
    interval_days: number | null;
    schedule_basis: 'fixed' | 'floating';
    next_due: string | null;
  },
  doneOn: string,
): string | null {
  if (!plan.interval_days) return plan.next_due;
  if (plan.schedule_basis === 'floating' || !plan.next_due)
    return addDays(doneOn, plan.interval_days);
  let next = addDays(plan.next_due, plan.interval_days);
  while (next <= doneOn) next = addDays(next, plan.interval_days);
  return next;
}

/** Next meter reading at which a usage-based plan is due. */
export function nextDueMeter(intervalMeter: number | null, readingAtDone: number | null) {
  if (!intervalMeter || readingAtDone === null) return null;
  return readingAtDone + intervalMeter;
}

/** A plan is due for a work order when its date is within the lead time or its meter is reached. */
export function isDue(
  plan: { next_due: string | null; lead_days: number; next_due_meter: string | null },
  today: string,
  meterReading: string | null,
) {
  if (plan.next_due && addDays(today, plan.lead_days) >= plan.next_due) return true;
  if (plan.next_due_meter !== null && meterReading !== null)
    return Number(meterReading) >= Number(plan.next_due_meter);
  return false;
}

/**
 * Reliability figures for one piece of equipment over a window: mean time
 * between failures and mean time to repair from corrective work orders, and
 * preventive compliance (preventive work done on or before its due date).
 */
export function reliability(
  windowHours: number,
  corrective: { downtime_hours: number }[],
  preventive: { due_date: string | null; completed_on: string | null }[],
) {
  const failures = corrective.length;
  const downtime = corrective.reduce((s, w) => s + w.downtime_hours, 0);
  const done = preventive.filter((p) => p.completed_on);
  const onTime = done.filter((p) => !p.due_date || p.completed_on! <= p.due_date);
  return {
    failures,
    downtime_hours: Math.round(downtime * 100) / 100,
    mtbf_hours: failures ? Math.round(((windowHours - downtime) / failures) * 10) / 10 : null,
    mttr_hours: failures ? Math.round((downtime / failures) * 100) / 100 : null,
    availability_pct:
      windowHours > 0 ? Math.round(((windowHours - downtime) / windowHours) * 10000) / 100 : null,
    pm_compliance_pct: preventive.length
      ? Math.round((onTime.length / preventive.length) * 10000) / 100
      : null,
  };
}
