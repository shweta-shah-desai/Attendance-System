import { getDb } from '../client';
import {
  SERVICE_AGGREGATE_JOIN,
  listServicesForEmployees,
} from './employee-services';
import type { AttendanceStatus } from '../../types/attendance';
import type {
  EmployeeMonthSummary,
  PaymentReport,
  PaymentReportRow,
  PaymentReportService,
  StatusTally,
  TrendPoint,
} from '../../types/report';
import { emptyTally } from '../../types/report';
import dayjs, {
  currentYear,
  daysInMonth,
  monthEnd,
  monthStart,
  splitMonth,
} from '../../utils/date';

interface RawTallyRow {
  emp_id: string;
  name: string;
  /** The union of the Saathi's service windows - see SERVICE_AGGREGATE_JOIN. */
  tenure_from: string | null;
  tenure_to: string | null;
  status: AttendanceStatus | null;
  /** Distinct *days* carrying this status, not rows - see `monthSummaries`. */
  count: number | null;
}

/** One service's marks for the month - the v11 half of the same query. */
interface RawServiceTallyRow {
  emp_id: string;
  service_name: string;
  status: AttendanceStatus;
  count: number;
}

/**
 * One row per (Saathi, status) for the month, including Saathis with no
 * attendance at all so they still appear in the wage sheet.
 */
export async function monthSummaries(
  month: string,
  ownerId?: string | null,
  onlyActive = true,
): Promise<EmployeeMonthSummary[]> {
  const db = await getDb();
  const from = monthStart(month);
  const to = monthEnd(month);

  // e.deleted_at guards the driving table; the attendance side is guarded in
  // the JOIN's ON clause, not here - in a WHERE it would turn the LEFT JOIN
  // into an inner one and drop every Saathi with no marks this month.
  const where: string[] = ['e.deleted_at IS NULL'];
  const args: (string | number)[] = [from, to];
  if (ownerId != null) {
    where.push('e.owner_id = ?');
    args.push(ownerId);
  }
  if (onlyActive) where.push("e.status = 'active'");

  // COUNT(DISTINCT a.date), not COUNT(a.id): since v11 a day is one row per
  // service, so counting rows would report a two-job Saathi as having been
  // present twice as many days as the month is long. The Saathi-level tally is
  // in days; the per-service one below is what prices the wage.
  const rows = await db.getAllAsync<RawTallyRow>(
    `SELECT e.id AS emp_id, e.name, sv.tenure_from, sv.tenure_to,
            a.status, COUNT(DISTINCT a.date) AS count
     FROM employees e${SERVICE_AGGREGATE_JOIN}
     LEFT JOIN attendance a
            ON a.emp_id = e.id AND a.date BETWEEN ? AND ? AND a.deleted_at IS NULL
     WHERE ${where.join(' AND ')}
     GROUP BY e.id, a.status
     ORDER BY e.name COLLATE NOCASE`,
    ...args,
  );

  const byEmp = new Map<string, EmployeeMonthSummary>();

  for (const row of rows) {
    let summary = byEmp.get(row.emp_id);
    if (!summary) {
      summary = {
        empId: row.emp_id,
        empName: row.name,
        // Filled in below, in one query for the whole page rather than one per
        // Saathi - a wage sheet over a large register would otherwise fan out
        // into a query per row.
        services: [],
        tally: emptyTally(),
        payableDays: 0,
        unmarkedDays: 0,
        // Since v10 the Kaam period lives on the services, so the month's
        // payable length is measured against the union of their windows - the
        // days the Saathi was on the books for at least one job. The aggregate
        // is pre-grouped per Saathi, so joining it cannot multiply the counts
        // this query is grouping.
        totalDays: tenureDaysInMonth(month, row.tenure_from, row.tenure_to),
      };
      byEmp.set(row.emp_id, summary);
    }
    if (row.status && row.count) {
      summary.tally[row.status] = row.count;
    }
  }

  // Since v8 the wage is a list of services rather than two columns on the
  // Saathi, so it cannot come down the GROUP BY above - that query is already
  // grouped by status, and joining the services too would multiply the day
  // counts by the number of services. Read separately and attached here.
  const servicesByEmp = await listServicesForEmployees([...byEmp.keys()]);

  // ...and since v11 each of those services has its own day counts, which is
  // what every amount on the wage sheet is worked out from. One grouped query
  // for the whole page rather than one per service.
  const serviceTallies = await serviceTalliesFor([...byEmp.keys()], from, to);

  for (const [empId, summary] of byEmp) {
    summary.services = (servicesByEmp.get(empId) ?? []).map((svc) => {
      const tally = serviceTallies.get(empId + '\u0000' + svc.service_name) ?? emptyTally();
      // This service's own Kaam period, clipped to the month: a monthly wage is
      // pro-rated over the days the job existed, not over the days the Saathi
      // did anything at all.
      const totalDays = tenureDaysInMonth(month, svc.start_date, svc.end_date);
      const payableDays = tally.Present + tally.WFH + tally['Half-day'] / 2;
      return {
        serviceName: svc.service_name,
        wageType: svc.wage_type,
        wageAmt: svc.wage_amt,
        tally,
        payableDays,
        totalDays,
        unmarkedDays: Math.max(0, totalDays - totalMarked(tally)),
      };
    });
  }

  return [...byEmp.values()].map((s) => {
    const marked = totalMarked(s.tally);
    s.payableDays = s.tally.Present + s.tally.WFH + s.tally['Half-day'] / 2;
    s.unmarkedDays = Math.max(0, s.totalDays - marked);
    return s;
  });
}

