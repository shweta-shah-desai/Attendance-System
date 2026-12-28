import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, useFocusEffect } from 'expo-router';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import {
  Card,
  FieldError,
  Loader,
  MonthYearPicker,
  ScreenHeader,
} from '../../src/components';
import { colors, tints } from '../../src/constants/colors';
import { radius, shadow, spacing } from '../../src/constants/spacing';
import { typography } from '../../src/constants/typography';
import { useAuth } from '../../src/hooks/useAuth';
import { useAttendanceYears, useMonthCounts } from '../../src/hooks/useReports';
import { currentMonth, prettyMonth } from '../../src/utils/date';
import { statusMeta } from '../../src/utils/formatters';
import type { EmployeeMonthSummary } from '../../src/types/report';

/** Name takes the slack; the two count columns are fixed and narrow. */
const COL = { count: 72 } as const;

/**
 * "Saathi wise Attendance Count" - every Saathi in the register with their
 * Present and Absent day counts for one month.
 */
export default function SaathiCountScreen() {
  const { status: authStatus } = useAuth();
  const years = useAttendanceYears();

  const [month, setMonth] = useState(currentMonth);

  const { rows, loading, error, reload } = useMonthCounts(month);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  const totals = useMemo(
    () =>
      rows.reduce(
        (acc, r) => ({
          present: acc.present + r.tally.Present + r.tally.WFH,
          absent: acc.absent + r.tally.Absent,
        }),
        { present: 0, absent: 0 },
      ),
    [rows],
  );

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  return (
    <View style={styles.root}>
      <ScreenHeader title="Saathi wise Attendance Count" subtitle={prettyMonth(month)} />

      <ScrollView
        contentContainerStyle={styles.body}
        refreshControl={
          <RefreshControl
            refreshing={loading}
            onRefresh={() => void reload()}
            colors={[colors.primary]}
            tintColor={colors.primary}
          />
        }
      >
        <Card title="Period" subtitle="Month and year to count">
          <MonthYearPicker value={month} onChange={setMonth} years={years} />
        </Card>

        <Text style={styles.summaryLine}>
          {(rows.length === 1 ? '1 Saathi' : rows.length + ' Saathi') +
            '  •  ' +
            prettyMonth(month)}
        </Text>

        <View style={styles.tableCard}>
          <View style={styles.headRow}>
            <Text style={[styles.headCell, styles.flexCell]}>Saathi</Text>
            <Text style={[styles.headCell, styles.headCellRight, { width: COL.count }]}>
              Present
            </Text>
            <Text style={[styles.headCell, styles.headCellRight, { width: COL.count }]}>
              Absent
            </Text>
          </View>

          {rows.map((row, i) => (
            <Row key={row.empId} row={row} striped={i % 2 === 1} />
          ))}

          {loading && rows.length === 0 ? (
            <Loader label="Counting..." />
          ) : error ? (
            <View style={styles.errorWrap}>
              <FieldError message={error} />
              <Pressable
                onPress={() => void reload()}
                style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
                accessibilityRole="button"
                accessibilityLabel="Try loading this report again"
              >
                <Text style={styles.linkText}>Try again</Text>
              </Pressable>
            </View>
          ) : rows.length === 0 ? (
            <View style={styles.empty}>
              <MaterialCommunityIcons
                name="chart-box-outline"
                size={40}
                color={colors.textDisabled}
              />
              <Text style={styles.emptyText}>
                No Saathi was on the register in {prettyMonth(month)}.
              </Text>
            </View>
          ) : (
            <View style={styles.totalRow}>
              <Text style={[styles.totalLabel, styles.flexCell]}>Total</Text>
              <Text
                style={[styles.totalValue, { width: COL.count, color: statusMeta.Present.color }]}
              >
                {totals.present}
              </Text>
              <Text
                style={[styles.totalValue, { width: COL.count, color: statusMeta.Absent.color }]}
              >
                {totals.absent}
              </Text>
            </View>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

/**
 * One Saathi's line. WFH counts into Present because it is a worked day, which
 * is the same rule the wage sheet uses; the days that are neither Present nor
 * Absent are named under the row rather than given columns of their own, so
 * the two the report is about stay the two that are easy to read.
 */
function Row({ row, striped }: { row: EmployeeMonthSummary; striped: boolean }) {
  const present = row.tally.Present + row.tally.WFH;
  const absent = row.tally.Absent;

  const others = (
    ['Half-day', 'Leave', 'Holiday', 'Weekend'] as const
  ).filter((s) => row.tally[s] > 0);

  return (
    <View
      style={[styles.row, striped && styles.rowStriped]}
      accessibilityLabel={row.empName + ', ' + present + ' present, ' + absent + ' absent'}
    >
      <View style={styles.flexCell}>
        <Text style={styles.nameText} numberOfLines={2}>
          {row.empName}
        </Text>
        {others.length > 0 ? (
          <Text style={styles.otherText} numberOfLines={1}>
            {others.map((s) => row.tally[s] + ' ' + statusMeta[s].label).join('  •  ')}
          </Text>
        ) : null}
      </View>

      <Text style={[styles.countText, { width: COL.count, color: statusMeta.Present.color }]}>
        {present}
      </Text>
      <Text style={[styles.countText, { width: COL.count, color: statusMeta.Absent.color }]}>
        {absent}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  body: { padding: spacing.lg, paddingBottom: spacing.huge },

  summaryLine: {
    ...typography.caption,
    fontSize: 12,
    marginTop: spacing.lg,
    marginBottom: spacing.sm,
  },

  tableCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadow.card,
  },

  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    backgroundColor: colors.primaryTint,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headCell: { ...typography.captionStrong, fontSize: 12, color: colors.primaryDark },
  headCellRight: { textAlign: 'right' },
  flexCell: { flex: 1 },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  rowStriped: { backgroundColor: tints.neutral },
  nameText: { ...typography.bodyStrong, fontSize: 15 },
  otherText: { ...typography.caption, fontSize: 11, marginTop: 2 },
  countText: { ...typography.bodyStrong, fontSize: 16, textAlign: 'right' },

  totalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    backgroundColor: colors.primaryTint,
  },
  totalLabel: { ...typography.captionStrong, fontSize: 13, color: colors.primaryDark },
  totalValue: { ...typography.bodyStrong, fontSize: 16, textAlign: 'right' },

  errorWrap: { padding: spacing.lg },
  empty: { alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xl },
  emptyText: { ...typography.caption, textAlign: 'center', maxWidth: 260 },

  link: { marginTop: spacing.sm, alignSelf: 'center' },
  linkPressed: { opacity: 0.6 },
  linkText: {
    ...typography.captionStrong,
    fontSize: 14,
    color: colors.primary,
    textDecorationLine: 'underline',
  },
});
