import { randomUUID } from 'expo-crypto';
import { getDb } from '../client';
import {
  daysBetween,
  listDates,
  monthEnd,
  monthStart,
  prettyMonth,
  today,
} from '../../utils/date';
import { MAX_BIWEEKLY_PRESENT_DAYS } from '../../types/attendance';
import type {
  Attendance,
  AttendanceStatus,
  AttendanceWithEmployee,
  Employee,
  NewAttendance,
  WageType,
} from '../../types/attendance';

/**
 * Both soft-delete clauses live in this constant rather than in each caller's
 * WHERE: since v2 a delete only stamps `deleted_at`, and a single read that
 * forgets the clause makes a deleted entry reappear. Callers append their own
 * conditions with AND, so there is no way to start a WHERE that omits it.
 */
const JOINED_SELECT = `
  SELECT a.*, e.name AS emp_name, e.status AS emp_status,
         COALESCE(sv.wage_total, 0) AS wage_total,
         COALESCE(sv.wage_types, '') AS wage_types
  FROM attendance a
  JOIN employees e ON e.id = a.emp_id AND e.deleted_at IS NULL
  LEFT JOIN (
    SELECT emp_id,
           COALESCE(SUM(wage_amt), 0)       AS wage_total,
           GROUP_CONCAT(DISTINCT wage_type) AS wage_types
      FROM employee_services
     WHERE deleted_at IS NULL
     GROUP BY emp_id
  ) sv ON sv.emp_id = a.emp_id
  WHERE a.deleted_at IS NULL`;

/** The owner every attendance row inherits, so no caller can mis-stamp one. */
async function ownerOfEmployee(empId: string): Promise<string> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ owner_id: string }>(
    'SELECT owner_id FROM employees WHERE id = ? AND deleted_at IS NULL',
    empId,
  );
  if (!row) throw new Error('That Saathi is no longer in your register.');
  return row.owner_id;
}

/**
 * Inserts or updates the single row that exists per (Saathi, date).
 * The UNIQUE(emp_id, date, service_name) constraint makes this safe to call
 * repeatedly, so the manual-entry form never creates duplicates for the same
 * day and job. One call writes one service's mark; `markServicesOn` is the
 * form's entry point, which fans a day out over the services it was given.
 *
 * `deleted_at = NULL` in the conflict branch is what lets a day be marked
 * again after it was deleted - otherwise the soft-deleted row would win the
 * conflict and the new mark would vanish. `pending_sync` is set explicitly
 * because this statement writes `updated_at` itself, which makes the touch
 * trigger's WHEN guard skip it.
 */
export async function upsertAttendance(entry: NewAttendance): Promise<string> {
  const db = await getDb();
  const ownerId = await ownerOfEmployee(entry.emp_id);
  const id = randomUUID();

  await db.runAsync(
    `INSERT INTO attendance
       (id, owner_id, emp_id, service_name, date, time_in, time_out, status, remarks,
        entry_type, entered_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(emp_id, date, service_name) DO UPDATE SET
       time_in      = excluded.time_in,
       time_out     = excluded.time_out,
       status       = excluded.status,
       remarks      = excluded.remarks,
       entry_type   = excluded.entry_type,
       entered_by   = excluded.entered_by,
       deleted_at   = NULL,
       pending_sync = 1,
       updated_at   = datetime('now','localtime')`,
    id,
    ownerId,
    entry.emp_id,
    entry.service_name,
    entry.date,
    entry.time_in,
    entry.time_out,
    entry.status,
    entry.remarks,
    entry.entry_type ?? 'manual',
    entry.entered_by,
  );

  // On the conflict path the surviving row keeps its original id, so the id
  // that was minted above is not necessarily the row's.
  const row = await db.getFirstAsync<{ id: string }>(
    'SELECT id FROM attendance WHERE emp_id = ? AND date = ? AND service_name = ?',
    entry.emp_id,
    entry.date,
    entry.service_name,
  );
  return row?.id ?? id;
}

