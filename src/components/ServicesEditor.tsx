import React from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { DateField } from './DateField';
import { Dropdown, type DropdownOption } from './Dropdown';
import { FieldError } from './Field';
import { colors, tints } from '../constants/colors';
import { radius, spacing, MIN_TOUCH } from '../constants/spacing';
import { typography } from '../constants/typography';
import { WAGE_TYPES, serviceRatePerDay, type WageType } from '../types/attendance';
import { inr, inrPrecise, wageTypeHelp } from '../utils/formatters';
import { sanitizeAmount } from '../utils/validators';

/**
 * One row as the form holds it: the amount stays a string so a half-typed
 * number is not round-tripped through `Number` on every keystroke.
 */
export interface ServiceDraft {
  /** Stable key for the list. Not the database id - a new row has none yet. */
  key: string;
  service_name: string;
  wage_amt: string;
  wage_type: WageType;
  /**
   * Kaam From / Kaam Till for this job, dd/mm/yyyy as typed and '' for open
   * (v10). Held as the display format, like every other date in a form, and
   * converted once on save.
   */
  start_date: string;
  end_date: string;
}

export interface ServiceDraftError {
  service_name?: string;
  wage_amt?: string;
  start_date?: string;
  end_date?: string;
}

interface Props {
  value: ServiceDraft[];
  onChange: (next: ServiceDraft[]) => void;
  /** Per-row errors, keyed by `ServiceDraft.key`. */
  errors?: Record<string, ServiceDraftError>;
  disabled?: boolean;
}

/** Common household jobs, offered as one tap rather than a fixed list. */
const SUGGESTIONS = ['All', 'Cooking', 'Cleaning', 'Utensils', 'Laundry', 'Childcare', 'Driving'];

const WAGE_OPTIONS: ReadonlyArray<DropdownOption<WageType>> = WAGE_TYPES.map((t) => ({
  value: t,
  label: t,
  hint: wageTypeHelp[t],
  icon: t === 'Rokadi' ? 'cash-clock' : 'calendar-month',
}));

/**
 * The Kaam period in words, under the two date boxes.
 *
 * Worth the line because "empty" means two different things here - no start on
 * record, versus a job that has not ended - and a household reading two blank
 * boxes cannot tell which it just said.
 */
function windowText(row: ServiceDraft): string {
  const from = row.start_date.trim();
  const till = row.end_date.trim();
  if (!from && !till) return 'No dates - counted for every month.';
  if (from && !till) return 'From ' + from + ', still going.';
  if (!from && till) return 'Until ' + till + '. No start date on record.';
  return from + ' to ' + till + '.';
}

let seq = 0;
export const newServiceDraft = (over: Partial<ServiceDraft> = {}): ServiceDraft => {
  seq += 1;
  return {
    key: 'svc-' + seq,
    service_name: '',
    wage_amt: '',
    wage_type: 'Monthly',
    start_date: '',
    end_date: '',
    ...over,
  };
};

/**
 * The `employee_services` editor - what a Saathi is paid to do, and what for.
 *
 * The layout question this answers is how to put a one-to-many table inside a
 * form that is otherwise one-to-one. Three choices worth the words:
 *
 * - **Stacked cards, not a grid.** A service is three fields of different
 *   shapes - free text, a picker and an amount - and three columns of those on
 *   a phone leaves each one too narrow to read. Each service gets its own card
 *   with full-width fields and its own remove button, so the row being edited
 *   is unambiguous.
 * - **The total is always on screen.** The whole reason this table exists is
 *   that wages add up, and the mistake it makes easy is entering a service
 *   twice. A running total with the combined per-day rate underneath means a
 *   doubled wage is visible immediately rather than at the end of the month.
 * - **Name suggestions, not a fixed list.** What a household calls the work is
 *   their own business, so the field is free text - but offering the common
 *   jobs as chips means the usual case is one tap, and keeps spelling
 *   consistent enough that the per-Saathi UNIQUE does its job.
 * - **The Kaam period sits under the wage, in the same card.** Since v10 the
 *   dates belong to the job rather than to the person - someone starts the
 *   cooking in January and takes on the laundry in June - so they have to be
 *   read as part of the service they bound, not as a separate section further
 *   down the form. Both ends are optional: empty Kaam From means no start was
 *   recorded, empty Kaam Till means the job is still going, which is the
 *   normal case and so the normal empty state.
 *
 * The first row cannot be removed: a Saathi with no service has no wage and
 * cannot be paid, which the database would accept and no screen would report.
 */
