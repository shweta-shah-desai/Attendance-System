import React, { useCallback, useState } from 'react';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Redirect, router, useFocusEffect } from 'expo-router';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import {
  Card,
  FieldError,
  Loader,
  MonthYearPicker,
  ScreenHeader,
} from '../../src/components';
import { colors, tints } from '../../src/constants/colors';
import { radius, shadow, spacing, MIN_TOUCH } from '../../src/constants/spacing';
import { typography } from '../../src/constants/typography';
import { useAuth } from '../../src/hooks/useAuth';
import {
  EMPTY_PAYMENT_REPORT,
  useAttendanceYears,
  usePaymentReport,
} from '../../src/hooks/useReports';
import { currentMonth, prettyMonth } from '../../src/utils/date';
import { inr } from '../../src/utils/formatters';
import type { PaymentReportRow, PaymentReportService } from '../../src/types/report';

/**
 * "Payment" - what every Saathi's month was settled at, and how.
 *
 * Six figures per Saathi: what the wage rules calculated, the advance taken off
 * it, the extra added on, what is therefore payable, and what was actually paid.
 * They are read straight off `attendance_payout` rather than re-derived, so the
 * report says what the month *was settled at* rather than what it would come to
 * if it were worked out again today - see `paymentReport`.
 *
 * Six money columns will not fit across a phone, so a Saathi is a **card**
 * rather than a table row: the two figures a household checks first - Payable
 * and Paid - sit large at the top, and the three that explain how Payable was
 * reached are a line under them. Tapping the card opens its service breakdown,
 * collapsed by default because a household of six with three jobs each is
 * eighteen sub-rows nobody asked to see at once.
 *
 * Every total is the sum of the lines underneath it, computed in one place in
 * `paymentReport`. A report whose headline figure and breakdown can disagree is
 * one a household cannot use to settle an argument about money.
 */
