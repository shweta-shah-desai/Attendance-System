import { randomUUID } from 'expo-crypto';
import { getDb } from '../client';
import {
  deleteServicesForEmployee,
  SERVICE_AGGREGATE_COLUMNS,
  SERVICE_AGGREGATE_JOIN,
} from './employee-services';
import type { EmployeeWithWage, NewEmployee } from '../../types/attendance';

export interface EmployeeFilter {
  ownerId?: string | null;
  status?: 'active' | 'inactive' | 'all';
  search?: string;
  sort?: 'name_asc' | 'name_desc' | 'wage_desc' | 'wage_asc' | 'recent';
}

/**
 * Every clause is qualified with `e.` since v8: the reads join the service
 * aggregate, so a bare `name` or `created_at` would be ambiguous.
 *
 * The two wage sorts order by the *joined* total rather than a column, because
 * `employees.wage_amt` is gone - a Saathi's wage is now the sum over their
 * services. Sorting on the agreed total rather than on `rate_per_day` is the
 * right reading of "sort by wage": it answers "who costs the most a month",
 * which is the question a household is asking, where the per-day rate would
 * rank a daily-wage Saathi above a monthly one on the same money.
 */
const ORDER_BY: Record<NonNullable<EmployeeFilter['sort']>, string> = {
  name_asc: 'e.name COLLATE NOCASE ASC',
  name_desc: 'e.name COLLATE NOCASE DESC',
  wage_desc: 'wage_total DESC',
  wage_asc: 'wage_total ASC',
  recent: 'datetime(e.created_at) DESC',
};

/**
 * Since v2 a delete only stamps `deleted_at`, so every read has to exclude
 * those rows or a removed Saathi reappears in a list, a dropdown or a wage
 * report. This constant is the single place that clause is spelled.
 */
const LIVE = 'e.deleted_at IS NULL';

/** The SELECT every read shares: the row, plus the service aggregate. */
const SELECT_WITH_WAGE = `SELECT e.*,${SERVICE_AGGREGATE_COLUMNS}
   FROM employees e${SERVICE_AGGREGATE_JOIN}`;

export async function listEmployees(filter: EmployeeFilter = {}): Promise<EmployeeWithWage[]> {
  const db = await getDb();
  const { ownerId, status = 'all', search, sort = 'name_asc' } = filter;

  const where: string[] = [LIVE];
  const args: (string | number)[] = [];

  if (ownerId != null) {
    where.push('e.owner_id = ?');
    args.push(ownerId);
  }
  if (status !== 'all') {
    where.push('e.status = ?');
    args.push(status);
  }
  if (search && search.trim()) {
    where.push('e.name LIKE ? COLLATE NOCASE');
    args.push(`%${search.trim()}%`);
  }

  const sql =
    `${SELECT_WITH_WAGE} WHERE ${where.join(' AND ')} ORDER BY ${ORDER_BY[sort]}`;

  return db.getAllAsync<EmployeeWithWage>(sql, ...args);
}

/** Saathis that can be marked on a given date (active, and within their tenure). */
export async function listWorkingEmployees(
  ownerId?: string | null,
  onDate?: string,
): Promise<EmployeeWithWage[]> {
  const db = await getDb();
  const args: (string | number)[] = [];
  const where = [LIVE, "e.status = 'active'"];

  if (ownerId != null) {
    where.push('e.owner_id = ?');
    args.push(ownerId);
  }
  if (onDate) {
    // Since v10 the Kaam period belongs to the service, not the Saathi, so
    // "can be marked today" means *any* live service covers today - they were
    // in the house if one of their jobs ran. EXISTS rather than a join on the
    // aggregate, so a Saathi with five services is still one row here.
    //
    // Single quotes matter: the wa-sqlite build behind expo-sqlite on web is
    // compiled with SQLITE_DQS=0, so "" is parsed as an identifier and the
    // whole query fails with 'no such column: ""'. Native SQLite defaults to
    // the permissive DQS=3 and happens to accept it, which is why this only
    // ever broke on web.
    where.push(`EXISTS (
      SELECT 1 FROM employee_services s
       WHERE s.emp_id = e.id AND s.deleted_at IS NULL
         AND (s.start_date IS NULL OR s.start_date = '' OR s.start_date <= ?)
         AND (s.end_date   IS NULL OR s.end_date   = '' OR s.end_date   >= ?)
    )`);
    args.push(onDate, onDate);
  }

  return db.getAllAsync<EmployeeWithWage>(
    `${SELECT_WITH_WAGE} WHERE ${where.join(' AND ')} ORDER BY e.name COLLATE NOCASE`,
    ...args,
  );
}

