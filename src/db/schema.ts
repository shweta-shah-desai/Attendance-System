/**
 * GharSaathi+ SQLite schema.
 *
 * Offline-first: this file is the authoritative definition of every table.
 * Any change here needs a matching migration in ./migrations.
 *
 * v2 made the database syncable to Supabase. Three things changed and the
 * reasons are worth keeping next to the DDL:
 *
 * - **TEXT (UUID) primary keys, minted on the client at insert time.** Two
 *   devices offline would both hand their next Saathi the integer id 7; on
 *   sync those are two different people with one primary key. A UUID created
 *   at insert time means a row written on a plane already carries its final,
 *   globally unique identity, so no local<->remote id map is ever needed.
 * - **`pending_sync`** is the outbound queue. Every local write sets it to 1
 *   and a successful push clears it, so no separate queue table exists.
 * - **`deleted_at`** soft deletes. A hard DELETE is invisible to a pull-based
 *   sync, so another device would happily resurrect the row.
 */

export const DB_NAME = 'gharsaathi.db';

/** Bump this whenever a new migration is appended. */
export const SCHEMA_VERSION = 12;

export const CREATE_USERS = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  email_id      TEXT,
  phone         TEXT,
  resi_address  TEXT,
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  join_date     TEXT,
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);`;

/**
 * `join_date` (v4) is when this mobile number first ever created an account -
 * write-once, and never shown on screen.
 *
 * It is NOT `created_at`: created_at is when the row appeared in *this*
 * device's database, which a reinstall or a new phone resets. The value comes
 * from Supabase `auth.users.created_at`, the one timestamp that belongs to the
 * phone number rather than to the device, so it survives a logout, a crash, a
 * reinstall and a device change. The name on the account may change; this does
 * not. Every write path uses COALESCE so an existing value can never be
 * overwritten.
 */

/**
 * `owner_id` carries no REFERENCES clause on purpose. On the server it is a
 * foreign key to `profiles`, but locally it is a stamped identity that Phase 6
 * rewrites to the real `auth.uid()` at first cloud login - and a local FK with
 * a cascade would turn that restamp, or a users-row cleanup, into silent data
 * loss. It is NOT NULL because Row Level Security needs every row to have an
 * owner before it can be pushed.
 */
export const CREATE_EMPLOYEES = `
CREATE TABLE IF NOT EXISTS employees (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  name          TEXT    NOT NULL,
  phone         TEXT,
  resi_address  TEXT,
  status        TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  remarks       TEXT,
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);`;

/**
 * What a Saathi is paid to do, what they are paid for it (v8), and when they
 * do it (v10).
 *
 * `wage_type` and `wage_amt` used to sit on `employees`, one pair per person.
 * They moved here because a household helper commonly does more than one job -
 * cooking on a monthly wage, extra cleaning paid by the day - and one pair
 * could record only one of them. A Saathi's pay is now the sum over their
 * services, each priced over the same days worked.
 *
 * `service_name` is free text rather than an enum: what a household calls the
 * work is their own business, and a fixed list would be wrong somewhere. It is
 * UNIQUE per Saathi so the same job cannot be entered twice and quietly double
 * the wage - the mistake this table makes easiest.
 *
 * "All" is the name the v8 migration gives the row it creates for an existing
 * Saathi: one service covering everything they do, at the wage they already
 * had, so no payout or report changes value on upgrade.
 *
 * REAL for `wage_amt`, where employees used INTEGER. A per-service rate is far
 * more likely to be a figure like 166.67 than a whole-rupee monthly salary,
 * and the old integer CHECK (> 0) is relaxed to (>= 0) so a service recorded
 * at no charge is expressible rather than impossible.
 *
 * `start_date` and `end_date` - Kaam From and Kaam Till - moved here from
 * `employees` in v10, for the same reason the wage did: a Saathi can start the
 * cooking in January and add the laundry in June, and one pair of dates on the
 * person could only ever describe one of those. NULL (or '') means open at
 * that end: no start recorded, or still going.
 *
 * So "when did this Saathi work?" is now the *union* of their service windows
 * - they were there that day if any one job covered it - which is what
 * `SERVICE_AGGREGATE_JOIN` computes and what Auto Hajari and the markable list
 * read. v10 gives every existing service the dates from its Saathi, so no
 * window changes on upgrade.
 */
export const CREATE_EMPLOYEE_SERVICES = `
CREATE TABLE IF NOT EXISTS employee_services (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  emp_id        TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  service_name  TEXT    NOT NULL,
  wage_amt      REAL    NOT NULL CHECK (wage_amt >= 0),
  wage_type     TEXT    NOT NULL CHECK (wage_type IN ('Monthly','Rokadi','Bi-weekly')),
  start_date    TEXT,
  end_date      TEXT,
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, service_name)
);`;

/**
 * One attendance mark per Saathi per day per *service* (v11).
 *
 * `service_name` is the last of the three columns that moved out of a
 * one-row-per-person shape: the wage in v8, the Kaam period in v10, and the
 * day itself here. A Saathi who cooks on a monthly wage and cleans by the day
 * can be there for one job and not the other, and a single row per (Saathi,
 * date) could only ever credit every service with every day.
 *
 * So a day is one row per job, the UNIQUE spans the name, and every count that
 * decides money reads the service it belongs to: `src/db/queries/payouts.ts`
 * counts a payout line's days by its own `service_name`, and the wage sheet
 * prices each service over its own.
 *
 * The name is free text matching `employee_services.service_name` rather than
 * a foreign key to its id, for the same reason the payout line carries one: a
 * mark is a record of what happened, and renaming or removing the service
 * afterwards must not orphan it or rewrite what it says. "All" is the name
 * every mark written before v11 carries, and the default for a Saathi whose
 * work has not been split up.
 */
export const CREATE_ATTENDANCE = `
CREATE TABLE IF NOT EXISTS attendance (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  emp_id        TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  service_name  TEXT    NOT NULL DEFAULT 'All',
  date          TEXT    NOT NULL,
  time_in       TEXT,
  time_out      TEXT,
  status        TEXT    NOT NULL CHECK (
                  status IN ('Present','Absent','Half-day','WFH','Leave','Holiday','Weekend')
                ),
  remarks       TEXT,
  entry_type    TEXT    NOT NULL DEFAULT 'manual' CHECK (entry_type IN ('manual','admin-entered','auto')),
  entered_by    TEXT,
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, date, service_name)
);`;

/**
 * One payout line per Saathi per month per service (v7, split by service in
 * v9).
 *
 * `month` and `year` are separate integer columns rather than one 'YYYY-MM'
 * key, which is how the rest of the app carries a month. That is deliberate
 * here: a payout sheet is asked for by year ("all of 2026") far more often
 * than by a single month, and an integer year answers that with an index
 * instead of a LIKE over text.
 *
 * `service_name` is the v9 column, and it is what the UNIQUE now spans: a
 * month is one line per thing the Saathi is paid to do, priced on its own
 * wage, and the month's pay is the sum of those lines. v8 had already moved
 * the wage into `employee_services`, but a single payout row still had to
 * flatten a mixed set of services into one agreed total - which no payslip can
 * be read back out of. A row per service is what makes the sheet explain
 * itself: cooking 6,600 and cleaning 2,200, not 8,800 from nowhere. Lines
 * written before v9, and Saathi whose whole work is one undivided job, carry
 * the name "All" - the same name v8 gave the migrated service.
 *
 * `wage_amt` and `wage_type` are *snapshots*, not lookups: the pair this
 * service was priced at when the payout was worked out, copied off the
 * `employee_services` row. Reading them back off that table would silently
 * rewrite last March's payslip the next time somebody's wage went up. They are
 * a pair because neither half is enough on its own - 9,000 is 300 a day on a
 * monthly wage and 9,000 a day on a Rokadi one - and together they are what a
 * re-run recalculates from, without having to look anything up.
 *
 * `calc_payout` is what the wage rules arrived at; `actual_payout` is what was
 * really handed over, and is NULL until it has been. Keeping both is the whole
 * point of the table: a rounded-up payment, a festival bonus or a short month
 * is a fact about what happened, and overwriting the calculation with it would
 * destroy the only record of what was owed.
 *
 * `adv_amt` and `extra_amt` (v12) are the two adjustments between what the
 * wage rules arrived at and what the household actually owes this month:
 * money already handed over before payday, and money added on top of the
 * calculation. Payable is `calc_payout + extra_amt - adv_amt`, which is the
 * one arithmetic the Payment report and both Payment screens share.
 *
 * They are columns on the line rather than a running total on the Saathi for
 * the same reason `calc_payout` is: a month has to be readable years later
 * without re-deriving it. `adv_amt` is copied here from `advance_payment` by
 * Auto Calculation, so the line carries the advance it was actually priced
 * against even if the advance row is edited afterwards - the same snapshot
 * discipline as `wage_amt`. `extra_amt` is entered on Manual Payment, which
 * owns it alongside `actual_payout`.
 *
 * Both are NOT NULL DEFAULT 0 rather than nullable, unlike `actual_payout`:
 * "no advance" and "an advance of nothing" are the same fact, whereas "not
 * paid yet" and "paid nothing" are not.
 *
 * REAL rather than INTEGER for the three amounts and the day count: a
 * half-day makes `present_days` fractional, and the wage rules divide a
 * monthly salary by the days in the month, which rarely lands on a rupee.
 */
export const CREATE_ATTENDANCE_PAYOUT = `
CREATE TABLE IF NOT EXISTS attendance_payout (
  id             TEXT    PRIMARY KEY,
  owner_id       TEXT    NOT NULL,
  emp_id         TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  service_name   TEXT    NOT NULL DEFAULT 'All',
  month          INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  year           INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  present_days   REAL    NOT NULL DEFAULT 0 CHECK (present_days >= 0),
  wage_amt       REAL    NOT NULL CHECK (wage_amt >= 0),
  wage_type      TEXT    NOT NULL DEFAULT 'Monthly'
                         CHECK (wage_type IN ('Monthly','Rokadi','Bi-weekly')),
  calc_payout    REAL    NOT NULL DEFAULT 0 CHECK (calc_payout >= 0),
  adv_amt        REAL    NOT NULL DEFAULT 0 CHECK (adv_amt >= 0),
  extra_amt      REAL    NOT NULL DEFAULT 0 CHECK (extra_amt >= 0),
  actual_payout  REAL    CHECK (actual_payout IS NULL OR actual_payout >= 0),
  pending_sync   INTEGER NOT NULL DEFAULT 1,
  deleted_at     TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, year, month, service_name)
);`;

/**
 * Money handed to a Saathi before payday, per month and per service (v12).
 *
 * A household that gives 2,000 in the middle of October is not paying October's
 * wage early - they are lending against it, and come payday the month owes that
 * much less. Before this table there was nowhere to write that down, so it
 * lived in somebody's head and the payout sheet overstated what was due.
 *
 * `service_name` is here even though an advance is a single sum of cash,
 * because everything downstream of it is per service: `attendance_payout` is
 * one line per job, and a Payable that is not per job cannot be read back out
 * of the sheet. Asking which job the advance is against at entry time is the
 * honest way to get there - the alternative is this file inventing a split the
 * household never chose. It matches `employee_services.service_name` as free
 * text rather than as a foreign key, the same way a payout line and an
 * attendance mark do: the advance is a record of cash that changed hands, and
 * renaming the service afterwards must not orphan it.
 *
 * `wage_amt` is a snapshot of what that service was priced at when the advance
 * was given, for exactly the reason the payout line carries one: it is what
 * makes "2,000 advanced against an 8,000 wage" still legible next year, after
 * a raise. Nothing is calculated from it.
 *
 * `month` and `year` are the two integer columns `attendance_payout` uses,
 * not a 'YYYY-MM' key, so an advance joins its payout line on the columns the
 * line is already indexed by.
 *
 * UNIQUE (emp_id, year, month, service_name): one advance figure per job per
 * month. A household that hands over cash twice raises that figure rather than
 * adding a second row - there is no date column here to tell two rows apart, so
 * a second row would be indistinguishable from a duplicate and would silently
 * double the deduction.
 */
export const CREATE_ADVANCE_PAYMENT = `
CREATE TABLE IF NOT EXISTS advance_payment (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  emp_id        TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  service_name  TEXT    NOT NULL DEFAULT 'All',
  month         INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
  year          INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  adv_amt       REAL    NOT NULL DEFAULT 0 CHECK (adv_amt >= 0),
  wage_amt      REAL    NOT NULL DEFAULT 0 CHECK (wage_amt >= 0),
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, year, month, service_name)
);`;

export const CREATE_HOLIDAYS = `
CREATE TABLE IF NOT EXISTS holidays (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  date    TEXT NOT NULL UNIQUE,
  name    TEXT NOT NULL,
  region  TEXT
);`;

export const CREATE_SETTINGS = `
CREATE TABLE IF NOT EXISTS settings (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  key    TEXT NOT NULL UNIQUE,
  value  TEXT
);`;

export const CREATE_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_attendance_date     ON attendance (date);
CREATE INDEX IF NOT EXISTS idx_attendance_emp_date ON attendance (emp_id, date);
CREATE INDEX IF NOT EXISTS idx_attendance_pending  ON attendance (pending_sync);
CREATE INDEX IF NOT EXISTS idx_employees_status    ON employees (status);
CREATE INDEX IF NOT EXISTS idx_employees_owner     ON employees (owner_id);
CREATE INDEX IF NOT EXISTS idx_employees_pending   ON employees (pending_sync);
CREATE INDEX IF NOT EXISTS idx_holidays_date       ON holidays (date);
CREATE INDEX IF NOT EXISTS idx_payout_emp_period   ON attendance_payout (emp_id, year, month);
CREATE INDEX IF NOT EXISTS idx_payout_owner_period ON attendance_payout (owner_id, year, month);
CREATE INDEX IF NOT EXISTS idx_payout_pending      ON attendance_payout (pending_sync);
CREATE INDEX IF NOT EXISTS idx_emp_services_emp    ON employee_services (emp_id);
CREATE INDEX IF NOT EXISTS idx_emp_services_owner  ON employee_services (owner_id);
CREATE INDEX IF NOT EXISTS idx_emp_services_pending ON employee_services (pending_sync);
CREATE INDEX IF NOT EXISTS idx_advance_emp_period  ON advance_payment (emp_id, year, month);
CREATE INDEX IF NOT EXISTS idx_advance_owner_period ON advance_payment (owner_id, year, month);
CREATE INDEX IF NOT EXISTS idx_advance_pending     ON advance_payment (pending_sync);
`;

