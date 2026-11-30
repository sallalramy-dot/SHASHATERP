import Decimal from 'decimal.js';
import { daysInclusive, maxDate, minDate, overtimeHourly } from './uae-labour';

export interface PayrollInput {
  periodStart: string;
  periodEnd: string;
  joinDate: string;
  /** Last working day if the employee leaves in or before the period. */
  lastWorkingDay?: string | null;
  basic: Decimal.Value;
  housing: Decimal.Value;
  transport: Decimal.Value;
  other: Decimal.Value;
  /** Divisor for the daily wage (30). */
  divisor: Decimal.Value;
  hoursPerDay: Decimal.Value;
  otRates: { normal: Decimal.Value; night: Decimal.Value; rest_day: Decimal.Value };
  /** Unpaid days in the period: unpaid leave and recorded absences. */
  unpaidDays: Decimal.Value;
  /** Pay lost to tiered leave (half-pay sick days count 0.5). */
  tierLostDays: Decimal.Value;
  /** Leave days in the period (for the WPS file). */
  leaveDays: Decimal.Value;
  overtime: { hours: Decimal.Value; kind: 'normal' | 'night' | 'rest_day' }[];
  earnings: { code: string; amount: Decimal.Value }[];
  deductions: { code: string; amount: Decimal.Value }[];
  reimbursements: Decimal.Value;
  finalSettlement?: { gratuity: Decimal.Value; leaveEncashment: Decimal.Value } | null;
}

export interface PayrollResult {
  daysInPeriod: number;
  daysPaid: Decimal;
  basic: Decimal;
  housing: Decimal;
  transport: Decimal;
  other: Decimal;
  overtimeHours: Decimal;
  overtimeAmount: Decimal;
  otherEarnings: Decimal;
  reimbursements: Decimal;
  gratuityPaid: Decimal;
  leaveEncashment: Decimal;
  leaveDeduction: Decimal;
  otherDeductions: Decimal;
  advanceRecovery: Decimal;
  gross: Decimal;
  totalDeductions: Decimal;
  net: Decimal;
  fixedComponent: Decimal;
  variableComponent: Decimal;
}

const r2 = (d: Decimal) => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const ADVANCE_CODES = new Set(['advance_recovery', 'loan_recovery']);

/**
 * One employee's pay for a month. Pure, so it is unit-tested and the same
 * code produces the payroll inputs sent to the provider.
 *
 * - A full month pays the monthly salary whatever the month's length; a
 *   partial month (joining or leaving) pays employed days × monthly ÷ 30.
 * - Unpaid days and the pay lost to half-pay or unpaid tiers are deducted
 *   at the daily gross wage (fixed salary ÷ 30).
 * - Overtime is paid on the basic hourly wage at 125% (normal), 150%
 *   (night 22:00–04:00) or 150% (rest day).
 * - Net = earnings − deductions; it is split for WPS into the fixed part
 *   (fixed salary after deductions) and the variable part (the rest).
 */
export function calculatePay(i: PayrollInput): PayrollResult {
  const daysInPeriod = daysInclusive(i.periodStart, i.periodEnd);
  const from = maxDate(i.periodStart, i.joinDate);
  const to = i.lastWorkingDay ? minDate(i.periodEnd, i.lastWorkingDay) : i.periodEnd;
  const employed = to < from ? 0 : daysInclusive(from, to);
  const full = employed === daysInPeriod;
  const factor = full ? new Decimal(1) : Decimal.min(new Decimal(employed).div(i.divisor), 1);

  const basic = r2(new Decimal(i.basic).times(factor));
  const housing = r2(new Decimal(i.housing).times(factor));
  const transport = r2(new Decimal(i.transport).times(factor));
  const other = r2(new Decimal(i.other).times(factor));
  const fixedEarned = basic.plus(housing).plus(transport).plus(other);

  const monthlyFixed = new Decimal(i.basic).plus(i.housing).plus(i.transport).plus(i.other);
  const dailyGross = monthlyFixed.div(i.divisor);
  const lostDays = new Decimal(i.unpaidDays).plus(i.tierLostDays);
  const leaveDeduction = Decimal.min(r2(dailyGross.times(lostDays)), fixedEarned);

  const hourly = overtimeHourly(i.basic, i.divisor, i.hoursPerDay);
  let overtimeHours = new Decimal(0);
  let overtimeAmount = new Decimal(0);
  for (const o of i.overtime) {
    overtimeHours = overtimeHours.plus(o.hours);
    overtimeAmount = overtimeAmount.plus(hourly.times(o.hours).times(i.otRates[o.kind]));
  }
  overtimeAmount = r2(overtimeAmount);

  const otherEarnings = r2(i.earnings.reduce((s, e) => s.plus(e.amount), new Decimal(0)));
  const advanceRecovery = r2(
    i.deductions
      .filter((d) => ADVANCE_CODES.has(d.code))
      .reduce((s, d) => s.plus(d.amount), new Decimal(0)),
  );
  const otherDeductions = r2(
    i.deductions
      .filter((d) => !ADVANCE_CODES.has(d.code))
      .reduce((s, d) => s.plus(d.amount), new Decimal(0)),
  );
  const reimbursements = r2(new Decimal(i.reimbursements));
  const gratuityPaid = r2(new Decimal(i.finalSettlement?.gratuity ?? 0));
  const leaveEncashment = r2(new Decimal(i.finalSettlement?.leaveEncashment ?? 0));

  const gross = fixedEarned
    .plus(overtimeAmount)
    .plus(otherEarnings)
    .plus(reimbursements)
    .plus(gratuityPaid)
    .plus(leaveEncashment);
  const totalDeductions = leaveDeduction.plus(otherDeductions).plus(advanceRecovery);
  const net = gross.minus(totalDeductions);
  const fixedComponent = Decimal.max(0, Decimal.min(net, fixedEarned.minus(totalDeductions)));
  return {
    daysInPeriod,
    daysPaid: Decimal.max(0, new Decimal(employed).minus(lostDays)),
    basic,
    housing,
    transport,
    other,
    overtimeHours,
    overtimeAmount,
    otherEarnings,
    reimbursements,
    gratuityPaid,
    leaveEncashment,
    leaveDeduction,
    otherDeductions,
    advanceRecovery,
    gross,
    totalDeductions,
    net,
    fixedComponent,
    variableComponent: Decimal.max(0, net.minus(fixedComponent)),
  };
}
