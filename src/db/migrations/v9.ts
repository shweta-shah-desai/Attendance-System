/**
 * v9 - a payout line per service, not per Saathi.
 *
 * v8 moved the wage into `employee_services`, but `attendance_payout` still
 * held one row per (Saathi, month): a mixed set of services had to be flattened
 * into a single agreed total. The money came out right, and the payslip
 * explained nothing - 8,800 with no way to see that it is cooking at 6,600 plus
 * cleaning at 2,200. So `service_name` joins the row, the UNIQUE grows to span
 * it, and a month becomes the sum of its service lines.
 *
 * The row also gains `wage_type`, which is what makes a line re-priceable from
 * itself: `wage_amt` does not say whether 9,000 is a monthly salary (300 a day)
 * or a Rokadi rate (9,000 a day), and v8 dropped the `employees` column that
 * used to answer that. With the pair snapshotted on the line, a re-run needs no
 * lookup - so a raise, or a service renamed since, cannot rewrite an old month.
 *
 * Three steps:
 *
 *  1. build the new table and copy every existing line into it under the
 *     service name "All", working out the wage type each line was priced at;
 *  2. swap it in;
 *  3. put the indexes and the touch trigger back.
 *
 * "All" is the name v8 already uses for a wage that covers everything a Saathi
 * does, so an upgraded line keeps carrying exactly what it always meant: this
 * whole month, at one rate. Nothing is re-priced - `present_days`, `wage_amt`,
 * `calc_payout` and `actual_payout` are copied across untouched, so no payslip
 * changes value on upgrade.
 *
 * A table rebuild rather than ALTER TABLE: the columns could be added in place
 * (SQLite 3.35+, and expo-sqlite 57 ships 3.49), but the UNIQUE is a table
 * constraint and there is no ALTER that widens one. The rebuild is safe here in
 * a way v8's would not have been - `attendance_payout` is a leaf. Nothing
 * REFERENCES it, so the implicit DELETE FROM that DROP TABLE performs has no
 * ON DELETE CASCADE to fire, and the runner's `disableForeignKeys` escape hatch
 * stays unused. Its own foreign key *to* employees is unaffected by being
 * dropped.
 *
 * Every step is guarded, so a retry after a partial run is a no-op rather than
 * a second copy.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * every other migration copies its own: a migration must keep running the SQL
 * it shipped with, even after schema.ts moves on.
 *
 * Never edit this file.
 */
import type { SQLiteDatabase } from 'expo-sqlite';

const CREATE_PAYOUT_NEW_V9 = `
CREATE TABLE IF NOT EXISTS attendance_payout_new (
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
  actual_payout  REAL    CHECK (actual_payout IS NULL OR actual_payout >= 0),
  pending_sync   INTEGER NOT NULL DEFAULT 1,
  deleted_at     TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, year, month, service_name)
);`;

/**
 * How an existing line's wage type is recovered.
 *
 * `calc_payout / present_days` is the exact inverse of how `calc_payout` was
 * worked out, so a line that has worked days says which rule priced it: the
 * per-day rate either equals `wage_amt` (Rokadi) or a thirtieth of it (every
 * other type). That is read off the line itself, which is the right source -
 * it is what the household was actually charged, even if the Saathi's wage has
 * changed since.
 *
 * Monthly and Bi-weekly both price at a thirtieth in this table, so the inverse
 * cannot tell them apart. 'Monthly' is chosen, and nothing is lost by it: the
 * two produce identical money here, so the line still recalculates to exactly
 * what it already holds. The distinction only ever mattered to
 * src/utils/wage.ts, which prices reports off the Saathi's services rather than
 * off this table.
 *
 * A month with no worked day cannot be inverted - `calc_payout` is 0 too - and
 * neither can a line whose wage was 0. Those fall back to the Saathi's own
 * services, and only when every one of them agrees: one service, or several on
 * the same type, is a straight answer. A mixture is not, and guessing between
 * them would be inventing a number, so it lands on the column default and gets
 * re-priced the next time Auto Calculation runs - which is harmless, because a
 * month with no days worked is 0 either way.
 */