/** One day's mark, before it is spread over the services it applies to. */
export type DayMarkInput = Omit<NewAttendance, 'service_name'> & {
  /**
   * Which services the mark is for. Omitted or empty means *every* service
   * eligible on that date - the spec's default, and what the Add Hajari
   * checkboxes submit when they are all left ticked.
   */
  service_names?: string[];
};

/**
 * Mark one day for one Saathi across several services - what Add Hajari saves.
 *
 * Since v11 a day is one row per job, so a form that marks "Present on the
 * 5th" has to say which jobs it means. Leaving that out is the common case and
 * means all of them: a household marking a day is almost never saying the
 * Saathi did one job and skipped another, and making them tick three boxes to
 * express the obvious would be a worse form.
 *
 * One transaction, so a day is never half-marked - and each row goes through
 * `upsertAttendance`, so the never-overwrite guarantees and the conflict
 * handling live in one statement rather than two.
 *
 * A service that is no longer eligible on that date is refused rather than
 * silently dropped: a form offering a box that saves nothing is worse than one
 * that says why.
 */
export async function markServicesOn(input: DayMarkInput): Promise<string[]> {
  const db = await getDb();
  const eligible = await eligibleServicesOn(input.emp_id, input.date);
  if (eligible.length === 0) {
    throw new Error(
      'This Saathi has no service running on that date, so there is nothing to mark. Check' +
        ' their Kaam From and Kaam Till dates on the Saathi page.',
    );
  }

  const names =
    input.service_names && input.service_names.length > 0
      ? input.service_names
      : eligible.map((s) => s.service_name);

  const allowed = new Set(eligible.map((s) => s.service_name));
  for (const name of names) {
    if (!allowed.has(name)) {
      throw new Error(
        name + ' is not running on that date, so it cannot be marked. Pick another service.',
      );
    }
  }

  const ids: string[] = [];
  await db.withTransactionAsync(async () => {
    for (const service_name of names) {
      ids.push(await upsertAttendance({ ...input, service_name }));
    }
  });
  return ids;
}

/**
 * Marks several Saathis on the same date in one transaction (bulk "Mark all").
 *
 * Every service each of them has that day, since no per-service choice can be
 * expressed in a bulk tap - the same default `markServicesOn` applies when the
 * form leaves the boxes ticked.
 */
export async function bulkMark(
  date: string,
  empIds: string[],
  status: AttendanceStatus,
  enteredBy: string | null,
): Promise<void> {
  if (empIds.length === 0) return;
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    for (const empId of empIds) {
      const eligible = await eligibleServicesOn(empId, date);
      for (const service of eligible) {
        await upsertAttendance({
          emp_id: empId,
          service_name: service.service_name,
          date,
          time_in: null,
          time_out: null,
          status,
          remarks: null,
          entered_by: enteredBy,
          entry_type: 'manual',
        });
      }
    }
  });
}

export interface AutoMarkInput {
  emp_id: string;
  /** Which job the days belong to (v11). */
  service_name: string;
  /** Inclusive window, both YYYY-MM-DD. */
  from: string;
  to: string;
  status: AttendanceStatus;
  entered_by: string | null;
  remarks?: string | null;
}

/** What Auto Hajari did: fresh rows written, and days it left alone. */
export interface AutoMarkResult {
  added: number;
  skipped: number;
}

/**
 * Stamps one status on every *unmarked* day of a window for a single Saathi -
 * the Auto Hajari save.
 *
 * Not the upsert the manual form uses: a bulk run must never overwrite an
 * entry someone made by hand, so a day that already has a row is left exactly
 * as it is and only counted as skipped. The conflict clause - not the
 * pre-count - is what guarantees that, so nothing can slip through between
 * reading and writing. The whole window is one transaction, so a failure
 * part-way leaves the register untouched.
 *
 * The conflict branch is guarded by `WHERE attendance.deleted_at IS NOT NULL`,
 * which makes it revive a deleted day and still do nothing to a live one. A
 * plain DO NOTHING would count a soft-deleted day as already marked and skip
 * it forever.
 *
 * Every row it writes is stamped `entry_type = 'auto'` (v6), the revived ones
 * included - the day came from a generated run either way, and leaving a
 * revived row's old 'manual' in place would claim somebody marked it by hand.
 */
