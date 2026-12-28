import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
import { setActualPayouts } from '../../src/db/queries/payouts';
import { useAuth } from '../../src/hooks/useAuth';
import { useEmployees } from '../../src/hooks/useEmployees';
import { EMPTY_PAYOUT_SHEET, usePayoutSheet } from '../../src/hooks/usePayouts';
import { useAttendanceYears } from '../../src/hooks/useReports';
import { scheduleSync } from '../../src/services/sync';
import { currentMonth, prettyMonth } from '../../src/utils/date';
import { employeeStatusLabel, inr, wageTotalLabel } from '../../src/utils/formatters';
import { goBack } from '../../src/utils/navigation';
import { sanitizeAmount } from '../../src/utils/validators';
import { fmtDays } from '../../src/utils/wage';
import type {
  PayoutPayment,
  PayoutSheetRow,
  SetActualPayoutsResult,
} from '../../src/db/queries/payouts';

/**
 * "Manual Payment" - records what was actually handed over for one Saathi and
 * one month, against what Auto Calculation worked out.
 *
 * The two Payment screens own disjoint halves of every `attendance_payout`
 * row: Auto Calculation writes the days and the calculation, this one writes
 * `actual_payout` and nothing else. So a re-run of either cannot undo the
 * other, which is what lets a household correct a wrong day count in October
 * without losing the record of the cash that changed hands.
 *
 * Since v9 a month is one line per service, so this is a sheet rather than a
 * single field: the calculated amount for each service, and beside it what was
 * paid for it. A household that pays one lump sum still types it once, on the
 * one service line their Saathi has - and a household that pays the cook and
 * the cleaner differently can say so, which a single total could not express.
 * The whole sheet saves in one go, and a bad figure in any row stops the save
 * entirely rather than half-landing.
 *
 * The month must already have an entry. That refusal is the spec's, and it is
 * load-bearing rather than fussy: a payment minted with no `present_days` and
 * no wage snapshot behind it would be money the register cannot account for.
 * So a month with no entry is a signpost to Auto Calculation, not a blocked
 * Save with no way forward.
 *
 * v12 adds the two adjustments between the calculation and what is actually
 * owed, and the screen's job is to make the arithmetic visible:
 *
 *   Payable = Calculated + Extra - Advance
 *
 * **Extra** is entered here, per service, and saved by the same Save - money
 * added on top is decided at the moment of paying, so it belongs beside the
 * amount it is being added to. **Advance** is read-only here: it is recorded on
 * the Advance Payment screen and copied onto the line by Auto Calculation, so
 * this screen shows what the month was priced against rather than offering to
 * restate it.
 *
 * The Paid field starts at the row's **Payable** rather than empty, which is
 * the spec's "show calculated amt by default in paid amt if actual_payout is
 * not entered". Payable rather than Calculated because that is the figure a
 * household actually hands over - with no advance and no extra the two are the
 * same number, and where they differ, the Calculated one would be wrong. A
 * stored payment always wins over that default; the prefill only fills a blank.
 */
