import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Redirect, router, useFocusEffect } from 'expo-router';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import {
  Card,
  Dropdown,
  Field,
  FieldError,
  Loader,
  MonthYearPicker,
  ScreenHeader,
  type DropdownOption,
} from '../../src/components';
import { colors, tints } from '../../src/constants/colors';
import { radius, shadow, spacing, MIN_TOUCH } from '../../src/constants/spacing';
import { typography } from '../../src/constants/typography';
import { autoMarkMonthPresent, planAutoMonth } from '../../src/db/queries/attendance';
import type { AutoMonthPlan, AutoMonthResult } from '../../src/db/queries/attendance';
import { scheduleSync } from '../../src/services/sync';
import { useAuth } from '../../src/hooks/useAuth';
import { useEmployees } from '../../src/hooks/useEmployees';
import { useAttendanceYears } from '../../src/hooks/useReports';
import { hasRokadiService, MAX_BIWEEKLY_PRESENT_DAYS } from '../../src/types/attendance';
import { currentMonth, prettyMonth, toUi } from '../../src/utils/date';
import { wageTotalLabel } from '../../src/utils/formatters';

/**
 * Who Auto Hajari will generate for, and why.
 *
 * It assumes days nobody observed, which is defensible only when the wage does
 * not depend on the count. A Monthly wage does not. **Rokadi does** - an
 * assumed day there is money - so one Rokadi service among several is enough
 * to refuse the whole month.
 *
 * **Bi-weekly is accepted**, capped at 15 present days for the month - the same
 * flat fortnight the payout prices against. No dates are asked for: the first
 * 15 eligible days are marked and the rest left to the Hajari form, so the
 * screen stays one Saathi, one month, one tap.
 *
 * **Since v11 a day is marked per job**, so this screen is a checkbox list: one
 * row per service, all ticked by default, and the run writes a month of days
 * for each ticked job. That is what makes the Rokadi rule a line rather than a
 * refusal - the cooking can be generated while the per-day cleaning is left
 * alone.
 *
 * Every one of those rules lives in `planAutoMonth`, which both this screen and
 * `autoMarkMonthPresent` read - the screen to disable Generate and say why, the
 * writer to refuse however the call arrives. There is no second copy here to
 * drift out of step.
 */

/**
 * "Auto Hajari (Attendance)" - marks a whole month Present for one Saathi in
 * one tap, instead of marking day after day on the Hajari form.
 *
 * The Saathi combo lists every Working Saathi, not only the eligible ones: a
 * Rokadi Saathi silently missing from the list reads as a bug, whereas naming
 * the rule when they are picked teaches it. Generate Entry is then disabled,
 * and `autoMarkMonthPresent` refuses the same case server-side, so the rule
 * holds however the call arrives.
 *
 * Nothing already in the register is touched. Days that carry an entry are
 * left exactly as they are and reported back as skipped, and the (Saathi, date)
 * uniqueness means a second run over the same month adds nothing.
 */