/**
 * Per-(Saathi, service) status counts for a window, keyed
 * `empId \u0000 serviceName`.
 *
 * The NUL join is only a map key - no name can contain one, so two services
 * cannot collide however they are spelled.
 *
 * Chunked at 200 ids for the same reason `listServicesForEmployees` is: SQLite
 * caps bound parameters per statement, and a report over a large register can
 * name more Saathi than that.
 */
async function serviceTalliesFor(
  empIds: string[],
  from: string,
  to: string,
): Promise<Map<string, StatusTally>> {
  const out = new Map<string, StatusTally>();
  if (empIds.length === 0) return out;

  const db = await getDb();
  for (let i = 0; i < empIds.length; i += 200) {
    const chunk = empIds.slice(i, i + 200);
    const holes = chunk.map(() => '?').join(', ');
    const rows = await db.getAllAsync<RawServiceTallyRow>(
      `SELECT emp_id, service_name, status, COUNT(DISTINCT date) AS count
         FROM attendance
        WHERE emp_id IN (${holes}) AND date BETWEEN ? AND ? AND deleted_at IS NULL
        GROUP BY emp_id, service_name, status`,
      ...chunk,
      from,
      to,
    );
    for (const row of rows) {
      const key = row.emp_id + '\u0000' + row.service_name;
      const tally = out.get(key) ?? emptyTally();
      tally[row.status] = row.count;
      out.set(key, tally);
    }
  }
  return out;
}

const totalMarked = (t: StatusTally): number =>
  (Object.values(t) as number[]).reduce((a, b) => a + b, 0);

/** How many days of the month the Saathi was actually on the books. */
function tenureDaysInMonth(
  month: string,
  startDate: string | null,
  endDate: string | null,
): number {
  const monthFirst = dayjs(monthStart(month));
  const monthLast = dayjs(monthEnd(month));
  const from = startDate ? dayjs(startDate) : monthFirst;
  const to = endDate ? dayjs(endDate) : monthLast;

  const effFrom = from.isAfter(monthFirst) ? from : monthFirst;
  const effTo = to.isBefore(monthLast) ? to : monthLast;

  if (effTo.isBefore(effFrom)) return 0;
  return effTo.diff(effFrom, 'day') + 1;
}

/** Day-by-day count of present-equivalent days - the Reports bar chart. */
export async function dailyTrend(
  from: string,
  to: string,
  empId?: string | null,
): Promise<TrendPoint[]> {
  const db = await getDb();
  const args: (string | number)[] = [from, to];
  let clause = '';
  if (empId) {
    clause = ' AND emp_id = ?';
    args.push(empId);
  }
  const rows = await db.getAllAsync<{ date: string; present: number }>(
    `SELECT date,
            COALESCE(SUM(CASE WHEN status IN ('Present','WFH') THEN 1
                              WHEN status = 'Half-day' THEN 0.5 ELSE 0 END), 0) AS present
     FROM attendance
     WHERE date BETWEEN ? AND ? AND deleted_at IS NULL${clause}
     GROUP BY date
     ORDER BY date`,
    ...args,
  );
  return rows.map((r) => ({ label: dayjs(r.date).format('DD'), value: r.present }));
}

/** Month-over-month attendance percentage for the last N months. */
export async function monthlyTrend(
  months: string[],
  empId?: string | null,
): Promise<TrendPoint[]> {
  const out: TrendPoint[] = [];
  for (const m of months) {
    const summaries = await monthSummaries(m, null, false);
    const scoped = empId ? summaries.filter((s) => s.empId === empId) : summaries;
    const worked = scoped.reduce((sum, s) => sum + s.payableDays, 0);
    const possible = scoped.reduce((sum, s) => sum + s.totalDays, 0) || 1;
    out.push({
      label: dayjs(`${m}-01`).format('MMM'),
      value: Math.round((worked / possible) * 100),
    });
  }
  return out;
}

export interface OverviewStats {
  totalSaathi: number;
  markedToday: number;
  presentToday: number;
  absentToday: number;
  pendingToday: number;
  monthPresentPct: number;
}

