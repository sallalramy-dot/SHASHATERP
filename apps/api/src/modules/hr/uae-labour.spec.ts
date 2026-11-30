import Decimal from 'decimal.js';
import { calculatePay } from './payroll-calc';
import {
  annualLeaveAccrued,
  completedMonths,
  gratuity,
  leaveDays,
  SICK_TIERS,
  tierDeductionDays,
} from './uae-labour';
import { buildSif } from './wps-sif';
import { addSlaHours, addMonths, coverageOn } from '../service/sla';
import { nextDueDate, reliability } from '../maintenance/schedule';

describe('UAE labour rules', () => {
  it('counts completed months of service', () => {
    expect(completedMonths('2025-01-01', '2025-01-31')).toBe(1);
    expect(completedMonths('2025-01-15', '2025-02-13')).toBe(0);
    expect(completedMonths('2025-01-15', '2025-02-14')).toBe(1);
    expect(completedMonths('2024-03-01', '2026-02-28')).toBe(24);
    expect(completedMonths('2025-05-01', '2025-04-30')).toBe(0);
  });

  it('accrues annual leave per Art. 29', () => {
    expect(annualLeaveAccrued('2025-01-01', '2025-05-31').toNumber()).toBe(0); // 5 months
    expect(annualLeaveAccrued('2025-01-01', '2025-06-30').toNumber()).toBe(12); // 6 months × 2
    expect(annualLeaveAccrued('2025-01-01', '2025-11-30').toNumber()).toBe(22);
    expect(annualLeaveAccrued('2025-01-01', '2025-12-31').toNumber()).toBe(30); // first year
    expect(annualLeaveAccrued('2025-01-01', '2026-06-30').toNumber()).toBe(45); // 18 × 2.5
    // 31 days of unpaid leave push the service back by a month.
    expect(annualLeaveAccrued('2025-01-01', '2025-12-31', 31).toNumber()).toBe(22);
  });

  it('computes end-of-service gratuity per Art. 51', () => {
    // Under a year: nothing.
    expect(gratuity(10000, '2025-01-01', '2025-12-30').amount.toNumber()).toBe(0);
    // 3 years exactly (1095 days, 2024 is a leap year): 63 days × 10,000 / 30.
    expect(gratuity(10000, '2023-01-01', '2025-12-30').amount.toFixed(2)).toBe('21000.00');
    // 7 years (2555 days): 5 × 21 + 2 × 30 = 165 days.
    const g = gratuity(9000, '2019-01-01', '2025-12-29');
    expect(g.years.toNumber()).toBe(7);
    expect(g.amount.toFixed(2)).toBe('49500.00');
    // Capped at 24 months of basic.
    expect(gratuity(10000, '1990-01-01', '2025-12-31').amount.toFixed(2)).toBe('240000.00');
  });

  it('counts leave days by calendar or working days', () => {
    const weekend = [0, 6];
    const holidays = new Set(['2025-12-02']);
    // Mon 1 Dec to Sun 7 Dec 2025.
    expect(leaveDays('2025-12-01', '2025-12-07', 'calendar', weekend, holidays)).toBe(7);
    expect(leaveDays('2025-12-01', '2025-12-07', 'working', weekend, holidays)).toBe(4);
    expect(leaveDays('2025-12-01', '2025-12-01', 'working', weekend, holidays, true)).toBe(0.5);
  });

  it('splits sick leave into full, half and unpaid days', () => {
    expect(tierDeductionDays(SICK_TIERS, 0, 10).lost.toNumber()).toBe(0);
    // Days 11–20: 5 full, 5 half → 2.5 days of pay lost.
    expect(tierDeductionDays(SICK_TIERS, 10, 10).lost.toNumber()).toBe(2.5);
    // Days 41–50: 5 half, 5 unpaid → 7.5 lost.
    expect(tierDeductionDays(SICK_TIERS, 40, 10).lost.toNumber()).toBe(7.5);
    // Past 90 days: unpaid.
    expect(tierDeductionDays(SICK_TIERS, 90, 3).lost.toNumber()).toBe(3);
  });
});

