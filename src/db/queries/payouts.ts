import { randomUUID } from 'expo-crypto';
import { getDb } from '../client';
import { monthEnd, monthStart, splitMonth } from '../../utils/date';
import { serviceRatePerDay } from '../../types/attendance';
import type { EmployeeService, WageType } from '../../types/attendance';
import { advancesByService } from './advances';
import type { AttendancePayout } from '../../types/payout';

/**
 * The `attendance_payout` table - the Payment screens.
 *
 * Since v9 a month is not one row but one row *per service*: a Saathi who
 * cooks on a monthly wage and cleans by the day has two lines for October,
 * each priced on its own wage over the same days worked, and the month's pay
 * is their sum. That is the only shape a payslip can be read back out of -
 * 8,800 with no breakdown is a number a household has to take on trust.
 *
 * Auto Calculation works out those lines from what is already in the register:
 * how many days were worked, and what each of the Saathi's services makes of
 * them. Everything the household owner entered by hand is left alone, which is
 * the whole reason this is an UPDATE of two columns rather than an upsert of
 * the row.
 *
 * Manual Payment is the mirror of that: it writes `actual_payout` and
 * `extra_amt`, the columns Auto Calculation refuses to touch, once per service
 * line. Between them the two screens own disjoint halves of every row, so
 * neither can undo the other's work - and that is why this file has two writers
 * rather than one general-purpose update.
 *
 * v12 adds the two adjustments that sit between the calculation and what is
 * actually owed, and splits them along that same line. `adv_amt` is Auto
 * Calculation's: it is copied off `advance_payment` when the month is worked
 * out, a snapshot like `wage_amt`, so editing an advance in January cannot
 * restate a December that was already settled. `extra_amt` is Manual Payment's,
 * because money added on top is decided at the moment of paying. What both feed
 * is one arithmetic, `payableFor` below, which every screen and the Payment
 * report read rather than re-deriving.
 */

/**
 * What a line actually owes: the calculation, plus anything added on top, less
 * anything already handed over.
 *
 * One function because this is the number a household checks, and three
 * screens plus a report show it. A second copy of `calc + extra - adv` is a
 * second place for the signs to be the wrong way round.
 *
 * It is allowed to go negative, and deliberately so: an advance larger than the
 * month's wage means the household has overpaid and the Saathi owes the
 * difference back, which is a real situation and a figure they need to see. The
 * columns themselves are each `>= 0`; it is only their combination that can be.
 */
export function payableFor(
  calcPayout: number,
  advAmt: number,
  extraAmt: number,
): number {
  return round2(calcPayout + extraAmt - advAmt);
}

/**
 * Worked days, counted the way the rest of the app counts them: Present and
 * WFH are a full day, a Half-day is half of one, and Absent / Leave / Holiday
 * / Weekend are none. `src/types/payout.ts` states the same rule beside
 * `present_days`, and the Saathi wise Count report folds WFH into Present too.
 *
 * Since v11 each line counts *its own* service's days: attendance is marked per
 * job, so a Saathi whose cooking was marked 22 days and whose cleaning was
 * marked 10 is owed 22 days of one wage and 10 of the other. Before v11 every
 * service was credited with every day the Saathi appeared, because there was
 * only one mark per day to go round.
 */
const WORKED_DAYS_SQL = `
  COALESCE(SUM(CASE WHEN status IN ('Present','WFH') THEN 1
                    WHEN status = 'Half-day'         THEN 0.5
                    ELSE 0 END), 0) AS days`;

/**
 * What the wage rules make of a month for one service, as the Payment spec
 * fixes them:
 *
 *   Monthly, Bi-weekly   (wage_amt / 30) * present_days
 *   Rokadi               wage_amt * present_days
 *
 * The 30 is a flat divisor on purpose - not the real length of the month, and
 * not the 15 that `src/utils/wage.ts` uses for Bi-weekly. That utility prices
 * an attendance *report*, where a per-period rate with a deduction for the
 * days lost is the fair reading; this table is the payout sheet the household
 * actually pays from, and it was specified as a per-day rate of a thirtieth.
 * Keeping the two apart means a change to one does not quietly restate the
 * other.
 *
 * v9 did not change this formula. It only changed what it is applied to: one
 * service at a time rather than a Saathi's services collapsed into one rate.
 */
export function calcPayoutFor(
  wageType: WageType,
  wageAmt: number,
  presentDays: number,
): number {
  return round2(serviceRatePerDay(wageType, wageAmt) * presentDays);
}

/** Money and day counts are REAL, so they are rounded once, here. */
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * True when a line is no longer priced the way its service is.
 *
 * Compared on the per-day rate rather than on the stored pair, because that is
 * the number the money actually comes from: a Monthly wage swapped for a
 * Bi-weekly one at the same amount pays identically here, and reporting that as
 * a raise nobody gave would be noise. The tolerance is there because the rate
 * has been through a division by 30, so an unchanged wage can come back a
 * float's breadth away from itself.
 */
