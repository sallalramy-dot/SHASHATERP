import Decimal from 'decimal.js';
import type { PayTier } from '../../database/schema';

/**
 * UAE private-sector labour rules (Federal Decree-Law 33 of 2021 and its
 * Executive Regulations) as pure functions, so they can be unit-tested and
 * reviewed by HR and the auditors without reading the services.
 *
 * Dates are YYYY-MM-DD strings and treated as calendar dates (no time zone).
 */

const DAY = 86_400_000;
const toTime = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
export const fromTime = (t: number) => new Date(t).toISOString().slice(0, 10);

export function addDays(d: string, n: number) {
  return fromTime(toTime(d) + n * DAY);
}

/** Calendar days from a to b, both included (0 if b is before a). */
export function daysInclusive(a: string, b: string) {
  return Math.max(0, Math.round((toTime(b) - toTime(a)) / DAY) + 1);
}

export const maxDate = (a: string, b: string) => (a > b ? a : b);
export const minDate = (a: string, b: string) => (a < b ? a : b);

export function monthBounds(year: number, month: number) {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const end = fromTime(Date.UTC(year, month, 0));
  return { start, end, days: +end.slice(8, 10) };
}

/** Whole months of service from join date to as-of date (both included). */
export function completedMonths(join: string, asOf: string) {
  if (asOf < join) return 0;
  const next = addDays(asOf, 1);
  const [jy, jm, jd] = [+join.slice(0, 4), +join.slice(5, 7), +join.slice(8, 10)];
  const [ny, nm, nd] = [+next.slice(0, 4), +next.slice(5, 7), +next.slice(8, 10)];
  let months = (ny - jy) * 12 + (nm - jm);
  const lastOfMonth = monthBounds(ny, nm).days;
  if (nd < Math.min(jd, lastOfMonth)) months -= 1;
  return Math.max(0, months);
}

/**
 * Annual leave earned to a date (Art. 29): nothing in the first six months,
 * two days per completed month between six months and one year, then 30
 * days per year (2.5 per completed month) counted from the start. Unpaid
 * leave does not count as service.
 *
 * ASSUMPTION: once the first year is complete the whole service is counted
 * at 30 days a year, so the balance steps from 22 to 30 days at month 12.
 */
export function annualLeaveAccrued(join: string, asOf: string, unpaidDays = 0) {
  const shifted = addDays(join, Math.round(unpaidDays));
  const m = completedMonths(shifted, asOf);
  if (m < 6) return new Decimal(0);
  if (m < 12) return new Decimal(2 * m);
  return new Decimal(m).times(2.5);
}

/**
 * End-of-service gratuity (Art. 51): for service of at least one year, 21
 * days of basic wage for each of the first five years and 30 days for each
 * year after, with fractions of a year paid pro rata; unpaid leave is not
 * service; the total is capped at two years' wage. Under the 2021 law the
 * reason for leaving no longer reduces the amount.
 *
 * ASSUMPTION: the daily wage is basic ÷ 30 and the cap is 24 months of
 * basic salary.
 */
export function gratuity(
  basicMonthly: Decimal.Value,
  join: string,
  lastDay: string,
  unpaidDays = 0,
  divisor: Decimal.Value = 30,
) {
  const serviceDays = daysInclusive(join, lastDay) - unpaidDays;
  const years = new Decimal(serviceDays).div(365);
  if (years.lt(1))
    return { years: years.toDecimalPlaces(4), days: new Decimal(0), amount: new Decimal(0) };
  const first = Decimal.min(years, 5);
  const rest = Decimal.max(years.minus(5), 0);
  const days = first.times(21).plus(rest.times(30));
  const daily = new Decimal(basicMonthly).div(divisor);
  const cap = new Decimal(basicMonthly).times(24);
  const amount = Decimal.min(daily.times(days), cap).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { years: years.toDecimalPlaces(4), days: days.toDecimalPlaces(2), amount };
}

/** Days a leave request uses. */
export function leaveDays(
  start: string,
  end: string,
  basis: 'calendar' | 'working',
  weekendDays: number[],
  holidays: Set<string>,
  halfDay = false,
) {
  if (end < start) return 0;
  if (halfDay) return start === end ? 0.5 : daysInclusive(start, end) - 0.5;
  if (basis === 'calendar') return daysInclusive(start, end);
  let n = 0;
  for (let t = toTime(start); t <= toTime(end); t += DAY) {
    const d = fromTime(t);
    if (weekendDays.includes(new Date(t).getUTCDay()) || holidays.has(d)) continue;
    n += 1;
  }
  return n;
}

/**
 * Split days of a paid-by-tiers leave (sick leave: 15 days full pay, 30 half,
 * 45 unpaid in a year) given the days already used earlier in the year.
 * Returns the number of days lost to pay: half-pay days count 0.5.
 */
export function tierDeductionDays(tiers: PayTier[], usedBefore: number, days: number) {
  let remainingUsed = usedBefore;
  let remaining = days;
  let lost = new Decimal(0);
  const split: { pct: number; days: number }[] = [];
  for (const tier of tiers) {
    if (remaining <= 0) break;
    const tierLeft = Math.max(0, tier.days - remainingUsed);
    remainingUsed = Math.max(0, remainingUsed - tier.days);
    const take = Math.min(tierLeft, remaining);
    if (take > 0) {
      split.push({ pct: tier.pct, days: take });
      lost = lost.plus(new Decimal(take).times(100 - tier.pct).div(100));
      remaining -= take;
    }
  }
  // Beyond the last tier the leave is unpaid.
  if (remaining > 0) {
    split.push({ pct: 0, days: remaining });
    lost = lost.plus(remaining);
  }
  return { lost, split };
}

/** Hourly basic wage for overtime (Art. 19: overtime is paid on the basic wage). */
export function overtimeHourly(
  basicMonthly: Decimal.Value,
  divisor: Decimal.Value,
  hoursPerDay: Decimal.Value,
) {
  return new Decimal(basicMonthly).div(divisor).div(hoursPerDay);
}

/** Sick leave pay tiers in the law (Art. 31). */
export const SICK_TIERS: PayTier[] = [
  { days: 15, pct: 100 },
  { days: 30, pct: 50 },
  { days: 45, pct: 0 },
];

/** Maternity leave (Art. 30): 45 days full pay, 15 days half pay. */
export const MATERNITY_TIERS: PayTier[] = [
  { days: 45, pct: 100 },
  { days: 15, pct: 50 },
];

/** Basic validation of UAE identifiers used in WPS files. */
export const validIban = (iban: string | null | undefined) =>
  !!iban && /^AE\d{21}$/.test(iban.replace(/\s/g, '').toUpperCase());
export const validMolPersonId = (id: string | null | undefined) => !!id && /^\d{14}$/.test(id);
export const validRouting = (r: string | null | undefined) => !!r && /^\d{9}$/.test(r);
