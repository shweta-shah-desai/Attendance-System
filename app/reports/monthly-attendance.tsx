import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, router, useFocusEffect } from 'expo-router';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import {
  Card,
  Dropdown,
  Field,
  FieldError,
  Loader,
  ScreenHeader,
  StatusCalendar,
  type DropdownOption,
} from '../../src/components';
import { colors, tints } from '../../src/constants/colors';
import { radius, spacing, MIN_TOUCH } from '../../src/constants/spacing';
import { typography } from '../../src/constants/typography';
import { useAuth } from '../../src/hooks/useAuth';
import { useEmployees } from '../../src/hooks/useEmployees';
import { useSaathiMonth, useWeekOffDays } from '../../src/hooks/useReports';
import { addMonths, currentMonth, prettyMonth } from '../../src/utils/date';
import { employeeStatusLabel, statusMeta } from '../../src/utils/formatters';
import type { AttendanceStatus } from '../../src/types/attendance';

/**
 * "Monthly Attendance" - one Saathi's month as a calendar, with how each day
 * was marked written under the date.
 *
 * The Saathi combo lists inactive Saathi as well as working ones: the report
 * is just as often about the months someone used to work as about this month,
 * and the hint beside each name says which they are.
 */
export default function MonthlyAttendanceScreen() {
  const { status: authStatus } = useAuth();
  const { employees, loading: loadingSaathi, error: saathiError } = useEmployees();
  const weekOffDays = useWeekOffDays();

  const [empId, setEmpId] = useState('');
  const [month, setMonth] = useState(currentMonth);

  // The screen is only useful with a Saathi chosen, so the first name in the
  // list is picked for the user rather than leaving an empty calendar up.
  useEffect(() => {
    if (!empId && employees.length > 0) setEmpId(employees[0].id);
  }, [empId, employees]);

  const { statuses, loading, error, reload } = useSaathiMonth(empId || null, month);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  const options = useMemo<ReadonlyArray<DropdownOption<string>>>(
    () =>
      employees.map((e) => ({
        value: e.id,
        label: e.name,
        hint: employeeStatusLabel(e.status),
        icon: e.status === 'active' ? 'account-check' : 'account-off',
      })),
    [employees],
  );

  /** Headline counts for the chosen month, straight off the calendar's data. */
  const counts = useMemo(() => {
    const marks = Object.values(statuses) as AttendanceStatus[];
    const of = (...wanted: AttendanceStatus[]) =>
      marks.filter((s) => wanted.includes(s)).length;
    return {
      present: of('Present', 'WFH'),
      absent: of('Absent'),
      halfDay: of('Half-day'),
      marked: marks.length,
    };
  }, [statuses]);

  const atCurrentMonth = month >= currentMonth();
  const selected = employees.find((e) => e.id === empId);

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Monthly Attendance"
        subtitle={selected ? selected.name + '  •  ' + prettyMonth(month) : prettyMonth(month)}
      />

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
        <Card title="Saathi" subtitle="Whose month to show">
          <Field label="Saathi name" required>
            <Dropdown
              title="Saathi name"
              value={empId}
              options={options}
              onChange={setEmpId}
              placeholder={loadingSaathi ? 'Loading...' : 'Select a Saathi'}
              disabled={options.length === 0}
            />
          </Field>

          {saathiError ? <FieldError message={saathiError} /> : null}
        </Card>

        {employees.length === 0 && !loadingSaathi ? (
          <View style={styles.empty}>
            <MaterialCommunityIcons
              name="account-group-outline"
              size={40}
              color={colors.textDisabled}
            />
            <Text style={styles.emptyText}>
              There is no Saathi in your register yet, so there is nothing to report on.
            </Text>
            <Pressable
              onPress={() => router.push('/admin/new-saathi')}
              style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
              accessibilityRole="link"
              accessibilityLabel="Go to New Saathi to add one"
            >
              <Text style={styles.linkText}>Add a Saathi</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.calendarCard}>
            {/* Month nav lives here rather than inside StatusCalendar, so the
                grid stays a pure painter of whatever month it is handed. */}
            <View style={styles.monthRow}>
              <Pressable
                onPress={() => setMonth(addMonths(month, -1))}
                style={({ pressed }) => [styles.navBtn, pressed && styles.navBtnPressed]}
                accessibilityRole="button"
                accessibilityLabel="Previous month"
              >
                <MaterialCommunityIcons name="chevron-left" size={28} color={colors.primary} />
              </Pressable>

              <Text style={styles.monthLabel}>{prettyMonth(month)}</Text>

              <Pressable
                onPress={() => !atCurrentMonth && setMonth(addMonths(month, 1))}
                disabled={atCurrentMonth}
                style={({ pressed }) => [
                  styles.navBtn,
                  pressed && styles.navBtnPressed,
                  atCurrentMonth && styles.navBtnDisabled,
                ]}
                accessibilityRole="button"
                accessibilityLabel="Next month"
              >
                <MaterialCommunityIcons
                  name="chevron-right"
                  size={28}
                  color={atCurrentMonth ? colors.textDisabled : colors.primary}
                />
              </Pressable>
            </View>

            <View style={styles.tallyRow}>
              <Tally
                label="Present"
                value={counts.present}
                color={statusMeta.Present.color}
                tint={statusMeta.Present.tint}
              />
              <Tally
                label="Absent"
                value={counts.absent}
                color={statusMeta.Absent.color}
                tint={statusMeta.Absent.tint}
              />
              <Tally
                label="Half-day"
                value={counts.halfDay}
                color={statusMeta['Half-day'].color}
                tint={statusMeta['Half-day'].tint}
              />
            </View>

            {loading && counts.marked === 0 ? (
              <Loader label="Loading this month..." />
            ) : error ? (
              <View style={styles.errorWrap}>
                <FieldError message={error} />
                <Pressable
                  onPress={() => void reload()}
                  style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
                  accessibilityRole="button"
                  accessibilityLabel="Try loading this month again"
                >
                  <Text style={styles.linkText}>Try again</Text>
                </Pressable>
              </View>
            ) : (
              <StatusCalendar month={month} statuses={statuses} weekOffDays={weekOffDays} />
            )}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

interface TallyProps {
  label: string;
  value: number;
  color: string;
  tint: string;
}

/** One of the three day counts above the grid. */
function Tally({ label, value, color, tint }: TallyProps) {
  return (
    <View
      style={[styles.tally, { backgroundColor: tint }]}
      accessibilityLabel={value + ' ' + label}
    >
      <Text style={[styles.tallyValue, { color }]}>{value}</Text>
      <Text style={styles.tallyLabel}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  body: { padding: spacing.lg, paddingBottom: spacing.huge },

  calendarCard: {
    marginTop: spacing.lg,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
  },

  monthRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  navBtn: {
    width: MIN_TOUCH,
    height: MIN_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
  },
  navBtnPressed: { backgroundColor: colors.primaryTint },
  navBtnDisabled: { opacity: 0.4 },
  monthLabel: { ...typography.h2, flex: 1, textAlign: 'center' },

  tallyRow: { flexDirection: 'row', gap: spacing.sm, marginBottom: spacing.lg },
  tally: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.md,
    borderRadius: radius.md,
  },
  tallyValue: { ...typography.h2 },
  tallyLabel: { ...typography.caption, fontSize: 12, marginTop: 2 },

  errorWrap: { paddingVertical: spacing.lg },
  empty: {
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.xl,
    paddingVertical: spacing.xl,
    backgroundColor: tints.neutral,
    borderRadius: radius.lg,
  },
  emptyText: {
    ...typography.caption,
    textAlign: 'center',
    maxWidth: 280,
    paddingHorizontal: spacing.lg,
  },

  link: { marginTop: spacing.sm, alignSelf: 'center' },
  linkPressed: { opacity: 0.6 },
  linkText: {
    ...typography.captionStrong,
    fontSize: 14,
    color: colors.primary,
    textDecorationLine: 'underline',
  },
});
