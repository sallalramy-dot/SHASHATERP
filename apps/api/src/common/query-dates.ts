import { BadRequestException } from '@nestjs/common';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A report's from/to dates, or a 400 saying which is missing (not a 500 from the database). */
export function reportPeriod(from: string | undefined, to: string | undefined) {
  if (!from || !DATE.test(from)) throw new BadRequestException('from must be a date (YYYY-MM-DD)');
  if (!to || !DATE.test(to)) throw new BadRequestException('to must be a date (YYYY-MM-DD)');
  return { from, to };
}

/** A payroll year and month, or a 400. */
export function payrollMonth(year: string | undefined, month: string | undefined) {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || y < 2000 || y > 2100)
    throw new BadRequestException('year must be a year, e.g. 2026');
  if (!Number.isInteger(m) || m < 1 || m > 12)
    throw new BadRequestException('month must be 1 to 12');
  return { year: y, month: m };
}
