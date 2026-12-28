import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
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
import { radius, spacing, MIN_TOUCH } from '../../src/constants/spacing';
import { typography } from '../../src/constants/typography';
import { removeAdvance, saveAdvance } from '../../src/db/queries/advances';
import { useAuth } from '../../src/hooks/useAuth';
import { useEmployees } from '../../src/hooks/useEmployees';
import { useMonthAdvances, useSaathiAdvances } from '../../src/hooks/useAdvances';
import { useAttendanceYears } from '../../src/hooks/useReports';
import { scheduleSync } from '../../src/services/sync';
import { currentMonth, prettyMonth } from '../../src/utils/date';
import { employeeStatusLabel, inr, wageTotalLabel } from '../../src/utils/formatters';
import { goBack } from '../../src/utils/navigation';
import { sanitizeAmount } from '../../src/utils/validators';
import type { AdvancePaymentWithEmployee } from '../../src/types/payout';
import type { SaveAdvanceResult } from '../../src/db/queries/advances';

/**
 * "Advance Payment" - records money handed to a Saathi before payday.
 *
 * Come payday the month owes that much less, and `attendance_payout.adv_amt` is
 * what carries that into the sheet. This screen writes the advance; **Auto
 * Calculation is what applies it**, because a payout line is a snapshot of what
 * the month was priced against and an advance edited later must not silently
 * restate a month that was already settled. The screen says so out loud after
 * every save rather than hiding the two-step - a household that records an
 * advance and then wonders why the sheet has not moved has been failed by the
 * silence, not by the design.
 *
 * The advance is against a *service*, not just a Saathi, because everything
 * downstream of it is: the payout is one line per job, and a Payable that is
 * not per job cannot be read back out of the sheet. A Saathi with one undivided
 * service never sees that choice - the combo has a single entry and picks it
 * itself.
 *
 * One figure per (Saathi, month, service), which the table enforces. Handing
 * over cash a second time *raises* the figure rather than adding a row: there
 * is no date column to tell two rows apart, so a second row would be
 * indistinguishable from a duplicate and would deduct twice. The form loads the
 * existing figure into the field for exactly that reason - what is on screen is
 * what is stored, so a change is visibly a change.
 */
