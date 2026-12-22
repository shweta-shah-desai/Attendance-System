import { useCallback, useEffect, useState } from 'react';
import { payoutSheet } from '../db/queries/payouts';
import type { PayoutSheet } from '../db/queries/payouts';

interface Result {
  /** The month's sheet, or null while it is loading or no Saathi is picked. */
  sheet: PayoutSheet | null;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
}

/** An empty month, so a screen can render its table before anything is picked. */
export const EMPTY_PAYOUT_SHEET: PayoutSheet = {
  present_days: 0,
  rows: [],
  calc_total: 0,
  stored_calc_total: null,
  adv_total: 0,
  extra_total: 0,
  payable_total: 0,
  actual_total: null,
  has_lines: false,
};

/**
 * One (Saathi, month) payout sheet: a row per service, each carrying the
 * stored line where there is one and what it would be priced at now.
 *
 * Read as one unit because both Payment screens are a preview before they are
 * an action: the screen has to be able to say "this month already has lines,
 * and generating will change its 22 days to 24" before the user commits to it.
 * Since v9 that is per service, which is why this returns a sheet rather than
 * a line.
 *
 * No Saathi picked yet is an empty state rather than an error, the same way
 * `useSaathiMonth` treats it - the screen opens before the combo has a value.
 */
export function usePayoutSheet(empId: string | null, month: string): Result {
  const [sheet, setSheet] = useState<PayoutSheet | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!empId) {
      setSheet(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      setSheet(await payoutSheet(empId, month));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load this payout');
    } finally {
      setLoading(false);
    }
  }, [empId, month]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { sheet, loading, error, reload };
}