const ratesDiffer = (
  a: Pick<EmployeeService, 'wage_type' | 'wage_amt'>,
  b: Pick<EmployeeService, 'wage_type' | 'wage_amt'>,
): boolean =>
  Math.abs(serviceRatePerDay(a.wage_type, a.wage_amt) - serviceRatePerDay(b.wage_type, b.wage_amt)) >
  0.005;

// The service name an undivided wage lands under - "All", everything at one
// rate - is not restated here. It is whatever `employee_services` says, and
// this file never has to name it: a line takes its name from the service row
// it was priced off. The constant lives in ../migrations/v9.ts, which is the
// code that has to write it without a service row to read.

export interface GeneratePayoutInput {
  emp_id: string;
  /** YYYY-MM, as every other screen carries a month. */
  month: string;
}

/** What Generate did to one service's line. */
export interface GeneratedPayoutLine {
  service_name: string;
  /** Worked days marked against *this* service in the month. */
  present_days: number;
  /** 'created' minted (or revived) this line; 'updated' rewrote it. */
  action: 'created' | 'updated';
  /** The agreed wage the line carries - on an update, the *existing* one. */
  wage_amt: number;
  /** How that wage is paid. With `wage_amt` it is what reproduces the money. */
  wage_type: WageType;
  calc_payout: number;
  /** The advance copied off `advance_payment` for this service (v12). */
  adv_amt: number;
  /** Extra paid on top; Manual Payment's column, untouched by this call. */
  extra_amt: number;
  /** calc_payout + extra_amt - adv_amt: what this line actually owes. */
  payable: number;
  /** What was really paid against this line; untouched by this call. */
  actual_payout: number | null;
  /** present_days, calc_payout and the advance as they were before an update. */
  previous: { present_days: number; calc_payout: number; adv_amt: number } | null;
  /**
   * True when the line is no longer priced the way the service is. Not an error
   * and not corrected here - the snapshot is deliberate - but the screen says
   * so, because it explains a calc_payout that looks off.
   */
  wage_changed: boolean;
}

/**
 * A line for a service the Saathi no longer has - renamed, or removed from
 * their form since the month was last worked out.
 */
export interface StalePayoutLine {
  service_name: string;
  /** What the line says is owed, left exactly as it was. */
  calc_payout: number;
  /** Its adjustments, also left as they were (v12). */
  adv_amt: number;
  extra_amt: number;
  actual_payout: number | null;
  /**
   * 'removed' - nothing had been paid against it, so it was tombstoned and no
   * longer counts towards the month. 'kept' - a payment is recorded on it, so
   * it stays: deleting it would destroy the only record of that cash.
   */
  outcome: 'removed' | 'kept';
}

export interface GeneratePayoutResult {
  /** 'created' when the month had no line at all before; 'updated' otherwise. */
  action: 'created' | 'updated';
  emp_name: string;
  month: number;
  year: number;
  present_days: number;
  /** One per live service, in the order the screen lists them. */
  lines: GeneratedPayoutLine[];
  /** Lines for services the Saathi no longer has. Usually empty. */
  stale: StalePayoutLine[];
  /** How many service lines the month now stands on. */
  service_count: number;
  /** The month's totals - the sum of `lines`. */
  wage_amt: number;
  calc_payout: number;
  /** Advances deducted across the month's lines (v12). */
  adv_amt: number;
  /** Extra added across them - not written here, only reported. */
  extra_amt: number;
  /** What the month owes: calc_payout + extra_amt - adv_amt. */
  payable: number;
  /**
   * What has been paid against the month so far, summed over the lines that
   * carry an amount - null when none of them does. Untouched by this call.
   */
  actual_payout: number | null;
  /** The month's totals as they were before, or null when it had no line. */
  previous: { present_days: number; calc_payout: number; adv_amt: number } | null;
  /** True when any line is no longer priced the way its service is. */
  wage_changed: boolean;
}

/**
 * Generate or refresh one Saathi's payout lines for one month.
 *
 * The rule the spec is built around, now applied per service: an existing line
 * keeps its `wage_amt` / `wage_type` snapshot and its `actual_payout`, and only
 * `present_days`, `calc_payout` and `adv_amt` are rewritten. So re-running this
 * after a few more days have been marked brings the calculation up to date
 * without disturbing the wage that was agreed at the time or the amount that
 * was handed over - the two facts this table exists to remember.
 *
 * `adv_amt` joined that rewritten set in v12, and it belongs there rather than
 * with the snapshots: an advance recorded for the month is a fact about the
 * month, and Auto Calculation is where the month is brought up to date. So
 * recording an advance and then generating deducts it; generating first and
 * recording after leaves the sheet showing the older figure until the next run,
 * which is the same "re-generate to refresh" contract the day count already
 * has. `extra_amt` is *not* touched - it is Manual Payment's, like
 * `actual_payout`.
 *
 * A new line takes its wage from the service as it stands today, and leaves
 * `actual_payout` NULL: nothing has been paid yet.
 *
 * A soft-deleted line is revived rather than duplicated, because the tombstone
 * still holds the UNIQUE (emp_id, year, month, service_name) slot - the same
 * reasoning as the attendance upsert.
 *
 * A line whose service has since been renamed or dropped is the one case v9
 * adds, and it cannot be ignored: left alone it would keep contributing to a
 * month that no longer includes it, so the sheet would not add up. If nothing
 * has been paid against it, it is tombstoned - it prices work the Saathi is no
 * longer recorded as doing. If a payment *is* recorded on it, it stays exactly
 * as it is and is reported back, because a tombstone there would destroy the
 * only record of that cash. Either way the amounts on it are never rewritten.
 */
