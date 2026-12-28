import { useCallback, useEffect, useState } from 'react';
import {
  attendanceYearSpan,
  monthSummaries,
  paymentReport,
  saathiMonthStatuses,
} from '../db/queries/reports';
import { getWeekOffDays } from '../db/queries/settings';
import type { EmployeeMonthSummary, PaymentReport } from '../types/report';
import type { StatusesByDate } from '../components/StatusCalendar';
import { currentYear } from '../utils/date';
import { useCurrentUserId } from '../store/authStore';

/**
 * One Saathi's month for the Monthly Attendance calendar.
 *
 * No Saathi picked yet is an empty month rather than an error - the screen
 * opens before the combo has a value, and a missing selection is something the
 * user is about to fix, not something that went wrong.
 */
export function useSaathiMonth(empId: string | null, month: string) {
  const [statuses, setStatuses] = useState<StatusesByDate>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!empId) {
      setStatuses({});
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setStatuses(await saathiMonthStatuses(empId, month));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this month');
    } finally {
      setLoading(false);
    }
  }, [empId, month]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { statuses, loading, error, reload };
}

/**
 * Per-Saathi status tallies for one month - the Saathi wise Attendance Count
 * report.
 *
 * `onlyActive` is false so a Saathi who has since stopped working still shows
 * up in the months they worked; a report that quietly dropped them would make
 * last year's counts wrong. Saathis who were not on the books that month at
 * all and have nothing marked are filtered out instead, so the list stays the
 * people the month was actually about.
 */
export function useMonthCounts(month: string) {
  const userId = useCurrentUserId();
  const [rows, setRows] = useState<EmployeeMonthSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const all = await monthSummaries(month, userId, false);
      setRows(all.filter((r) => r.totalDays > 0 || hasAnyMark(r)));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this report');
    } finally {
      setLoading(false);
    }
  }, [month, userId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { rows, loading, error, reload };
}

const hasAnyMark = (row: EmployeeMonthSummary): boolean =>
  (Object.values(row.tally) as number[]).some((n) => n > 0);

/** Years the year picker offers, newest first. */
export function useAttendanceYears(): number[] {
  const userId = useCurrentUserId();
  const [years, setYears] = useState<number[]>([currentYear()]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const { from, to } = await attendanceYearSpan(userId);
        const list = Array.from({ length: to - from + 1 }, (_, i) => to - i);
        if (alive) setYears(list);
      } catch {
        // The picker still has to open, so a failure just leaves this year.
      }
    })();
    return () => {
      alive = false;
    };
  }, [userId]);

  return years;
}

/** The household's weekly off days, for tinting the calendar's column heads. */
export function useWeekOffDays(): number[] {
  const [days, setDays] = useState<number[]>([0]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const next = await getWeekOffDays();
        if (alive && next.length > 0) setDays(next);
      } catch {
        // Sunday remains the default, which is what the schema seeds.
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  return days;
}

/** An empty month, so the Payment report can render its table before it loads. */
export const EMPTY_PAYMENT_REPORT: PaymentReport = {
  month: '',
  rows: [],
  calcTotal: 0,
  advTotal: 0,
  extraTotal: 0,
  payableTotal: 0,
  paidTotal: null,
};

/**
 * The Payment report for one month - a row per Saathi with its service lines.
 *
 * Unlike `useMonthCounts` there is no filtering to do here: the query already
 * returns exactly the Saathi whose month has payout lines, which is the
 * question the report asks. See `paymentReport` for why a Saathi without lines
 * is absent rather than present at zero.
 */
export function usePaymentReport(month: string) {
  const userId = useCurrentUserId();
  const [report, setReport] = useState<PaymentReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setReport(await paymentReport(month, userId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this report');
    } finally {
      setLoading(false);
    }
  }, [month, userId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { report, loading, error, reload };
}
