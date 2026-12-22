import { randomUUID } from 'expo-crypto';
import { getDb } from '../client';
import { splitMonth } from '../../utils/date';
import type { EmployeeService } from '../../types/attendance';
import type { AdvancePayment, AdvancePaymentWithEmployee } from '../../types/payout';

/**
 * The `advance_payment` table - the Advance Payment screen.
 *
 * Money handed to a Saathi before payday. Come payday the month owes that much
 * less, which is what `attendance_payout.adv_amt` carries into the payout
 * sheet - Auto Calculation copies the figure from here onto each line, the way
 * it copies a wage off `employee_services`.
 *
 * That copy is the one thing to keep in mind when reading this file: writing an
 * advance does **not** change any payout line. Auto Calculation has to be run
 * for the month before the deduction appears on the sheet, which is deliberate
 * and the same discipline the rest of the Payment flow follows - a line is a
 * snapshot of what the month was priced against, so a figure edited in January
 * must not silently restate a December that was already settled. Every writer
 * here reports back whether the month has lines, so the screen can say so.
 *
 * One advance figure per (Saathi, month, service), which the UNIQUE enforces:
 * a household that hands over cash twice raises the figure rather than adding a
 * second row. There is no date column to tell two rows apart, so a second row
 * would be indistinguishable from a duplicate and would double the deduction.
 */

/** Money is REAL, so it is rounded once, here. */
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Rejects an amount before it can reach the column.
 *
 * A NaN would pass the `>= 0` CHECK - SQLite compares NaN as NULL - and land as
 * an advance of nothing, silently turning a typo into a cleared deduction. The
 * same guard `setActualPayout` carries, for the same reason.
 */
function assertAmount(amount: number): void {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('That amount could not be read. Enter the rupees handed over in advance.');
  }
}

export interface SaveAdvanceInput {
  emp_id: string;
  /** YYYY-MM, as every other screen carries a month. */
  month: string;
  /** Which service the advance is against - one of the Saathi's own. */
  service_name: string;
  /** Rupees handed over before payday. */
  adv_amt: number;
}

export interface SaveAdvanceResult {
  emp_name: string;
  month: number;
  year: number;
  service_name: string;
  /** The figure now recorded. */
  adv_amt: number;
  /** What was recorded before, or null when there was no advance for it. */
  previous: number | null;
  /** 'created' minted (or revived) the row; 'updated' raised or lowered it. */
  action: 'created' | 'updated';
  /** The service's wage as snapshotted onto the row. */
  wage_amt: number;
  /**
   * True when the month already has payout lines, which means the sheet is
   * showing an older advance until Auto Calculation is run again.
   */
  payout_exists: boolean;
}

/**
 * Record (or change) one month's advance for one service.
 *
 * The service has to be one the Saathi actually has. An advance against a job
 * they are not recorded as doing could never reach a payout line - Auto
 * Calculation walks the services, not the advances - so it would sit in the
 * table deducting nothing, which is worse than a refusal.
 *
 * A soft-deleted row is revived rather than duplicated, because the tombstone
 * still holds the UNIQUE (emp_id, year, month, service_name) slot - the same
 * reasoning as the attendance upsert and the payout line.
 *
 * `wage_amt` is re-snapshotted on every write, including an update: the figure
 * is context for the amount beside it ("2,000 against an 8,000 wage"), so it
 * should describe the wage as it stood when that amount was decided. Nothing is
 * calculated from it.
 */
