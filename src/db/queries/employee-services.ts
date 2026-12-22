import { randomUUID } from 'expo-crypto';
import { getDb } from '../client';
import type { EmployeeService, NewEmployeeService } from '../../types/attendance';

/**
 * The `employee_services` table (v8) - what a Saathi is paid to do, and what
 * they are paid for it.
 *
 * Before v8 the wage was one `wage_type`/`wage_amt` pair on `employees`, which
 * could record only one job. A Saathi's pay is now the sum over their
 * services, each priced over the same days worked, and this file owns both the
 * rows and the aggregate every list and dropdown reads instead of the two
 * columns that are gone.
 */

const LIVE = 'deleted_at IS NULL';

/**
 * The aggregate that replaces `employees.wage_amt` and `employees.wage_type`.
 *
 * Joined rather than stored, so it cannot drift from the service rows. Four
 * things come out of it:
 *
 * - `wage_total` is the agreed wages added up - what "their wage" means on a
 *   list now, and what a payout snapshots as the agreed figure;
 * - `rate_per_day` is what actually prices a month. Every wage rule is a flat
 *   rate times the days worked, so each service collapses to one number and a
 *   Saathi's whole pay structure is their sum. This is the number that lets a
 *   payout stay reproducible even when the services mix wage types;
 * - `wage_types` is the distinct types, comma separated. A single value means
 *   every service shares a type, which is the test Auto Hajari needs before it
 *   may assume a day nobody looked at. GROUP_CONCAT does not promise an order
 *   across several values, so this is for that one-value test and for telling
 *   "mixed" from "not" - never for display as-is;
 * - `service_count`, so a screen can say "2 services" without a second query;
 * - `tenure_from` / `tenure_to` are the *union* of the service windows (v10):
 *   the Saathi was there that day if any one job covered it. The COALESCE
 *   sentinels are what make an open end win - '' sorts before every real date
 *   so MIN returns it, and '9999-12-31' sorts after every real date so MAX
 *   returns it; NULLIF then turns either back into "open". Without them a
 *   Saathi with one dated job and one open-ended job would read as having left
 *   when the dated one ended.
 *
 * LEFT JOINed and COALESCEd at the call site: a Saathi with no live service is
 * not supposed to exist (v8 gives everyone an "All" row, and the form demands
 * at least one), but reading them as a zero wage is far better than dropping
 * them out of a list and leaving somebody unpayable with no way to notice.
 */
export const SERVICE_AGGREGATE_JOIN = `
  LEFT JOIN (
    SELECT emp_id,
           COUNT(*)                        AS service_count,
           COALESCE(SUM(wage_amt), 0)      AS wage_total,
           COALESCE(SUM(CASE WHEN wage_type = 'Rokadi' THEN wage_amt
                             ELSE wage_amt / 30.0 END), 0) AS rate_per_day,
           GROUP_CONCAT(DISTINCT wage_type) AS wage_types,
           NULLIF(MIN(COALESCE(start_date, '')), '')                   AS tenure_from,
           NULLIF(MAX(COALESCE(end_date, '9999-12-31')), '9999-12-31') AS tenure_to
      FROM employee_services
     WHERE deleted_at IS NULL
     GROUP BY emp_id
  ) sv ON sv.emp_id = e.id`;

/** The columns `SERVICE_AGGREGATE_JOIN` contributes, ready for a SELECT list. */
export const SERVICE_AGGREGATE_COLUMNS = `
  COALESCE(sv.service_count, 0) AS service_count,
  COALESCE(sv.wage_total, 0)    AS wage_total,
  COALESCE(sv.rate_per_day, 0)  AS rate_per_day,
  COALESCE(sv.wage_types, '')   AS wage_types,
  sv.tenure_from                AS tenure_from,
  sv.tenure_to                  AS tenure_to`;

/**
 * An empty date column is as good as no date, and the cloud agrees in the
 * stronger sense: `employee_services.start_date` is a real `date` there, which
 * rejects '' outright. So a blank from the form is stored as NULL and only
 * NULL, and every reader has one shape to handle rather than two.
 */
const dateOrNull = (d: string | null | undefined): string | null =>
  d && d.trim().length > 0 ? d.trim() : null;

/** Every live service for one Saathi, in the order a form should show them. */
export async function listServices(empId: string): Promise<EmployeeService[]> {
  const db = await getDb();
  return db.getAllAsync<EmployeeService>(
    `SELECT * FROM employee_services
      WHERE emp_id = ? AND ${LIVE}
      ORDER BY service_name COLLATE NOCASE`,
    empId,
  );
}