export default function AutoHajariScreen() {
  const { status: authStatus, user } = useAuth();
  const years = useAttendanceYears();

  // Only a Saathi still on the books can be given a month of attendance.
  const {
    employees,
    loading: listLoading,
    error: listError,
    reload,
  } = useEmployees({ status: 'active' });

  const [empId, setEmpId] = useState('');
  const [month, setMonth] = useState(currentMonth);
  /**
   * Which services to generate for. Null means "not touched yet", which reads
   * as all of them - the spec's default, and what the boxes show.
   */
  const [picked, setPicked] = useState<string[] | null>(null);

  /** What a run would do - the single source of the rules. See planAutoMonth. */
  const [plan, setPlan] = useState<AutoMonthPlan | null>(null);
  const [planning, setPlanning] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  useEffect(
    () => () => {
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
    },
    [],
  );

  const options = useMemo<ReadonlyArray<DropdownOption<string>>>(
    () =>
      employees.map((e) => ({
        value: e.id,
        label: e.name,
        hint: wageTotalLabel(e.wage_total, e.wage_types, e.service_count),
        icon: hasRokadiService(e) ? 'cash-clock' : 'calendar-month',
      })),
    [employees],
  );

  const selected = employees.find((e) => e.id === empId) ?? null;

  // A new Saathi or month is a different run, so the ticks go back to the
  // default. Keeping them would carry one Saathi's choice onto the next.
  useEffect(() => {
    setPicked(null);
  }, [empId, month]);

  // The plan is read on every change of the three inputs it depends on, so the
  // refusal on screen is always the one the writer would throw.
  useEffect(() => {
    let live = true;
    if (!empId) {
      setPlan(null);
      return () => {
        live = false;
      };
    }
    setPlanning(true);
    void planAutoMonth({
      emp_id: empId,
      month,
      entered_by: null,
      service_names: picked ?? undefined,
    })
      .then((next) => {
        if (live) setPlan(next);
      })
      .catch(() => {
        if (live) setPlan(null);
      })
      .finally(() => {
        if (live) setPlanning(false);
      });
    return () => {
      live = false;
    };
  }, [empId, month, picked]);

  /** Every service the plan considered - the rows of the checkbox list. */
  const rows = plan?.services ?? [];
  const chosen = picked ?? rows.map((r) => r.service_name);
  const toggleService = (name: string) => {
    setError(null);
    setPicked((prev) => {
      const base = prev ?? rows.map((r) => r.service_name);
      return base.includes(name) ? base.filter((n) => n !== name) : [...base, name];
    });
  };

  const eligible = !!plan && plan.blocked === null && plan.would_add > 0;
  const canGenerate = !!selected && eligible && !busy && !planning;

  const generate = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const result = await autoMarkMonthPresent({
        emp_id: selected.id,
        month,
        entered_by: user?.id ?? null,
        service_names: picked ?? undefined,
      });
      // One run can write a whole month; the debounce folds that into a
      // single upload.
      scheduleSync();
      setConfirming(false);
      setDone(describe(month, result));
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
      bannerTimer.current = setTimeout(() => setDone(null), 8000);
    } catch (e) {
      setError(
        e instanceof Error && e.message
          ? e.message
          : 'Could not generate these entries. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  // A failed load leaves the list empty too, so it must not be reported as
  // "no Saathi yet" - that sends the user off to add a duplicate.
  const noSaathi = !listLoading && !listError && employees.length === 0;

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Auto Hajari (Attendance)"
        subtitle={selected ? selected.name + '  •  ' + prettyMonth(month) : prettyMonth(month)}
      />

      <ScrollView contentContainerStyle={styles.body}>
        {done ? (
          <View style={styles.successBanner}>
            <MaterialCommunityIcons name="check-circle" size={22} color={colors.success} />
            <Text style={styles.successText}>{done}</Text>
            <Pressable
              onPress={() => setDone(null)}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Hide message"
            >
              <MaterialCommunityIcons name="close" size={18} color={colors.textSecondary} />
            </Pressable>
          </View>
        ) : null}

        {listError ? (
          <View style={styles.listError}>
            <FieldError message={listError} />
            <Pressable
              onPress={() => void reload()}
              style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
              accessibilityRole="button"
              accessibilityLabel="Try loading the Saathi list again"
            >
              <Text style={styles.linkText}>Try again</Text>
            </Pressable>
          </View>
        ) : null}

        {noSaathi ? (
          <View style={styles.noSaathi}>
            <MaterialCommunityIcons name="account-alert" size={22} color={colors.warning} />
            <View style={styles.noSaathiText}>
              <Text style={styles.noSaathiTitle}>No Working Saathi yet</Text>
              <Text style={styles.noSaathiBody}>
                Auto Hajari needs a Working Saathi to mark. Add one first.
              </Text>
              <Pressable
                onPress={() => router.push('/admin/new-saathi')}
                style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
                accessibilityRole="link"
                accessibilityLabel="Go to New Saathi"
              >
                <Text style={styles.linkText}>Add a new Saathi</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        <Card title="Auto Hajari details" subtitle="Fields marked * are must">
          <Field
            label="Saathi name"
            required
            hint={selected ? undefined : 'Whose month to generate'}
          >
            <Dropdown
              title="Saathi name"
              value={empId}
              options={options}
              onChange={(next) => {
                setEmpId(next);
                setError(null);
              }}
              placeholder={listLoading ? 'Loading...' : 'Select a Saathi'}
              disabled={options.length === 0 || busy}
            />
          </Field>

          <Field label="Month & Year" required>
            <MonthYearPicker
              value={month}
              onChange={(next) => {
                setMonth(next);
                setError(null);
              }}
              years={years}
              disabled={busy}
            />
          </Field>

          {listLoading && employees.length === 0 ? <Loader label="Loading Saathi..." /> : null}

          {/* One row per service (v11), all ticked by default. The row is also
              where a service's own story is told - "paid Rokadi", "already at
              the 15-day ceiling", "15 of 31 days" - because that is per job
              and a single notice box could only say one of them. */}
          {selected && rows.length > 0 ? (
            <Field
              label="Services"
              required
              hint={
                rows.length > 1
                  ? 'All ticked by default - untick a job to leave it out'
                  : undefined
              }
            >
              <View style={styles.serviceList}>
                {rows.map((row) => {
                  const ticked = chosen.includes(row.service_name);
                  return (
                    <Pressable
                      key={row.service_name}
                      onPress={() => toggleService(row.service_name)}
                      disabled={busy}
                      style={({ pressed }) => [
                        styles.serviceRow,
                        pressed && styles.serviceRowPressed,
                      ]}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: ticked, disabled: busy }}
                      accessibilityLabel={row.service_name + ', ' + serviceLine(row)}
                      testID={'service-' + row.service_name}
                    >
                      <MaterialCommunityIcons
                        name={ticked ? 'checkbox-marked' : 'checkbox-blank-outline'}
                        size={22}
                        color={ticked ? colors.primary : colors.textDisabled}
                      />
                      <View style={styles.serviceText}>
                        <Text style={styles.serviceName}>{row.service_name}</Text>
                        <Text
                          style={[
                            styles.serviceHint,
                            row.skipped_reason ? styles.serviceHintWarn : null,
                          ]}
                        >
                          {serviceLine(row)}
                        </Text>
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </Field>
          ) : null}

          {selected && plan?.blocked ? (
            <View style={styles.blockedBox}>
              <MaterialCommunityIcons name="cash-remove" size={20} color={colors.warning} />
              <Text style={styles.blockedText}>{plan.blocked}</Text>
            </View>
          ) : null}

          {selected && plan && !plan.blocked ? (
            <View style={styles.noticeBox}>
              <MaterialCommunityIcons name="calendar-check" size={18} color={colors.primary} />
              <Text style={styles.noticeText}>{planText(month, plan, chosen)}</Text>
            </View>
          ) : null}

          {error ? <FieldError message={error} /> : null}

          <View style={styles.actions}>
            <Pressable
              onPress={() => {
                setError(null);
                setConfirming(true);
              }}
              disabled={!canGenerate}
              style={({ pressed }) => [
                styles.btn,
                styles.btnPrimary,
                pressed && styles.btnPrimaryPressed,
                !canGenerate && styles.btnDisabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Generate entries for this Saathi and month"
              accessibilityState={{ disabled: !canGenerate }}
              testID="generate-entry"
            >
              <MaterialCommunityIcons
                name="calendar-multiple-check"
                size={20}
                color={colors.onColor}
              />
              <Text style={styles.btnPrimaryText}>
                {busy ? 'Generating...' : 'Generate Entry'}
              </Text>
            </Pressable>
          </View>
        </Card>
      </ScrollView>

      <ConfirmGenerate
        name={selected?.name ?? ''}
        month={month}
        plan={plan}
        chosen={chosen}
        visible={confirming}
        busy={busy}
        error={error}
        onConfirm={() => void generate()}
        onCancel={() => setConfirming(false)}
      />
    </View>
  );
}

interface ConfirmProps {
  name: string;
  month: string;
  plan: AutoMonthPlan | null;
  chosen: string[];
  visible: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Generate confirmation.
 *
 * One tap here writes as many rows as the month is long, so it names the
 * Saathi and the month and repeats that existing entries survive untouched.
 */
function ConfirmGenerate({
  name,
  month,
  plan,
  chosen,
  visible,
  busy,
  error,
  onConfirm,
  onCancel,
}: ConfirmProps) {
  return (
    <Modal
      transparent
      visible={visible}
      animationType="fade"
      onRequestClose={busy ? () => {} : onCancel}
    >
      <View style={styles.scrim}>
        <View style={styles.dialog}>
          <View style={styles.dialogIcon}>
            <MaterialCommunityIcons
              name="calendar-multiple-check"
              size={28}
              color={colors.primary}
            />
          </View>

          <Text style={styles.dialogTitle}>Generate this month?</Text>
          <Text style={styles.dialogBody}>
            {name +
              ' will be marked Present on ' +
              (plan
                ? plan.would_add === 1
                  ? '1 day'
                  : plan.would_add + ' days'
                : 'every day') +
              ' of ' +
              prettyMonth(month) +
              (plan
                ? ', across ' +
                  (chosen.length === 1 ? chosen[0] : chosen.length + ' services')
                : '') +
              '. Days that already have an entry are left as they are.'}
          </Text>

          {error ? <FieldError message={error} /> : null}

          <View style={styles.dialogActions}>
            <Pressable
              onPress={onCancel}
              disabled={busy}
              style={({ pressed }) => [
                styles.dialogBtn,
                styles.dialogBtnGhost,
                pressed && styles.dialogBtnPressed,
                busy && styles.dialogBtnDisabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Do not generate"
            >
              <Text style={styles.dialogBtnGhostText}>Cancel</Text>
            </Pressable>

            <Pressable
              onPress={onConfirm}
              disabled={busy}
              style={({ pressed }) => [
                styles.dialogBtn,
                styles.dialogBtnPrimary,
                pressed && styles.dialogBtnPressed,
                busy && styles.dialogBtnDisabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Generate the entries"
              testID="confirm-generate"
            >
              <Text style={styles.dialogBtnPrimaryText}>
                {busy ? 'Generating...' : 'Generate'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/**
 * One service's line under its checkbox.
 *
 * It answers the only question a per-service run raises - what will this box
 * actually do - and it has to carry the reasons too, because they are per job:
 * one service can be at the Bi-weekly ceiling while another is outside its
 * Kaam period and a third is simply ready.
 */
function serviceLine(row: AutoMonthPlan['services'][number]): string {
  if (row.skipped_reason) return row.skipped_reason;

  const head =
    row.would_add === 0
      ? 'Every eligible day is already marked'
      : (row.would_add === 1 ? '1 day' : row.would_add + ' days') + ' to mark';

  const window =
    row.trimmed && row.from
      ? ' (' + toUi(row.from) + ' to ' + toUi(row.to) + ')'
      : '';

  const cap =
    row.capped && row.wage_type === 'Bi-weekly'
      ? ' - capped at ' + MAX_BIWEEKLY_PRESENT_DAYS + ' days for a Bi-weekly wage'
      : '';

  return row.wage_type + '  •  ' + head + window + cap;
}

/**
 * What the run would do in total, in one sentence - the preview above Generate.
 *
 * It leads with the day count rather than the services, because that is the
 * number a household can check against what they remember. The per-service
 * detail is already on each row.
 */
function planText(month: string, plan: AutoMonthPlan, chosen: string[]): string {
  const running = plan.services.filter(
    (sv) => sv.skipped_reason === null && chosen.includes(sv.service_name),
  );

  if (running.length === 0) {
    return 'Nothing is ticked that can be generated, so Generate has nothing to write.';
  }
  if (plan.would_add === 0) {
    return (
      'Every eligible day of ' +
      prettyMonth(month) +
      ' is already marked for ' +
      (running.length === 1 ? running[0].service_name : 'these services') +
      ', so nothing would change.'
    );
  }

  const across =
    running.length === 1
      ? ' for ' + running[0].service_name
      : ' across ' + running.length + ' services';

  return (
    (plan.would_add === 1 ? '1 day' : plan.would_add + ' days') +
    ' of ' +
    prettyMonth(month) +
    across +
    ' would be set Present. Days that already have an entry are left exactly as they are.'
  );
}

/**
 * What the run did, in one sentence.
 *
 * A per-service run can do three different things at once - write a month for
 * one job, find another already marked, skip a third as Rokadi - so the
 * sentence names the services it wrote for and counts the rest rather than
 * trying to narrate all of them.
 */
function describe(month: string, result: AutoMonthResult): string {
  const wrote = result.services.filter((sv) => sv.added > 0);
  const period = prettyMonth(month);

  if (wrote.length === 0) {
    const capped = result.services.some((sv) => sv.capped);
    return (
      'Nothing was generated for ' +
      result.emp_name +
      ' in ' +
      period +
      (capped
        ? ': the Bi-weekly ceiling of ' +
          MAX_BIWEEKLY_PRESENT_DAYS +
          ' present days is already reached.'
        : result.skipped > 0
          ? ': every eligible day is already marked.'
          : '.')
    );
  }

  const names = wrote.map((sv) => sv.service_name).join(' and ');
  const left =
    result.skipped > 0
      ? ' ' +
        result.skipped +
        (result.skipped === 1 ? ' day was' : ' days were') +
        ' already marked and left unchanged.'
      : '';
  const capped = wrote.filter((sv) => sv.capped);
  const cap =
    capped.length > 0
      ? ' ' +
        capped.map((sv) => sv.service_name).join(' and ') +
        ' stopped at the Bi-weekly ' +
        MAX_BIWEEKLY_PRESENT_DAYS +
        '-day ceiling.'
      : '';

  return (
    result.added +
    (result.added === 1 ? ' day' : ' days') +
    ' of ' +
    period +
    ' marked Present for ' +
    result.emp_name +
    ' (' +
    names +
    ').' +
    left +
    cap
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  body: { padding: spacing.lg, paddingBottom: spacing.huge },

  successBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: tints.success,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.lg,
  },
  successText: { ...typography.captionStrong, color: colors.success, flex: 1, fontSize: 14 },

  listError: { marginBottom: spacing.lg },

  noSaathi: {
    flexDirection: 'row',
    gap: spacing.sm,
    backgroundColor: tints.warning,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.lg,
  },
  noSaathiText: { flex: 1 },
  noSaathiTitle: { ...typography.captionStrong, fontSize: 14, color: colors.warning },
  noSaathiBody: { ...typography.caption, fontSize: 13, marginTop: 2 },

  // The service checkbox list. Rows rather than chips: each carries a second
  // line - what it will do, or why it will not - which a chip cannot.
  serviceList: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  serviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: MIN_TOUCH,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  serviceRowPressed: { backgroundColor: colors.primaryTint },
  serviceText: { flex: 1 },
  serviceName: { ...typography.bodyStrong, fontSize: 15 },
  serviceHint: { ...typography.caption, fontSize: 12, marginTop: 2, lineHeight: 17 },
  serviceHintWarn: { color: colors.warning },

  noticeBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    backgroundColor: colors.primaryTint,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.lg,
  },
  noticeText: { ...typography.caption, fontSize: 13, flex: 1, lineHeight: 19 },

  blockedBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    backgroundColor: tints.warning,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.lg,
  },
  blockedText: {
    ...typography.caption,
    fontSize: 13,
    flex: 1,
    lineHeight: 19,
    color: colors.textPrimary,
  },

  actions: { marginTop: spacing.xl },
  btn: {
    minHeight: MIN_TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1.5,
  },
  btnPrimary: { backgroundColor: colors.primary, borderColor: colors.primary },
  btnPrimaryPressed: { backgroundColor: colors.primaryDark },
  btnPrimaryText: { ...typography.button, color: colors.onColor },
  btnDisabled: { opacity: 0.5 },

  scrim: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  dialog: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.lg,
    ...shadow.raised,
  },
  dialogIcon: {
    width: 52,
    height: 52,
    borderRadius: radius.pill,
    backgroundColor: colors.primaryTint,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    marginBottom: spacing.md,
  },
  dialogTitle: { ...typography.h3, textAlign: 'center' },
  dialogBody: {
    ...typography.body,
    fontSize: 15,
    textAlign: 'center',
    color: colors.textSecondary,
    marginTop: spacing.sm,
    lineHeight: 22,
  },
  dialogActions: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.xl },
  dialogBtn: {
    flex: 1,
    height: MIN_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1.5,
  },
  dialogBtnPressed: { opacity: 0.8 },
  dialogBtnDisabled: { opacity: 0.5 },
  dialogBtnGhost: { backgroundColor: colors.surface, borderColor: colors.border },
  dialogBtnGhostText: { ...typography.button, fontSize: 15, color: colors.textSecondary },
  dialogBtnPrimary: { backgroundColor: colors.primary, borderColor: colors.primary },
  dialogBtnPrimaryText: { ...typography.button, fontSize: 15, color: colors.onColor },

  link: { marginTop: spacing.sm, alignSelf: 'flex-start' },
  linkPressed: { opacity: 0.6 },
  linkText: {
    ...typography.captionStrong,
    fontSize: 14,
    color: colors.primary,
    textDecorationLine: 'underline',
  },
});