export async function getEmployee(id: string): Promise<EmployeeWithWage | null> {
  const db = await getDb();
  return db.getFirstAsync<EmployeeWithWage>(
    `${SELECT_WITH_WAGE} WHERE e.id = ? AND ${LIVE}`,
    id,
  );
}

/**
 * Duplicate guard for the New Saathi form: the same household should not end
 * up with two rows for one phone number (typed twice by mistake).
 */
export async function findEmployeeByPhone(
  phone: string,
  ownerId?: string | null,
): Promise<EmployeeWithWage | null> {
  if (!phone) return null;
  const db = await getDb();
  const args: (string | number)[] = [phone];
  let clause = `e.phone = ? AND ${LIVE}`;
  if (ownerId != null) {
    clause += ' AND e.owner_id = ?';
    args.push(ownerId);
  }
  return db.getFirstAsync<EmployeeWithWage>(
    `${SELECT_WITH_WAGE} WHERE ${clause} LIMIT 1`,
    ...args,
  );
}

/**
 * Returns the UUID it minted, since there is no autoincrement id to read back.
 *
 * Since v8 this writes no wage: that lives in `employee_services`. A caller
 * creating a Saathi must follow with `replaceServices`, which is why the New
 * Saathi form does both inside one transaction - a Saathi with no service has
 * no wage and cannot be paid.
 */
export async function createEmployee(emp: NewEmployee): Promise<string> {
  const db = await getDb();
  const id = randomUUID();
  await db.runAsync(
    `INSERT INTO employees
      (id, owner_id, name, phone, resi_address, status, remarks)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    emp.owner_id,
    emp.name,
    emp.phone ?? '',
    emp.resi_address,
    emp.status,
    emp.remarks,
  );
  return id;
}

export async function updateEmployee(id: string, emp: Partial<NewEmployee>): Promise<void> {
  const entries = Object.entries(emp).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return;
  const db = await getDb();
  const sets = entries.map(([k]) => `${k} = ?`).join(', ');
  await db.runAsync(
    `UPDATE employees SET ${sets} WHERE id = ?`,
    ...entries.map(([, v]) => v as string | number | null),
    id,
  );
}

/** Soft toggle between Working / Not working. */
export async function setEmployeeStatus(
  id: string,
  status: 'active' | 'inactive',
): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE employees SET status = ? WHERE id = ?', status, id);
}

/**
 * Removes the Saathi, their attendance, their services and their payout lines.
 *
 * Since v2 this stamps `deleted_at` instead of deleting: a hard DELETE is
 * invisible to a pull-based sync, so another device would resurrect the row.
 * Every child row has to be stamped explicitly - ON DELETE CASCADE no longer
 * fires, because nothing is actually being deleted.
 *
 * The payout lines go too, as of v8. Leaving them would leave a row saying
 * money is owed to somebody the register no longer has, and the Payment
 * screens read by (emp_id, month) without joining `employees`, so it would
 * stay visible and payable. One transaction, so a Saathi can never end up
 * half-removed.
 */
export async function deleteEmployee(id: string): Promise<void> {
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      "UPDATE attendance SET deleted_at = datetime('now','localtime') WHERE emp_id = ? AND deleted_at IS NULL",
      id,
    );
    await db.runAsync(
      "UPDATE attendance_payout SET deleted_at = datetime('now','localtime') WHERE emp_id = ? AND deleted_at IS NULL",
      id,
    );
    await db.runAsync(
      "UPDATE employees SET deleted_at = datetime('now','localtime') WHERE id = ? AND deleted_at IS NULL",
      id,
    );
  });
  // Outside the transaction above only because it opens its own statement;
  // ordering does not matter, both are idempotent and the Saathi is already
  // gone from every read by now.
  await deleteServicesForEmployee(id);
}

export async function countEmployees(
  ownerId?: string | null,
): Promise<{ active: number; inactive: number; total: number }> {
  const db = await getDb();
  const clause = ownerId != null ? ` AND e.owner_id = ?` : '';
  const args = ownerId != null ? [ownerId] : [];
  const row = await db.getFirstAsync<{ active: number; inactive: number; total: number }>(
    `SELECT
       COALESCE(SUM(e.status = 'active'), 0)   AS active,
       COALESCE(SUM(e.status = 'inactive'), 0) AS inactive,
       COUNT(*)                                AS total
     FROM employees e WHERE ${LIVE}${clause}`,
    ...args,
  );
  return row ?? { active: 0, inactive: 0, total: 0 };
}