export async function overviewStats(
  date: string,
  month: string,
  ownerId?: string | null,
): Promise<OverviewStats> {
  const db = await getDb();
  const owner = ownerId != null ? 'AND e.owner_id = ?' : '';
  const ownerArgs = ownerId != null ? [ownerId] : [];

  const today = await db.getFirstAsync<{
    total: number;
    marked: number;
    present: number;
    absent: number;
  }>(
    `SELECT
       COUNT(DISTINCT e.id)                                               AS total,
       COUNT(DISTINCT a.emp_id)                                           AS marked,
       COUNT(DISTINCT CASE WHEN a.status IN ('Present','WFH','Half-day')
                           THEN a.emp_id END)                             AS present,
       COUNT(DISTINCT CASE WHEN a.status = 'Absent' THEN a.emp_id END)    AS absent
     FROM employees e
     LEFT JOIN attendance a
            ON a.emp_id = e.id AND a.date = ? AND a.deleted_at IS NULL
     WHERE e.status = 'active' AND e.deleted_at IS NULL ${owner}`,
    date,
    ...ownerArgs,
  );

  const summaries = await monthSummaries(month, ownerId ?? null, true);
  const worked = summaries.reduce((s, r) => s + r.payableDays, 0);
  const possible = summaries.reduce((s, r) => s + r.totalDays, 0);

  const total = today?.total ?? 0;
  const marked = today?.marked ?? 0;

  return {
    totalSaathi: total,
    markedToday: marked,
    presentToday: today?.present ?? 0,
    absentToday: today?.absent ?? 0,
    pendingToday: Math.max(0, total - marked),
    monthPresentPct: possible > 0 ? Math.round((worked / possible) * 100) : 0,
  };
}

export const basisDaysFor = (month: string): number => daysInMonth(month);

/**
 * One Saathi's month, day by day - what the Monthly Attendance calendar paints.
 *
 * Keyed by date rather than returned as a list so the grid can look a cell up
 * in one go; a date that is missing from the map was never marked, which the
 * calendar draws differently from any of the seven statuses.
 */
export async function saathiMonthStatuses(
  empId: string,
  month: string,
): Promise<Record<string, AttendanceStatus>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ date: string; status: AttendanceStatus }>(
    `SELECT date, status
     FROM attendance
     WHERE emp_id = ? AND date BETWEEN ? AND ? AND deleted_at IS NULL
     ORDER BY date`,
    empId,
    monthStart(month),
    monthEnd(month),
  );

  // Since v11 a date can carry several marks - one per job - and a calendar
  // cell has room for one. The fullest day wins: a Saathi who cooked and
  // skipped the laundry reads as Present, because that is the day they had.
  // Taking whichever row came last would have made the cell depend on insert
  // order, which is not a fact about anything.
  const out: Record<string, AttendanceStatus> = {};
  for (const row of rows) {
    const held = out[row.date];
    if (!held || DAY_FULLNESS[row.status] > DAY_FULLNESS[held]) out[row.date] = row.status;
  }
  return out;
}

/**
 * How much of a day each status represents, for picking one of several marks.
 *
 * Worked days outrank partial ones, which outrank the reasons for not working;
 * Holiday and Weekend sit at the bottom because they describe the calendar
 * rather than the Saathi.
 */
const DAY_FULLNESS: Record<AttendanceStatus, number> = {
  Present: 6,
  WFH: 5,
  'Half-day': 4,
  Leave: 3,
  Absent: 2,
  Holiday: 1,
  Weekend: 0,
};

/**
 * The years the year picker should offer: every year that has attendance, plus
 * the current one.
 *
 * Bounding the picker by the data is what stops it listing a decade of empty
 * years, and including the current year regardless is what keeps a brand-new
 * register - which has no attendance at all yet - from offering nothing.
 */
export async function attendanceYearSpan(
  ownerId?: string | null,
): Promise<{ from: number; to: number }> {
  const db = await getDb();
  const owner = ownerId != null ? 'AND e.owner_id = ?' : '';
  const args = ownerId != null ? [ownerId] : [];

  const row = await db.getFirstAsync<{ first: string | null; last: string | null }>(
    `SELECT MIN(a.date) AS first, MAX(a.date) AS last
     FROM attendance a
     JOIN employees e ON e.id = a.emp_id AND e.deleted_at IS NULL
     WHERE a.deleted_at IS NULL ${owner}`,
    ...args,
  );

  const thisYear = currentYear();
  const first = row?.first ? Number(row.first.slice(0, 4)) : thisYear;
  const last = row?.last ? Number(row.last.slice(0, 4)) : thisYear;

  return { from: Math.min(first, thisYear), to: Math.max(last, thisYear) };
}