export async function autoMarkRange(input: AutoMarkInput): Promise<AutoMarkResult> {
  return markDays({ ...input, dates: listDates(input.from, input.to) });
}

interface MarkDaysInput extends Omit<AutoMarkInput, 'from' | 'to'> {
  /** The exact days to stamp, YYYY-MM-DD. Need not be contiguous. */
  dates: string[];
  /** Which job the days belong to (v11). */
  service_name: string;
}

/**
 * The statement behind `autoMarkRange`, taking a list of days rather than a
 * window.
 *
 * Auto Hajari needs the list form since v10: a Saathi who cooked until May and
 * started the laundry in October has a gap in between, and no day of that gap
 * is theirs to be Present on. Everything the window form promised holds here
 * unchanged, because it is the same INSERT - which is the point of there being
 * only one.
 */
async function markDays(input: MarkDaysInput): Promise<AutoMarkResult> {
  const dates = input.dates;
  if (dates.length === 0) return { added: 0, skipped: 0 };

  const db = await getDb();
  const ownerId = await ownerOfEmployee(input.emp_id);
  let added = 0;

  await db.withTransactionAsync(async () => {
    for (const date of dates) {
      const res = await db.runAsync(
        `INSERT INTO attendance
           (id, owner_id, emp_id, service_name, date, time_in, time_out, status, remarks,
            entry_type, entered_by)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'auto', ?)
         ON CONFLICT(emp_id, date, service_name) DO UPDATE SET
           status       = excluded.status,
           remarks      = excluded.remarks,
           entry_type   = excluded.entry_type,
           entered_by   = excluded.entered_by,
           deleted_at   = NULL,
           pending_sync = 1,
           updated_at   = datetime('now','localtime')
         WHERE attendance.deleted_at IS NOT NULL`,
        randomUUID(),
        ownerId,
        input.emp_id,
        input.service_name,
        date,
        input.status,
        input.remarks ?? null,
        input.entered_by,
      );
      added += res.changes;
    }
  });

  return { added, skipped: dates.length - added };
}

/** An empty date column is as good as no date - the same guard `listUnmarkedOn` uses. */
const orNull = (d: string | null): string | null => (d && d.length > 0 ? d : null);

/** One of a Saathi's services, as the marking paths need it. */
export interface EligibleService {
  service_name: string;
  wage_type: WageType;
  start_date: string | null;
  end_date: string | null;
}

/**
 * The services a Saathi can be marked for on one date: live, and with a Kaam
 * period that covers the day.
 *
 * This is the list the Add Hajari checkboxes render and the list the writers
 * fall back to when no service is named, so "eligible" means one thing across
 * the app. Ordered by name, like every other service list, so the checkboxes
 * do not reshuffle between loads.
 */
export async function eligibleServicesOn(
  empId: string,
  date: string,
): Promise<EligibleService[]> {
  const db = await getDb();
  return db.getAllAsync<EligibleService>(
    `SELECT service_name, wage_type, start_date, end_date
       FROM employee_services
      WHERE emp_id = ? AND deleted_at IS NULL
        AND (start_date IS NULL OR start_date = '' OR start_date <= ?)
        AND (end_date   IS NULL OR end_date   = '' OR end_date   >= ?)
      ORDER BY service_name COLLATE NOCASE`,
    empId,
    date,
    date,
  );
}

export interface AutoMonthInput {
  emp_id: string;
  /** YYYY-MM - the month the user picked on the Auto Hajari screen. */
  month: string;
  entered_by: string | null;
  /**
   * Which services to generate for (v11). Omitted or empty means every service
   * eligible that month - the spec's default, and what the screen submits when
   * all its boxes are left ticked.
   */
  service_names?: string[];
}

/** What Auto Hajari did to one service's month. */
export interface AutoMonthServiceResult extends AutoMarkResult {
  service_name: string;
  wage_type: WageType;
  /** First and last day written; '' when the service had no eligible day. */
  from: string;
  to: string;
  /** How many days were eligible - not the span, since a window can be cut. */
  days: number;
  /** Set when the Kaam period, today, or the Bi-weekly ceiling cut the month. */
  trimmed: boolean;
  /** Set when the 15-day Bi-weekly ceiling is what cut it. */
  capped: boolean;
  /** Why this service was left out entirely, or null when it was generated. */
  skipped_reason: string | null;
}