export async function generatePayout(
  input: GeneratePayoutInput,
): Promise<GeneratePayoutResult> {
  const db = await getDb();

  const emp = await db.getFirstAsync<{ name: string; owner_id: string }>(
    'SELECT name, owner_id FROM employees WHERE id = ? AND deleted_at IS NULL',
    input.emp_id,
  );
  if (!emp) throw new Error('That Saathi is no longer in your register.');

  // Since v8 the wage is the Saathi's services, not two columns on their row,
  // and since v9 each of them gets its own line.
  const services = await db.getAllAsync<EmployeeService>(
    `SELECT * FROM employee_services
      WHERE emp_id = ? AND deleted_at IS NULL
      ORDER BY service_name COLLATE NOCASE`,
    input.emp_id,
  );
  if (services.length === 0) {
    throw new Error(
      emp.name +
        ' has no service with a wage on it, so there is nothing to work out. Add one on their' +
        ' details page first.',
    );
  }

  const { year, month } = splitMonth(input.month);
  // Per service since v11 - see `presentDaysInMonth`.
  const daysByService = await presentDaysByService(input.emp_id, input.month);
  // Per service too (v12): the advance is recorded against a named job, so a
  // service with no advance is simply absent from the map and comes out as 0.
  const advByService = await advancesByService(input.emp_id, input.month);

  // Every line for the month, tombstones included: a tombstone still holds its
  // UNIQUE slot, so it has to be found before an INSERT is attempted.
  const existing = await db.getAllAsync<AttendancePayout>(
    'SELECT * FROM attendance_payout WHERE emp_id = ? AND year = ? AND month = ?',
    input.emp_id,
    year,
    month,
  );
  const byService = new Map(existing.map((row) => [row.service_name, row]));
  const liveBefore = existing.filter((row) => row.deleted_at == null);

  const lines: GeneratedPayoutLine[] = [];

  for (const service of services) {
    const presentDays = daysByService.get(service.service_name) ?? 0;
    const row = byService.get(service.service_name);
    // A tombstone is not a line the user can see, so reviving it counts as
    // creating one - and it takes a fresh wage snapshot for the same reason.
    const live = row && row.deleted_at == null ? row : null;

    // An existing line is re-priced off *its own* snapshot, which is the whole
    // point of keeping one: a raise since must not rewrite this month.
    const snapshot = live ?? service;
    const wageAmt = snapshot.wage_amt;
    const wageType = snapshot.wage_type;
    const calcPayout = calcPayoutFor(wageType, wageAmt, presentDays);
    const advAmt = advByService.get(service.service_name) ?? 0;
    // Carried over on an update, because it is Manual Payment's column. A new
    // or revived line has nothing paid on top of it yet.
    const extraAmt = live ? live.extra_amt : 0;

    if (live) {
      // Only the three columns the spec allows. updated_at and pending_sync
      // are left to the touch trigger.
      await db.runAsync(
        `UPDATE attendance_payout
            SET present_days = ?, calc_payout = ?, adv_amt = ?
          WHERE id = ?`,
        presentDays,
        calcPayout,
        advAmt,
        live.id,
      );
    } else if (row) {
      // Revive the tombstone in place: a second line for the same month and
      // service cannot exist, and inserting over it would fail the UNIQUE.
      await db.runAsync(
        `UPDATE attendance_payout
            SET present_days   = ?,
                wage_amt       = ?,
                wage_type      = ?,
                calc_payout    = ?,
                adv_amt        = ?,
                extra_amt      = 0,
                actual_payout  = NULL,
                deleted_at     = NULL
          WHERE id = ?`,
        presentDays,
        wageAmt,
        wageType,
        calcPayout,
        advAmt,
        row.id,
      );
    } else {
      await db.runAsync(
        `INSERT INTO attendance_payout
           (id, owner_id, emp_id, service_name, month, year, present_days, wage_amt,
            wage_type, calc_payout, adv_amt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        emp.owner_id,
        input.emp_id,
        service.service_name,
        month,
        year,
        presentDays,
        wageAmt,
        wageType,
        calcPayout,
        advAmt,
      );
    }

    lines.push({
      service_name: service.service_name,
      present_days: presentDays,
      action: live ? 'updated' : 'created',
      wage_amt: wageAmt,
      wage_type: wageType,
      calc_payout: calcPayout,
      adv_amt: advAmt,
      extra_amt: extraAmt,
      payable: payableFor(calcPayout, advAmt, extraAmt),
      actual_payout: live ? live.actual_payout : null,
      previous: live
        ? {
            present_days: live.present_days,
            calc_payout: live.calc_payout,
            adv_amt: live.adv_amt,
          }
        : null,
      wage_changed: !!live && ratesDiffer(live, service),
    });
  }

  // ---------------------------------------- lines without a service any more
  const wanted = new Set(services.map((s) => s.service_name));
  const stale: StalePayoutLine[] = [];
  for (const row of liveBefore) {
    if (wanted.has(row.service_name)) continue;
    const paid = row.actual_payout != null;
    if (!paid) {
      await db.runAsync(
        "UPDATE attendance_payout SET deleted_at = datetime('now','localtime') WHERE id = ?",
        row.id,
      );
    }
    stale.push({
      service_name: row.service_name,
      calc_payout: row.calc_payout,
      adv_amt: row.adv_amt,
      extra_amt: row.extra_amt,
      actual_payout: row.actual_payout,
      outcome: paid ? 'kept' : 'removed',
    });
  }

  // The month's figures are the sum of its lines - plus any stale line that
  // had to be kept, because that money is still part of what this month cost.
  const kept = stale.filter((s) => s.outcome === 'kept');
  const paidAmounts = [
    ...lines.map((l) => l.actual_payout),
    ...kept.map((s) => s.actual_payout),
  ].filter((a): a is number => a != null);

  const previousLive = liveBefore.length > 0;

  return {
    action: previousLive ? 'updated' : 'created',
    emp_name: emp.name,
    month,
    year,
    // The days the Saathi worked at all, for the banner. Each line's own count
    // is on the line - they differ now that a day is marked per job.
    present_days: await workedDatesInMonth(input.emp_id, input.month),
    lines,
    stale,
    service_count: lines.length,
    wage_amt: round2(sum(lines.map((l) => l.wage_amt))),
    calc_payout: round2(
      sum(lines.map((l) => l.calc_payout)) + sum(kept.map((s) => s.calc_payout)),
    ),
    // A kept stale line's own adjustments count too: that money is still part
    // of what the month cost, which is the whole reason the line survives.
    adv_amt: round2(sum(lines.map((l) => l.adv_amt)) + sum(kept.map((s) => s.adv_amt))),
    extra_amt: round2(
      sum(lines.map((l) => l.extra_amt)) + sum(kept.map((s) => s.extra_amt)),
    ),
    payable: round2(
      sum(lines.map((l) => l.payable)) +
        sum(kept.map((s) => payableFor(s.calc_payout, s.adv_amt, s.extra_amt))),
    ),
    actual_payout: paidAmounts.length > 0 ? round2(sum(paidAmounts)) : null,
    previous: previousLive
      ? {
          // Every line of a month carries the same day count, so the first is
          // the month's. Taken off the stored rows rather than recomputed, so
          // it is what the screen is about to replace.
          present_days: liveBefore[0].present_days,
          calc_payout: round2(sum(liveBefore.map((r) => r.calc_payout))),
          adv_amt: round2(sum(liveBefore.map((r) => r.adv_amt))),
        }
      : null,
    wage_changed: lines.some((l) => l.wage_changed),
  };
}

const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);

/**
 * The refusal Manual Payment is built around: there is nothing to pay against
 * until Auto Calculation has worked the month out.
 *
 * Exported so the screen and the test harness match on the same string rather
 * than each carrying their own copy of the wording.
 */
export const NO_PAYOUT_LINE =
  'There is no payout entry for this Saathi and month yet. Generate it under Auto Calculation first.';

/**
 * The same refusal for one service of a month that *does* have lines - a
 * service added since it was last generated, say. Generating again gives it a
 * line, so the way forward is the same one.
 */
export const noPayoutLineFor = (serviceName: string): string =>
  'There is no payout entry for "' +
  serviceName +
  '" in this month yet. Run Auto Calculation again to add it.';

export interface SetActualPayoutInput {
  emp_id: string;
  /** YYYY-MM, as every other screen carries a month. */
  month: string;
  /** Which service line the money is being recorded against (v9). */
  service_name: string;
  /** Rupees handed over, or null to record that nothing has been paid yet. */
  actual_payout: number | null;
}

export interface SetActualPayoutResult {
  emp_name: string;
  month: number;
  year: number;
  service_name: string;
  /** What the line says is owed - unchanged by this call. */
  calc_payout: number;
  /** Its adjustments, both unchanged by this call (v12). */
  adv_amt: number;
  extra_amt: number;
  /** calc_payout + extra_amt - adv_amt. */
  payable: number;
  present_days: number;
  wage_amt: number;
  /** The amount now recorded. */
  actual_payout: number | null;
  /** What the line held before, so the screen can say what it replaced. */
  previous: number | null;
}

/**
 * Record what was actually handed over for one Saathi, one month and one
 * service.
 *
 * The spec's hard rule is the refusal: a month with no entry is not paid into.
 * That is not defensive programming for its own sake - an upsert here would
 * mint a line with no `present_days` and no wage snapshot behind it, so the
 * register would hold a payment that no attendance can account for. Generating
 * the line first is what ties the money to the days worked.
 *
 * A soft-deleted line counts as absent for the same reason it does in
 * `listPayoutLines`: the household owner removed it, and writing a payment
 * into a tombstone would resurrect it as a half-row. Re-generating under Auto
 * Calculation revives it properly, with a fresh wage snapshot.
 *
 * Only `actual_payout` is written. `present_days`, `wage_amt`, `wage_type` and
 * `calc_payout` are what the month was calculated from and are left exactly as
 * they are, so recording a payment can never restate what was owed.
 * `updated_at` and `pending_sync` are left to the touch trigger, which is what
 * queues the row for the cloud.
 */
export async function setActualPayout(
  input: SetActualPayoutInput,
): Promise<SetActualPayoutResult> {
  const db = await getDb();
  const { year, month } = splitMonth(input.month);

  // Checked before anything is read: a NaN that reached the column would pass
  // the `>= 0` CHECK (SQLite compares NaN as NULL) and land as "not paid yet",
  // silently turning a typo into a cleared payment.
  assertAmount(input.actual_payout);

  const emp = await db.getFirstAsync<{ name: string }>(
    'SELECT name FROM employees WHERE id = ? AND deleted_at IS NULL',
    input.emp_id,
  );
  if (!emp) throw new Error('That Saathi is no longer in your register.');

  const lines = await db.getAllAsync<AttendancePayout>(
    `SELECT * FROM attendance_payout
      WHERE emp_id = ? AND year = ? AND month = ? AND deleted_at IS NULL`,
    input.emp_id,
    year,
    month,
  );
  if (lines.length === 0) throw new Error(NO_PAYOUT_LINE);

  const line = lines.find((l) => l.service_name === input.service_name);
  if (!line) throw new Error(noPayoutLineFor(input.service_name));

  const amount = input.actual_payout == null ? null : round2(input.actual_payout);

  await db.runAsync(
    'UPDATE attendance_payout SET actual_payout = ? WHERE id = ?',
    amount,
    line.id,
  );

  return {
    emp_name: emp.name,
    month,
    year,
    service_name: line.service_name,
    calc_payout: line.calc_payout,
    adv_amt: line.adv_amt,
    extra_amt: line.extra_amt,
    payable: payableFor(line.calc_payout, line.adv_amt, line.extra_amt),
    present_days: line.present_days,
    wage_amt: line.wage_amt,
    actual_payout: amount,
    previous: line.actual_payout,
  };
}

/** One service's amounts, as the Manual Payment sheet submits them. */
export interface PayoutPayment {
  service_name: string;
  /** Rupees handed over, or null for "not paid yet". */
  actual_payout: number | null;
  /**
   * Rupees paid on top of the calculation (v12) - a festival bonus, a rounding
   * up. Omitted leaves the stored figure alone, which is what lets a caller
   * that only knows about payments keep working unchanged.
   */
  extra_amt?: number;
}

export interface SetActualPayoutsInput {
  emp_id: string;
  month: string;
  payments: PayoutPayment[];
}

export interface SetActualPayoutsResult {
  emp_name: string;
  month: number;
  year: number;
  lines: Array<{
    service_name: string;
    calc_payout: number;
    /** The advance Auto Calculation put on the line; not written here. */
    adv_amt: number;
    /** The extra now recorded against it (v12). */
    extra_amt: number;
    /** calc_payout + extra_amt - adv_amt, after the save. */
    payable: number;
    actual_payout: number | null;
    previous: number | null;
  }>;
  /** The month's totals after the save. */
  calc_total: number;
  /** Advances carried on the month's lines - read, never written here. */
  adv_total: number;
  /** Extra recorded across them after the save. */
  extra_total: number;
  /** What the month owes after the save: calc + extra - advance. */
  payable_total: number;
  actual_total: number | null;
  /** What was recorded against the month before it, for the banner. */
  previous_total: number | null;
  /** How many lines the save actually changed. */
  changed: number;
}

/**
 * Record a whole month's payments at once - what Manual Payment's Save does,
 * now that a month is a sheet of service lines rather than a single amount.
 *
 * Since v12 it writes `extra_amt` beside `actual_payout`, because both are
 * decided at the moment of paying and a household that rounds a payment up is
 * doing one thing, not two. `adv_amt` stays Auto Calculation's and is only read
 * back here, so recording cash can never alter the advance the month was priced
 * against.
 *
 * Every amount is validated and every named line is found *before* anything is
 * written. A sheet that half-saved would leave a household looking at a month
 * whose total is neither what they paid nor what they owed, with no way to tell
 * which half landed - so a bad figure in the last row has to stop the first row
 * from being written.
 *
 * Lines the sheet does not name are left alone rather than cleared: a service
 * added since the month was generated has no line to write to, and silently
 * blanking the ones that do exist would be the opposite of what Save means.
 */
export async function setActualPayouts(
  input: SetActualPayoutsInput,
): Promise<SetActualPayoutsResult> {
  const db = await getDb();
  const { year, month } = splitMonth(input.month);

  for (const p of input.payments) {
    assertAmount(p.actual_payout);
    // Extra is not nullable - "no extra" is an extra of nothing - so it is
    // checked as a plain amount when the sheet sends one.
    if (p.extra_amt !== undefined) assertAmount(p.extra_amt);
  }

  const emp = await db.getFirstAsync<{ name: string }>(
    'SELECT name FROM employees WHERE id = ? AND deleted_at IS NULL',
    input.emp_id,
  );
  if (!emp) throw new Error('That Saathi is no longer in your register.');

  const lines = await db.getAllAsync<AttendancePayout>(
    `SELECT * FROM attendance_payout
      WHERE emp_id = ? AND year = ? AND month = ? AND deleted_at IS NULL
      ORDER BY service_name COLLATE NOCASE`,
    input.emp_id,
    year,
    month,
  );
  if (lines.length === 0) throw new Error(NO_PAYOUT_LINE);

  const byService = new Map(lines.map((l) => [l.service_name, l]));
  const planned: Array<{
    line: AttendancePayout;
    amount: number | null;
    /** The extra to store - the line's own figure when the sheet omitted it. */
    extra: number;
  }> = [];
  for (const p of input.payments) {
    const line = byService.get(p.service_name);
    if (!line) throw new Error(noPayoutLineFor(p.service_name));
    planned.push({
      line,
      amount: p.actual_payout == null ? null : round2(p.actual_payout),
      extra: p.extra_amt === undefined ? line.extra_amt : round2(p.extra_amt),
    });
  }

  let changed = 0;
  for (const { line, amount, extra } of planned) {
    // An unchanged row is skipped rather than rewritten: the touch trigger
    // would queue it for the cloud and push a write that says nothing. Both
    // columns have to match for that to hold, now that the save writes two.
    if (sameAmount(line.actual_payout, amount) && sameAmount(line.extra_amt, extra)) {
      continue;
    }
    await db.runAsync(
      'UPDATE attendance_payout SET actual_payout = ?, extra_amt = ? WHERE id = ?',
      amount,
      extra,
      line.id,
    );
    changed += 1;
  }

  const saved = new Map(planned.map((p) => [p.line.service_name, p]));
  const after = lines.map((l) => {
    const write = saved.get(l.service_name);
    const extra = write ? write.extra : l.extra_amt;
    return {
      service_name: l.service_name,
      calc_payout: l.calc_payout,
      adv_amt: l.adv_amt,
      extra_amt: extra,
      payable: payableFor(l.calc_payout, l.adv_amt, extra),
      actual_payout: write ? write.amount : l.actual_payout,
      previous: l.actual_payout,
    };
  });

  return {
    emp_name: emp.name,
    month,
    year,
    lines: after,
    calc_total: round2(sum(lines.map((l) => l.calc_payout))),
    adv_total: round2(sum(lines.map((l) => l.adv_amt))),
    extra_total: round2(sum(after.map((l) => l.extra_amt))),
    payable_total: round2(sum(after.map((l) => l.payable))),
    actual_total: total(after.map((l) => l.actual_payout)),
    previous_total: total(lines.map((l) => l.actual_payout)),
    changed,
  };
}

/**
 * Null is a real value here, and not the same fact as zero: one says nothing
 * has been handed over, the other says nothing is owed. So a month where
 * nothing at all is recorded totals to null rather than to 0.
 */
const total = (amounts: Array<number | null>): number | null => {
  const given = amounts.filter((a): a is number => a != null);
  return given.length > 0 ? round2(sum(given)) : null;
};

const sameAmount = (a: number | null, b: number | null): boolean =>
  a == null || b == null ? a === b : Math.abs(a - b) < 0.005;

/** Rejects an amount before it can reach the column. See `setActualPayout`. */
function assertAmount(amount: number | null): void {
  if (amount == null) return;
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('That amount could not be read. Enter the rupees that were handed over.');
  }
}

/** One row of the Payment sheet - a service and what the month makes of it. */
export interface PayoutSheetRow {
  service_name: string;
  /** Worked days marked against this service in the month (v11). */
  present_days: number;
  /** The stored line, or null when this service has no line for the month yet. */
  line: AttendancePayout | null;
  /** The live service, or null when the line prices work no longer on record. */
  service: EmployeeService | null;
  /** The agreed wage: the line's snapshot where there is one, else the service's. */
  wage_amt: number;
  /** How it is paid, from the same place `wage_amt` came from. */
  wage_type: WageType;
  /** What a day of this service is worth, at the pair the row is priced at. */
  rate_per_day: number;
  /** What Generate would write for this row, from the days worked now. */
  calc_payout: number;
  /** What the stored line says, or null when there is none yet. */
  stored_calc_payout: number | null;
  /**
   * The advance recorded against this service for the month (v12).
   *
   * Taken from the stored line where there is one, so the sheet shows the
   * advance the month was actually priced against. On a row with no line yet it
   * is what `advance_payment` holds, which is what Generate would write.
   */
  adv_amt: number;
  /** The advance the line itself carries, or null when it has no line. */
  stored_adv_amt: number | null;
  /** What `advance_payment` holds for this service today - what a run would use. */
  recorded_adv_amt: number;
  /** Extra paid on top of the calculation; 0 until Manual Payment records one. */
  extra_amt: number;
  /** What this row owes: `calc_payout` + `extra_amt` - `adv_amt`. */
  payable: number;
  actual_payout: number | null;
  /** True when the line's stored rate differs from what the service prices today. */
  wage_changed: boolean;
  /**
   * True when the advance has been recorded or changed since the line was
   * generated, so the sheet is deducting an older figure. Not an error - the
   * snapshot is deliberate - but the screen says so, because re-generating is
   * what brings it up to date.
   */
  adv_changed: boolean;
  /**
   * True when there is a line but no service behind it any more. Its amounts
   * are shown as they stand and never re-priced; the next Generate removes it
   * unless a payment is recorded on it.
   */
  stale: boolean;
}

/**
 * The whole Payment sheet for one (Saathi, month): one row per service, the
 * stored lines merged with the services as they stand now.
 *
 * Both Payment screens read this. Auto Calculation shows what Generate would
 * write beside what is stored; Manual Payment shows what is owed beside what
 * has been paid. Neither re-derives the arithmetic - `calc_payout` here comes
 * from the same functions the writer uses, so a preview cannot drift from the
 * row it is previewing.
 */
export interface PayoutSheet {
  /**
   * Days the Saathi was worked at all this month, whichever job carried the
   * mark. A header figure only - every row is priced on its own count, which
   * is what `PayoutSheetRow.present_days` carries.
   */
  present_days: number;
  rows: PayoutSheetRow[];
  /** What Generate would write for the month - the sum over the rows. */
  calc_total: number;
  /** What the stored lines say is owed, or null when the month has none. */
  stored_calc_total: number | null;
  /** Advances across the rows (v12) - the sum of `PayoutSheetRow.adv_amt`. */
  adv_total: number;
  /** Extra recorded across them. */
  extra_total: number;
  /** What the month owes: `calc_total` + `extra_total` - `adv_total`. */
  payable_total: number;
  /** What has been paid against the month, or null when nothing has. */
  actual_total: number | null;
  /** True when the month already has at least one live line. */
  has_lines: boolean;
}

export async function payoutSheet(empId: string, month: string): Promise<PayoutSheet> {
  const db = await getDb();
  const { year, month: m } = splitMonth(month);

  const [services, lines, daysByService, advByService, workedDates] = await Promise.all([
    db.getAllAsync<EmployeeService>(
      `SELECT * FROM employee_services
        WHERE emp_id = ? AND deleted_at IS NULL
        ORDER BY service_name COLLATE NOCASE`,
      empId,
    ),
    db.getAllAsync<AttendancePayout>(
      `SELECT * FROM attendance_payout
        WHERE emp_id = ? AND year = ? AND month = ? AND deleted_at IS NULL
        ORDER BY service_name COLLATE NOCASE`,
      empId,
      year,
      m,
    ),
    presentDaysByService(empId, month),
    // v12. Read even when the month has lines, so a row whose service has no
    // line yet can still show the advance Generate would put on it.
    advancesByService(empId, month),
    workedDatesInMonth(empId, month),
  ]);

  const byService = new Map(lines.map((l) => [l.service_name, l]));
  const rows: PayoutSheetRow[] = services.map((service) => {
    const line = byService.get(service.service_name) ?? null;
    const presentDays = daysByService.get(service.service_name) ?? 0;
    // An existing line is priced off its own snapshot, because that is what a
    // re-run would recalculate from. See `generatePayout`.
    const snapshot = line ?? service;
    const calcPayout = calcPayoutFor(snapshot.wage_type, snapshot.wage_amt, presentDays);
    // The line's own advance where there is one, so the sheet shows what the
    // month was priced against rather than what a fresh run would price it
    // against. The two differ exactly when an advance has been recorded or
    // changed since - which is what `adv_changed` is for.
    const recorded = advByService.get(service.service_name) ?? 0;
    const advAmt = line ? line.adv_amt : recorded;
    const extraAmt = line ? line.extra_amt : 0;
    return {
      service_name: service.service_name,
      present_days: presentDays,
      line,
      service,
      wage_amt: snapshot.wage_amt,
      wage_type: snapshot.wage_type,
      rate_per_day: serviceRatePerDay(snapshot.wage_type, snapshot.wage_amt),
      calc_payout: calcPayout,
      stored_calc_payout: line ? line.calc_payout : null,
      adv_amt: advAmt,
      stored_adv_amt: line ? line.adv_amt : null,
      recorded_adv_amt: recorded,
      extra_amt: extraAmt,
      payable: payableFor(calcPayout, advAmt, extraAmt),
      actual_payout: line ? line.actual_payout : null,
      wage_changed: !!line && ratesDiffer(line, service),
      adv_changed: !!line && Math.abs(line.adv_amt - recorded) > 0.005,
      stale: false,
    };
  });

  // A line whose service is gone is shown last and exactly as it stands: it is
  // not re-priced, because the Saathi is no longer recorded as doing the work.
  // Its own snapshot still says what it was priced at, which is why the row can
  // be shown in full rather than as a gap.
  const named = new Set(services.map((s) => s.service_name));
  for (const line of lines) {
    if (named.has(line.service_name)) continue;
    rows.push({
      service_name: line.service_name,
      // Its own stored count: there is no live service to re-read days for.
      present_days: line.present_days,
      line,
      service: null,
      wage_amt: line.wage_amt,
      wage_type: line.wage_type,
      rate_per_day: serviceRatePerDay(line.wage_type, line.wage_amt),
      calc_payout: line.calc_payout,
      stored_calc_payout: line.calc_payout,
      adv_amt: line.adv_amt,
      stored_adv_amt: line.adv_amt,
      recorded_adv_amt: line.adv_amt,
      extra_amt: line.extra_amt,
      payable: payableFor(line.calc_payout, line.adv_amt, line.extra_amt),
      actual_payout: line.actual_payout,
      wage_changed: false,
      adv_changed: false,
      stale: true,
    });
  }

  return {
    present_days: workedDates,
    rows,
    // A stale row's calc is counted as it stands, not re-priced: until the
    // next Generate decides its fate it is still part of what the month owes.
    calc_total: round2(sum(rows.map((r) => r.calc_payout))),
    stored_calc_total:
      lines.length > 0 ? round2(sum(lines.map((l) => l.calc_payout))) : null,
    adv_total: round2(sum(rows.map((r) => r.adv_amt))),
    extra_total: round2(sum(rows.map((r) => r.extra_amt))),
    payable_total: round2(sum(rows.map((r) => r.payable))),
    actual_total: total(lines.map((l) => l.actual_payout)),
    has_lines: lines.length > 0,
  };
}

/**
 * Worked days for one Saathi in one month, straight off `attendance`.
 *
 * Deleted entries are excluded, so a day that was removed stops counting the
 * next time the payout is generated.
 */
export async function presentDaysInMonth(
  empId: string,
  month: string,
  serviceName?: string,
): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ days: number }>(
    `SELECT ${WORKED_DAYS_SQL}
     FROM attendance
     WHERE emp_id = ? AND date BETWEEN ? AND ? AND deleted_at IS NULL
       ${serviceName == null ? '' : 'AND service_name = ?'}`,
    ...([empId, monthStart(month), monthEnd(month)] as string[]).concat(
      serviceName == null ? [] : [serviceName],
    ),
  );
  return round2(row?.days ?? 0);
}

/**
 * Worked days per service for one month, keyed by service name.
 *
 * One query rather than one per service: a month's sheet asks for every line at
 * once, and a Saathi with four jobs would otherwise fan out into four reads of
 * the same table.
 */
export async function presentDaysByService(
  empId: string,
  month: string,
): Promise<Map<string, number>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ service_name: string; days: number }>(
    `SELECT service_name, ${WORKED_DAYS_SQL}
     FROM attendance
     WHERE emp_id = ? AND date BETWEEN ? AND ? AND deleted_at IS NULL
     GROUP BY service_name`,
    empId,
    monthStart(month),
    monthEnd(month),
  );
  return new Map(rows.map((r) => [r.service_name, round2(r.days)]));
}

/**
 * Days the Saathi was worked at all that month, however many jobs carried the
 * mark - the figure a header shows beside their name. Not what any line is
 * priced on: that is the line's own service days.
 */
export async function workedDatesInMonth(empId: string, month: string): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ days: number }>(
    `SELECT COUNT(DISTINCT date) AS days FROM attendance
      WHERE emp_id = ? AND date BETWEEN ? AND ? AND deleted_at IS NULL
        AND status IN ('Present','WFH','Half-day')`,
    empId,
    monthStart(month),
    monthEnd(month),
  );
  return row?.days ?? 0;
}

/**
 * The live payout lines for one (Saathi, month) - one per service, empty when
 * the month has not been worked out yet.
 */
export async function listPayoutLines(
  empId: string,
  month: string,
): Promise<AttendancePayout[]> {
  const db = await getDb();
  const { year, month: m } = splitMonth(month);
  return db.getAllAsync<AttendancePayout>(
    `SELECT * FROM attendance_payout
      WHERE emp_id = ? AND year = ? AND month = ? AND deleted_at IS NULL
      ORDER BY service_name COLLATE NOCASE`,
    empId,
    year,
    m,
  );
}

/** One service's payout line for one month, or null when it has none. */
export async function getPayoutLine(
  empId: string,
  month: string,
  serviceName: string,
): Promise<AttendancePayout | null> {
  const db = await getDb();
  const { year, month: m } = splitMonth(month);
  return db.getFirstAsync<AttendancePayout>(
    `SELECT * FROM attendance_payout
      WHERE emp_id = ? AND year = ? AND month = ? AND service_name = ?
        AND deleted_at IS NULL`,
    empId,
    year,
    m,
    serviceName,
  );
}

