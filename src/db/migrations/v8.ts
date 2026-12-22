/**
 * v8 - the wage moves off `employees` and into `employee_services`.
 *
 * A household helper commonly does more than one job: cooking on a monthly
 * wage, and extra cleaning paid by the day. `employees.wage_type` and
 * `employees.wage_amt` could only ever record one of them, so the pair becomes
 * a child table with one row per service, and a Saathi's pay becomes the sum
 * over their services - each priced over the same days worked.
 *
 * Three steps, in an order that matters:
 *
 *  1. create `employee_services`;
 *  2. give every existing Saathi one service named "All", carrying the wage
 *     they already had - so no payout or report changes value on upgrade;
 *  3. only then drop the two columns, because step 2 reads them.
 *
 * "All" is a real name, not a placeholder: it says this one row covers
 * everything the Saathi does, at one rate. A household that later splits the
 * work into named services renames or replaces it from the Saathi form.
 *
 * `ALTER TABLE ... DROP COLUMN` rather than the table rebuild v2 and v6 used.
 * SQLite has supported it since 3.35 and expo-sqlite 57 ships 3.49, so it is
 * available on device. It is also the safer instrument here: a rebuild means
 * DROP TABLE, whose implicit DELETE FROM fires the ON DELETE CASCADE on
 * `attendance`, `attendance_payout` and now `employee_services` - three
 * cascades that would take the entire register with them. DROP COLUMN rewrites
 * the rows in place and deletes nothing, so no foreign key dance is needed and
 * the runner's `disableForeignKeys` escape hatch stays unused. It would refuse
 * if either column were named by an index, trigger or view; neither is - the
 * touch trigger names only `id`, `updated_at` and `pending_sync`.
 *
 * Every step is written to be safely repeatable, because a migration that
 * half-applies and gets retried must not double a Saathi's wage.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * every other migration copies its own: a migration must keep running the SQL
 * it shipped with, even after schema.ts moves on.
 *
 * Never edit this file.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';

const CREATE_EMPLOYEE_SERVICES_V8 = `
CREATE TABLE IF NOT EXISTS employee_services (
  id            TEXT    PRIMARY KEY,
  owner_id      TEXT    NOT NULL,
  emp_id        TEXT    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  service_name  TEXT    NOT NULL,
  wage_amt      REAL    NOT NULL CHECK (wage_amt >= 0),
  wage_type     TEXT    NOT NULL CHECK (wage_type IN ('Monthly','Rokadi','Bi-weekly')),
  pending_sync  INTEGER NOT NULL DEFAULT 1,
  deleted_at    TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (emp_id, service_name)
);`;

const CREATE_SERVICE_INDEXES_V8 = `
CREATE INDEX IF NOT EXISTS idx_emp_services_emp     ON employee_services (emp_id);
CREATE INDEX IF NOT EXISTS idx_emp_services_owner   ON employee_services (owner_id);
CREATE INDEX IF NOT EXISTS idx_emp_services_pending ON employee_services (pending_sync);
`;

/** The same trigger every syncable table carries - see ../schema.ts. */
const TOUCH_TRIGGER_V8 = `
CREATE TRIGGER IF NOT EXISTS trg_employee_services_touch
AFTER UPDATE ON employee_services
FOR EACH ROW WHEN OLD.updated_at = NEW.updated_at
                  AND OLD.pending_sync = NEW.pending_sync
BEGIN
  UPDATE employee_services
     SET updated_at = datetime('now','localtime'), pending_sync = 1
   WHERE id = OLD.id;
END;`;

/**
 * The service name every migrated Saathi's wage lands under.
 *
 * Exported so the test harness asserts the same string the migration writes,
 * rather than a copy of it that can drift.
 */
export const MIGRATED_SERVICE_NAME = 'All';

interface LegacyEmployeeRow {
  id: string;
  owner_id: string;
  wage_type: string;
  wage_amt: number;
  deleted_at: string | null;
  created_at: string;
}

/** True when `employees` still carries the column, i.e. step 3 has not run. */
async function hasWageColumns(db: SQLiteDatabase): Promise<boolean> {
  const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(employees)');
  return cols.some((c) => c.name === 'wage_amt');
}

export async function upV8(db: SQLiteDatabase): Promise<void> {
  // ---------------------------------------------------- 1. the new table
  await db.execAsync(CREATE_EMPLOYEE_SERVICES_V8);
  await db.execAsync(CREATE_SERVICE_INDEXES_V8);
  await db.execAsync(TOUCH_TRIGGER_V8);

  // A retry that already got past step 3 has nothing left to move, and must
  // not fall over reading columns that are gone.
  if (!(await hasWageColumns(db))) return;

  // -------------------------------------- 2. one service per Saathi, "All"
  // Tombstoned Saathi included, and their service tombstoned with them: a
  // deleted row still syncs, and a live service hanging off a deleted Saathi
  // would read as a wage still being owed.
  //
  // `NOT EXISTS` rather than INSERT OR IGNORE: the UNIQUE is on
  // (emp_id, service_name), so OR IGNORE would silently skip a Saathi who had
  // been given a *differently* named service by hand between a failed run and
  // this one, leaving their wage behind. This way they get their "All" row
  // only if they have no service at all, which is what the spec asks for.
  const legacy = await db.getAllAsync<LegacyEmployeeRow>(
    `SELECT e.id, e.owner_id, e.wage_type, e.wage_amt, e.deleted_at, e.created_at
       FROM employees e
      WHERE NOT EXISTS (SELECT 1 FROM employee_services s WHERE s.emp_id = e.id)`,
  );

  for (const emp of legacy) {
    await db.runAsync(
      `INSERT INTO employee_services
         (id, owner_id, emp_id, service_name, wage_amt, wage_type, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      emp.owner_id,
      emp.id,
      MIGRATED_SERVICE_NAME,
      emp.wage_amt,
      emp.wage_type,
      emp.deleted_at,
      // The wage is as old as the Saathi, so the service inherits their
      // birthday rather than claiming to have been agreed at upgrade time.
      emp.created_at,
      emp.created_at,
    );
  }

  // --------------------------------------------- 3. drop the old columns
  // Last, because step 2 reads them.
  await db.execAsync('ALTER TABLE employees DROP COLUMN wage_amt');
  await db.execAsync('ALTER TABLE employees DROP COLUMN wage_type');
}
