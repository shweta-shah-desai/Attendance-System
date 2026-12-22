import React, { useEffect, useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { spacing } from '../constants/spacing';
import { typography } from '../constants/typography';
import { Dropdown, type DropdownOption } from './Dropdown';
import { currentMonth } from '../utils/date';

const MONTH_LABELS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** Values are the YYYY-MM tail, so they slot straight into a month key. */
const ALL_MONTHS: ReadonlyArray<DropdownOption<string>> = MONTH_LABELS.map((label, i) => ({
  value: String(i + 1).padStart(2, '0'),
  label,
}));

interface Props {
  /** The chosen month as YYYY-MM. */
  value: string;
  onChange: (month: string) => void;
  /** Years to offer, newest first. */
  years: number[];
  /**
   * Latest selectable month as YYYY-MM; later months are dropped from the
   * list. Defaults to this month, since no screen reports on the future.
   */
  maxMonth?: string;
  disabled?: boolean;
}

/**
 * The "Month & Year" header both report screens and Auto Hajari ask for.
 *
 * Two pickers rather than one long list of months, because the common move is
 * to keep the month and step back a year, or the other way round, and a single
 * list makes both of those a scroll.
 *
 * The month list is capped so a month that has not happened yet cannot be
 * chosen, and the cap is re-applied when the year changes - stepping from, say,
 * December 2025 up to this year would otherwise leave a month selected that the
 * picker no longer offers.
 */
export function MonthYearPicker({
  value,
  onChange,
  years,
  maxMonth = currentMonth(),
  disabled,
}: Props) {
  const year = value.slice(0, 4);
  const month = value.slice(5, 7);

  const capYear = maxMonth.slice(0, 4);
  const capMonth = maxMonth.slice(5, 7);

  const monthOptions = useMemo(
    () => (year === capYear ? ALL_MONTHS.filter((o) => o.value <= capMonth) : ALL_MONTHS),
    [year, capYear, capMonth],
  );

  const yearOptions = useMemo<ReadonlyArray<DropdownOption<string>>>(
    () => years.map((y) => ({ value: String(y), label: String(y) })),
    [years],
  );

  const last = monthOptions[monthOptions.length - 1]?.value ?? '01';

  useEffect(() => {
    if (!monthOptions.some((o) => o.value === month)) onChange(year + '-' + last);
  }, [monthOptions, month, year, last, onChange]);

  return (
    <View style={styles.row}>
      <View style={styles.cell}>
        <Text style={styles.label}>Month</Text>
        <Dropdown
          compact
          title="Month"
          value={month}
          options={monthOptions}
          onChange={(next) => onChange(year + '-' + next)}
          disabled={disabled}
        />
      </View>

      <View style={styles.cell}>
        <Text style={styles.label}>Year</Text>
        <Dropdown
          compact
          title="Year"
          value={year}
          options={yearOptions}
          onChange={(next) => onChange(next + '-' + month)}
          disabled={disabled}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: spacing.md },
  cell: { flex: 1, gap: spacing.xs },
  label: { ...typography.captionStrong, fontSize: 12 },
});
