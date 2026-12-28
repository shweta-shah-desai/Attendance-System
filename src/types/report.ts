import { AttendanceStatus, WageType } from './attendance';

/** Per-status day counts for one Saathi over a period. */
export interface StatusTally {
  Present: number;
  Absent: number;
  'Half-day': number;
  WFH: number;
  Leave: number;
  Holiday: number;
  Weekend: number;
}

/** One of a Saathi's services, as a report carries it (v8). */
export interface ServiceWage {
  serviceName: string;
  wageType: WageType;
  wageAmt: number;
}

/**
 * One service's month: its wage, and the days marked against *it* (v11).
 *
 * Attendance is recorded per service now, so a month is not one set of day
 * counts shared by every job - the cooking can be marked 22 days and the
 * laundry 10. Each service is priced over its own tally, and
 * `src/utils/wage.ts` does exactly that.
 */
export interface ServiceMonthTally extends ServiceWage {
  tally: StatusTally;
  /** Days that count as worked for this service: Present + WFH = 1, Half = 0.5. */
  payableDays: number;
  /**
   * Days of the month this service was on the books for - its own Kaam period
   * clipped to the month, which is the denominator its monthly wage is
   * pro-rated over.
   */
  totalDays: number;
  /** Days of its own period that carry no mark at all. */
  unmarkedDays: number;
}

export interface EmployeeMonthSummary {
  empId: string;
  empName: string;
  /**
   * Every service the Saathi is paid for, each with its own day counts. Since
   * v8 a wage is not one pair of values but a list, and since v11 the days are
   * not shared either - so a month is the sum over these rows.
   */
  services: ServiceMonthTally[];
  /**
   * The Saathi's own counts, in *distinct days*: a day is counted once under a
   * status however many jobs carried that mark. This is the figure the Saathi
   * wise Count report shows, because "22 days present" has to mean 22 days -
   * summing the services would say 44 for someone with two jobs.
   */
  tally: StatusTally;
  /** Distinct days that count as worked: Present + WFH = 1, Half-day = 0.5. */
  payableDays: number;
  /** Days of their tenure in the month with no mark at all. */
  unmarkedDays: number;
  totalDays: number;
}

/** What one service came to for the month - a row of the breakdown. */
export interface ServiceWageBreakdown extends ServiceMonthTally {
  perDayRate: number;
  grossWage: number;
  absentDeduction: number;
  netWage: number;
  /** Human-readable explanation shown under this service's amount. */
  formula: string;
}

export interface WageBreakdown extends EmployeeMonthSummary {
  /** Denominator used to turn a monthly salary into a per-day rate. */
  basisDays: number;
  /**
   * One row per service, each priced over the same days. The totals below are
   * the sums of these - kept alongside rather than replaced by them, so a
   * screen that only wants the number does not have to add anything up.
   */
  serviceRows: ServiceWageBreakdown[];
  perDayRate: number;
  grossWage: number;
  absentDeduction: number;
  netWage: number;
  /** Human-readable explanation shown under the amount. */
  formula: string;
}

export interface MonthlyWageReport {
  month: string; // YYYY-MM
  rows: WageBreakdown[];
  totalNet: number;
}

export interface TrendPoint {
  label: string;
  value: number;
}

export type ReportRange = 'month' | 'last30' | 'year';

export const STATUS_KEYS: AttendanceStatus[] = [
  'Present',
  'Absent',
  'Half-day',
  'WFH',
  'Leave',
  'Holiday',
  'Weekend',
];

export const emptyTally = (): StatusTally => ({
  Present: 0,
  Absent: 0,
  'Half-day': 0,
  WFH: 0,
  Leave: 0,
  Holiday: 0,
  Weekend: 0,
});

/**
 * One service's line of the Payment report - a row of a Saathi's sub-table.
 *
 * Read straight off `attendance_payout`, not recomputed: the report's job is to
 * say what the month was settled at, and re-deriving the arithmetic from the
 * attendance would answer a different question - what it would come to if it
 * were worked out again today.
 */
export interface PaymentReportService {
  serviceName: string;
  /** What the wage rules arrived at for this service. */
  calcAmt: number;
  /** Advance deducted from it, as the line carries it. */
  advAmt: number;
  /** Extra added on top of it. */
  extraAmt: number;
  /** calcAmt + extraAmt - advAmt. Can be negative; see src/db/queries/payouts.ts. */
  payableAmt: number;
  /** What was really handed over against this service, or null until it has been. */
  paidAmt: number | null;
}

/**
 * One Saathi's month in the Payment report - the collapsed row, with the
 * service lines it expands into.
 *
 * Every total here is the sum of `services`, so the sub-table always adds up to
 * the row above it. That is not a convenience: a report whose headline figure
 * and breakdown can disagree is a report a household cannot use to settle an
 * argument about money.
 */
export interface PaymentReportRow {
  empId: string;
  empName: string;
  services: PaymentReportService[];
  calcAmt: number;
  advAmt: number;
  extraAmt: number;
  payableAmt: number;
  /**
   * What has been paid across the month's services, or null when none of them
   * carries an amount. Null is a real value here and not the same fact as zero -
   * "nothing handed over yet" against "nothing was owed".
   */
  paidAmt: number | null;
}

export interface PaymentReport {
  month: string; // YYYY-MM
  rows: PaymentReportRow[];
  /** The household's month - the sum over the rows. */
  calcTotal: number;
  advTotal: number;
  extraTotal: number;
  payableTotal: number;
  paidTotal: number | null;
}