describe('payroll calculation', () => {
  const base = {
    periodStart: '2025-11-01',
    periodEnd: '2025-11-30',
    joinDate: '2020-01-01',
    basic: '6000',
    housing: '2500',
    transport: '1000',
    other: '500',
    divisor: 30,
    hoursPerDay: 8,
    otRates: { normal: '1.25', night: '1.5', rest_day: '1.5' },
    unpaidDays: 0,
    tierLostDays: 0,
    leaveDays: 0,
    overtime: [],
    earnings: [],
    deductions: [],
    reimbursements: 0,
  };

  it('pays a full month', () => {
    const r = calculatePay(base);
    expect(r.gross.toFixed(2)).toBe('10000.00');
    expect(r.net.toFixed(2)).toBe('10000.00');
    expect(r.fixedComponent.toFixed(2)).toBe('10000.00');
    expect(r.variableComponent.toFixed(2)).toBe('0.00');
  });

  it('pro-rates a joiner and deducts unpaid days at the daily gross', () => {
    const r = calculatePay({ ...base, joinDate: '2025-11-16', unpaidDays: 1 });
    // 15 days employed: 15/30 of each component.
    expect(r.basic.toFixed(2)).toBe('3000.00');
    expect(r.gross.toFixed(2)).toBe('5000.00');
    // 1 unpaid day: 10,000 / 30.
    expect(r.leaveDeduction.toFixed(2)).toBe('333.33');
    expect(r.net.toFixed(2)).toBe('4666.67');
  });

  it('adds overtime, earnings, reimbursements and recoveries', () => {
    const r = calculatePay({
      ...base,
      overtime: [
        { hours: 10, kind: 'normal' },
        { hours: 4, kind: 'rest_day' },
      ],
      earnings: [{ code: 'bonus', amount: '1000' }],
      deductions: [
        { code: 'advance_recovery', amount: '500' },
        { code: 'fine', amount: '100' },
      ],
      reimbursements: '250.50',
    });
    // Hourly basic 6000 / 30 / 8 = 25. 10 × 25 × 1.25 + 4 × 25 × 1.5 = 312.5 + 150.
    expect(r.overtimeAmount.toFixed(2)).toBe('462.50');
    expect(r.gross.toFixed(2)).toBe('11713.00');
    expect(r.advanceRecovery.toFixed(2)).toBe('500.00');
    expect(r.otherDeductions.toFixed(2)).toBe('100.00');
    expect(r.net.toFixed(2)).toBe('11113.00');
    expect(r.fixedComponent.toFixed(2)).toBe('9400.00');
    expect(r.variableComponent.toFixed(2)).toBe('1713.00');
  });

  it('pays a leaver up to the last day with the final settlement', () => {
    const r = calculatePay({
      ...base,
      lastWorkingDay: '2025-11-10',
      finalSettlement: { gratuity: '21000', leaveEncashment: '2000' },
    });
    expect(r.basic.toFixed(2)).toBe('2000.00');
    expect(r.gross.toFixed(2)).toBe(
      new Decimal(10000).times(10).div(30).toDecimalPlaces(2).plus(23000).toFixed(2),
    );
  });
});

describe('WPS SIF', () => {
  it('builds EDR and SCR records', () => {
    const sif = buildSif({
      employerId: '1234567890123',
      employerRouting: '123456789',
      reference: 'SHASHAT payroll',
      year: 2025,
      month: 11,
      createdAt: new Date('2025-11-28T06:30:15Z'),
      employees: [
        {
          employeeNo: 'E001',
          molPersonId: '10000000000001',
          routingCode: '987654321',
          iban: 'AE07 0331 2345 6789 0123 456',
          payStart: '2025-11-01',
          payEnd: '2025-11-30',
          daysInPeriod: 30,
          fixed: '9400',
          variable: '1713',
          leaveDays: 0,
        },
      ],
    });
    expect(sif.errors).toEqual([]);
    expect(sif.fileName).toBe('1234567890123251128103015.SIF');
    expect(sif.content).toBe(
      'EDR,10000000000001,987654321,AE070331234567890123456,2025-11-01,2025-11-30,30,9400.00,1713.00,0\r\n' +
        'SCR,1234567890123,123456789,2025-11-28,1030,112025,1,11113.00,AED,SHASHAT payroll\r\n',
    );
  });

  it('lists missing WPS details', () => {
    const sif = buildSif({
      employerId: null,
      employerRouting: null,
      year: 2025,
      month: 11,
      createdAt: new Date(),
      employees: [
        {
          employeeNo: 'E002',
          molPersonId: null,
          routingCode: null,
          iban: 'GB00',
          payStart: '2025-11-01',
          payEnd: '2025-11-30',
          daysInPeriod: 30,
          fixed: 1,
          variable: 0,
          leaveDays: 0,
        },
      ],
    });
    expect(sif.errors).toHaveLength(5);
  });
});

describe('service and maintenance helpers', () => {
  it('adds SLA hours around weekends', () => {
    const fri = new Date('2025-11-28T10:00:00+04:00'); // Friday 10:00 GST
    expect(addSlaHours(fri, 4, false, [0, 6]).toISOString()).toBe('2025-11-28T10:00:00.000Z');
    // 24 working hours from Friday 10:00 skip Saturday and Sunday → Monday 10:00.
    expect(addSlaHours(fri, 24, true, [0, 6]).toISOString()).toBe('2025-12-01T06:00:00.000Z');
  });

  it('works out warranty cover', () => {
    const asset = { warranty_end: '2027-01-31', extended_warranty_end: '2028-01-31' };
    expect(coverageOn(asset, '2026-05-01')).toBe('warranty');
    expect(coverageOn(asset, '2027-06-01')).toBe('extended_warranty');
    expect(coverageOn(asset, '2028-06-01')).toBe('chargeable');
    expect(addMonths('2025-01-31', 24)).toBe('2027-01-31');
    expect(addMonths('2025-12-31', 2)).toBe('2026-02-28');
  });

  it('rolls maintenance plans forward', () => {
    const fixed = { interval_days: 30, schedule_basis: 'fixed' as const, next_due: '2025-11-01' };
    expect(nextDueDate(fixed, '2025-11-05')).toBe('2025-12-01');
    expect(nextDueDate(fixed, '2026-01-10')).toBe('2026-01-30');
    expect(nextDueDate({ ...fixed, schedule_basis: 'floating' }, '2025-11-05')).toBe('2025-12-05');
  });

  it('computes MTBF, MTTR and PM compliance', () => {
    const r = reliability(
      720,
      [{ downtime_hours: 4 }, { downtime_hours: 8 }],
      [
        { due_date: '2025-11-10', completed_on: '2025-11-09' },
        { due_date: '2025-11-20', completed_on: '2025-11-25' },
      ],
    );
    expect(r.mtbf_hours).toBe(354);
    expect(r.mttr_hours).toBe(6);
    expect(r.pm_compliance_pct).toBe(50);
  });
});