/** Every live service for several Saathi at once - what a report needs. */
export async function listServicesForEmployees(
  empIds: string[],
): Promise<Map<string, EmployeeService[]>> {
  const byEmp = new Map<string, EmployeeService[]>();
  if (empIds.length === 0) return byEmp;

  const db = await getDb();
  // SQLite caps bound parameters per statement (999 by default), and a report
  // over a large register can name more Saathi than that.
  for (let i = 0; i < empIds.length; i += 200) {
    const chunk = empIds.slice(i, i + 200);
    const holes = chunk.map(() => '?').join(', ');
    const rows = await db.getAllAsync<EmployeeService>(
      `SELECT * FROM employee_services
        WHERE emp_id IN (${holes}) AND ${LIVE}
        ORDER BY service_name COLLATE NOCASE`,
      ...chunk,
    );
    for (const row of rows) {
      const list = byEmp.get(row.emp_id);
      if (list) list.push(row);
      else byEmp.set(row.emp_id, [row]);
    }
  }
  return byEmp;
}

/**
 * Replace a Saathi's whole service list in one transaction - what the Saathi
 * form's Save does.
 *
 * Written as a replace rather than a set of add/edit/remove calls because that
 * is what the form actually produces: the user edits a list and saves it, and
 * a half-applied list is a wrong wage. One transaction means the Saathi is
 * never briefly priced on a mixture of the old and new rows.
 *
 * Three cases, and the middle one is the reason this is not a delete-then-
 * insert:
 *
 * - a name that is already live is UPDATEd, so its `created_at` still says
 *   when that service was first agreed, and its id stays stable for sync;
 * - a name that exists as a tombstone is revived in place. It has to be: the
 *   UNIQUE is on (emp_id, service_name) and the tombstone still holds the
 *   slot, so an INSERT would fail the constraint. Same reasoning as the
 *   attendance and payout upserts;
 * - a live name that is no longer in the list is tombstoned, never hard
 *   deleted, because a hard DELETE is invisible to a pull-based sync and
 *   another device would resurrect it.
 */
export async function replaceServices(
  empId: string,
  ownerId: string,
  services: NewEmployeeService[],
): Promise<void> {
  if (services.length === 0) {
    throw new Error('A Saathi needs at least one service, with the wage for it.');
  }

  const seen = new Set<string>();
  for (const s of services) {
    const name = s.service_name.trim();
    if (!name) throw new Error('A service needs a name.');
    if (!Number.isFinite(s.wage_amt) || s.wage_amt < 0) {
      throw new Error('That wage could not be read. Enter the amount for ' + name + '.');
    }
    // Checked here as well as in the form: a Kaam Till before the Kaam From is
    // a window no day can fall inside, so the service would silently stop
    // being markable or payable with nothing to say why.
    const from = dateOrNull(s.start_date);
    const till = dateOrNull(s.end_date);
    if (from && till && till < from) {
      throw new Error('Kaam Till cannot be before Kaam From for ' + name + '.');
    }
    // Checked here rather than left to the UNIQUE constraint: the constraint
    // would reject the whole save with a SQLite error, and this is the one
    // mistake the form makes easy - entering a service twice silently doubles
    // the wage it contributes.
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw new Error(name + ' is listed twice. Each service can only appear once.');
    }
    seen.add(key);
  }

  const db = await getDb();

  await db.withTransactionAsync(async () => {
    const existing = await db.getAllAsync<{
      id: string;
      service_name: string;
      deleted_at: string | null;
    }>('SELECT id, service_name, deleted_at FROM employee_services WHERE emp_id = ?', empId);

    const byName = new Map(existing.map((r) => [r.service_name.toLowerCase(), r]));
    const keptIds = new Set<string>();

    for (const s of services) {
      const name = s.service_name.trim();
      const match = byName.get(name.toLowerCase());

      if (match) {
        keptIds.add(match.id);
        // `service_name` is written too, so a change of letter case or spacing
        // sticks; the match was case-insensitive on purpose so "cooking" does
        // not become a second service alongside "Cooking".
        await db.runAsync(
          `UPDATE employee_services
              SET service_name = ?, wage_amt = ?, wage_type = ?,
                  start_date = ?, end_date = ?, deleted_at = NULL
            WHERE id = ?`,
          name,
          s.wage_amt,
          s.wage_type,
          dateOrNull(s.start_date),
          dateOrNull(s.end_date),
          match.id,
        );
        continue;
      }

      const id = randomUUID();
      keptIds.add(id);
      await db.runAsync(
        `INSERT INTO employee_services
           (id, owner_id, emp_id, service_name, wage_amt, wage_type, start_date, end_date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        ownerId,
        empId,
        name,
        s.wage_amt,
        s.wage_type,
        dateOrNull(s.start_date),
        dateOrNull(s.end_date),
      );
    }

    for (const row of existing) {
      if (keptIds.has(row.id) || row.deleted_at != null) continue;
      await db.runAsync(
        "UPDATE employee_services SET deleted_at = datetime('now','localtime') WHERE id = ?",
        row.id,
      );
    }
  });
}

/**
 * Tombstone every service of one Saathi - part of deleting the Saathi.
 *
 * Not left to ON DELETE CASCADE: since v2 a delete only stamps `deleted_at`,
 * so nothing is actually deleted and no cascade fires. See `deleteEmployee`.
 */
export async function deleteServicesForEmployee(empId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE employee_services SET deleted_at = datetime('now','localtime')
      WHERE emp_id = ? AND ${LIVE}`,
    empId,
  );
}