export default function ManualPaymentScreen() {
  const { status: authStatus } = useAuth();
  const years = useAttendanceYears();

  // Every Saathi, not only the working ones - the same reasoning as Auto
  // Calculation: last month's wage is still owed to somebody who has since
  // stopped coming, and that is exactly when a household settles up.
  const {
    employees,
    loading: listLoading,
    error: listError,
    reload: reloadList,
  } = useEmployees();

  const [empId, setEmpId] = useState('');
  const [month, setMonth] = useState(currentMonth);

  /**
   * The Paid fields, as typed, keyed by service name. Rupees only, so each is
   * held as digits.
   */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  /** The Extra fields, same shape - the other column this screen owns (v12). */
  const [extras, setExtras] = useState<Record<string, string>>({});
  /**
   * True once the user has touched any field for the current (Saathi, month).
   * Until then the sheet mirrors what is stored, so switching Saathi shows
   * that Saathi's payments rather than the previous one's.
   */
  const [edited, setEdited] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selected = employees.find((e) => e.id === empId) ?? null;

  const {
    sheet,
    loading: sheetLoading,
    error: sheetError,
    reload: reloadSheet,
  } = usePayoutSheet(empId || null, month);

  useFocusEffect(
    useCallback(() => {
      void reloadList();
      void reloadSheet();
    }, [reloadList, reloadSheet]),
  );

  useEffect(
    () => () => {
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
    },
    [],
  );

  // A new Saathi or month is a different payment, so the sheet goes back to
  // mirroring what is stored. Keeping the typed digits across the switch would
  // offer last month's amounts for this month, one tap from being saved.
  useEffect(() => {
    setEdited(false);
    setError(null);
  }, [empId, month]);

  const table = sheet ?? EMPTY_PAYOUT_SHEET;
  /** Only a row with a stored line can be paid into - see the doc comment. */
  const payable = useMemo(() => table.rows.filter((r) => r.line != null), [table.rows]);

  /**
   * What the stored rows say, as the fields would hold them.
   *
   * A line with nothing paid against it falls back to its Payable rather than
   * to an empty field - the spec's default, and the number the household is
   * about to hand over. A stored payment always wins, including a stored zero:
   * "paid nothing" is a decision somebody made and the prefill must not argue
   * with it.
   */
  const mirror = useMemo(() => {
    const paid: Record<string, string> = {};
    const extra: Record<string, string> = {};
    for (const row of payable) {
      paid[row.service_name] =
        row.actual_payout == null
          ? String(Math.max(0, Math.round(row.payable)))
          : String(Math.round(row.actual_payout));
      // 0 shows as an empty field: no extra and an extra of nothing are the
      // same fact, and a zero in every row is noise to read past.
      extra[row.service_name] = row.extra_amt ? String(Math.round(row.extra_amt)) : '';
    }
    return { paid, extra };
  }, [payable]);
  // Serialised, so the effect below depends on the *contents* rather than on a
  // fresh object identity every render.
  const mirrorKey = JSON.stringify(mirror);

  useEffect(() => {
    if (edited) return;
    const next = JSON.parse(mirrorKey) as { paid: Record<string, string>; extra: Record<string, string> };
    setDrafts(next.paid);
    setExtras(next.extra);
  }, [mirrorKey, edited]);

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

  /** The amounts as the save would send them - both columns this screen owns. */
  const payments = useMemo<PayoutPayment[]>(
    () =>
      payable.map((row) => {
        const typed = drafts[row.service_name] ?? '';
        const extra = extras[row.service_name] ?? '';
        return {
          service_name: row.service_name,
          actual_payout: typed === '' ? null : Number(typed),
          // An empty Extra field is 0, not "leave it alone": clearing the box
          // is how an extra is taken back off, and the column is not nullable.
          extra_amt: extra === '' ? 0 : Number(extra),
        };
      }),
    [payable, drafts, extras],
  );

  const typedTotal = useMemo(() => {
    const given = payments
      .map((p) => p.actual_payout)
      .filter((a): a is number => a != null);
    return given.length > 0 ? given.reduce((a, b) => a + b, 0) : null;
  }, [payments]);

  const calcTotal = table.stored_calc_total ?? 0;
  const advTotal = table.adv_total;
  /** Extra as typed, not as stored - the sheet is a preview before it saves. */
  const extraTotal = useMemo(
    () => payments.reduce((acc, p) => acc + (p.extra_amt ?? 0), 0),
    [payments],
  );
  /** What the month owes on the figures currently on screen. */
  const payableTotal = calcTotal + extraTotal - advTotal;
  /** How the entered total sits against what is actually owed. */
  const variance = table.has_lines && typedTotal != null ? typedTotal - payableTotal : null;

  /** True when nothing on the sheet differs from what is already stored. */
  const unchanged = payments.every((p) => {
    const row = payable.find((r) => r.service_name === p.service_name);
    const was = row?.actual_payout ?? null;
    const rounded = was == null ? null : Math.round(was);
    const wasExtra = Math.round(row?.extra_amt ?? 0);
    return rounded === p.actual_payout && wasExtra === (p.extra_amt ?? 0);
  });

  // Save needs a Saathi, loaded lines to write into, and something to write.
  // An empty field is a real value - it clears that service back to unpaid -
  // so it is allowed, but only when there was something there to clear.
  const canSave =
    !!selected && table.has_lines && !busy && !sheetLoading && !unchanged;

  const save = async () => {
    if (!selected || !table.has_lines) return;
    setBusy(true);
    setError(null);
    try {
      const result = await setActualPayouts({ emp_id: selected.id, month, payments });
      // The rows are already safe on this phone; this only queues the backup.
      scheduleSync();
      setDone(describe(result));
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
      bannerTimer.current = setTimeout(() => setDone(null), 8000);
      // Reloaded before the fields go back to mirroring the rows, or the
      // mirror would briefly repaint the amounts that were just replaced.
      await reloadSheet();
      setEdited(false);
    } catch (e) {
      setError(
        e instanceof Error && e.message
          ? e.message
          : 'Could not save this payment. Please try again.',
      );
    } finally {
      setBusy(false);
    }
  };

  const setOne = (serviceName: string, text: string) => {
    setEdited(true);
    setError(null);
    setDrafts((prev) => ({ ...prev, [serviceName]: sanitizeAmount(text) }));
  };

  const setExtra = (serviceName: string, text: string) => {
    setEdited(true);
    setError(null);
    setExtras((prev) => ({ ...prev, [serviceName]: sanitizeAmount(text) }));
  };

  /**
   * "Use the payable amount" for every line at once.
   *
   * The payable, not the calculated: that is what is owed once the advance and
   * the extra on screen are taken into account, and it is the figure the
   * household hands over. A negative payable - an advance bigger than the month
   * - fills as 0, because no cash goes the other way through this field.
   */
  const rowPayable = (row: PayoutSheetRow): number => {
    const extra = Number(extras[row.service_name] ?? '') || 0;
    return (row.stored_calc_payout ?? 0) + extra - row.adv_amt;
  };

  const fillCalculated = () => {
    setEdited(true);
    setError(null);
    const next: Record<string, string> = {};
    for (const row of payable) {
      next[row.service_name] = String(Math.max(0, Math.round(rowPayable(row))));
    }
    setDrafts(next);
  };

  const alreadyCalculated = payable.every(
    (row) =>
      (drafts[row.service_name] ?? '') ===
      String(Math.max(0, Math.round(rowPayable(row)))),
  );

  // A failed load leaves the list empty too, so it must not be reported as
  // "no Saathi yet" - that sends the user off to add a duplicate.
  const noSaathi = !listLoading && !listError && employees.length === 0;
  /** The days the lines were priced on, which every line of a month shares. */
  const storedDays = payable.length > 0 ? (payable[0].line?.present_days ?? 0) : 0;

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Manual Payment"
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
                A payment is recorded for one Saathi at a time. Add one first.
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

        <Card title="Payment details" subtitle="Fields marked * are must">
          <Field label="Saathi name" required hint={selected ? undefined : 'Who was paid'}>
            <Dropdown
              title="Saathi name"
              value={empId}
              options={options}
              onChange={setEmpId}
              placeholder={listLoading ? 'Loading...' : 'Select a Saathi'}
              disabled={options.length === 0 || busy}
            />
          </Field>

          <Field label="Month & Year" required>
            <MonthYearPicker
              value={month}
              onChange={setMonth}
              years={years}
              disabled={busy}
            />
          </Field>

          {listLoading && employees.length === 0 ? <Loader label="Loading Saathi..." /> : null}
          {sheetError ? <FieldError message={sheetError} /> : null}
        </Card>

        {selected && sheetLoading && !table.has_lines ? (
          <Card>
            <Loader label="Reading the register..." />
          </Card>
        ) : null}

        {selected && !sheetLoading && !table.has_lines ? (
          <Card title="Nothing to pay against yet" subtitle={prettyMonth(month)}>
            <View style={styles.noticeBox}>
              <MaterialCommunityIcons
                name="calculator-variant"
                size={22}
                color={colors.warning}
              />
              <View style={styles.noticeText}>
                <Text style={styles.noticeBody}>
                  {selected.name +
                    ' has no payout entry for ' +
                    prettyMonth(month) +
                    '. A payment is recorded against what each service worked out to, so the ' +
                    'entry has to be generated first - that is what ties the money to the days worked.'}
                </Text>
                <Pressable
                  onPress={() => router.push('/payment/auto-calculation')}
                  style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
                  accessibilityRole="link"
                  accessibilityLabel="Go to Auto Calculation"
                >
                  <Text style={styles.linkText}>Generate it under Auto Calculation</Text>
                </Pressable>
              </View>
            </View>
          </Card>
        ) : null}

        {selected && table.has_lines ? (
          <Card
            title="What this month came to"
            subtitle={'Worked out on ' + prettyMonth(month) + "'s Hajari"}
          >
            <View style={styles.daysRow}>
              <MaterialCommunityIcons
                name="calendar-check"
                size={20}
                color={colors.textSecondary}
              />
              <View style={styles.daysText}>
                <Text style={styles.daysLabel}>Present days</Text>
                {table.present_days !== storedDays ? (
                  <Text style={styles.noticeBody}>
                    {'The register now shows ' +
                      fmtDays(table.present_days) +
                      ' - re-generate under Auto Calculation to bring this up to date'}
                  </Text>
                ) : null}
              </View>
              <Text style={styles.daysValue}>{fmtDays(storedDays)}</Text>
            </View>

            <PaymentTable
              rows={payable}
              drafts={drafts}
              extras={extras}
              busy={busy}
              onChange={setOne}
              onChangeExtra={setExtra}
            />

            {/* The arithmetic, in the order the spec fixes it: the calculation
                first, the two adjustments under it, then what is actually
                owed. Extra above Advance because one is added and the other
                deducted, and reading them in that order is reading the
                formula. */}
            <SummaryRow label="Auto calculated amount" value={inr(calcTotal)} strong />
            <SummaryRow
              label="Extra payment"
              value={extraTotal > 0 ? '+ ' + inr(extraTotal) : 'None'}
              hint={edited && extraTotal > 0 ? 'As typed above, not saved yet' : undefined}
              muted={extraTotal === 0}
            />
            <SummaryRow
              label="Advance payment"
              value={advTotal > 0 ? '- ' + inr(advTotal) : 'None'}
              hint={
                advTotal > 0
                  ? 'Already handed over - recorded under Advance Payment'
                  : undefined
              }
              muted={advTotal === 0}
            />
            <SummaryRow
              label="Payable amount"
              value={signedInr(payableTotal)}
              hint="Calculated + Extra - Advance"
              strong
            />
            <SummaryRow
              label="Recorded as paid"
              value={typedTotal != null ? inr(typedTotal) : 'Not paid yet'}
              hint={edited ? 'As typed above, not saved yet' : undefined}
              muted={typedTotal == null}
            />

            {/* An advance bigger than the month is a real situation, not an
                error, and it is the one the household most needs told to them:
                they have overpaid and the difference carries. */}
            {payableTotal < -0.005 ? (
              <View style={styles.noticeBox}>
                <MaterialCommunityIcons name="cash-refund" size={18} color={colors.warning} />
                <Text style={styles.noticeBody}>
                  {'The advance is ' +
                    inr(-payableTotal) +
                    ' more than ' +
                    prettyMonth(month) +
                    ' came to, so nothing is owed for the month. Record the payment as 0 and' +
                    ' settle the difference against another month.'}
                </Text>
              </View>
            ) : null}

            {/* Why the sheet may be deducting a figure other than the one the
                Advance Payment screen now shows. The snapshot is deliberate -
                see src/db/queries/payouts.ts - so this is a nudge, not an
                error. */}
            {payable.some((r) => r.adv_changed) ? (
              <View style={styles.noticeBox}>
                <MaterialCommunityIcons name="update" size={18} color={colors.warning} />
                <Text style={styles.noticeBody}>
                  {advDriftText(payable.filter((r) => r.adv_changed))}
                </Text>
              </View>
            ) : null}

            {alreadyCalculated ? null : (
              <Pressable
                onPress={fillCalculated}
                disabled={busy}
                style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
                accessibilityRole="button"
                accessibilityLabel={
                  'Use the payable amounts, ' + signedInr(payableTotal) + ' in total'
                }
              >
                <Text style={styles.linkText}>
                  {payable.length === 1
                    ? 'Use the payable ' + signedInr(payableTotal)
                    : 'Use the payable amount on every line (' +
                      signedInr(payableTotal) +
                      ')'}
                </Text>
              </Pressable>
            )}

            {variance != null && Math.abs(variance) > 0.005 ? (
              <View style={styles.varianceBox}>
                <MaterialCommunityIcons
                  name={variance > 0 ? 'arrow-up-bold' : 'arrow-down-bold'}
                  size={18}
                  color={variance > 0 ? colors.primary : colors.warning}
                />
                <Text style={styles.varianceText}>
                  {inr(Math.abs(variance)) +
                    (variance > 0
                      ? ' more than the payable amount'
                      : ' short of the payable amount') +
                    '. Saved as entered - the calculation is not changed.'}
                </Text>
              </View>
            ) : null}

            {table.rows.length > payable.length ? (
              <View style={styles.noticeBox}>
                <MaterialCommunityIcons name="tag-plus" size={18} color={colors.warning} />
                <Text style={styles.noticeBody}>
                  {table.rows
                    .filter((r) => r.line == null)
                    .map((r) => r.service_name)
                    .join(', ') +
                    ' has no line in this month yet, so there is nothing to pay against it.' +
                    ' Run Auto Calculation again to add it.'}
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
                accessibilityState={{ disabled: busy }}
                testID="cancel-payment"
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
                accessibilityLabel="Save this payment"
                accessibilityState={{ disabled: !canSave }}
                testID="save-payment"
              >
                <MaterialCommunityIcons name="content-save" size={20} color={colors.onColor} />
                <Text style={styles.btnPrimaryText}>{busy ? 'Saving...' : 'Save'}</Text>
              </Pressable>
            </View>
          </Card>
        ) : null}
      </ScrollView>
    </View>
  );
}

interface TableProps {
  rows: PayoutSheetRow[];
  drafts: Record<string, string>;
  extras: Record<string, string>;
  busy: boolean;
  onChange: (serviceName: string, text: string) => void;
  onChangeExtra: (serviceName: string, text: string) => void;
}

/**
 * The payment sheet: one block per service, carrying the whole arithmetic for
 * that job - what it came to, what is being added, what was already advanced,
 * what is therefore owed, and what was handed over.
 *
 * A block rather than a table row, which is the v12 change. Five money figures
 * will not fit across a phone as columns, and the two that are inputs have to
 * be thumb-sized; stacking them keeps every figure full width and puts Payable
 * immediately above the Paid field it is meant to be compared against - which
 * is the comparison this screen exists for.
 *
 * Advance is shown, never edited. It is recorded on the Advance Payment screen
 * and copied onto the line by Auto Calculation, so offering to change it here
 * would be offering to rewrite what the month was priced against.
 */
function PaymentTable({
  rows,
  drafts,
  extras,
  busy,
  onChange,
  onChangeExtra,
}: TableProps) {
  return (
    <View style={styles.table}>
      {rows.map((row, i) => {
        const extra = Number(extras[row.service_name] ?? '') || 0;
        const payable = (row.stored_calc_payout ?? 0) + extra - row.adv_amt;
        return (
          <View
            key={row.service_name}
            style={[styles.serviceBlock, i > 0 && styles.serviceBlockDivided]}
          >
            <View style={styles.serviceHeader}>
              <View style={styles.serviceTitle}>
                <Text style={styles.serviceName}>{row.service_name}</Text>
                <Text style={styles.serviceHint}>
                  {(row.stale ? row.wage_type + '  •  no longer on their list' : row.wage_type) +
                    '  •  ' +
                    fmtDays(row.present_days)}
                </Text>
              </View>
              <View style={styles.serviceCalc}>
                <Text style={styles.serviceCalcLabel}>Calculated</Text>
                <Text style={styles.calcAmount}>{inr(row.stored_calc_payout ?? 0)}</Text>
              </View>
            </View>

            <AmountField
              label="Extra"
              hint="Paid on top"
              value={extras[row.service_name] ?? ''}
              onChangeText={(t) => onChangeExtra(row.service_name, t)}
              busy={busy}
              accessibilityLabel={'Extra paid for ' + row.service_name}
              testID={'extra-payment-' + row.service_name}
            />

            <View style={styles.blockLine}>
              <View style={styles.blockLineText}>
                <Text style={styles.blockLabel}>Advance</Text>
                <Text style={styles.serviceHint}>
                  {row.adv_amt > 0 ? 'Already handed over' : 'None recorded'}
                </Text>
              </View>
              <Text style={[styles.blockValue, row.adv_amt === 0 && styles.blockValueMuted]}>
                {row.adv_amt > 0 ? '- ' + inr(row.adv_amt) : '—'}
              </Text>
            </View>

            <View style={styles.blockLine}>
              <View style={styles.blockLineText}>
                <Text style={styles.blockLabelStrong}>Payable</Text>
              </View>
              <Text style={styles.blockValueStrong}>{signedInr(payable)}</Text>
            </View>

            <AmountField
              label="Paid"
              hint="Handed over"
              value={drafts[row.service_name] ?? ''}
              onChangeText={(t) => onChange(row.service_name, t)}
              busy={busy}
              accessibilityLabel={'Paid for ' + row.service_name}
              testID={'actual-payment-' + row.service_name}
            />
          </View>
        );
      })}
    </View>
  );
}

interface AmountFieldProps {
  label: string;
  hint: string;
  value: string;
  onChangeText: (text: string) => void;
  busy: boolean;
  accessibilityLabel: string;
  testID: string;
}

/** One labelled rupee box inside a service block. */
function AmountField({
  label,
  hint,
  value,
  onChangeText,
  busy,
  accessibilityLabel,
  testID,
}: AmountFieldProps) {
  return (
    <View style={styles.blockLine}>
      <View style={styles.blockLineText}>
        <Text style={styles.blockLabel}>{label}</Text>
        <Text style={styles.serviceHint}>{hint}</Text>
      </View>
      <View style={styles.amountRow}>
        <Text style={styles.rupee}>{'₹'}</Text>
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder="0"
          placeholderTextColor={colors.textDisabled}
          keyboardType="number-pad"
          maxLength={7}
          editable={!busy}
          style={styles.amountInput}
          accessibilityLabel={accessibilityLabel}
          testID={testID}
        />
      </View>
    </View>
  );
}

/**
 * Money that is allowed to be negative - a Payable under an advance bigger
 * than the month.
 *
 * `inr` would render that as "₹-500", with the sign stranded inside the
 * amount; a household reads the minus first, so it goes in front.
 */
function signedInr(amount: number): string {
  return amount < -0.005 ? '- ' + inr(-amount) : inr(amount);
}

/** Why the sheet deducts an advance other than the one now recorded. */
function advDriftText(rows: PayoutSheetRow[]): string {
  const which =
    rows.length === 1
      ? 'The ' + rows[0].service_name + ' line'
      : rows.length + ' of these lines';
  return (
    which +
    ' deducts the advance as it stood when the month was last worked out, not the advance' +
    ' recorded today. That snapshot is what stops an advance entered later from rewriting a' +
    ' month that was already settled - run Auto Calculation again to bring it up to date.'
  );
}

interface SummaryProps {
  label: string;
  value: string;
  hint?: string;
  strong?: boolean;
  muted?: boolean;
}

/** One summary row under the table. */
function SummaryRow({ label, value, hint, strong, muted }: SummaryProps) {
  return (
    <View style={styles.line} accessibilityLabel={label + ': ' + value}>
      <View style={styles.lineText}>
        <Text style={styles.lineLabel}>{label}</Text>
        {hint ? <Text style={styles.lineHint}>{hint}</Text> : null}
      </View>
      <Text
        style={[styles.lineValue, strong && styles.lineValueStrong, muted && styles.lineValueMuted]}
      >
        {value}
      </Text>
    </View>
  );
}

/** What the save did, in one sentence. */
function describe(result: SetActualPayoutsResult): string {
  const period = prettyMonth(result.year + '-' + String(result.month).padStart(2, '0'));
  const across =
    result.lines.length === 1
      ? ''
      : ' across ' + result.lines.length + ' services';

  if (result.actual_total == null) {
    return (
      result.emp_name +
      "'s payment for " +
      period +
      ' was cleared. The month is recorded as not paid yet; the ' +
      signedInr(result.payable_total) +
      ' payable is unchanged.'
    );
  }

  const lead =
    result.previous_total == null
      ? result.emp_name + "'s payment for " + period + ' was recorded as '
      : result.emp_name +
        "'s payment for " +
        period +
        ' was changed from ' +
        inr(result.previous_total) +
        ' to ';

  // Compared against what is owed, not against the raw calculation: with an
  // advance deducted, paying the calculated amount in full would be an
  // overpayment and saying "the full calculated amount" would be wrong.
  const gap = result.actual_total - result.payable_total;
  const tail =
    Math.abs(gap) < 0.005
      ? ', the full payable amount' + across + '.'
      : gap > 0
        ? across + ', which is ' + inr(gap) + ' more than the payable amount.'
        : across + ', which leaves ' + inr(-gap) + ' of the payable amount unpaid.';

  const adjusted =
    result.adv_total > 0 || result.extra_total > 0
      ? ' (' +
        inr(result.calc_total) +
        ' calculated' +
        (result.extra_total > 0 ? ', ' + inr(result.extra_total) + ' extra' : '') +
        (result.adv_total > 0 ? ', ' + inr(result.adv_total) + ' advanced' : '') +
        ')'
      : '';

  return lead + inr(result.actual_total) + tail + adjusted;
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

  daysRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
  },
  daysText: { flex: 1 },
  daysLabel: { ...typography.bodyStrong, fontSize: 15 },
  daysValue: { ...typography.bodyStrong, fontSize: 16 },

  // ------------------------------------------------------------ the table
  table: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  serviceName: { ...typography.bodyStrong, fontSize: 15 },
  serviceHint: { ...typography.caption, fontSize: 12, marginTop: 2 },
  calcAmount: { ...typography.bodyStrong, fontSize: 16 },

  // ------------------------------------------- one service's whole block
  serviceBlock: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  serviceBlockDivided: { borderTopWidth: 1, borderTopColor: colors.border },
  serviceHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    paddingVertical: spacing.sm,
  },
  serviceTitle: { flex: 1 },
  serviceCalc: { alignItems: 'flex-end' },
  serviceCalcLabel: { ...typography.captionStrong, fontSize: 11, color: colors.textSecondary },

  blockLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.xs,
  },
  blockLineText: { flex: 1 },
  blockLabel: { ...typography.caption, fontSize: 13, color: colors.textSecondary },
  blockLabelStrong: { ...typography.bodyStrong, fontSize: 14 },
  blockValue: { ...typography.bodyStrong, fontSize: 15, minWidth: 110, textAlign: 'right' },
  blockValueMuted: { ...typography.caption, fontSize: 14 },
  blockValueStrong: {
    ...typography.bodyStrong,
    fontSize: 17,
    color: colors.primary,
    minWidth: 110,
    textAlign: 'right',
  },

  line: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  lineText: { flex: 1 },
  lineLabel: { ...typography.bodyStrong, fontSize: 15 },
  lineHint: { ...typography.caption, fontSize: 12, marginTop: 2, lineHeight: 17 },
  lineValue: { ...typography.bodyStrong, fontSize: 16 },
  lineValueStrong: { ...typography.h3, fontSize: 20, color: colors.primary },
  lineValueMuted: { ...typography.caption, fontSize: 14 },

  amountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    // Fixed, so the two input boxes line up with the read-only figures above
    // and below them rather than each taking whatever its label leaves.
    width: 130,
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
    paddingHorizontal: spacing.sm,
    backgroundColor: colors.primaryTint,
    lineHeight: MIN_TOUCH,
  },
  amountInput: {
    flex: 1,
    height: '100%',
    paddingHorizontal: spacing.sm,
    fontSize: 16,
    textAlign: 'right',
    color: colors.textPrimary,
  },

  varianceBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'center',
    backgroundColor: colors.primaryTint,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  varianceText: { ...typography.caption, fontSize: 13, flex: 1, lineHeight: 19 },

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

  link: { marginTop: spacing.sm, alignSelf: 'flex-start' },
  linkPressed: { opacity: 0.6 },
  linkText: {
    ...typography.captionStrong,
    fontSize: 14,
    color: colors.primary,
    textDecorationLine: 'underline',
  },
});
