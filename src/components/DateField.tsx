import React, { useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { colors } from '../constants/colors';
import { radius, shadow, spacing, MIN_TOUCH } from '../constants/spacing';
import { typography } from '../constants/typography';
import {
  WEEKDAY_LABELS,
  addMonths,
  buildCalendarGrid,
  currentMonth,
  fromUi,
  isToday,
  monthOf,
  prettyMonth,
  toUi,
  today,
  UI_DATE,
} from '../utils/date';

interface Props {
  /** Selected date in the fixed dd/mm/yyyy display format, or '' when empty. */
  value: string;
  /** Emits dd/mm/yyyy, or '' when the user clears the date. */
  onChange: (value: string) => void;
  /** Field name - used for the sheet title and accessibility. */
  title: string;
  placeholder?: string;
  invalid?: boolean;
  /** Read-only box: no calendar, no clear. Used when the date is derived. */
  disabled?: boolean;
  /** Bounds, also in dd/mm/yyyy. Days outside them cannot be tapped. */
  minDate?: string;
  maxDate?: string;
}

/**
 * Read-only text box that opens a month calendar - the "show calendar to select
 * date" control. Typing is deliberately impossible, so the value handed to the
 * form is always a real date in the dd/mm/yyyy format the spec fixes.
 *
 * Nothing interactive is nested inside anything else interactive here, and that
 * is load-bearing rather than tidiness: react-native-web renders a `Pressable`
 * carrying `accessibilityRole="button"` as a real `<button>`, and a `<button>`
 * inside a `<button>` is invalid HTML - React reports it and the tree fails to
 * hydrate. So the clear icon is a sibling of the field rather than a child of
 * it, and the scrim is an absolute-fill sibling behind the sheet rather than a
 * wrapper around it (the same shape BurgerMenu already uses). The two press
 * tints that used to come from the wrapper's own `pressed` state are lifted
 * into `pressed` below, so the box still highlights edge to edge.
 */
export function DateField({
  value,
  onChange,
  title,
  placeholder = UI_DATE.toLowerCase(),
  invalid,
  disabled,
  minDate,
  maxDate,
}: Props) {
  const [open, setOpen] = useState(false);
  // Lifted out of the field Pressable so the tint covers the whole box,
  // including the clear icon that is now a sibling rather than a child.
  const [pressed, setPressed] = useState(false);
  const [month, setMonth] = useState(() => monthOf(fromUi(value) ?? today()));

  const selectedDb = fromUi(value);
  const minDb = fromUi(minDate);
  const maxDb = fromUi(maxDate);

  const openPicker = () => {
    // Always land on the month of the current value, not wherever the user
    // browsed to the last time the calendar was open.
    setMonth(monthOf(selectedDb ?? today()));
    setOpen(true);
  };

  const cells = useMemo(() => buildCalendarGrid(month), [month]);
  const outOfRange = (date: string) =>
    (minDb != null && date < minDb) || (maxDb != null && date > maxDb);

  const pick = (date: string) => {
    onChange(toUi(date));
    setOpen(false);
  };

  return (
    <>
      <View
        style={[
          styles.box,
          invalid && styles.boxError,
          pressed && !disabled && styles.boxPressed,
          disabled && styles.boxDisabled,
        ]}
      >
        <Pressable
          onPress={openPicker}
          onPressIn={() => setPressed(true)}
          onPressOut={() => setPressed(false)}
          disabled={disabled}
          style={styles.boxMain}
          accessibilityRole="button"
          accessibilityLabel={title}
          accessibilityValue={{ text: value || 'not set' }}
          accessibilityState={{ disabled: !!disabled }}
        >
          <MaterialCommunityIcons name="calendar-month" size={22} color={colors.primary} />
          <Text style={[styles.value, !value && styles.placeholder]}>{value || placeholder}</Text>
        </Pressable>

        {value && !disabled ? (
          <Pressable
            onPress={() => onChange('')}
            hitSlop={12}
            style={styles.clearBtn}
            accessibilityRole="button"
            accessibilityLabel={'Clear ' + title}
          >
            <MaterialCommunityIcons name="close-circle" size={20} color={colors.textDisabled} />
          </Pressable>
        ) : null}
      </View>

      <Modal transparent visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.scrim}>
          {/* Tap-outside-to-close. It fills the screen *behind* the sheet
              instead of wrapping it, so the sheet's day cells and footer
              buttons are not inside this button. Painted first, so the sheet
              sits on top; absolutely positioned, so it costs no layout. */}
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setOpen(false)}
            accessibilityRole="button"
            accessibilityLabel={'Close ' + title + ' calendar'}
          />

          {/* A plain View now. It used to be a Pressable with an empty
              onPress purely to stop a tap reaching the scrim behind it -
              unnecessary once the scrim stopped being its ancestor. */}
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{title}</Text>

            <View style={styles.navRow}>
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
                onPress={() => setMonth(addMonths(month, 1))}
                style={({ pressed }) => [styles.navBtn, pressed && styles.navBtnPressed]}
                accessibilityRole="button"
                accessibilityLabel="Next month"
              >
                <MaterialCommunityIcons name="chevron-right" size={28} color={colors.primary} />
              </Pressable>
            </View>

            <View style={styles.weekRow}>
              {WEEKDAY_LABELS.map((label, i) => (
                <View key={label + i} style={styles.weekCell}>
                  <Text style={styles.weekLabel}>{label}</Text>
                </View>
              ))}
            </View>

            <View style={styles.grid}>
              {cells.map((cell, index) => {
                if (!cell.date) return <View key={'blank-' + index} style={styles.cell} />;
                const date = cell.date;
                const disabled = outOfRange(date);
                const selected = selectedDb === date;

                return (
                  <Pressable
                    key={date}
                    style={styles.cell}
                    disabled={disabled}
                    onPress={() => pick(date)}
                    accessibilityRole="button"
                    accessibilityState={{ disabled, selected }}
                    accessibilityLabel={toUi(date)}
                  >
                    {({ pressed }) => (
                      <View
                        style={[
                          styles.day,
                          isToday(date) && styles.dayToday,
                          selected && styles.daySelected,
                          pressed && !disabled && styles.dayPressed,
                        ]}
                      >
                        <Text
                          style={[
                            styles.dayText,
                            selected && styles.dayTextSelected,
                            disabled && styles.dayTextDisabled,
                          ]}
                        >
                          {cell.day}
                        </Text>
                      </View>
                    )}
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.footer}>
              <Pressable
                onPress={() => {
                  onChange('');
                  setOpen(false);
                }}
                style={({ pressed }) => [styles.footerBtn, pressed && styles.footerBtnPressed]}
                accessibilityRole="button"
                accessibilityLabel={'Clear ' + title}
              >
                <Text style={styles.footerText}>Clear</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  const t = today();
                  // Today can sit outside the allowed range (e.g. a Kaam Till
                  // before today); jump to it rather than selecting it.
                  if (outOfRange(t)) {
                    setMonth(currentMonth());
                    return;
                  }
                  pick(t);
                }}
                style={({ pressed }) => [
                  styles.footerBtn,
                  styles.footerBtnPrimary,
                  pressed && styles.footerBtnPressed,
                ]}
                accessibilityRole="button"
                accessibilityLabel="Use today"
              >
                <Text style={[styles.footerText, styles.footerTextPrimary]}>Today</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  /**
   * The frame only. The padding and the gap moved to `boxMain` so the field
   * and the clear icon can be siblings inside it without either one drawing
   * the border twice.
   */
  box: {
    minHeight: MIN_TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
  },
  /** The tappable part: everything except the clear icon. */
  boxMain: {
    flex: 1,
    alignSelf: 'stretch',
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingLeft: spacing.md,
    paddingRight: spacing.sm,
  },
  /** Stretched rather than icon-sized, so the whole right edge clears. */
  clearBtn: {
    alignSelf: 'stretch',
    justifyContent: 'center',
    paddingRight: spacing.md,
  },
  boxError: { borderColor: colors.error },
  boxPressed: { backgroundColor: colors.primaryTint },
  boxDisabled: { backgroundColor: colors.background, opacity: 0.7 },
  value: { ...typography.body, flex: 1, letterSpacing: 0.3 },
  placeholder: { color: colors.textDisabled, letterSpacing: 0 },

  scrim: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'center',
    padding: spacing.xl,
  },
  sheet: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    padding: spacing.lg,
    ...shadow.raised,
  },
  sheetTitle: { ...typography.h3, marginBottom: spacing.sm },

  navRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  navBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
  },
  navBtnPressed: { backgroundColor: colors.primaryTint },
  monthLabel: { ...typography.h3, flex: 1, textAlign: 'center' },

  weekRow: { flexDirection: 'row', marginTop: spacing.xs },
  weekCell: { flex: 1, alignItems: 'center', paddingVertical: spacing.xs },
  weekLabel: { ...typography.captionStrong, fontSize: 12 },

  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: '14.2857%', aspectRatio: 1, padding: 2 },
  day: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  dayToday: { borderColor: colors.primary },
  daySelected: { backgroundColor: colors.primary, borderColor: colors.primary },
  dayPressed: { backgroundColor: colors.primaryTint },
  dayText: { ...typography.body, fontWeight: '600' },
  dayTextSelected: { color: colors.onColor, fontWeight: '700' },
  dayTextDisabled: { color: colors.textDisabled, fontWeight: '400' },

  footer: {
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  footerBtn: {
    flex: 1,
    height: 46,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerBtnPrimary: { backgroundColor: colors.primary, borderColor: colors.primary },
  footerBtnPressed: { opacity: 0.8 },
  footerText: { ...typography.button, fontSize: 15, color: colors.textSecondary },
  footerTextPrimary: { color: colors.onColor },
});