export interface AutoMonthResult {
  emp_name: string;
  /** One per service the run considered, in the order the screen lists them. */
  services: AutoMonthServiceResult[];
  /** Totals across the services: rows written, and days left as they were. */
  added: number;
  skipped: number;
}

/**
 * What a run would do, worked out without writing anything.
 *
 * Auto Hajari needs this twice over: the screen has to disable Generate and say
 * why *before* a tap, and `autoMarkMonthPresent` has to refuse the same cases
 * however the call arrives. Two copies of the rules would drift, so there is
 * one - the writer runs the plan and throws whatever it blocked on.
 */
export interface AutoMonthServicePlan {
  service_name: string;
  wage_type: WageType;
  /** The exact days to mark. Need not be contiguous - a window can have gaps. */
  dates: string[];
  /** First and last of those days; '' when there are none. */
  from: string;
  to: string;
  /** How many of them have no entry yet - exactly what this run would add. */
  would_add: number;
  /** Set when the Kaam period, today, or the ceiling narrowed the month. */
  trimmed: boolean;
  /** Set when the Bi-weekly ceiling is what narrowed it. */
  capped: boolean;
  /** Worked days already marked for this service this month. */
  worked_so_far: number;
  /**
   * Why this service cannot be generated for, or null when it can. A reason
   * here is not a refusal of the whole run: the other services still go.
   */
  skipped_reason: string | null;
}

export interface AutoMonthPlan {
  emp_name: string;
  /** The refusal for the whole run, ready to show, or null to proceed. */
  blocked: string | null;
  /** One per service considered - including the ones carrying a `skipped`. */
  services: AutoMonthServicePlan[];
  /** Days that would be marked, summed over the services that will run. */
  would_add: number;
}

interface ServiceRow {
  service_name: string;
  wage_type: WageType;
  start_date: string | null;
  end_date: string | null;
}

/** True when this one service covers the day. '' and null both mean open. */
const serviceCovers = (s: ServiceRow, date: string): boolean => {
  const from = orNull(s.start_date);
  const till = orNull(s.end_date);
  return (!from || from <= date) && (!till || till >= date);
};