/** One payout line as the Payment report reads it, with its Saathi's name. */
interface RawPaymentRow {
  emp_id: string;
  emp_name: string;
  service_name: string;
  calc_payout: number;
  adv_amt: number;
  extra_amt: number;
  actual_payout: number | null;
}

/** Money is REAL, so every total is rounded once, here. */
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * The Payment report for one month: a row per Saathi, each expanding into its
 * service lines.
 *
 * It reads `attendance_payout` and nothing else, which is the decision that
 * defines this report. The wage sheet (`monthSummaries` above, priced by
 * src/utils/wage.ts) answers "what would this month come to?" from the
 * attendance; this answers "what was this month settled at?" from the lines the
 * Payment screens actually wrote. The two are allowed to differ - a month whose
 * days were marked after Auto Calculation last ran *will* differ - and
 * flattening that difference by recomputing here would quietly overwrite the
 * record the household is trying to read.
 *
 * So a Saathi with no payout line for the month is absent rather than present
 * at zero: no line means the month was never worked out, which is a different
 * state from a month that came to nothing, and a row of zeros would misreport
 * it as settled.
 *
 * Tombstoned lines are excluded, and tombstoned Saathi with them - but an
 * *inactive* Saathi is kept, because last month's wage is still owed to
 * somebody who has since stopped coming.
 *
 * One query for the whole month rather than one per Saathi: a household of six
 * with three jobs each is eighteen rows, and grouping them here costs nothing
 * against eighteen round trips to SQLite.
 */
export async function paymentReport(
  month: string,
  ownerId?: string | null,
): Promise<PaymentReport> {
  const db = await getDb();
  const { year, month: m } = splitMonth(month);

  const where = ['p.year = ?', 'p.month = ?', 'p.deleted_at IS NULL', 'e.deleted_at IS NULL'];
  const args: (string | number)[] = [year, m];
  if (ownerId != null) {
    where.push('e.owner_id = ?');
    args.push(ownerId);
  }

  const raw = await db.getAllAsync<RawPaymentRow>(
    `SELECT p.emp_id        AS emp_id,
            e.name          AS emp_name,
            p.service_name  AS service_name,
            p.calc_payout   AS calc_payout,
            p.adv_amt       AS adv_amt,
            p.extra_amt     AS extra_amt,
            p.actual_payout AS actual_payout
       FROM attendance_payout p
       JOIN employees e ON e.id = p.emp_id
      WHERE ${where.join(' AND ')}
      ORDER BY e.name COLLATE NOCASE, p.service_name COLLATE NOCASE`,
    ...args,
  );

  // Grouped in insertion order, which the ORDER BY above already made the
  // order the report wants - so the rows and their sub-tables come out sorted
  // without a second sort here.
  const byEmp = new Map<string, PaymentReportRow>();
  for (const r of raw) {
    const service: PaymentReportService = {
      serviceName: r.service_name,
      calcAmt: r.calc_payout,
      advAmt: r.adv_amt,
      extraAmt: r.extra_amt,
      payableAmt: round2(r.calc_payout + r.extra_amt - r.adv_amt),
      paidAmt: r.actual_payout,
    };

    const row = byEmp.get(r.emp_id);
    if (row) {
      row.services.push(service);
      continue;
    }
    byEmp.set(r.emp_id, {
      empId: r.emp_id,
      empName: r.emp_name,
      services: [service],
      // Summed below, once every service is in - a running total here would
      // have to be rounded at every step.
      calcAmt: 0,
      advAmt: 0,
      extraAmt: 0,
      payableAmt: 0,
      paidAmt: null,
    });
  }

  const rows = [...byEmp.values()].map((row) => {
    const paid = row.services
      .map((sv) => sv.paidAmt)
      .filter((a): a is number => a != null);
    return {
      ...row,
      calcAmt: round2(sum(row.services.map((sv) => sv.calcAmt))),
      advAmt: round2(sum(row.services.map((sv) => sv.advAmt))),
      extraAmt: round2(sum(row.services.map((sv) => sv.extraAmt))),
      payableAmt: round2(sum(row.services.map((sv) => sv.payableAmt))),
      // Null, not 0, when no service carries an amount - see PaymentReportRow.
      paidAmt: paid.length > 0 ? round2(sum(paid)) : null,
    };
  });

  const paidRows = rows.map((r) => r.paidAmt).filter((a): a is number => a != null);

  return {
    month,
    rows,
    calcTotal: round2(sum(rows.map((r) => r.calcAmt))),
    advTotal: round2(sum(rows.map((r) => r.advAmt))),
    extraTotal: round2(sum(rows.map((r) => r.extraAmt))),
    payableTotal: round2(sum(rows.map((r) => r.payableAmt))),
    paidTotal: paidRows.length > 0 ? round2(sum(paidRows)) : null,
  };
}

const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);
