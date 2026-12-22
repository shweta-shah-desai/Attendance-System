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
import { generatePayout } from '../../src/db/queries/payouts';
import { useAuth } from '../../src/hooks/useAuth';
import { useEmployees } from '../../src/hooks/useEmployees';
import { EMPTY_PAYOUT_SHEET, usePayoutSheet } from '../../src/hooks/usePayouts';
import { scheduleSync } from '../../src/services/sync';
import { useAttendanceYears } from '../../src/hooks/useReports';
import { currentMonth, prettyMonth } from '../../src/utils/date';
import { employeeStatusLabel, inr, wageTotalLabel } from '../../src/utils/formatters';
import { fmtDays } from '../../src/utils/wage';
import type { GeneratePayoutResult, PayoutSheetRow } from '../../src/db/queries/payouts';

/**
 * "Auto Calculation" - generates the payout lines for one Saathi and one month
 * out of the attendance already in the register.
 *
 * The screen is a preview before it is an action: the worked days, the wage
 * every service will be priced at and the amounts that come out are all on
 * screen before Generate is tapped, because the numbers this writes are what
 * somebody gets paid.
 *
 * Since v9 that preview is a table, one row per service, and it is the whole
 * point of the screen's design: a Saathi who cooks on a monthly wage and
 * cleans by the day is paid for both, and a single total hides which half is
 * which. Each row shows the service, what it is priced at, and what the days
 * worked make of it; the footer adds them up. The formula is the same one it
 * always was - a flat per-day rate times the days worked - applied once per
 * service rather than once per Saathi.
 *
 * Every wage type is offered, unlike Auto Hajari. Auto Hajari *assumes* days
 * that were never observed, which is only safe on a fixed monthly wage; this
 * screen only ever counts days that were actually marked, so there is nothing
 * to assume and no reason to exclude a Rokadi or Bi-weekly Saathi.
 *
 * What a re-run does and does not touch is the rest of the spec:
 * `present_days`, `calc_payout` and - since v12 - `adv_amt` are brought up to
 * date on every line, while the Saathi, the wage snapshots, the `extra_amt`
 * entered on Manual Payment and the `actual_payout` that was really handed over
 * are left exactly as they are. See src/db/queries/payouts.ts.
 *
 * The advance is the v12 addition and it is *this* screen's column, not Manual
 * Payment's: an advance is recorded against a month on the Advance Payment
 * screen, and generating is what copies it onto the lines. So this screen is
 * also the only place that can bring a changed advance into the sheet, which is
 * why the preview names the advance it is about to apply beside the one the
 * lines currently carry.
 */