export async function planAutoMonth(input: AutoMonthInput): Promise<AutoMonthPlan> {
  const db = await getDb();

  const emp = await db.getFirstAsync<{ name: string }>(
    'SELECT name FROM employees WHERE id = ? AND deleted_at IS NULL',
    input.emp_id,
  );
  if (!emp) throw new Error('That Saathi is no longer in your register.');

  const refuse = (message: string): AutoMonthPlan => ({
    emp_name: emp.name,
    blocked: message,
    services: [],
    would_add: 0,
  });

  const all = await db.getAllAsync<ServiceRow>(
    `SELECT service_name, wage_type, start_date, end_date FROM employee_services
      WHERE emp_id = ? AND deleted_at IS NULL
      ORDER BY service_name COLLATE NOCASE`,
    input.emp_id,
  );
  if (all.length === 0) {
    return refuse(
      emp.name +
        ' has no service with a wage on it yet, so there is no wage to assume days against.' +
        ' Add one on their details page first.',
    );
  }

  // No choice is every service - see `AutoMonthInput.service_names`.
  const asked =
    input.service_names && input.service_names.length > 0
      ? input.service_names
      : all.map((s) => s.service_name);

  const byName = new Map(all.map((s) => [s.service_name, s]));
  for (const name of asked) {
    if (!byName.has(name)) {
      return refuse(name + ' is not one of ' + emp.name + "'s services any more.");
    }
  }

  const monthFrom = monthStart(input.month);
  const monthTo = monthEnd(input.month);
  const now = today();
  // Never past today, because no part of the app lets a future day be marked.
  const lastDay = monthTo > now ? now : monthTo;
  const monthDays = lastDay < monthFrom ? [] : listDates(monthFrom, lastDay);

  const services: AutoMonthServicePlan[] = [];

  for (const name of asked) {
    const service = byName.get(name) as ServiceRow;
    const workedSoFar = await workedDaysForService(input.emp_id, input.month, name);

    // The gate, now per service rather than per Saathi: Auto Hajari assumes
    // days nobody observed, which is defensible only when the wage does not
    // depend on the count. Monthly and Bi-weekly are fixed amounts for fixed
    // periods. Rokadi is not - an assumed day there is money - so that service
    // is left out while the others still generate.
    if (service.wage_type === 'Rokadi') {
      services.push({
        service_name: name,
        wage_type: service.wage_type,
        dates: [],
        from: '',
        to: '',
        would_add: 0,
        trimmed: false,
        capped: false,
        worked_so_far: workedSoFar,
        skipped_reason:
          'Paid Rokadi - for the days actually worked, so those have to be marked on the' +
          ' Hajari form.',
      });
      continue;
    }

    // Days inside this service's own Kaam period. Per day rather than a span,
    // so a window that opens part-way through the month cuts exactly where it
    // says it does.
    let dates = monthDays.filter((d) => serviceCovers(service, d));
    let capped = false;

    // The Bi-weekly ceiling: a fortnight's wage covers 15 days, so a month
    // cannot hold more present days than that for this service. The first 15
    // eligible days are taken and the rest left to the Hajari form, which is
    // the half of the month a bi-weekly period actually pays for. Days already
    // marked count towards it, so a second run cannot walk the month past 15.
    if (service.wage_type === 'Bi-weekly') {
      const room = Math.max(0, MAX_BIWEEKLY_PRESENT_DAYS - workedSoFar);
      const marked = await markedDatesForService(input.emp_id, monthFrom, lastDay, name);
      const fresh = dates.filter((d) => !marked.has(d));
      if (fresh.length > room) {
        const keep = new Set(fresh.slice(0, room));
        dates = dates.filter((d) => marked.has(d) || keep.has(d));
        capped = true;
      }
    }

    if (dates.length === 0) {
      services.push({
        service_name: name,
        wage_type: service.wage_type,
        dates: [],
        from: '',
        to: '',
        would_add: 0,
        trimmed: true,
        capped,
        worked_so_far: workedSoFar,
        skipped_reason: capped
          ? 'Already at the ' +
            MAX_BIWEEKLY_PRESENT_DAYS +
            ' present days a Bi-weekly month can hold.'
          : 'No day of this month falls inside its Kaam period.',
      });
      continue;
    }

    const marked = await markedDatesForService(
      input.emp_id,
      dates[0],
      dates[dates.length - 1],
      name,
    );
    services.push({
      service_name: name,
      wage_type: service.wage_type,
      dates,
      from: dates[0],
      to: dates[dates.length - 1],
      would_add: dates.filter((d) => !marked.has(d)).length,
      trimmed: dates.length !== listDates(monthFrom, monthTo).length,
      capped,
      worked_so_far: workedSoFar,
      skipped_reason: null,
    });
  }

  // A refusal is about the *wage*, not about the calendar. Every service being
  // Rokadi means there is nothing Auto Hajari may ever assume for this Saathi,
  // which is worth saying out loud. A month that simply falls outside their
  // Kaam periods is a result of zero - the screen says so per row and leaves
  // Generate disabled, and `autoMarkMonthPresent` returns having written
  // nothing rather than throwing at a caller who did nothing wrong.
  const runnable = services.filter((s) => s.skipped_reason === null);
  const blocked =
    runnable.length === 0 && services.every((s) => s.wage_type === 'Rokadi')
      ? emp.name +
        ' is paid Rokadi for every service, so there is no day Auto Hajari can assume.' +
        ' Mark those days on the Hajari form.'
      : null;

  return {
    emp_name: emp.name,
    blocked,
    services,
    would_add: runnable.reduce((sum, s) => sum + s.would_add, 0),
  };
}

