export const ATTENDANCE_STATUSES = [
  'Present',
  'Absent',
  'Half-day',
  'WFH',
  'Leave',
  'Holiday',
  'Weekend',
] as const;

export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];

/**
 * How a row got into the register.
 *
 * `auto` (v6) is what Auto Hajari's Generate Entry writes: a day nobody
 * actually looked at, assumed Present because the Saathi is on a monthly
 * wage. Keeping it apart from `manual` is the only way to tell an assumption
 * from an observation after the fact - which matters when a wage is disputed.
 */
export type EntryType = 'manual' | 'admin-entered' | 'auto';

export interface Attendance {
  /** Client-minted UUID, not a sequence - see src/db/schema.ts. */
  id: string;
  /** Stamped from the Saathi's owner; what Row Level Security filters on. */
  owner_id: string;
  emp_id: string;
  /**
   * Which job this day was marked for (v11) - the
   * `employee_services.service_name` it belongs to. A Saathi who cooks and
   * cleans can be there for one and not the other, so a day is one row per
   * service. "All" on every mark written before v11, and on a Saathi whose
   * work has not been split up.
   */
  service_name: string;
  date: string; // YYYY-MM-DD
  time_in: string | null; // HH:mm
  time_out: string | null; // HH:mm
  status: AttendanceStatus;
  remarks: string | null;
  entry_type: EntryType;
  entered_by: string | null; // users.id
  /** 1 while the row still has to be pushed to the cloud. */
  pending_sync: number;
  /** Soft delete: set means the row is gone everywhere but the table. */
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Attendance row joined with the Saathi's name — what lists actually render. */
export interface AttendanceWithEmployee extends Attendance {
  emp_name: string;
  /** The agreed wages across the Saathi's services, added up (v8). */
  wage_total: number;
  /** The distinct wage types behind that total, comma separated (v8). */
  wage_types: string;
  /** The Saathi's own active/inactive state, not this day's attendance. */
  emp_status: Employee['status'];
}

/**
 * `owner_id` is absent on purpose: upsertAttendance derives it from the
 * Saathi's own owner, so no caller can stamp a row with the wrong household.
 */
export type NewAttendance = Omit<
  Attendance,
  | 'id'
  | 'owner_id'
  | 'created_at'
  | 'updated_at'
  | 'entry_type'
  | 'pending_sync'
  | 'deleted_at'
> & { entry_type?: EntryType };

export const WAGE_TYPES = ['Monthly', 'Rokadi', 'Bi-weekly'] as const;
export type WageType = (typeof WAGE_TYPES)[number];

export const EMPLOYEE_STATUSES = ['active', 'inactive'] as const;

/** A "Saathi" — the household helper whose attendance is being tracked. */
export interface Employee {
  /** Client-minted UUID, not a sequence - see src/db/schema.ts. */
  id: string;
  /** The household this Saathi belongs to; was `created_by` before v2. */
  owner_id: string;
  name: string;
  phone: string;
  resi_address: string | null;
  status: 'active' | 'inactive';
  remarks: string | null;
  /** 1 while the row still has to be pushed to the cloud. */
  pending_sync: number;
  /** Soft delete: set means the row is gone everywhere but the table. */
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export type NewEmployee = Omit<
  Employee,
  'id' | 'created_at' | 'updated_at' | 'pending_sync' | 'deleted_at'
>;

/**
 * One thing a Saathi is paid to do, and what they are paid for it - the
 * `employee_services` table (v8).
 *
 * The wage used to live on `employees` as a single `wage_type`/`wage_amt`
 * pair. It moved here because a household helper commonly does more than one
 * job - cooking at a monthly rate, and extra cleaning paid by the day - and a
 * single pair could only ever record one of them.
 *
 * A Saathi always has at least one service: the v8 migration gives everyone
 * who had a wage a row named "All", which is the name that means "everything
 * they do, as one rate" and keeps every existing payout identical.
 */
export interface EmployeeService {
  /** Client-minted UUID, not a sequence - see src/db/schema.ts. */
  id: string;
  /** Stamped from the Saathi's owner; what Row Level Security filters on. */
  owner_id: string;
  emp_id: string;
  /** What they do - free text, unique per Saathi. "All" means everything. */
  service_name: string;
  wage_amt: number;
  wage_type: WageType;
  /**
   * Kaam From and Kaam Till for *this job* (v10). They used to be one pair on
   * the Saathi, which could not describe someone who started the cooking in
   * January and took on the laundry in June. NULL or '' means open at that
   * end: no start recorded, or still going.
   */
  start_date: string | null; // YYYY-MM-DD
  end_date: string | null; // YYYY-MM-DD
  /** 1 while the row still has to be pushed to the cloud. */
  pending_sync: number;
  /** Soft delete: set means the row is gone everywhere but the table. */
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export type NewEmployeeService = Omit<
  EmployeeService,
  'id' | 'owner_id' | 'emp_id' | 'created_at' | 'updated_at' | 'pending_sync' | 'deleted_at'
>;

/**
 * What one service contributes per day worked.
 *
 * Every wage rule in `calcPayoutFor` is a flat rate times the days worked -
 * `wage_amt` for Rokadi, a thirtieth of it otherwise - so a service reduces to
 * one number, and a Saathi's whole pay rate is the sum of those numbers. That
 * is what lets a payout snapshot survive as a single stored rate even when the
 * services behind it mix wage types. See src/db/queries/payouts.ts.
 */
export const serviceRatePerDay = (wageType: WageType, wageAmt: number): number =>
  wageType === 'Rokadi' ? wageAmt : wageAmt / 30;

/**
 * A Saathi as every list, dropdown and report reads them: the row plus the
 * aggregates of their services.
 *
 * These are computed in SQL rather than stored, so they cannot drift from the
 * service rows. `Employee` on its own is the bare table row, and is what a
 * write takes.
 */
export interface EmployeeWithWage extends Employee {
  /** How many live services this Saathi has. Never 0 in practice. */
  service_count: number;
  /** The agreed wages added up - what "their wage" means on a list now. */
  wage_total: number;
  /** Sum of every service's per-day rate; what prices a month. */
  rate_per_day: number;
  /**
   * The distinct wage types, comma separated and sorted - so `'Monthly'` alone
   * is the test for "every service is Monthly", which is what Auto Hajari
   * needs before it may assume a day nobody looked at.
   */
  wage_types: string;
  /**
   * The union of the service windows - when this Saathi worked at all (v10).
   * Null at either end means open there: either no service records a start, or
   * at least one job is still going. Computed in SQL beside the wage
   * aggregates, so it cannot drift from the service rows.
   *
   * The *union*, not the intersection: they were in the house that day if any
   * one of their jobs covered it, which is what marking attendance asks.
   */
  tenure_from: string | null;
  tenure_to: string | null;
}

/** True when every one of the Saathi's services is on a monthly wage. */
export const allServicesMonthly = (emp: Pick<EmployeeWithWage, 'wage_types'>): boolean =>
  emp.wage_types === 'Monthly';

/**
 * True when any service is paid per day worked.
 *
 * This is the Auto Hajari gate: the screen assumes days nobody observed, which
 * is defensible on a wage that does not depend on the count. A Monthly wage
 * does not, and a Bi-weekly wage does not either - it is a fixed amount for a
 * fixed period, which is why v10 lets it through with an explicit From-To
 * window. Rokadi does: an assumed day there is money, so it stays refused.
 */
export const hasRokadiService = (emp: Pick<EmployeeWithWage, 'wage_types'>): boolean =>
  emp.wage_types.split(',').includes('Rokadi');

/**
 * True when any service is Bi-weekly, which is what makes Auto Hajari ask for
 * a From-To window instead of taking the whole month: a bi-weekly period is
 * half a month, so "the whole month" is never the right answer, and the 15-day
 * ceiling has to be applied to something the user chose.
 */
export const hasBiWeeklyService = (emp: Pick<EmployeeWithWage, 'wage_types'>): boolean =>
  emp.wage_types.split(',').includes('Bi-weekly');

/**
 * The most present days a Bi-weekly period can hold.
 *
 * A flat 15, matching the flat thirtieth the payout divides a monthly wage by:
 * the spec fixes the arithmetic rather than the calendar, so a 28-day February
 * and a 31-day March price the same way. See src/db/queries/payouts.ts for the
 * same decision on the other side of it.
 */
export const MAX_BIWEEKLY_PRESENT_DAYS = 15;

export interface Holiday {
  id: number;
  date: string;
  name: string;
  region: string | null;
}
