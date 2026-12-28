import { useCallback, useEffect, useState } from 'react';
import {
  eligibleServicesOn,
  getAttendanceById,
  getDayMarks,
  listAttendanceRange,
  monthDayMarks,
  type DayMark,
  type EligibleService,
} from '../db/queries/attendance';
import type { Attendance, AttendanceWithEmployee } from '../types/attendance';
import { overviewStats, type OverviewStats } from '../db/queries/reports';
import { currentMonth, monthEnd, monthStart, today } from '../utils/date';
import { useCurrentUserId } from '../store/authStore';

export type MarksByDate = Record<string, DayMark>;

/**
 * Attendance dots for one month of the home calendar.
 * `reload` is exposed so the screen can refresh after returning from the
 * attendance form.
 */
export function useMonthMarks(month: string) {
  const [marks, setMarks] = useState<MarksByDate>({});
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await monthDayMarks(monthStart(month), monthEnd(month));
      const next: MarksByDate = {};
      for (const row of rows) next[row.date] = row;
      setMarks(next);
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { marks, loading, reload };
}

/** Today's headline numbers shown in the hero header. */
export function useOverview(date: string = today(), month: string = currentMonth()) {
  const userId = useCurrentUserId();
  const [stats, setStats] = useState<OverviewStats | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setStats(await overviewStats(date, month, userId));
    } finally {
      setLoading(false);
    }
  }, [date, month, userId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { stats, loading, reload };
}

/**
 * What can be marked for one Saathi on one date, and what already is.
 *
 * Since v11 a day is one row per service, so the Hajari form needs both halves
 * at once: the services whose Kaam period covers the date - its checkbox list -
 * and the marks already standing against them, so it can say "Cooking is
 * already Present" before anything is saved.
 *
 * An empty list is a real answer, not an error: a Saathi whose only job ended
 * last month has nothing to mark on this date, and the form says so rather
 * than offering an empty save.
 */
export function useDayServices(empId: string | null, date: string | null) {
  const [services, setServices] = useState<EligibleService[]>([]);
  const [marks, setMarks] = useState<Record<string, Attendance>>({});
  const [loading, setLoading] = useState(false);

  const reload = useCallback(async () => {
    if (!empId || !date) {
      setServices([]);
      setMarks({});
      return;
    }
    setLoading(true);
    try {
      const [eligible, existing] = await Promise.all([
        eligibleServicesOn(empId, date),
        getDayMarks(empId, date),
      ]);
      setServices(eligible);
      setMarks(Object.fromEntries(existing.map((m) => [m.service_name, m])));
    } catch {
      setServices([]);
      setMarks({});
    } finally {
      setLoading(false);
    }
  }, [empId, date]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { services, marks, loading, reload };
}

/**
 * Attendance rows for the Attendance List screen, over one date window.
 *
 * `from`/`to` are null while the user is still filling in a custom range; that
 * simply means "nothing to show yet" rather than an error, so the screen can
 * render the pickers without a failed query behind them.
 */
export function useAttendanceRange(
  from: string | null,
  to: string | null,
  /**
   * One Saathi, or null for all of them - the Attendance List's own filter.
   * Null rather than an empty string, so "no filter" cannot be confused with a
   * Saathi whose id has not arrived yet.
   */
  empId: string | null = null,
) {
  const userId = useCurrentUserId();
  const [entries, setEntries] = useState<AttendanceWithEmployee[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!from || !to) {
      setEntries([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setEntries(await listAttendanceRange({ from, to, ownerId: userId, empId }));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the attendance list');
    } finally {
      setLoading(false);
    }
  }, [from, to, userId, empId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { entries, loading, error, reload };
}

/**
 * One attendance entry with its Saathi, for the Attendance Detail screen.
 *
 * A missing row is an error rather than an empty state: the only way to reach
 * this screen is the eye icon on a row that existed a moment ago, so it has
 * been deleted on another screen and saying so is more useful than a blank
 * form.
 */
export function useAttendanceDetail(id: string | null) {
  const [entry, setEntry] = useState<AttendanceWithEmployee | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!id) {
      setEntry(null);
      setError('This attendance entry could not be found');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const row = await getAttendanceById(id);
      setEntry(row);
      if (!row) setError('This attendance entry is no longer in your register');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this attendance entry');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { entry, loading, error, reload };
}
