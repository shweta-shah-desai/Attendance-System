/**
 * v10 - Kaam From / Kaam Till move off `employees` and onto each service.
 *
 * The same move the wage made in v8, for the same reason: a Saathi can start
 * the cooking in January and take on the laundry in June, and one pair of dates
 * on the person could only ever describe one of those. So the period becomes a
 * property of the job, and "when did this Saathi work?" becomes the union of
 * their service windows - they were there that day if any one job covered it.
 *
 * Three steps:
 *
 *  1. add `start_date` and `end_date` to `employee_services`;
 *  2. give every existing service the dates from its Saathi, so no window
 *     changes on upgrade - the spec's "employee dates apply to all services";
 *  3. only then drop the two columns from `employees`, because step 2 reads
 *     them.
 *
 * `ALTER TABLE ... ADD COLUMN` and `DROP COLUMN` rather than a table rebuild:
 * SQLite has supported the drop since 3.35 and expo-sqlite 57 ships 3.49, and
 * it is the safer instrument on `employees`. A rebuild there means DROP TABLE,
 * whose implicit DELETE FROM fires the ON DELETE CASCADE on `attendance`,
 * `attendance_payout` and `employee_services` - three cascades that would take
 * the entire register with them. DROP COLUMN rewrites the rows in place and
 * deletes nothing. It would refuse if either column were named by an index,
 * trigger or view; neither is - the employees indexes cover status, owner_id
 * and pending_sync, and the touch trigger names only id, updated_at and
 * pending_sync.
 *
 * Every step is guarded, so a retry after a partial run is a no-op.
 *
 * The DDL is copied rather than imported from ../schema, for the same reason
 * every other migration copies its own: a migration must keep running the SQL
 * it shipped with, even after schema.ts moves on.
 *
 * Never edit this file.
 */
import type { SQLiteDatabase } from 'expo-sqlite';

/** True when `employees` still carries the pair, i.e. step 3 has not run. */
async function hasEmployeeDates(db: SQLiteDatabase): Promise<boolean> {
  const cols = await db.getAllAsync<{ name: string }>('PRAGMA table_info(employees)');
  return cols.some((c) => c.name === 'start_date');
}

export async function upV10(db: SQLiteDatabase): Promise<void> {
  // ------------------------------------------------- 1. the new columns
  // Guarded individually, so a retry does not fail on "duplicate column name".
  const serviceCols = await db.getAllAsync<{ name: string }>(
    'PRAGMA table_info(employee_services)',
  );
  if (!serviceCols.some((c) => c.name === 'start_date')) {
    await db.execAsync('ALTER TABLE employee_services ADD COLUMN start_date TEXT');
  }
  if (!serviceCols.some((c) => c.name === 'end_date')) {
    await db.execAsync('ALTER TABLE employee_services ADD COLUMN end_date TEXT');
  }

  // A retry that already got past step 3 has nothing left to copy, and must
  // not fall over reading columns that are gone.
  if (!(await hasEmployeeDates(db))) return;

  // -------------------------------------------- 2. copy the dates across
  // Every service of every Saathi, tombstoned rows included: a deleted service
  // still syncs, and leaving its window empty would make it look like work
  // with no period attached if it were ever revived.
  //
  // Only where the service has no dates of its own yet - which is all of them
  // on a first run, and exactly the ones a half-finished run missed on a
  // retry. A service that has since been given its own window is not
  // overwritten by the Saathi's.
  await db.execAsync(`
    UPDATE employee_services
       SET start_date = (SELECT e.start_date FROM employees e WHERE e.id = employee_services.emp_id),
           end_date   = (SELECT e.end_date   FROM employees e WHERE e.id = employee_services.emp_id)
     WHERE (start_date IS NULL OR start_date = '')
       AND (end_date   IS NULL OR end_date   = '')`);

  // --------------------------------------------- 3. drop the old columns
  // Last, because step 2 reads them.
  await db.execAsync('ALTER TABLE employees DROP COLUMN start_date');
  await db.execAsync('ALTER TABLE employees DROP COLUMN end_date');
}
