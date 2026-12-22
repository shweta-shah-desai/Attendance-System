import { useCallback, useEffect, useState } from 'react';
import { listAdvancesFor, listAdvancesInMonth } from '../db/queries/advances';
import { listServices } from '../db/queries/employee-services';
import type { EmployeeService } from '../types/attendance';
import type { AdvancePayment, AdvancePaymentWithEmployee } from '../types/payout';
import { useCurrentUserId } from '../store/authStore';

/**
 * Every advance recorded in one month, across the household - the list under
 * the Advance Payment form.
 *
 * The whole household rather than the picked Saathi, because the question this
 * answers is "what have we already given out this month" - which is asked
 * before a Saathi is picked, and is the figure a household checks before
 * handing over more.
 */
export function useMonthAdvances(month: string) {
  const userId = useCurrentUserId();
  const [rows, setRows] = useState<AdvancePaymentWithEmployee[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setRows(await listAdvancesInMonth(month, userId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the advances');
    } finally {
      setLoading(false);
    }
  }, [month, userId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { rows, loading, error, reload };
}

/**
 * One Saathi's services and their advances for a month - everything the
 * Advance Payment form needs to show a service list with the figures already
 * on it.
 *
 * The two are read together because the form is one list: a service with no
 * advance and a service with one are the same row in different states, and
 * fetching them separately would flash the first as the second arrives.
 *
 * No Saathi picked yet is an empty list rather than an error, the same way
 * `usePayoutSheet` and `useSaathiMonth` treat it - the screen opens before the
 * combo has a value.
 */
export function useSaathiAdvances(empId: string | null, month: string) {
  const [services, setServices] = useState<EmployeeService[]>([]);
  const [advances, setAdvances] = useState<AdvancePayment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!empId) {
      setServices([]);
      setAdvances([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [svc, adv] = await Promise.all([
        listServices(empId),
        listAdvancesFor(empId, month),
      ]);
      setServices(svc);
      setAdvances(adv);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this Saathi');
    } finally {
      setLoading(false);
    }
  }, [empId, month]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { services, advances, loading, error, reload };
}