/** Worked days already marked for one service this month. */
async function workedDaysForService(
  empId: string,
  month: string,
  serviceName: string,
): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ days: number }>(
    `SELECT COALESCE(SUM(CASE WHEN status IN ('Present','WFH') THEN 1
                              WHEN status = 'Half-day'         THEN 0.5
                              ELSE 0 END), 0) AS days
       FROM attendance
      WHERE emp_id = ? AND service_name = ? AND date BETWEEN ? AND ?
        AND deleted_at IS NULL`,
    empId,
    serviceName,
    monthStart(month),
    monthEnd(month),
  );
  return round2(row?.days ?? 0);
}

/**
 * Which days of a window already carry a mark for one service.
 *
 * A set rather than a count, because the eligible days are not a contiguous
 * run: counting rows in the span would include marks sitting in a gap the run
 * is not touching, and understate what it would add.
 */
async function markedDatesForService(
  empId: string,
  from: string,
  to: string,
  serviceName: string,
): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ date: string }>(
    `SELECT DISTINCT date FROM attendance
      WHERE emp_id = ? AND service_name = ? AND date BETWEEN ? AND ?
        AND deleted_at IS NULL`,
    empId,
    serviceName,
    from,
    to,
  );
  return new Set(rows.map((r) => r.date));
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * "Generate Entry" on the Auto Hajari screen: marks every unmarked day of one
 * month Present for one Saathi, one line of rows per service.
 *
 * Every rule lives in `planAutoMonth`, and this throws whatever the plan
 * blocked on, so the screen and the writer can never disagree about what is
 * allowed. See there for the per-service wage gate, the Kaam-period and today
 * caps, and the 15-day Bi-weekly ceiling.
 *
 * Existing entries are left exactly as they are - that is the conflict clause
 * in `markDays` doing the work, which is why this delegates to it rather than
 * writing its own INSERT: the guarantee that a bulk run never overwrites a
 * hand-made mark, and never doubles up on a (Saathi, date, service), lives in
 * one statement only.
 */
export async function autoMarkMonthPresent(
  input: AutoMonthInput,
): Promise<AutoMonthResult> {
  const plan = await planAutoMonth(input);
  if (plan.blocked) throw new Error(plan.blocked);

  const services: AutoMonthServiceResult[] = [];
  let added = 0;
  let skipped = 0;

  for (const service of plan.services) {
    if (service.skipped_reason !== null || service.dates.length === 0) {
      services.push({
        service_name: service.service_name,
        wage_type: service.wage_type,
        from: service.from,
        to: service.to,
        days: service.dates.length,
        trimmed: service.trimmed,
        capped: service.capped,
        skipped_reason: service.skipped_reason,
        added: 0,
        skipped: 0,
      });
      continue;
    }

    const result = await markDays({
      emp_id: input.emp_id,
      service_name: service.service_name,
      dates: service.dates,
      status: 'Present',
      entered_by: input.entered_by,
    });

    added += result.added;
    skipped += result.skipped;
    services.push({
      ...result,
      service_name: service.service_name,
      wage_type: service.wage_type,
      from: service.from,
      to: service.to,
      days: service.dates.length,
      trimmed: service.trimmed,
      capped: service.capped,
      skipped_reason: null,
    });
  }

  return { emp_name: plan.emp_name, services, added, skipped };
}

/**
 * Every mark a Saathi has on one date - one per service since v11.
 *
 * A list rather than a row, and the Add Hajari form reads it that way: it has
 * to be able to say "Cooking is already marked Present, Cleaning is not" while
 * the user is still deciding.
 */
export async function getDayMarks(
  empId: string,
  date: string,
): Promise<Attendance[]> {
  const db = await getDb();
  return db.getAllAsync<Attendance>(
    `SELECT * FROM attendance
      WHERE emp_id = ? AND date = ? AND deleted_at IS NULL
      ORDER BY service_name COLLATE NOCASE`,
    empId,
    date,
  );
}

/** One service's mark on one date, or null when that job has none. */
export async function getAttendance(
  empId: string,
  date: string,
  serviceName: string,
): Promise<Attendance | null> {
  const db = await getDb();
  return db.getFirstAsync<Attendance>(
    `SELECT * FROM attendance
      WHERE emp_id = ? AND date = ? AND service_name = ? AND deleted_at IS NULL`,
    empId,
    date,
    serviceName,
  );
}

