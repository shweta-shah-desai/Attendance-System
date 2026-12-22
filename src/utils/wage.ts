import type {
  EmployeeMonthSummary,
  MonthlyWageReport,
  ServiceMonthTally,
  ServiceWageBreakdown,
  WageBreakdown,
} from '../types/report';
import { inr, inrPrecise } from './formatters';

/**
 * Wage rules used across GharSaathi+.
 *
 *  lostDays   = Absent + (Half-day / 2) + Leave
 *  workedDays = Present + WFH + (Half-day / 2)
 *
 *  Monthly    fixed salary, pro-rated over the days the Saathi was on the
 *             books that month, minus a per-day cut for every lost day.
 *  Bi-weekly  same idea, but the quoted amount covers 15 days.
 *  Rokadi     paid only for days actually worked; nothing to deduct.
 *
 * Every screen shows the `formula` string so the household owner can see
 * exactly how the number was reached.
 *
 * Since v8 a Saathi has a *list* of services rather than one wage, so each rule
 * is applied per service and the results added - a Saathi who cooks on a
 * monthly wage and also cleans by the day earns both.
 *
 * And since v11 the day counts are per service too: attendance is marked
 * against the job, so the cooking can be 22 days and the laundry 10, and each
 * row is priced over its own. The Saathi-level tally is still here, in distinct
 * days, but it prices nothing - it is what the count report shows.
 */
export function computeWage(summary: EmployeeMonthSummary, basisDays: number): WageBreakdown {
  const serviceRows = summary.services.map((service) =>
    computeServiceWage(service, basisDays),
  );

  const perDayRate = serviceRows.reduce((sum, r) => sum + r.perDayRate, 0);
  const grossWage = round(serviceRows.reduce((sum, r) => sum + r.grossWage, 0));
  const absentDeduction = round(serviceRows.reduce((sum, r) => sum + r.absentDeduction, 0));
  // Summed from the per-service nets rather than from gross - deduction, so a
  // service whose deduction exceeds its gross is floored at zero on its own
  // and cannot eat into what another service earned.
  const netWage = round(serviceRows.reduce((sum, r) => sum + r.netWage, 0));

  const formula =
    serviceRows.length === 1
      ? serviceRows[0].formula
      : serviceRows.map((r) => `${r.serviceName}: ${inr(r.netWage)}`).join('  +  ');

  return {
    ...summary,
    basisDays,
    serviceRows,
    perDayRate,
    grossWage,
    absentDeduction,
    netWage,
    formula,
  };
}

/**
 * One service's share of the month, priced over the days marked against *it*.
 *
 * Everything it needs is on the row since v11 - its own tally, its own Kaam
 * period clipped to the month - so nothing here reads the Saathi's totals. A
 * service that was added half-way through the month is pro-rated over the days
 * it existed, and a day the Saathi spent on another job is not one of them.
 */
function computeServiceWage(
  service: ServiceMonthTally,
  basisDays: number,
): ServiceWageBreakdown {
  const { wageType, wageAmt, tally } = service;

  const lostDays = tally.Absent + tally['Half-day'] / 2 + tally.Leave;
  const workedDays = service.payableDays;

  let perDayRate = 0;
  let grossWage = 0;
  let absentDeduction = 0;
  let formula = '';

  switch (wageType) {
    case 'Rokadi': {
      perDayRate = wageAmt;
      grossWage = round(perDayRate * workedDays);
      absentDeduction = 0;
      formula = `${inr(perDayRate)} per day x ${fmtDays(workedDays)} worked`;
      break;
    }
    case 'Bi-weekly': {
      perDayRate = wageAmt / 15;
      grossWage = round(perDayRate * service.totalDays);
      absentDeduction = round(perDayRate * lostDays);
      formula = `${inr(wageAmt)} per 15 days = ${inrPrecise(perDayRate)}/day x ${fmtDays(
        service.totalDays,
      )}, minus ${fmtDays(lostDays)} not worked`;
      break;
    }
    case 'Monthly':
    default: {
      perDayRate = wageAmt / basisDays;
      grossWage = round(perDayRate * service.totalDays);
      absentDeduction = round(perDayRate * lostDays);
      formula =
        service.totalDays === basisDays
          ? `${inr(wageAmt)} salary, minus ${inrPrecise(perDayRate)}/day x ${fmtDays(lostDays)} not worked`
          : `${inrPrecise(perDayRate)}/day x ${fmtDays(service.totalDays)} on the books, minus ${fmtDays(
              lostDays,
            )} not worked`;
      break;
    }
  }

  return {
    ...service,
    perDayRate,
    grossWage,
    absentDeduction,
    netWage: Math.max(0, round(grossWage - absentDeduction)),
    formula,
  };
}

export function buildMonthlyReport(
  month: string,
  summaries: EmployeeMonthSummary[],
  basisDays: number,
): MonthlyWageReport {
  const rows = summaries.map((s) => computeWage(s, basisDays));
  return {
    month,
    rows,
    totalNet: rows.reduce((sum, r) => sum + r.netWage, 0),
  };
}

const round = (n: number): number => Math.round(n * 100) / 100;

/** "3 days" / "2.5 days" - never shows a trailing .00 */
export const fmtDays = (n: number): string => {
  const text = Number.isInteger(n) ? String(n) : n.toFixed(1);
  return `${text} ${n === 1 ? 'day' : 'days'}`;
};