const WAGE_TYPE_SQL = `
  CASE
    WHEN present_days > 0 AND wage_amt > 0
         AND ABS(calc_payout / present_days - wage_amt) < 0.005          THEN 'Rokadi'
    WHEN present_days > 0 AND wage_amt > 0
         AND ABS(calc_payout / present_days - wage_amt / 30.0) < 0.005   THEN 'Monthly'
    ELSE COALESCE((
      SELECT MIN(s.wage_type)
        FROM employee_services s
       WHERE s.emp_id = attendance_payout.emp_id
       GROUP BY s.emp_id
      HAVING COUNT(DISTINCT s.wage_type) = 1
    ), 'Monthly')
  END`;

/**
 * The copy.
 *
 * `id` is carried over, not re-minted: the cloud row has the same primary key,
 * so a re-pushed line updates what is already there instead of arriving as a
 * duplicate of itself. `pending_sync` is carried over too - a line that was
 * still queued stays queued, and one already pushed is not re-uploaded just
 * because the table was rebuilt. The cloud learns the two new columns from
 * 0006, which defaults them to the same 'All' and works the same type out.
 */
const COPY_PAYOUT_V9 = `
INSERT INTO attendance_payout_new
  (id, owner_id, emp_id, service_name, month, year, present_days, wage_amt,
   wage_type, calc_payout, actual_payout, pending_sync, deleted_at,
   created_at, updated_at)
SELECT id, owner_id, emp_id, 'All', month, year, present_days, wage_amt,
       ${WAGE_TYPE_SQL}, calc_payout, actual_payout, pending_sync, deleted_at,
       created_at, updated_at
  FROM attendance_payout;`;

const CREATE_PAYOUT_INDEXES_V9 = `
CREATE INDEX IF NOT EXISTS idx_payout_emp_period   ON attendance_payout (emp_id, year, month);
CREATE INDEX IF NOT EXISTS idx_payout_owner_period ON attendance_payout (owner_id, year, month);
CREATE INDEX IF NOT EXISTS idx_payout_pending      ON attendance_payout (pending_sync);
`;

/** The same trigger every syncable table carries - see ../schema.ts. */
const TOUCH_TRIGGER_V9 = `
CREATE TRIGGER IF NOT EXISTS trg_attendance_payout_touch
AFTER UPDATE ON attendance_payout
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE attendance_payout
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

/** The service name every upgraded line lands under - "everything, one rate". */
export const COMBINED_SERVICE_NAME = 'All';

export async function upV9(db: SQLiteDatabase): Promise<void> {
  // A retry that already swapped the table in has nothing to do. Checked on
  // the column rather than on the table name, because the swap is what makes
  // the migration done and `attendance_payout` exists either way.
  const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(attendance_payout)');
  if (cols.some((c) => c.name === 'service_name')) return;

  // ------------------------------------------------- 1. build and copy
  // Dropped first, not just guarded with IF NOT EXISTS: a previous attempt
  // that failed between the copy and the swap would leave a *populated*
  // scratch table, and copying into it again would double every line.
  await db.execAsync('DROP TABLE IF EXISTS attendance_payout_new');
  await db.execAsync(CREATE_PAYOUT_NEW_V9);
  await db.execAsync(COPY_PAYOUT_V9);

  // ------------------------------------------------------- 2. the swap
  await db.execAsync('DROP TABLE attendance_payout');
  await db.execAsync('ALTER TABLE attendance_payout_new RENAME TO attendance_payout');

  // --------------------------------------- 3. indexes and the trigger
  // Both went with the old table: an index belongs to the table it is on, and
  // the trigger was defined on a name that no longer exists.
  await db.execAsync(CREATE_PAYOUT_INDEXES_V9);
  await db.execAsync(TOUCH_TRIGGER_V9);
}