export default function AutoCalculationScreen() {
  const { status: authStatus } = useAuth();
  const years = useAttendanceYears();

  // Every Saathi, not only the working ones: last month's payout is still owed
  // to somebody who has since stopped coming, and that is exactly the month a
  // household is most likely to be settling up.
  const {
    employees,
    loading: listLoading,
    error: listError,
    reload: reloadList,
  } = useEmployees();

  const [empId, setEmpId] = useState('');
  const [month, setMonth] = useState(currentMonth);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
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

  // The empty sheet rather than null, so the table renders its own "nothing
  // here yet" rows instead of the screen having to branch on loading twice.
  const table = sheet ?? EMPTY_PAYOUT_SHEET;
  const drifted = table.rows.filter((r) => r.wage_changed);
  const stale = table.rows.filter((r) => r.stale);
  /** Lines whose stored advance is not the one recorded for the month now. */
  const advDrifted = table.rows.filter((r) => r.adv_changed);
  /** What the lines would carry after a run - the advance as recorded today. */
  const advAfter = table.rows.reduce((acc, r) => acc + r.recorded_adv_amt, 0);
  const extraTotal = table.extra_total;
  const payableAfter = table.calc_total + extraTotal - advAfter;
  const canGenerate = !!selected && !busy && !sheetLoading && table.rows.length > 0;

  const generate = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const result = await generatePayout({ emp_id: selected.id, month });
      // The rows are already safe on this phone; this only queues the backup,
      // so it is fired and forgotten - scheduleSync never throws at its caller.
      scheduleSync();
      setConfirming(false);
      setDone(describe(result));
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
      bannerTimer.current = setTimeout(() => setDone(null), 8000);
      await reloadSheet();
    } catch (e) {
      setError(
        e instanceof Error && e.message
          ? e.message
          : 'Could not generate this payout entry. Please try again.',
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
        title="Auto Calculation"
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
          <View style={styles.noSaathi}>
            <MaterialCommunityIcons name="account-alert" size={22} color={colors.warning} />
            <View style={styles.noSaathiText}>
              <Text style={styles.noSaathiTitle}>No Saathi yet</Text>
              <Text style={styles.noSaathiBody}>
                A payout is worked out for one Saathi at a time. Add one first.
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
          <Field
            label="Saathi name"
            required
            hint={selected ? undefined : 'Whose payout to work out'}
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
          {sheetError ? <FieldError message={sheetError} /> : null}
        </Card>

        {selected ? (
          <Card
            title={table.has_lines ? 'This month already has entries' : 'What will be generated'}
            subtitle={
              table.has_lines
                ? 'Only the present days and the calculated payout are updated'
                : 'One line per service, worked out from the Hajari already marked'
            }
          >
            {sheetLoading ? <Loader label="Reading the register..." /> : null}

            <View style={styles.daysRow}>
              <MaterialCommunityIcons
                name="calendar-check"
                size={20}
                color={colors.textSecondary}
              />
              <Text style={styles.daysLabel}>Days worked</Text>
              <Text style={styles.daysValue}>{fmtDays(table.present_days)}</Text>
            </View>

            {table.rows.length === 0 && !sheetLoading ? (
              <View style={styles.warnBox}>
                <MaterialCommunityIcons name="tag-off" size={18} color={colors.warning} />
                <Text style={styles.warnText}>
                  {selected.name +
                    ' has no service with a wage on it, so there is nothing to work out. Add one' +
                    ' on their details page first.'}
                </Text>
              </View>
            ) : null}

            {table.rows.length > 0 ? (
              <ServiceTable rows={table.rows} presentDays={table.present_days} />
            ) : null}

            {table.rows.length > 0 ? (
              <>
                <TotalRow
                  label="Calculated payout"
                  value={inr(table.calc_total)}
                  was={table.stored_calc_total != null ? inr(table.stored_calc_total) : null}
                  strong
                />
                {/* The advance this run would apply, with the figure the lines
                    carry today struck through beside it when the two differ -
                    the same "was / will be" the calculated total uses, because
                    this is the other column a run rewrites. */}
                <TotalRow
                  label="Advance deducted"
                  value={advAfter > 0 ? '- ' + inr(advAfter) : 'None'}
                  was={
                    table.has_lines && Math.abs(table.adv_total - advAfter) > 0.005
                      ? table.adv_total > 0
                        ? '- ' + inr(table.adv_total)
                        : 'None'
                      : null
                  }
                  hint="Recorded under Advance Payment"
                  muted={advAfter === 0}
                />
                <TotalRow
                  label="Extra payment"
                  value={extraTotal > 0 ? '+ ' + inr(extraTotal) : 'None'}
                  hint="Entered under Manual Payment - not changed here"
                  muted={extraTotal === 0}
                />
                <TotalRow
                  label="Payable amount"
                  value={signedInr(payableAfter)}
                  hint="Calculated + Extra - Advance"
                  strong
                />
                <TotalRow
                  label="Actual payout"
                  value={table.actual_total != null ? inr(table.actual_total) : 'Not paid yet'}
                  hint={
                    table.has_lines
                      ? 'Left untouched by Auto Calculation'
                      : 'Entered under Manual Payment'
                  }
                  muted={table.actual_total == null}
                />

                <View style={styles.formulaBox}>
                  <MaterialCommunityIcons
                    name="function-variant"
                    size={18}
                    color={colors.primary}
                  />
                  <Text style={styles.formulaText}>
                    {'Each service is priced on its own wage over the same ' +
                      fmtDays(table.present_days) +
                      ' worked: a Rokadi wage is paid per day, every other wage is a thirtieth' +
                      ' of itself per day. The month is the sum of the lines above.'}
                  </Text>
                </View>
              </>
            ) : null}

            {advDrifted.length > 0 ? (
              <View style={styles.warnBox}>
                <MaterialCommunityIcons name="update" size={18} color={colors.warning} />
                <Text style={styles.warnText}>
                  {advDriftText(advDrifted)}
                </Text>
              </View>
            ) : null}

            {drifted.length > 0 ? (
              <View style={styles.warnBox}>
                <MaterialCommunityIcons name="alert" size={18} color={colors.warning} />
                <Text style={styles.warnText}>
                  {driftText(selected.name, drifted)}
                </Text>
              </View>
            ) : null}

            {stale.length > 0 ? (
              <View style={styles.warnBox}>
                <MaterialCommunityIcons name="tag-remove" size={18} color={colors.warning} />
                <Text style={styles.warnText}>
                  {staleText(selected.name, stale)}
                </Text>
              </View>
            ) : null}

            {table.present_days === 0 && table.rows.length > 0 ? (
              <View style={styles.warnBox}>
                <MaterialCommunityIcons
                  name="calendar-remove"
                  size={18}
                  color={colors.warning}
                />
                <Text style={styles.warnText}>
                  {'No worked day is marked for ' +
                    selected.name +
                    ' in ' +
                    prettyMonth(month) +
                    ', so every line comes to zero. Mark the Hajari first if that is not right.'}
                </Text>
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
                accessibilityLabel={
                  table.has_lines
                    ? 'Update this payout entry'
                    : 'Generate the payout entry for this Saathi and month'
                }
                accessibilityState={{ disabled: !canGenerate }}
                testID="generate-payout"
              >
                <MaterialCommunityIcons
                  name={table.has_lines ? 'content-save-edit' : 'calculator-variant'}
                  size={20}
                  color={colors.onColor}
                />
                <Text style={styles.btnPrimaryText}>
                  {busy ? 'Saving...' : table.has_lines ? 'Update Entry' : 'Generate Entry'}
                </Text>
              </Pressable>
            </View>
          </Card>
        ) : null}
      </ScrollView>

      <ConfirmGenerate
        name={selected?.name ?? ''}
        month={month}
        updating={table.has_lines}
        serviceCount={table.rows.length}
        amount={inr(table.calc_total)}
        advance={advAfter}
        visible={confirming}
        busy={busy}
        error={error}
        onConfirm={() => void generate()}
        onCancel={() => setConfirming(false)}
      />
    </View>
  );
}

/**
 * The service table - the heart of the redesign.
 *
 * Three columns, because that is what a household checks by hand: what the job
 * is, what it was agreed at, and what this month's days make of it. The wage
 * column carries the per-day rate underneath it, so the multiplication on the
 * right can be followed without arithmetic.
 */
function ServiceTable({
  rows,
  presentDays,
}: {
  rows: PayoutSheetRow[];
  presentDays: number;
}) {
  return (
    <View style={styles.table}>
      <View style={[styles.tableRow, styles.tableHead]}>
        <Text style={[styles.cellService, styles.headText]}>Service</Text>
        <Text style={[styles.cellWage, styles.headText]}>Wage</Text>
        <Text style={[styles.cellDays, styles.headText]}>Days</Text>
        <Text style={[styles.cellAmount, styles.headText]}>Payable</Text>
      </View>

      {rows.map((row) => {
        const changed =
          row.stored_calc_payout != null &&
          Math.abs(row.stored_calc_payout - row.calc_payout) > 0.005;
        return (
          <View
            key={row.service_name}
            style={styles.tableRow}
            accessibilityLabel={
              row.service_name + ': ' + inr(row.calc_payout) + ' for ' + fmtDays(row.present_days)
            }
          >
            <View style={styles.cellService}>
              <Text style={styles.serviceName}>{row.service_name}</Text>
              <Text style={styles.serviceHint}>
                {row.stale ? row.wage_type + '  •  no longer on their list' : row.wage_type}
              </Text>
            </View>

            <View style={styles.cellWage}>
              <Text style={styles.wageAmt}>{inr(row.wage_amt)}</Text>
              <Text style={styles.serviceHint}>{inr(row.rate_per_day) + ' / day'}</Text>
            </View>

            {/* Its own worked days (v11): attendance is marked per job, so two
                services of the same month can hold different counts - and the
                Payable beside them would otherwise look wrong. */}
            <View style={styles.cellDays}>
              <Text style={styles.wageAmt}>{fmtDays(row.present_days)}</Text>
            </View>

            <View style={styles.cellAmount}>
              {changed ? (
                <Text style={styles.amountWas}>{inr(row.stored_calc_payout as number)}</Text>
              ) : null}
              <Text style={[styles.amount, row.stale && styles.amountMuted]}>
                {inr(row.calc_payout)}
              </Text>
              {/* Only when there is one: a "- ₹0" under every row would be
                  four extra figures to read past for the households that
                  never give an advance at all. */}
              {row.recorded_adv_amt > 0 ? (
                <Text style={styles.amountAdv}>
                  {'- ' + inr(row.recorded_adv_amt) + ' adv'}
                </Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

interface TotalProps {
  label: string;
  value: string;
  /** The stored total this will replace, shown struck through. */
  was?: string | null;
  hint?: string;
  strong?: boolean;
  muted?: boolean;
}

/** One summary row under the table. */
function TotalRow({ label, value, was, hint, strong, muted }: TotalProps) {
  const changed = was != null && was !== value;
  return (
    <View style={styles.totalRow} accessibilityLabel={label + ': ' + value}>
      <View style={styles.totalText}>
        <Text style={[styles.totalLabel, strong && styles.totalLabelStrong]}>{label}</Text>
        {hint ? <Text style={styles.serviceHint}>{hint}</Text> : null}
      </View>
      <View style={styles.cellAmount}>
        {changed ? <Text style={styles.amountWas}>{was}</Text> : null}
        <Text
          style={[
            styles.totalValue,
            strong && styles.totalValueStrong,
            muted && styles.totalValueMuted,
          ]}
        >
          {value}
        </Text>
      </View>
    </View>
  );
}

/**
 * Money that is allowed to be negative - a Payable under an advance bigger than
 * the month.
 *
 * `inr` would render that as "₹-500", with the sign stranded inside the
 * amount; a household reads the minus first, so it goes in front.
 */
function signedInr(amount: number): string {
  return amount < -0.005 ? '- ' + inr(-amount) : inr(amount);
}

/** What a run would change about the advance these lines deduct. */
function advDriftText(rows: PayoutSheetRow[]): string {
  const which =
    rows.length === 1
      ? 'The ' + rows[0].service_name + ' line'
      : rows.length + ' of these lines';
  return (
    which +
    ' still deducts the advance as it stood when the month was last worked out. Generating' +
    ' brings it up to the advance recorded today - which is the only way the sheet picks up' +
    ' an advance entered or removed since.'
  );
}

/** Why a line is priced at something other than today's wage. */
function driftText(name: string, drifted: PayoutSheetRow[]): string {
  const which =
    drifted.length === 1
      ? 'The ' + drifted[0].service_name + ' line'
      : drifted.length + ' of these lines';
  return (
    which +
    " keeps the wage that was agreed when it was first generated, not " +
    name +
    "'s wage today. That snapshot is what stops a later raise from rewriting an old month."
  );
}

/** Why a service nobody does any more is still on the sheet. */
function staleText(name: string, stale: PayoutSheetRow[]): string {
  const names = stale.map((r) => r.service_name).join(', ');
  return (
    names +
    (stale.length === 1 ? ' is no longer on ' : ' are no longer on ') +
    name +
    "'s service list, but this month still has a line for it. Generating removes the line" +
    ' unless a payment is already recorded against it - that one is kept, because it is the' +
    ' only record of the cash.'
  );
}

interface ConfirmProps {
  name: string;
  month: string;
  updating: boolean;
  serviceCount: number;
  amount: string;
  /** The advance the run will deduct, in rupees; 0 when there is none. */
  advance: number;
  visible: boolean;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Generate confirmation.
 *
 * An update says out loud what survives it, because the one thing a household
 * cannot afford to lose here is the record of what was actually paid.
 */
function ConfirmGenerate({
  name,
  month,
  updating,
  serviceCount,
  amount,
  advance,
  visible,
  busy,
  error,
  onConfirm,
  onCancel,
}: ConfirmProps) {
  const lines = serviceCount === 1 ? '1 service line' : serviceCount + ' service lines';
  const adv = advance > 0 ? ' ' + inr(advance) + ' already advanced will be deducted.' : '';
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
              name={updating ? 'content-save-edit' : 'calculator-variant'}
              size={28}
              color={colors.primary}
            />
          </View>

          <Text style={styles.dialogTitle}>
            {updating ? 'Update this entry?' : 'Generate this entry?'}
          </Text>
          <Text style={styles.dialogBody}>
            {updating
              ? name +
                "'s payout for " +
                prettyMonth(month) +
                ' will be recalculated across ' +
                lines +
                ', coming to ' +
                amount +
                '.' +
                adv +
                ' The agreed wage on each line and the amounts already paid are not changed.'
              : name +
                "'s payout for " +
                prettyMonth(month) +
                ' will be created as ' +
                lines +
                ', coming to ' +
                amount +
                '.' +
                adv}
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
              accessibilityLabel="Do not save"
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
              accessibilityLabel={updating ? 'Update the entry' : 'Generate the entry'}
              testID="confirm-payout"
            >
              <Text style={styles.dialogBtnPrimaryText}>
                {busy ? 'Saving...' : updating ? 'Update' : 'Generate'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** What the run did, in one sentence. */
function describe(result: GeneratePayoutResult): string {
  const period = prettyMonth(
    result.year + '-' + String(result.month).padStart(2, '0'),
  );
  const lines =
    result.service_count === 1 ? '1 service' : result.service_count + ' services';
  const removed = result.stale.filter((s) => s.outcome === 'removed').length;
  const tail =
    removed === 0
      ? ''
      : removed === 1
        ? ' One line for a service they no longer do was removed.'
        : ' ' + removed + ' lines for services they no longer do were removed.';

  // The advance, only when there is one. It is the half of a run a household
  // would not otherwise see happen, since it comes off a screen they were on
  // minutes ago rather than out of the attendance.
  const adv =
    result.adv_amt > 0
      ? ' Less ' + inr(result.adv_amt) + ' advanced, leaving ' + signedInr(result.payable) + '.'
      : '';

  if (result.action === 'created') {
    return (
      result.emp_name +
      "'s payout for " +
      period +
      ' was created across ' +
      lines +
      ': ' +
      fmtDays(result.present_days) +
      ' worked, ' +
      inr(result.calc_payout) +
      ' calculated.' +
      adv +
      tail
    );
  }

  const unchanged =
    result.previous &&
    result.previous.present_days === result.present_days &&
    Math.abs(result.previous.calc_payout - result.calc_payout) < 0.005 &&
    Math.abs(result.previous.adv_amt - result.adv_amt) < 0.005;

  if (unchanged && removed === 0) {
    return (
      result.emp_name +
      "'s entry for " +
      period +
      ' was already up to date: ' +
      fmtDays(result.present_days) +
      ' worked, ' +
      inr(result.calc_payout) +
      ' across ' +
      lines +
      '.' +
      adv
    );
  }

  return (
    result.emp_name +
    "'s entry for " +
    period +
    ' was updated to ' +
    fmtDays(result.present_days) +
    ' worked and ' +
    inr(result.calc_payout) +
    ' across ' +
    lines +
    '.' +
    adv +
    ' The agreed wages and the amounts paid were left as they were.' +
    tail
  );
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

  noSaathi: {
    flexDirection: 'row',
    gap: spacing.sm,
    backgroundColor: tints.warning,
    borderRadius: radius.md,
    padding: spacing.md,
  },
  noSaathiText: { flex: 1 },
  noSaathiTitle: { ...typography.captionStrong, fontSize: 14, color: colors.warning },
  noSaathiBody: { ...typography.caption, fontSize: 13, marginTop: 2 },

  daysRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
  },
  daysLabel: { ...typography.bodyStrong, fontSize: 15, flex: 1 },
  daysValue: { ...typography.bodyStrong, fontSize: 16 },

  // ------------------------------------------------------------ the table
  table: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  tableHead: { backgroundColor: colors.primaryTint, borderBottomColor: colors.border },
  headText: { ...typography.captionStrong, fontSize: 12, color: colors.textSecondary },
  cellService: { flex: 1.3 },
  cellWage: { flex: 1, alignItems: 'flex-end' },
  cellDays: { flex: 0.7, alignItems: 'flex-end' },
  cellAmount: { flex: 1, alignItems: 'flex-end' },
  serviceName: { ...typography.bodyStrong, fontSize: 15 },
  serviceHint: { ...typography.caption, fontSize: 12, marginTop: 2 },
  wageAmt: { ...typography.body, fontSize: 14 },
  amount: { ...typography.bodyStrong, fontSize: 15 },
  amountMuted: { color: colors.textDisabled },
  amountAdv: { ...typography.caption, fontSize: 11, color: colors.warning, marginTop: 2 },
  amountWas: {
    ...typography.caption,
    fontSize: 12,
    textDecorationLine: 'line-through',
    color: colors.textDisabled,
  },

  totalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  totalText: { flex: 1 },
  totalLabel: { ...typography.bodyStrong, fontSize: 15 },
  totalLabelStrong: { ...typography.bodyStrong, fontSize: 15, color: colors.primary },
  totalValue: { ...typography.bodyStrong, fontSize: 16 },
  totalValueStrong: { ...typography.h3, fontSize: 20, color: colors.primary },
  totalValueMuted: { ...typography.caption, fontSize: 14 },

  formulaBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'center',
    backgroundColor: colors.primaryTint,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.lg,
  },
  formulaText: { ...typography.caption, fontSize: 13, flex: 1, lineHeight: 19 },

  warnBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    backgroundColor: tints.warning,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  warnText: {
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