export default function PaymentReportScreen() {
  const { status: authStatus } = useAuth();
  const years = useAttendanceYears();

  const [month, setMonth] = useState(currentMonth);
  /** Which Saathi have their service breakdown open. Collapsed by default. */
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const { report, loading, error, reload } = usePaymentReport(month);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload]),
  );

  const data = report ?? EMPTY_PAYMENT_REPORT;
  const rows = data.rows;

  const toggle = (empId: string) =>
    setOpen((prev) => ({ ...prev, [empId]: !prev[empId] }));

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  return (
    <View style={styles.root}>
      <ScreenHeader title="Payment" subtitle={prettyMonth(month)} />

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
        <Card title="Period" subtitle="Month and year to report on">
          <MonthYearPicker value={month} onChange={setMonth} years={years} />
        </Card>

        <Text style={styles.summaryLine}>
          {(rows.length === 1 ? '1 Saathi' : rows.length + ' Saathi') +
            '  •  ' +
            prettyMonth(month)}
        </Text>

        {loading && rows.length === 0 ? (
          <View style={styles.tableCard}>
            <Loader label="Reading the payouts..." />
          </View>
        ) : error ? (
          <View style={styles.tableCard}>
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
          </View>
        ) : rows.length === 0 ? (
          <View style={styles.tableCard}>
            <View style={styles.empty}>
              <MaterialCommunityIcons
                name="cash-clock"
                size={40}
                color={colors.textDisabled}
              />
              {/* "No payout was worked out", not "nobody was paid": a month
                  with no lines has never been through Auto Calculation, which
                  is a different state from a month that came to nothing. */}
              <Text style={styles.emptyText}>
                {'No payout has been worked out for ' +
                  prettyMonth(month) +
                  ' yet, so there is nothing to report.'}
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
        ) : (
          <>
            {rows.map((row) => (
              <SaathiCard
                key={row.empId}
                row={row}
                expanded={!!open[row.empId]}
                onToggle={() => toggle(row.empId)}
              />
            ))}

            <View style={styles.totalCard}>
              <Text style={styles.totalTitle}>{prettyMonth(month) + ' total'}</Text>

              <Figure label="Calculated" value={inr(data.calcTotal)} />
              <Figure
                label="Advance"
                value={data.advTotal > 0 ? '- ' + inr(data.advTotal) : '—'}
                muted={data.advTotal === 0}
              />
              <Figure
                label="Extra"
                value={data.extraTotal > 0 ? '+ ' + inr(data.extraTotal) : '—'}
                muted={data.extraTotal === 0}
              />
              <Figure label="Payable" value={signedInr(data.payableTotal)} strong />
              <Figure
                label="Paid"
                value={data.paidTotal != null ? inr(data.paidTotal) : 'Not paid yet'}
                muted={data.paidTotal == null}
                strong={data.paidTotal != null}
              />
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

interface CardProps {
  row: PaymentReportRow;
  expanded: boolean;
  onToggle: () => void;
}

/**
 * One Saathi's month.
 *
 * Payable and Paid lead because they are the two a household compares; the
 * three that explain Payable follow on one line, in the order of the formula -
 * calculated, less advance, plus extra. The whole card is the toggle for its
 * service breakdown, so the tap target is the row rather than a chevron.
 */
function SaathiCard({ row, expanded, onToggle }: CardProps) {
  const short = row.services.length === 1 ? '1 service' : row.services.length + ' services';
  const outstanding = (row.paidAmt ?? 0) - row.payableAmt;

  return (
    <View style={styles.saathiCard}>
      <Pressable
        onPress={onToggle}
        style={({ pressed }) => [styles.saathiHead, pressed && styles.saathiHeadPressed]}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={
          row.empName +
          ', ' +
          signedInr(row.payableAmt) +
          ' payable, ' +
          (row.paidAmt != null ? inr(row.paidAmt) + ' paid' : 'not paid yet') +
          ', ' +
          short
        }
        testID={'payment-row-' + row.empId}
      >
        <View style={styles.saathiTitle}>
          <Text style={styles.saathiName} numberOfLines={2}>
            {row.empName}
          </Text>
          <View style={styles.saathiMeta}>
            <MaterialCommunityIcons
              name={expanded ? 'chevron-up' : 'chevron-down'}
              size={16}
              color={colors.primary}
            />
            <Text style={styles.saathiMetaText}>
              {short + (expanded ? '' : '  •  tap for the breakdown')}
            </Text>
          </View>
        </View>

        <View style={styles.saathiAmounts}>
          <Text style={styles.payableLabel}>Payable</Text>
          <Text style={styles.payableValue}>{signedInr(row.payableAmt)}</Text>
          <Text style={[styles.paidValue, row.paidAmt == null && styles.paidValueMuted]}>
            {row.paidAmt != null ? inr(row.paidAmt) + ' paid' : 'Not paid yet'}
          </Text>
        </View>
      </Pressable>

      {/* The formula behind Payable, always visible - it is three small
          figures, and hiding them would make the big number unexplained. */}
      <View style={styles.formulaRow}>
        <Chip label="Calculated" value={inr(row.calcAmt)} />
        <Chip
          label="Advance"
          value={row.advAmt > 0 ? '- ' + inr(row.advAmt) : '—'}
          muted={row.advAmt === 0}
        />
        <Chip
          label="Extra"
          value={row.extraAmt > 0 ? '+ ' + inr(row.extraAmt) : '—'}
          muted={row.extraAmt === 0}
        />
      </View>

      {/* Only when it matters, and only once something has been paid: "not
          paid yet" is already said above, and repeating it as a shortfall
          would read as an alarm about a month nobody has settled yet. */}
      {row.paidAmt != null && Math.abs(outstanding) > 0.005 ? (
        <View style={styles.varianceRow}>
          <MaterialCommunityIcons
            name={outstanding > 0 ? 'arrow-up-bold' : 'arrow-down-bold'}
            size={14}
            color={outstanding > 0 ? colors.primary : colors.warning}
          />
          <Text style={styles.varianceText}>
            {outstanding > 0
              ? inr(outstanding) + ' more than payable'
              : inr(-outstanding) + ' still to pay'}
          </Text>
        </View>
      ) : null}

      {expanded ? <ServiceTable services={row.services} /> : null}
    </View>
  );
}

/**
 * The service-wise sub-table: the same five figures as the card above it, one
 * line per job.
 *
 * It repeats the parent's columns on purpose. The question it answers is which
 * job a month's money came from, and that can only be read by comparing like
 * with like against the row it expanded out of.
 */
function ServiceTable({ services }: { services: PaymentReportService[] }) {
  return (
    <View style={styles.subTable}>
      {services.map((sv, i) => (
        <View
          key={sv.serviceName}
          style={[styles.subRow, i > 0 && styles.subRowDivided]}
          accessibilityLabel={
            sv.serviceName +
            ', ' +
            signedInr(sv.payableAmt) +
            ' payable, ' +
            (sv.paidAmt != null ? inr(sv.paidAmt) + ' paid' : 'not paid yet')
          }
        >
          <View style={styles.subHead}>
            <Text style={styles.subName} numberOfLines={1}>
              {sv.serviceName}
            </Text>
            <Text style={styles.subPayable}>{signedInr(sv.payableAmt)}</Text>
          </View>

          <View style={styles.subFigures}>
            <Text style={styles.subFigure}>{'Calculated ' + inr(sv.calcAmt)}</Text>
            {sv.advAmt > 0 ? (
              <Text style={styles.subFigure}>{'Advance - ' + inr(sv.advAmt)}</Text>
            ) : null}
            {sv.extraAmt > 0 ? (
              <Text style={styles.subFigure}>{'Extra + ' + inr(sv.extraAmt)}</Text>
            ) : null}
            <Text style={[styles.subFigure, styles.subFigurePaid]}>
              {sv.paidAmt != null ? 'Paid ' + inr(sv.paidAmt) : 'Not paid yet'}
            </Text>
          </View>
        </View>
      ))}
    </View>
  );
}

/** One label-and-value pair in the month's total block. */
function Figure({
  label,
  value,
  strong,
  muted,
}: {
  label: string;
  value: string;
  strong?: boolean;
  muted?: boolean;
}) {
  return (
    <View style={styles.figureRow} accessibilityLabel={label + ': ' + value}>
      <Text style={styles.figureLabel}>{label}</Text>
      <Text
        style={[
          styles.figureValue,
          strong && styles.figureValueStrong,
          muted && styles.figureValueMuted,
        ]}
      >
        {value}
      </Text>
    </View>
  );
}

/** One of the three small figures that explain a Saathi's Payable. */
function Chip({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return (
    <View style={styles.chip}>
      <Text style={styles.chipLabel}>{label}</Text>
      <Text style={[styles.chipValue, muted && styles.chipValueMuted]}>{value}</Text>
    </View>
  );
}

/**
 * Money that is allowed to be negative - a Payable under an advance bigger than
 * the month came to.
 *
 * `inr` would render that as "₹-500", with the sign stranded inside the
 * amount; a household reads the minus first, so it goes in front.
 */
function signedInr(amount: number): string {
  return amount < -0.005 ? '- ' + inr(-amount) : inr(amount);
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  body: { padding: spacing.lg, paddingBottom: spacing.huge, gap: spacing.md },

  summaryLine: { ...typography.caption, fontSize: 12, marginTop: spacing.sm },

  tableCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadow.card,
  },

  // --------------------------------------------------- one Saathi's card
  saathiCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadow.card,
  },
  saathiHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
    padding: spacing.md,
    minHeight: MIN_TOUCH,
  },
  saathiHeadPressed: { backgroundColor: colors.primaryTint },
  saathiTitle: { flex: 1 },
  saathiName: { ...typography.bodyStrong, fontSize: 16 },
  saathiMeta: { flexDirection: 'row', alignItems: 'center', gap: 2, marginTop: 2 },
  saathiMetaText: { ...typography.caption, fontSize: 12, color: colors.primary },
  saathiAmounts: { alignItems: 'flex-end' },
  payableLabel: { ...typography.captionStrong, fontSize: 11, color: colors.textSecondary },
  payableValue: { ...typography.h3, fontSize: 20, color: colors.primary },
  paidValue: { ...typography.caption, fontSize: 12, marginTop: 2 },
  paidValueMuted: { color: colors.textDisabled },

  formulaRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
  },
  chip: {
    flex: 1,
    backgroundColor: tints.neutral,
    borderRadius: radius.sm,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  chipLabel: { ...typography.caption, fontSize: 10, color: colors.textSecondary },
  chipValue: { ...typography.bodyStrong, fontSize: 13, marginTop: 1 },
  chipValueMuted: { ...typography.caption, fontSize: 13, color: colors.textDisabled },

  varianceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
  },
  varianceText: { ...typography.caption, fontSize: 12 },

  // ------------------------------------------- the service-wise sub-table
  subTable: {
    backgroundColor: tints.neutral,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  subRow: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  subRowDivided: { borderTopWidth: 1, borderTopColor: colors.border },
  subHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  subName: { ...typography.bodyStrong, fontSize: 14, flex: 1 },
  subPayable: { ...typography.bodyStrong, fontSize: 15, color: colors.primary },
  subFigures: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: 2 },
  subFigure: { ...typography.caption, fontSize: 11 },
  subFigurePaid: { color: colors.textPrimary },

  // ---------------------------------------------------- the month's total
  totalCard: {
    backgroundColor: colors.primaryTint,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  totalTitle: {
    ...typography.captionStrong,
    fontSize: 13,
    color: colors.primaryDark,
    marginBottom: spacing.sm,
  },
  figureRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: spacing.xs,
  },
  figureLabel: { ...typography.caption, fontSize: 13 },
  figureValue: { ...typography.bodyStrong, fontSize: 15 },
  figureValueStrong: { ...typography.bodyStrong, fontSize: 18, color: colors.primary },
  figureValueMuted: { ...typography.caption, fontSize: 14, color: colors.textDisabled },

  errorWrap: { padding: spacing.lg },
  empty: { alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xl },
  emptyText: {
    ...typography.caption,
    textAlign: 'center',
    maxWidth: 280,
    lineHeight: 19,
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