export function ServicesEditor({ value, onChange, errors = {}, disabled }: Props) {
  const update = (key: string, patch: Partial<ServiceDraft>) => {
    onChange(value.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const remove = (key: string) => {
    onChange(value.filter((row) => row.key !== key));
  };

  const total = value.reduce((sum, row) => sum + (Number(row.wage_amt) || 0), 0);
  const ratePerDay = value.reduce(
    (sum, row) => sum + serviceRatePerDay(row.wage_type, Number(row.wage_amt) || 0),
    0,
  );

  // Flagged here as well as on save: a duplicate name is the one mistake that
  // silently doubles somebody's wage, so it is worth saying before Save is hit.
  const nameCounts = new Map<string, number>();
  for (const row of value) {
    const key = row.service_name.trim().toLowerCase();
    if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  return (
    <View>
      {value.map((row, index) => {
        const rowErrors = errors[row.key] ?? {};
        const duplicate =
          (nameCounts.get(row.service_name.trim().toLowerCase()) ?? 0) > 1;

        return (
          <View key={row.key} style={styles.card}>
            <View style={styles.cardHead}>
              <View style={styles.badge}>
                <Text style={styles.badgeText}>{index + 1}</Text>
              </View>
              <Text style={styles.cardTitle}>
                {row.service_name.trim() || 'New service'}
              </Text>
              {value.length > 1 ? (
                <Pressable
                  onPress={() => remove(row.key)}
                  disabled={disabled}
                  hitSlop={8}
                  style={({ pressed }) => [styles.removeBtn, pressed && styles.pressed]}
                  accessibilityRole="button"
                  accessibilityLabel={
                    'Remove ' + (row.service_name.trim() || 'service ' + (index + 1))
                  }
                  testID={'remove-service-' + index}
                >
                  <MaterialCommunityIcons
                    name="trash-can-outline"
                    size={20}
                    color={colors.error}
                  />
                </Pressable>
              ) : null}
            </View>

            <Text style={styles.label}>
              Service<Text style={styles.star}> *</Text>
            </Text>
            <TextInput
              value={row.service_name}
              onChangeText={(t) => update(row.key, { service_name: t })}
              placeholder="e.g. Cooking"
              placeholderTextColor={colors.textDisabled}
              editable={!disabled}
              maxLength={40}
              style={[
                styles.input,
                (rowErrors.service_name || duplicate) && styles.inputError,
              ]}
              accessibilityLabel={'Service name ' + (index + 1)}
              testID={'service-name-' + index}
            />
            <FieldError
              message={
                rowErrors.service_name ??
                (duplicate ? 'This service is listed twice.' : undefined)
              }
            />

            {/* Only offered while the name is empty, so the chips do not sit
                under a filled field inviting a second tap that overwrites it. */}
            {!row.service_name.trim() ? (
              <View style={styles.chips}>
                {SUGGESTIONS.filter(
                  (name) => !nameCounts.has(name.toLowerCase()),
                ).map((name) => (
                  <Pressable
                    key={name}
                    onPress={() => update(row.key, { service_name: name })}
                    disabled={disabled}
                    style={({ pressed }) => [styles.chip, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel={'Use ' + name}
                  >
                    <Text style={styles.chipText}>{name}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}

            <View style={styles.pairRow}>
              <View style={styles.pairLeft}>
                <Text style={styles.label}>
                  Wage type<Text style={styles.star}> *</Text>
                </Text>
                <Dropdown
                  title={'Wage type for ' + (row.service_name.trim() || 'this service')}
                  value={row.wage_type}
                  options={WAGE_OPTIONS}
                  onChange={(wage_type) => update(row.key, { wage_type })}
                  disabled={disabled}
                />
              </View>

              <View style={styles.pairRight}>
                <Text style={styles.label}>
                  Amount<Text style={styles.star}> *</Text>
                </Text>
                <View style={[styles.amountRow, rowErrors.wage_amt && styles.inputError]}>
                  <Text style={styles.rupee}>{'₹'}</Text>
                  <TextInput
                    value={row.wage_amt}
                    onChangeText={(t) => update(row.key, { wage_amt: sanitizeAmount(t) })}
                    placeholder="0"
                    placeholderTextColor={colors.textDisabled}
                    keyboardType="number-pad"
                    maxLength={7}
                    editable={!disabled}
                    style={styles.amountInput}
                    accessibilityLabel={'Wage amount ' + (index + 1)}
                    testID={'service-amount-' + index}
                  />
                </View>
              </View>
            </View>
            <FieldError message={rowErrors.wage_amt} />

            <View style={styles.pairRow}>
              <View style={styles.pairLeft}>
                <Text style={styles.label}>Kaam From</Text>
                <DateField
                  title={'Kaam From for ' + (row.service_name.trim() || 'this service')}
                  value={row.start_date}
                  onChange={(start_date) => update(row.key, { start_date })}
                  invalid={!!rowErrors.start_date}
                  disabled={disabled}
                  maxDate={row.end_date || undefined}
                />
              </View>

              <View style={styles.pairRight}>
                <Text style={styles.label}>Kaam Till</Text>
                <DateField
                  title={'Kaam Till for ' + (row.service_name.trim() || 'this service')}
                  value={row.end_date}
                  onChange={(end_date) => update(row.key, { end_date })}
                  invalid={!!rowErrors.end_date}
                  disabled={disabled}
                  minDate={row.start_date || undefined}
                />
              </View>
            </View>
            <FieldError message={rowErrors.start_date ?? rowErrors.end_date} />

            <Text style={styles.rowWindow}>
              {windowText(row)}
            </Text>

            <Text style={styles.rowRate}>
              {row.wage_amt
                ? row.wage_type === 'Rokadi'
                  ? inr(Number(row.wage_amt)) + ' for each day worked'
                  : inr(Number(row.wage_amt)) +
                    ' a month  =  ' +
                    inrPrecise(serviceRatePerDay(row.wage_type, Number(row.wage_amt))) +
                    ' per day'
                : wageTypeHelp[row.wage_type]}
            </Text>
          </View>
        );
      })}

      <Pressable
        onPress={() => onChange([...value, newServiceDraft()])}
        disabled={disabled}
        style={({ pressed }) => [styles.addBtn, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel="Add another service"
        testID="add-service"
      >
        <MaterialCommunityIcons name="plus-circle" size={20} color={colors.primary} />
        <Text style={styles.addText}>Add another service</Text>
      </Pressable>

      {value.length > 1 ? (
        <View style={styles.totalBox}>
          <MaterialCommunityIcons name="sigma" size={20} color={colors.primary} />
          <View style={styles.totalText}>
            <Text style={styles.totalTitle}>
              {inr(total) + ' across ' + value.length + ' services'}
            </Text>
            <Text style={styles.totalBody}>
              {inrPrecise(ratePerDay) +
                ' per day worked. Every service is paid for the same days, so a' +
                ' month is this rate times the days marked.'}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  cardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.xs,
  },
  badge: {
    width: 24,
    height: 24,
    borderRadius: radius.pill,
    backgroundColor: colors.primaryTint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: { ...typography.captionStrong, fontSize: 12, color: colors.primaryDark },
  cardTitle: { ...typography.bodyStrong, fontSize: 15, flex: 1 },
  removeBtn: {
    width: MIN_TOUCH - 10,
    height: MIN_TOUCH - 10,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
  },
  pressed: { opacity: 0.6 },

  label: { ...typography.captionStrong, fontSize: 13, marginTop: spacing.sm, marginBottom: 4 },
  star: { color: colors.error, fontWeight: '700' },

  input: {
    minHeight: MIN_TOUCH,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    fontSize: 16,
    color: colors.textPrimary,
    backgroundColor: colors.surface,
  },
  inputError: { borderColor: colors.error },

  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.sm },
  chip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.primaryTint,
  },
  chipText: { ...typography.caption, fontSize: 13, color: colors.primaryDark },

  pairRow: { flexDirection: 'row', gap: spacing.md },
  pairLeft: { flex: 1.3 },
  pairRight: { flex: 1 },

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
    paddingHorizontal: spacing.sm,
    backgroundColor: colors.primaryTint,
    lineHeight: MIN_TOUCH,
  },
  amountInput: {
    flex: 1,
    height: '100%',
    paddingHorizontal: spacing.sm,
    fontSize: 16,
    color: colors.textPrimary,
  },
  rowRate: { ...typography.caption, fontSize: 12, marginTop: spacing.sm },
  rowWindow: { ...typography.caption, fontSize: 12, marginTop: spacing.xs },

  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    minHeight: MIN_TOUCH,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: colors.primary,
    marginTop: spacing.md,
  },
  addText: { ...typography.button, fontSize: 15, color: colors.primary },

  totalBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    backgroundColor: tints.success,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.md,
  },
  totalText: { flex: 1 },
  totalTitle: { ...typography.captionStrong, fontSize: 14, color: colors.success },
  totalBody: { ...typography.caption, fontSize: 12, marginTop: 2, lineHeight: 18 },
});
