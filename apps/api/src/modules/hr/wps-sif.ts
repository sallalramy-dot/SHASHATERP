import Decimal from 'decimal.js';
import { validIban, validMolPersonId, validRouting } from './uae-labour';

export interface SifEmployee {
  employeeNo: string;
  molPersonId: string | null;
  routingCode: string | null;
  iban: string | null;
  payStart: string;
  payEnd: string;
  daysInPeriod: number;
  fixed: Decimal.Value;
  variable: Decimal.Value;
  leaveDays: Decimal.Value;
}

export interface SifInput {
  employerId: string | null;
  employerRouting: string | null;
  reference?: string | null;
  year: number;
  month: number;
  /** When the file is made (Gulf Standard Time is used for the stamp). */
  createdAt: Date;
  employees: SifEmployee[];
}

/**
 * WPS Salary Information File (SIF), the CSV format agents and banks take
 * for the UAE Wage Protection System: one EDR record per employee and one
 * SCR (employer) record at the end. Fields:
 *
 *   EDR, employee MOHRE person id (14), agent routing code (9), IBAN,
 *       pay start, pay end, days in period, fixed salary, variable salary,
 *       days on leave
 *   SCR, employer MOHRE establishment id (13), employer bank routing (9),
 *       file date, file time HHMM, salary month MMYYYY, EDR count,
 *       total salary, AED, employer reference
 *
 * The file is named <employer id><YYMMDDHHMMSS>.SIF.
 *
 * ASSUMPTION: this is the common Central Bank SIF layout; SHASHAT's agent
 * or bank must confirm it against their specification before the first
 * live file.
 */
export function buildSif(input: SifInput) {
  const errors: string[] = [];
  if (!input.employerId || !/^\d{13}$/.test(input.employerId))
    errors.push('The WPS employer id (13 digits) is missing in HR settings');
  if (!validRouting(input.employerRouting))
    errors.push('The employer bank routing code (9 digits) is missing in HR settings');
  const gst = new Date(input.createdAt.getTime() + 4 * 3_600_000).toISOString();
  const day = gst.slice(0, 10);
  const time = gst.slice(11, 13) + gst.slice(14, 16);
  const stamp = gst.slice(2, 4) + gst.slice(5, 7) + gst.slice(8, 10) + time + gst.slice(17, 19);
  const amount = (v: Decimal.Value) => new Decimal(v).toFixed(2);
  const rows: string[] = [];
  let total = new Decimal(0);
  for (const e of input.employees) {
    const iban = e.iban?.replace(/\s/g, '').toUpperCase() ?? '';
    if (!validMolPersonId(e.molPersonId))
      errors.push(`${e.employeeNo}: the MOHRE person id (14 digits) is missing`);
    if (!validRouting(e.routingCode))
      errors.push(`${e.employeeNo}: the bank or exchange routing code (9 digits) is missing`);
    if (!validIban(iban)) errors.push(`${e.employeeNo}: the IBAN is not a valid UAE IBAN`);
    const pay = new Decimal(e.fixed).plus(e.variable);
    total = total.plus(pay);
    rows.push(
      [
        'EDR',
        e.molPersonId ?? '',
        e.routingCode ?? '',
        iban,
        e.payStart,
        e.payEnd,
        String(e.daysInPeriod),
        amount(e.fixed),
        amount(e.variable),
        new Decimal(e.leaveDays).toString(),
      ].join(','),
    );
  }
  rows.push(
    [
      'SCR',
      input.employerId ?? '',
      input.employerRouting ?? '',
      day,
      time,
      `${String(input.month).padStart(2, '0')}${input.year}`,
      String(input.employees.length),
      amount(total),
      'AED',
      (input.reference ?? '').replace(/,/g, ' '),
    ].join(','),
  );
  return {
    fileName: `${input.employerId ?? '0000000000000'}${stamp}.SIF`,
    content: rows.join('\r\n') + '\r\n',
    total: total.toFixed(2),
    errors,
  };
}