export async function listByDate(date: string): Promise<AttendanceWithEmployee[]> {
  const db = await getDb();
  return db.getAllAsync<AttendanceWithEmployee>(
    `${JOINED_SELECT} AND a.date = ? ORDER BY e.name COLLATE NOCASE`,
    date,
  );
}

export async function listByRange(
  from: string,
  to: string,
  empId?: string | null,
): Promise<AttendanceWithEmployee[]> {
  const db = await getDb();
  if (empId) {
    return db.getAllAsync<AttendanceWithEmployee>(
      `${JOINED_SELECT} AND a.date BETWEEN ? AND ? AND a.emp_id = ? ORDER BY a.date DESC, e.name`,
      from,
      to,
      empId,
    );
  }
  return db.getAllAsync<AttendanceWithEmployee>(
    `${JOINED_SELECT} AND a.date BETWEEN ? AND ? ORDER BY a.date DESC, e.name`,
    from,
    to,
  );
}

export async function listRecent(limit = 20): Promise<AttendanceWithEmployee[]> {
  const db = await getDb();
  return db.getAllAsync<AttendanceWithEmployee>(
    `${JOINED_SELECT} ORDER BY datetime(a.updated_at) DESC LIMIT ?`,
    limit,
  );
}

/** Stamps `deleted_at` so the deletion can propagate to the other devices. */
export async function deleteAttendance(id: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    "UPDATE attendance SET deleted_at = datetime('now','localtime') WHERE id = ? AND deleted_at IS NULL",
    id,
  );
}

/**
 * For the home calendar: how many Saathis are marked on each date of a month,
 * plus how many of those were absent, so a day can be dotted at a glance.
 */
export interface DayMark {
  date: string;
  marked: number;
  present: number;
  absent: number;
}

export async function monthDayMarks(from: string, to: string): Promise<DayMark[]> {
  const db = await getDb();
  return db.getAllAsync<DayMark>(
    `SELECT date,
            COUNT(*)                                            AS marked,
            COALESCE(SUM(status IN ('Present','WFH')), 0)        AS present,
            COALESCE(SUM(status = 'Absent'), 0)                  AS absent
     FROM attendance
     WHERE date BETWEEN ? AND ? AND deleted_at IS NULL
     GROUP BY date`,
    from,
    to,
  );
}

export interface StatusCount {
  status: AttendanceStatus;
  count: number;
}

export async function countByStatus(from: string, to: string, empId?: string | null) {
  const db = await getDb();
  if (empId) {
    return db.getAllAsync<StatusCount>(
      'SELECT status, COUNT(*) AS count FROM attendance WHERE date BETWEEN ? AND ? AND emp_id = ? AND deleted_at IS NULL GROUP BY status',
      from,
      to,
      empId,
    );
  }
  return db.getAllAsync<StatusCount>(
    'SELECT status, COUNT(*) AS count FROM attendance WHERE date BETWEEN ? AND ? AND deleted_at IS NULL GROUP BY status',
    from,
    to,
  );
}

/**
 * Saathis with a service still unmarked on the given date - drives the
 * "pending today" nudge.
 *
 * Since v11 a day is marked per job, so "pending" means at least one eligible
 * service has no mark: a Saathi whose cooking is marked and whose laundry is
 * not is still waiting. The service windows are the same ones
 * `eligibleServicesOn` applies.
 */
