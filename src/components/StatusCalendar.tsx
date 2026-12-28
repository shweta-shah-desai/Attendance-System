import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { colors } from '../constants/colors';
import { radius, spacing } from '../constants/spacing';
import { typography } from '../constants/typography';
import { buildCalendarGrid, isFuture, isToday, prettyMonth, WEEKDAY_LABELS } from '../utils/date';
import { statusMeta } from '../utils/formatters';
import type { AttendanceStatus } from '../types/attendance';

/** Status per date, keyed exactly as `saathiMonthStatuses` returns it. */
export type StatusesByDate = Record<string, AttendanceStatus>;

interface Props {
  month: string;
  statuses: StatusesByDate;
  /** 0 = Sunday. Week-off column headings are tinted so they read differently. */
  weekOffDays?: number[];
}

/**
 * One Saathi's month with how each day was marked written under the date - the
 * Monthly Attendance report.
 *
 * This is read-only on purpose, which is the whole reason it is not the home
 * screen's `Calendar`: that grid is a way in to the attendance form and shows
 * one dot summarising the entire household, whereas a report has to name the
 * status of a single Saathi on a single day. The two needs pull the cell in
 * opposite directions, so they stay as separate components.
 *
 * A date missing from `statuses` was never marked, and is drawn as a dash
 * rather than left blank - an empty cell reads as "no such day" next to the
 * grid's genuinely empty leading cells.
 */
export function StatusCalendar({ month, statuses, weekOffDays = [0] }: Props) {
  const cells = useMemo(() => buildCalendarGrid(month), [month]);

  /** Only the statuses this month actually uses, so the key stays short. */
  const legend = useMemo(() => {
    const seen = new Set<AttendanceStatus>(Object.values(statuses));
    return [...seen].sort((a, b) => statusMeta[a].label.localeCompare(statusMeta[b].label));
  }, [statuses]);

  return (
    <View style={styles.wrap}>
      <View style={styles.weekRow}>
        {WEEKDAY_LABELS.map((label, i) => (
          <View key={`${label}-${i}`} style={styles.weekCell}>
            <Text style={[styles.weekLabel, weekOffDays.includes(i) && styles.weekLabelOff]}>
              {label}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.grid}>
        {cells.map((cell, index) => {
          if (!cell.date) return <View key={`blank-${index}`} style={styles.cell} />;

          const status = statuses[cell.date];
          const meta = status ? statusMeta[status] : null;
          const future = isFuture(cell.date);

          return (
            <View
              key={cell.date}
              style={styles.cell}
              accessibilityLabel={
                `${cell.day} ${prettyMonth(month)}, ` +
                (meta ? meta.label : future ? 'not yet' : 'not marked')
              }
            >
              <View
                style={[
                  styles.day,
                  meta ? { backgroundColor: meta.tint, borderColor: meta.tint } : null,
                  isToday(cell.date) && styles.dayToday,
                ]}
              >
                <Text
                  style={[
                    styles.dayNum,
                    meta ? { color: meta.color } : null,
                    future && !meta ? styles.dayNumFuture : null,
                  ]}
                >
                  {cell.day}
                </Text>
                <Text
                  style={[styles.dayMark, meta ? { color: meta.color } : styles.dayMarkEmpty]}
                  numberOfLines={1}
                >
                  {meta ? meta.short : '-'}
                </Text>
              </View>
            </View>
          );
        })}
      </View>

      <View style={styles.legend}>
        {legend.length === 0 ? (
          <Text style={styles.legendEmpty}>No attendance was marked this month.</Text>
        ) : (
          legend.map((status) => {
            const meta = statusMeta[status];
            return (
              <View key={status} style={styles.legendItem}>
                <View style={[styles.legendChip, { backgroundColor: meta.tint }]}>
                  <Text style={[styles.legendShort, { color: meta.color }]}>{meta.short}</Text>
                </View>
                <MaterialCommunityIcons
                  name={meta.icon as never}
                  size={14}
                  color={meta.color}
                />
                <Text style={styles.legendText}>{meta.label}</Text>
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { width: '100%' },

  weekRow: { flexDirection: 'row', marginBottom: spacing.xs },
  weekCell: { flex: 1, alignItems: 'center', paddingVertical: spacing.xs },
  weekLabel: { ...typography.captionStrong, fontSize: 12 },
  weekLabelOff: { color: colors.secondary },

  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: `${100 / 7}%`, aspectRatio: 0.92, padding: 2 },
  day: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  dayToday: { borderColor: colors.primary, borderWidth: 2 },
  dayNum: { ...typography.caption, fontSize: 14, fontWeight: '700', color: colors.textPrimary },
  dayNumFuture: { color: colors.textDisabled, fontWeight: '400' },
  /** The status short code - "P", "A", "H" - sits under the date. */
  dayMark: { ...typography.captionStrong, fontSize: 11 },
  dayMarkEmpty: { color: colors.textDisabled },

  legend: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  legendChip: {
    width: 20,
    height: 20,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  legendShort: { ...typography.captionStrong, fontSize: 11 },
  legendText: { ...typography.caption, fontSize: 12 },
  legendEmpty: { ...typography.caption, fontSize: 13 },
});