/**
 * updated_at is maintained by the database, not by callers, so it is correct
 * no matter which query touched the row. The WHEN guard stops the trigger
 * firing on its own write.
 *
 * Since v2 the same trigger also raises `pending_sync`, so no query file has
 * to remember to mark a row dirty. The one statement that sets `updated_at`
 * itself - the attendance upsert - therefore sets `pending_sync` itself too,
 * because this trigger's WHEN guard skips it.
 *
 * v3 added the `pending_sync` half of the guard, and the sync engine cannot
 * work without it: a successful push clears the flag without touching
 * `updated_at`, which the v2 guard read as an ordinary edit and answered by
 * setting the flag straight back to 1. Every pushed row stayed dirty forever,
 * so every sync re-uploaded the entire register.
 */
const touchTrigger = (table: string) => `
CREATE TRIGGER IF NOT EXISTS trg_${table}_touch
AFTER UPDATE ON ${table}
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE ${table}
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

export const CREATE_TRIGGERS = [
  touchTrigger('users'),
  touchTrigger('employees'),
  touchTrigger('attendance'),
  touchTrigger('attendance_payout'),
  touchTrigger('employee_services'),
  touchTrigger('advance_payment'),
];

/** Sensible defaults seeded once, on first launch. */
export const DEFAULT_SETTINGS: Array<[string, string]> = [
  ['work_start_time', '09:00'],
  ['work_end_time', '18:00'],
  ['week_off_days', '0'], // 0 = Sunday
  ['reminder_enabled', '1'],
  ['reminder_time', '20:00'],
  ['wage_basis', 'calendar'], // calendar | working
];

export const ALL_TABLES = [
  CREATE_USERS,
  CREATE_EMPLOYEES,
  // After employees, which it REFERENCES.
  CREATE_EMPLOYEE_SERVICES,
  CREATE_ATTENDANCE,
  CREATE_ATTENDANCE_PAYOUT,
  CREATE_ADVANCE_PAYMENT,
  CREATE_HOLIDAYS,
  CREATE_SETTINGS,
];