export default function AdvancePaymentScreen() {
  const { status: authStatus } = useAuth();
  const years = useAttendanceYears();

  // Every Saathi, not only the working ones - the same reasoning as the other
  // two Payment screens: an advance given in a month somebody has since stopped
  // working is still owed back out of that month.
  const {
    employees,
    loading: listLoading,
    error: listError,
    reload: reloadList,
  } = useEmployees();

  const [empId, setEmpId] = useState('');
  const [month, setMonth] = useState(currentMonth);
  const [serviceName, setServiceName] = useState('');
  const [amount, setAmount] = useState('');
  /** True once the field has been touched, so the mirror stops overwriting it. */
  const [edited, setEdited] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, setPending] = useState<AdvancePaymentWithEmployee | null>(null);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selected = employees.find((e) => e.id === empId) ?? null;

  const {
    services,
    advances,
    loading: saathiLoading,
    error: saathiError,
    reload: reloadSaathi,
  } = useSaathiAdvances(empId || null, month);

  const {
    rows: monthRows,
    loading: monthLoading,
    error: monthError,
    reload: reloadMonth,
  } = useMonthAdvances(month);

  useFocusEffect(
    useCallback(() => {
      void reloadList();
      void reloadSaathi();
      void reloadMonth();
    }, [reloadList, reloadSaathi, reloadMonth]),
  );

  useEffect(
    () => () => {
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
    },
    [],
  );

  // A new Saathi or month is a different advance, so the field goes back to
  // mirroring what is stored. Carrying the typed digits across would offer one
  // Saathi's advance for another, one tap from being saved.
  useEffect(() => {
    setEdited(false);
    setError(null);
  }, [empId, month]);

  // A Saathi with one service has no choice to make, so it is made for them.
  // Any other selection is cleared when the list changes under it, rather than
  // left pointing at a job this Saathi does not have.
  useEffect(() => {
    if (services.length === 1) {
      setServiceName(services[0].service_name);
      return;
    }
    setServiceName((prev) =>
      services.some((s) => s.service_name === prev) ? prev : '',
    );
  }, [services]);

  const service = services.find((s) => s.service_name === serviceName) ?? null;
  const existing = advances.find((a) => a.service_name === serviceName) ?? null;

  // What is stored for the picked service, as the field would hold it.
  const mirror = existing == null ? '' : String(Math.round(existing.adv_amt));
  useEffect(() => {
    if (edited) return;
    setAmount(mirror);
  }, [mirror, edited]);
  // Switching service is a different figure, so the mirror takes over again.
  useEffect(() => {
    setEdited(false);
  }, [serviceName]);

  const options = useMemo<ReadonlyArray<DropdownOption<string>>>(
    () =>
      employees.map((e) => ({
        value: e.id,
        label: e.name,
        hint:
          wageTotalLabel(e.wage_total, e.wage_types, e.service_count) +
          '  •  ' +
          employeeStatusLabel(e.status),
        icon: e.status === 'active' ? 'account-check' : 'account-off',
      })),
    [employees],
  );

  const serviceOptions = useMemo<ReadonlyArray<DropdownOption<string>>>(
    () =>
      services.map((s) => {
        const adv = advances.find((a) => a.service_name === s.service_name);
        return {
          value: s.service_name,
          label: s.service_name,
          hint:
            inr(s.wage_amt) +
            ' (' +
            s.wage_type +
            ')' +
            (adv ? '  •  ' + inr(adv.adv_amt) + ' advanced' : ''),
          icon: adv ? 'cash-check' : 'briefcase-outline',
        };
      }),
    [services, advances],
  );

  const typed = amount === '' ? null : Number(amount);
  /** True when the field says exactly what is already stored. */
  const unchanged =
    (existing == null && typed == null) ||
    (existing != null && typed != null && Math.abs(existing.adv_amt - typed) < 0.005);

  const canSave = !!selected && !!service && typed != null && !busy && !unchanged;

  const save = async () => {
    if (!selected || !service || typed == null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await saveAdvance({
        emp_id: selected.id,
        month,
        service_name: service.service_name,
        adv_amt: typed,
      });
      // The row is already safe on this phone; this only queues the backup.
      scheduleSync();
      // Reloaded before anything else, so the month's list below already shows
      // the row by the time the banner announces it. Nothing between the write
      // and this await, either: a throw in between - formatting the message,
      // say - would leave the screen insisting the save failed over a row that
      // is in the table, which is what sent people off to refresh by hand.
      await Promise.all([reloadSaathi(), reloadMonth()]);
      // A clean form for the next advance. The figures are not kept in the
      // fields because they are now in the list below and in the banner, and a
      // form still holding them reads as a save that did not happen. Picking
      // the Saathi again brings the stored figure back, which is the one case
      // the mirror exists for.
      setEmpId('');
      setServiceName('');
      setAmount('');
      setEdited(false);
      setDone(describeSave(result));
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
      bannerTimer.current = setTimeout(() => setDone(null), 9000);
    } catch (e) {
      setError(
        e instanceof Error && e.message
          ? e.message
          : 'Could not save this advance. Please try again.',
      );
      // A failure here can still have left a row behind, so the list is
      // refreshed rather than left stale beside the error.
      void Promise.all([reloadSaathi(), reloadMonth()]);
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async () => {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const result = await removeAdvance(pending.id);
      scheduleSync();
      setPending(null);
      await Promise.all([reloadSaathi(), reloadMonth()]);
      setEdited(false);
      setDone(
        inr(result.adv_amt) +
          ' advanced to ' +
          result.emp_name +
          ' for ' +
          result.service_name +
          ' has been removed.' +
          (result.payout_exists
            ? ' The payout sheet still deducts it until Auto Calculation is run again for ' +
              prettyMonth(month) +
              '.'
            : ''),
      );
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
      bannerTimer.current = setTimeout(() => setDone(null), 9000);
    } catch (e) {
      setError(
        e instanceof Error && e.message
          ? e.message
          : 'Could not remove this advance. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  // A failed load leaves the list empty too, so it must not be reported as
  // "no Saathi yet" - that sends the user off to add a duplicate.
  const noSaathi = !listLoading && !listError && employees.length === 0;
  const noService = !!selected && !saathiLoading && services.length === 0;
  const monthTotal = monthRows.reduce((acc, r) => acc + r.adv_amt, 0);

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Advance Payment"
        subtitle={selected ? selected.name + '  •  ' + prettyMonth(month) : prettyMonth(month)}
      />

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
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
          <View>
            <FieldError message={listError} />
            <Pressable
              onPress={() => void reloadList()}
              style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
              accessibilityRole="button"
              accessibilityLabel="Try loading the Saathi list again"
            >
              <Text style={styles.linkText}>Try again</Text>
            </Pressable>
          </View>
        ) : null}

        {noSaathi ? (
          <View style={styles.noticeBox}>
            <MaterialCommunityIcons name="account-alert" size={22} color={colors.warning} />
            <View style={styles.noticeText}>
              <Text style={styles.noticeTitle}>No Saathi yet</Text>
              <Text style={styles.noticeBody}>
                An advance is recorded for one Saathi at a time. Add one first.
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

        <Card title="Advance details" subtitle="Fields marked * are must">
          <Field
            label="Saathi name"
            required
            hint={selected ? undefined : 'Who the advance was given to'}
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

          {/* Which job the advance comes off. A Saathi with one service has it
              chosen for them, so the combo is only ever a real question when
              there is a real choice to make. */}
          <Field
            label="Service"
            required
            hint={
              services.length > 1
                ? 'The advance is deducted from this job on the payout sheet'
                : undefined
            }
          >
            <Dropdown
              title="Service"
              value={serviceName}
              options={serviceOptions}
              onChange={(next) => {
                setServiceName(next);
                setError(null);
              }}
              placeholder={
                !selected
                  ? 'Select a Saathi first'
                  : saathiLoading
                    ? 'Loading...'
                    : 'Select a service'
              }
              disabled={!selected || serviceOptions.length === 0 || busy}
            />
          </Field>

          <Field
            label="Advance amount"
            required
            hint={
              service
                ? 'Against ' + inr(service.wage_amt) + ' (' + service.wage_type + ')'
                : undefined
            }
          >
            <View style={styles.amountRow}>
              <Text style={styles.rupee}>{'₹'}</Text>
              <TextInput
                value={amount}
                onChangeText={(t) => {
                  setEdited(true);
                  setError(null);
                  setAmount(sanitizeAmount(t));
                }}
                placeholder="0"
                placeholderTextColor={colors.textDisabled}
                keyboardType="number-pad"
                maxLength={7}
                editable={!busy && !!service}
                style={styles.amountInput}
                accessibilityLabel="Advance amount in rupees"
                testID="advance-amount"
              />
            </View>
          </Field>

          {listLoading && employees.length === 0 ? <Loader label="Loading Saathi..." /> : null}
          {saathiLoading && !!selected ? <Loader label="Reading this Saathi..." /> : null}
          {saathiError ? <FieldError message={saathiError} /> : null}

          {noService ? (
            <View style={styles.noticeBox}>
              <MaterialCommunityIcons name="tag-off" size={20} color={colors.warning} />
              <View style={styles.noticeText}>
                <Text style={styles.noticeBody}>
                  {(selected?.name ?? 'This Saathi') +
                    ' has no service with a wage on it, so there is no job for an advance to' +
                    ' come off. Add one on their details page first.'}
                </Text>
              </View>
            </View>
          ) : null}

          {/* Said before the save, not only after it: the two-step is the one
              thing about this screen that can surprise a household. */}
          {existing ? (
            <View style={styles.noticeBox}>
              <MaterialCommunityIcons name="information" size={20} color={colors.warning} />
              <Text style={styles.noticeBody}>
                {prettyMonth(month) +
                  ' already has ' +
                  inr(existing.adv_amt) +
                  ' advanced for ' +
                  existing.service_name +
                  '. Saving replaces that figure rather than adding to it, so enter the total' +
                  ' advanced for the month.'}
              </Text>
            </View>
          ) : null}

          {error ? <FieldError message={error} /> : null}

          <View style={styles.actions}>
            <Pressable
              onPress={() => goBack('/(tabs)/home')}
              disabled={busy}
              style={({ pressed }) => [
                styles.btn,
                styles.btnGhost,
                pressed && styles.btnGhostPressed,
                busy && styles.btnDisabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Cancel without saving"
              testID="cancel-advance"
            >
              <Text style={styles.btnGhostText}>Cancel</Text>
            </Pressable>

            <Pressable
              onPress={() => void save()}
              disabled={!canSave}
              style={({ pressed }) => [
                styles.btn,
                styles.btnPrimary,
                pressed && styles.btnPrimaryPressed,
                !canSave && styles.btnDisabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Save this advance"
              accessibilityState={{ disabled: !canSave }}
              testID="save-advance"
            >
              <MaterialCommunityIcons name="content-save" size={20} color={colors.onColor} />
              <Text style={styles.btnPrimaryText}>{busy ? 'Saving...' : 'Save'}</Text>
            </Pressable>
          </View>
        </Card>

        {/* The whole household's month, not just the picked Saathi: "what have
            we already given out" is the question asked before handing over
            more, and it is asked before a Saathi is picked. */}
        <Card
          title="Advances this month"
          subtitle={prettyMonth(month)}
          right={
            monthRows.length > 0 ? (
              <Text style={styles.cardTotal}>{inr(monthTotal)}</Text>
            ) : undefined
          }
        >
          {monthError ? <FieldError message={monthError} /> : null}

          {monthLoading && monthRows.length === 0 ? (
            <Loader label="Loading advances..." />
          ) : monthRows.length === 0 ? (
            <View style={styles.empty}>
              <MaterialCommunityIcons
                name="cash-remove"
                size={36}
                color={colors.textDisabled}
              />
              <Text style={styles.emptyText}>
                No advance has been recorded for {prettyMonth(month)}.
              </Text>
            </View>
          ) : (
            <View style={styles.table}>
              {monthRows.map((row, i) => (
                <View
                  key={row.id}
                  style={[styles.tableRow, i % 2 === 1 && styles.tableRowStriped]}
                >
                  <View style={styles.cellName}>
                    <Text style={styles.rowName} numberOfLines={2}>
                      {row.emp_name}
                    </Text>
                    <Text style={styles.rowHint} numberOfLines={1}>
                      {row.service_name +
                        (row.wage_amt > 0 ? '  •  of ' + inr(row.wage_amt) : '')}
                    </Text>
                  </View>

                  <Text style={styles.rowAmount}>{inr(row.adv_amt)}</Text>

                  <Pressable
                    onPress={() => {
                      setError(null);
                      setPending(row);
                    }}
                    disabled={busy}
                    hitSlop={8}
                    style={({ pressed }) => [styles.iconBtn, pressed && styles.iconBtnPressed]}
                    accessibilityRole="button"
                    accessibilityLabel={
                      'Remove the ' +
                      inr(row.adv_amt) +
                      ' advance to ' +
                      row.emp_name +
                      ' for ' +
                      row.service_name
                    }
                    testID={'remove-advance-' + row.id}
                  >
                    <MaterialCommunityIcons
                      name="trash-can-outline"
                      size={20}
                      color={colors.error}
                    />
                  </Pressable>
                </View>
              ))}
            </View>
          )}
        </Card>
      </ScrollView>

      <ConfirmRemove
        row={pending}
        month={month}
        busy={busy}
        error={error}
        onConfirm={() => void confirmRemove()}
        onCancel={() => {
          setPending(null);
          setError(null);
        }}
      />
    </View>
  );
}

interface ConfirmProps {
  row: AdvancePaymentWithEmployee | null;
  month: string;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Remove confirmation.
 *
 * It names what the removal does *not* do, because that is the surprising half:
 * the payout line keeps deducting the advance until Auto Calculation is run
 * again, exactly as it keeps an old wage.
 */
function ConfirmRemove({ row, month, busy, error, onConfirm, onCancel }: ConfirmProps) {
  return (
    <Modal
      transparent
      visible={row != null}
      animationType="fade"
      onRequestClose={busy ? () => {} : onCancel}
    >
      <View style={styles.scrim}>
        <View style={styles.dialog}>
          <View style={styles.dialogIcon}>
            <MaterialCommunityIcons name="cash-remove" size={28} color={colors.error} />
          </View>

          <Text style={styles.dialogTitle}>Remove this advance?</Text>
          <Text style={styles.dialogBody}>
            {row
              ? inr(row.adv_amt) +
                ' advanced to ' +
                row.emp_name +
                ' for ' +
                row.service_name +
                ' in ' +
                prettyMonth(month) +
                ' will be removed. The payout sheet keeps deducting it until Auto Calculation' +
                ' is run again for the month.'
              : ''}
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
              accessibilityLabel="Keep this advance"
            >
              <Text style={styles.dialogBtnGhostText}>Cancel</Text>
            </Pressable>

            <Pressable
              onPress={onConfirm}
              disabled={busy}
              style={({ pressed }) => [
                styles.dialogBtn,
                styles.dialogBtnDanger,
                pressed && styles.dialogBtnPressed,
                busy && styles.dialogBtnDisabled,
              ]}
              accessibilityRole="button"
              accessibilityLabel="Remove the advance"
              testID="confirm-remove-advance"
            >
              <Text style={styles.dialogBtnPrimaryText}>
                {busy ? 'Removing...' : 'Remove'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** What the save did, in one sentence - including what it has not done yet. */
function describeSave(result: SaveAdvanceResult): string {
  const period = prettyMonth(result.year + '-' + String(result.month).padStart(2, '0'));

  const lead =
    result.previous == null
      ? inr(result.adv_amt) +
        ' advanced to ' +
        result.emp_name +
        ' for ' +
        result.service_name +
        ' in ' +
        period +
        ' was recorded.'
      : result.emp_name +
        "'s " +
        result.service_name +
        ' advance for ' +
        period +
        ' was changed from ' +
        inr(result.previous) +
        ' to ' +
        inr(result.adv_amt) +
        '.';

  // The two-step, said every time rather than only on the first save: the sheet
  // not moving is the one thing a household would otherwise read as a bug.
  const tail = result.payout_exists
    ? ' Run Auto Calculation again for ' +
      period +
      ' to deduct it from the payout sheet.'
    : ' It will be deducted when Auto Calculation generates the payout for ' + period + '.';

  return lead + tail;
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  body: { padding: spacing.lg, paddingBottom: spacing.huge, gap: spacing.lg },

  successBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: tints.success,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  successText: { ...typography.captionStrong, color: colors.success, flex: 1, fontSize: 14 },

  noticeBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    backgroundColor: tints.warning,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  noticeText: { flex: 1 },
  noticeTitle: { ...typography.captionStrong, fontSize: 14, color: colors.warning },
  noticeBody: { ...typography.caption, fontSize: 13, marginTop: 2, lineHeight: 19, flex: 1 },

  cardTotal: { ...typography.bodyStrong, fontSize: 16, color: colors.primary },

  amountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: MIN_TOUCH,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: colors.surface,
  },
  rupee: {
    ...typography.bodyStrong,
    color: colors.primaryDark,
    height: '100%',
    textAlignVertical: 'center',
    paddingHorizontal: spacing.md,
    backgroundColor: colors.primaryTint,
    lineHeight: MIN_TOUCH,
  },
  amountInput: {
    flex: 1,
    height: '100%',
    paddingHorizontal: spacing.md,
    fontSize: 16,
    textAlign: 'right',
    color: colors.textPrimary,
  },

  table: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
    marginTop: spacing.sm,
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    minHeight: MIN_TOUCH,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  tableRowStriped: { backgroundColor: tints.neutral },
  cellName: { flex: 1 },
  rowName: { ...typography.bodyStrong, fontSize: 15 },
  rowHint: { ...typography.caption, fontSize: 12, marginTop: 2 },
  rowAmount: { ...typography.bodyStrong, fontSize: 16, textAlign: 'right' },
  iconBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
  },
  iconBtnPressed: { backgroundColor: tints.error },

  empty: { alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.lg },
  emptyText: { ...typography.caption, textAlign: 'center', maxWidth: 260 },

  actions: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.xl },
  btn: {
    flex: 1,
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
  btnGhost: { backgroundColor: colors.surface, borderColor: colors.border },
  btnGhostPressed: { opacity: 0.8 },
  btnGhostText: { ...typography.button, color: colors.textSecondary },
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
  },
  dialogIcon: {
    width: 52,
    height: 52,
    borderRadius: radius.pill,
    backgroundColor: tints.error,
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
  dialogBtnDanger: { backgroundColor: colors.error, borderColor: colors.error },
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