export async function saveAdvance(input: SaveAdvanceInput): Promise<SaveAdvanceResult> {
  const db = await getDb();

  // Checked before anything is read, so a bad figure costs no queries.
  assertAmount(input.adv_amt);
  const amount = round2(input.adv_amt);
  const { year, month } = splitMonth(input.month);

  const emp = await db.getFirstAsync<{ name: string; owner_id: string }>(
    'SELECT name, owner_id FROM employees WHERE id = ? AND deleted_at IS NULL',
    input.emp_id,
  );
  if (!emp) throw new Error('That Saathi is no longer in your register.');

  const service = await db.getFirstAsync<EmployeeService>(
    `SELECT * FROM employee_services
      WHERE emp_id = ? AND service_name = ? AND deleted_at IS NULL`,
    input.emp_id,
    input.service_name,
  );
  if (!service) {
    throw new Error(
      '"' +
        input.service_name +
        '" is not one of ' +
        emp.name +
        "'s services any more, so an advance against it could never be deducted.",
    );
  }

  // The tombstone included: it still holds the UNIQUE slot, so it has to be
  // found before an INSERT is attempted.
  const existing = await db.getFirstAsync<AdvancePayment>(
    `SELECT * FROM advance_payment
      WHERE emp_id = ? AND year = ? AND month = ? AND service_name = ?`,
    input.emp_id,
    year,
    month,
    input.service_name,
  );
  const live = existing && existing.deleted_at == null ? existing : null;

  // Read before the write, not after it. Nothing here touches
  // `attendance_payout`, so the answer is the same either side of the write -
  // but asked afterwards a failed read would throw out of a save that had
  // already landed, which the screen can only report as "could not save" over
  // a row that is sitting in the table.
  const payoutExists = await monthHasPayout(db, input.emp_id, year, month);

  if (existing) {
    await db.runAsync(
      `UPDATE advance_payment
          SET adv_amt    = ?,
              wage_amt   = ?,
              deleted_at = NULL
        WHERE id = ?`,
      amount,
      service.wage_amt,
      existing.id,
    );
  } else {
    await db.runAsync(
      `INSERT INTO advance_payment
         (id, owner_id, emp_id, service_name, month, year, adv_amt, wage_amt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      randomUUID(),
      emp.owner_id,
      input.emp_id,
      input.service_name,
      month,
      year,
      amount,
      service.wage_amt,
    );
  }

  return {
    emp_name: emp.name,
    month,
    year,
    service_name: input.service_name,
    adv_amt: amount,
    previous: live ? live.adv_amt : null,
    // A revived tombstone counts as created: it was not a row the user could
    // see, so nothing was "changed" from their side.
    action: live ? 'updated' : 'created',
    wage_amt: service.wage_amt,
    payout_exists: payoutExists,
  };
}

export interface RemoveAdvanceResult {
  emp_name: string;
  service_name: string;
  /** The figure that was removed. */
  adv_amt: number;
  /** True when the month's payout lines still carry it until the next run. */
  payout_exists: boolean;
}

/**
 * Remove one advance.
 *
 * A soft delete, like every other row the app removes: a hard DELETE is
 * invisible to a pull-based sync, so another device would resurrect it on its
 * next cycle and the deduction would come back.
 *
 * The payout line it was copied onto is *not* touched, for the same reason a
 * wage change does not rewrite an old line. Running Auto Calculation again is
 * what clears the deduction, and the result says so.
 */
export async function removeAdvance(id: string): Promise<RemoveAdvanceResult> {
  const db = await getDb();

  const row = await db.getFirstAsync<AdvancePaymentWithEmployee>(
    `SELECT a.*, e.name AS emp_name
       FROM advance_payment a
       JOIN employees e ON e.id = a.emp_id
      WHERE a.id = ? AND a.deleted_at IS NULL`,
    id,
  );
  if (!row) throw new Error('That advance has already been removed.');

  // Before the delete, for the same reason `saveAdvance` asks before its
  // write: a read that fails afterwards would report a removal that happened
  // as a removal that did not.
  const payoutExists = await monthHasPayout(db, row.emp_id, row.year, row.month);

  await db.runAsync(
    "UPDATE advance_payment SET deleted_at = datetime('now','localtime') WHERE id = ?",
    id,
  );

  return {
    emp_name: row.emp_name,
    service_name: row.service_name,
    adv_amt: row.adv_amt,
    payout_exists: payoutExists,
  };
}

/** True when the (Saathi, month) already has at least one live payout line. */
async function monthHasPayout(
  db: Awaited<ReturnType<typeof getDb>>,
  empId: string,
  year: number,
  month: number,
): Promise<boolean> {
  const row = await db.getFirstAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM attendance_payout
      WHERE emp_id = ? AND year = ? AND month = ? AND deleted_at IS NULL`,
    empId,
    year,
    month,
  );
  return (row?.n ?? 0) > 0;
}

/**
 * One (Saathi, month)'s advances, one row per service that has one.
 *
 * Services with no advance are absent rather than present as zero: the screen
 * lists every service itself and fills the gaps, and a stored zero is a figure
 * the household entered on purpose.
 */
export async function listAdvancesFor(
  empId: string,
  month: string,
): Promise<AdvancePayment[]> {
  const db = await getDb();
  const { year, month: m } = splitMonth(month);
  return db.getAllAsync<AdvancePayment>(
    `SELECT * FROM advance_payment
      WHERE emp_id = ? AND year = ? AND month = ? AND deleted_at IS NULL
      ORDER BY service_name COLLATE NOCASE`,
    empId,
    year,
    m,
  );
}

/**
 * Advances per service for one (Saathi, month), keyed by service name - what
 * `generatePayout` reads to fill each line's `adv_amt`.
 *
 * One query rather than one per service, the same shape `presentDaysByService`
 * takes and for the same reason: a month's sheet asks for every line at once.
 */
export async function advancesByService(
  empId: string,
  month: string,
): Promise<Map<string, number>> {
  const rows = await listAdvancesFor(empId, month);
  return new Map(rows.map((r) => [r.service_name, round2(r.adv_amt)]));
}

/**
 * Every advance recorded in one month, across the household - what the Advance
 * Payment screen lists under its form.
 *
 * Scoped by the Saathi's owner rather than the advance's own `owner_id`, like
 * every other list in the app: the two agree, and joining through the Saathi is
 * what also gives the row its name.
 */
export async function listAdvancesInMonth(
  month: string,
  ownerId?: string | null,
): Promise<AdvancePaymentWithEmployee[]> {
  const db = await getDb();
  const { year, month: m } = splitMonth(month);

  const where = ['a.year = ?', 'a.month = ?', 'a.deleted_at IS NULL', 'e.deleted_at IS NULL'];
  const args: (string | number)[] = [year, m];
  if (ownerId != null) {
    where.push('e.owner_id = ?');
    args.push(ownerId);
  }

  return db.getAllAsync<AdvancePaymentWithEmployee>(
    `SELECT a.*, e.name AS emp_name
       FROM advance_payment a
       JOIN employees e ON e.id = a.emp_id
      WHERE ${where.join(' AND ')}
      ORDER BY e.name COLLATE NOCASE, a.service_name COLLATE NOCASE`,
    ...args,
  );
}