export async function listUnmarkedOn(
  date: string,
  ownerId?: string | null,
): Promise<{ id: string; name: string }[]> {
  const db = await getDb();
  const args: (string | number)[] = [];
  let ownerClause = '';
  if (ownerId != null) {
    ownerClause = ' AND e.owner_id = ?';
    args.push(ownerId);
  }
  // Three dates for the one EXISTS below: the window's two ends, and the day
  // the mark is looked for. The blanket "has no row at all" check the pre-v11
  // version opened with is gone - a Saathi with one of two jobs marked is
  // still pending, and that is exactly what the per-service check says.
  args.push(date, date, date);
  return db.getAllAsync<{ id: string; name: string }>(
    `SELECT e.id, e.name
     FROM employees e
     WHERE e.status = 'active'
       AND e.deleted_at IS NULL
       ${ownerClause}
       AND EXISTS (
         SELECT 1 FROM employee_services s
          WHERE s.emp_id = e.id AND s.deleted_at IS NULL
            AND (s.start_date IS NULL OR s.start_date = '' OR s.start_date <= ?)
            AND (s.end_date   IS NULL OR s.end_date   = '' OR s.end_date   >= ?)
            AND NOT EXISTS (
              SELECT 1 FROM attendance a
               WHERE a.emp_id = e.id AND a.date = ?
                 AND a.service_name = s.service_name AND a.deleted_at IS NULL
            )
       )
     ORDER BY e.name COLLATE NOCASE`,
    ...args,
  );
}

export interface AttendanceRangeFilter {
  /** Inclusive window, both in YYYY-MM-DD. */
  from: string;
  to: string;
  /** Scopes to the Saathi of one household, like every other list. */
  ownerId?: string | null;
  empId?: string | null;
}

/**
 * Rows for the Attendance List screen: one window of dates, newest date first.
 *
 * Ordering happens in SQL rather than in JS so the "late first" default holds
 * however long the window is, and the name tiebreak keeps a single day's rows
 * in a stable, readable order.
 */
export async function listAttendanceRange(
  filter: AttendanceRangeFilter,
): Promise<AttendanceWithEmployee[]> {
  const db = await getDb();
  const { from, to, ownerId, empId } = filter;

  const where = ['a.date BETWEEN ? AND ?'];
  const args: (string | number)[] = [from, to];

  if (ownerId != null) {
    where.push('e.owner_id = ?');
    args.push(ownerId);
  }
  if (empId != null) {
    where.push('a.emp_id = ?');
    args.push(empId);
  }

  return db.getAllAsync<AttendanceWithEmployee>(
    `${JOINED_SELECT} AND ${where.join(' AND ')}
     ORDER BY a.date DESC, e.name COLLATE NOCASE`,
    ...args,
  );
}

/** One joined row by its own id - what the Attendance Detail screen shows. */
export async function getAttendanceById(
  id: string,
): Promise<AttendanceWithEmployee | null> {
  const db = await getDb();
  return db.getFirstAsync<AttendanceWithEmployee>(
    `${JOINED_SELECT} AND a.id = ?`,
    id,
  );
}

export interface AttendanceEdit {
  emp_id: string;
  date: string;
  status: AttendanceStatus;
}

/**
 * Edits an existing row in place, from the Attendance Detail screen.
 *
 * This is deliberately not an upsert: moving a row onto a (Saathi, date) that
 * is already marked would either overwrite that other entry or leave two rows
 * for one day. The clash is looked up first so the user gets told about it
 * instead of silently losing an entry.
 *
 * A soft-deleted row at the target (Saathi, date) is not a clash the user can
 * see, but it still holds the UNIQUE slot - so it is cleared out of the way
 * rather than reported. Dropping that tombstone outright is safe: if it was
 * never pushed the server never knew the row, and if it was pushed the server
 * still holds the tombstone, which a pull applies as a local delete.
 */
export async function updateAttendance(id: string, edit: AttendanceEdit): Promise<void> {
  const db = await getDb();

  const clash = await db.getFirstAsync<{ id: string }>(
    'SELECT id FROM attendance WHERE emp_id = ? AND date = ? AND id <> ? AND deleted_at IS NULL',
    edit.emp_id,
    edit.date,
    id,
  );
  if (clash) {
    throw new Error('That Saathi is already marked on that date.');
  }

  await db.withTransactionAsync(async () => {
    await db.runAsync(
      'DELETE FROM attendance WHERE emp_id = ? AND date = ? AND id <> ? AND deleted_at IS NOT NULL',
      edit.emp_id,
      edit.date,
      id,
    );
    await db.runAsync(
      'UPDATE attendance SET emp_id = ?, date = ?, status = ? WHERE id = ?',
      edit.emp_id,
      edit.date,
      edit.status,
      id,
    );
  });
}
