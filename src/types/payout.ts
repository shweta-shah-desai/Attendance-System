import type { WageType } from './attendance';

/**
 * One month's payout for one Saathi and one *service* - the
 * `attendance_payout` table (v7, split by service in v9).
 *
 * A month is the sum of these lines, one per thing the Saathi is paid to do.
 * See src/db/schema.ts for the reasoning behind the column choices; the short
 * version is that `wage_amt` and `wage_type` are snapshots of what this service
 * was priced at the time, and `calc_payout` and `actual_payout` are kept apart
 * so what was owed survives alongside what was paid.
 */
export interface AttendancePayout {
  /** Client-minted UUID, not a sequence - see src/db/schema.ts. */
  id: string;
  /** Stamped from the Saathi's owner; what Row Level Security filters on. */
  owner_id: string;
  emp_id: string;
  /**
   * Which service this line prices - the `employee_services.service_name` it
   * was taken from. "All" on a line written before v9, and on a Saathi whose
   * work is one undivided job: it means everything they do, at one rate.
   */
  service_name: string;
  /** 1-12, not a 0-based month index. */
  month: number;
  year: number;
  /** Worked days: Present + WFH count 1, Half-day counts 0.5. */
  present_days: number;
  /** What this service was agreed at, snapshotted when the line was written. */
  wage_amt: number;
  /**
   * How that amount is paid, snapshotted with it. The two travel together
   * because neither reproduces `calc_payout` alone: 9,000 is 300 a day on a
   * Monthly wage and 9,000 a day on a Rokadi one. With both on the row, a
   * re-run re-prices the month from the line itself - no lookup, and so no way
   * for a later raise to rewrite an old month.
   */
  wage_type: WageType;
  /** What the wage rules arrived at - see src/utils/wage.ts. */
  calc_payout: number;
  /**
   * Money handed over before payday, deducted from what this line owes (v12).
   *
   * A copy of the matching `advance_payment` row, taken when Auto Calculation
   * last ran - a snapshot, like `wage_amt`, so editing the advance afterwards
   * cannot silently restate a month that has already been settled. 0 means no
   * advance, which is the same fact as an advance of nothing, so it is not
   * nullable the way `actual_payout` is.
   */
  adv_amt: number;
  /**
   * Money added on top of the calculation - a festival bonus, a rounding up
   * (v12). Entered on Manual Payment, which owns it alongside `actual_payout`.
   */
  extra_amt: number;
  /** What was really handed over; null until it has been paid. */
  actual_payout: number | null;
  /** 1 while the row still has to be pushed to the cloud. */
  pending_sync: number;
  /** Soft delete: set means the row is gone everywhere but the table. */
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * `owner_id` is absent on purpose, exactly as on `NewAttendance`: a writer
 * should derive it from the Saathi's own owner rather than being trusted to
 * stamp the right household on the row.
 */
export type NewAttendancePayout = Omit<
  AttendancePayout,
  'id' | 'owner_id' | 'created_at' | 'updated_at' | 'pending_sync' | 'deleted_at'
> & { actual_payout?: number | null };

/** A payout row joined with the Saathi's name - what a payout list renders. */
export interface AttendancePayoutWithEmployee extends AttendancePayout {
  emp_name: string;
}

/**
 * One month's advance for one Saathi and one service - the `advance_payment`
 * table (v12).
 *
 * Money given before payday: come payday the month owes that much less, which
 * is what `attendance_payout.adv_amt` carries into the sheet. See
 * src/db/schema.ts for why this is per service rather than per Saathi, and why
 * `wage_amt` is a snapshot nothing is calculated from.
 */
export interface AdvancePayment {
  /** Client-minted UUID, not a sequence - see src/db/schema.ts. */
  id: string;
  /** Stamped from the Saathi's owner; what Row Level Security filters on. */
  owner_id: string;
  emp_id: string;
  /** Which service the advance is against - an `employee_services.service_name`. */
  service_name: string;
  /** 1-12, not a 0-based month index. */
  month: number;
  year: number;
  /** Rupees handed over before payday. */
  adv_amt: number;
  /** What the service was priced at when the advance was given - context only. */
  wage_amt: number;
  /** 1 while the row still has to be pushed to the cloud. */
  pending_sync: number;
  /** Soft delete: set means the row is gone everywhere but the table. */
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** An advance joined with the Saathi's name - what the advance list renders. */
export interface AdvancePaymentWithEmployee extends AdvancePayment {
  emp_name: string;
}
