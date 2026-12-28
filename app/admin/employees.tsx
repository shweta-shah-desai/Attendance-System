import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Redirect, router, useFocusEffect } from 'expo-router';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import {
  FieldError,
  Loader,
  OptionSheet,
  ScreenHeader,
  type SheetOption,
} from '../../src/components';
import { colors, tints } from '../../src/constants/colors';
import { radius, shadow, spacing, MIN_TOUCH } from '../../src/constants/spacing';
import { typography } from '../../src/constants/typography';
import { deleteEmployee } from '../../src/db/queries/employees';
import type { EmployeeFilter } from '../../src/db/queries/employees';
import { scheduleSync } from '../../src/services/sync';
import { useAuth } from '../../src/hooks/useAuth';
import { useEmployees } from '../../src/hooks/useEmployees';
import type { EmployeeWithWage } from '../../src/types/attendance';
import {
  employeeStatusLabel,
  inr,
  phoneShort,
  truncate,
  wageTotalLabel,
} from '../../src/utils/formatters';

type StatusTab = NonNullable<EmployeeFilter['status']>;
type SortKey = NonNullable<EmployeeFilter['sort']>;

const STATUS_TABS: Array<{ key: StatusTab; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'active', label: 'Working' },
  { key: 'inactive', label: 'Not Working' },
];

const SORT_OPTIONS: ReadonlyArray<SheetOption<SortKey>> = [
  { value: 'name_asc', label: 'Name (A to Z)', icon: 'sort-alphabetical-ascending' },
  { value: 'name_desc', label: 'Name (Z to A)', icon: 'sort-alphabetical-descending' },
  { value: 'wage_desc', label: 'Amount (high to low)', icon: 'sort-numeric-descending' },
  { value: 'wage_asc', label: 'Amount (low to high)', icon: 'sort-numeric-ascending' },
  { value: 'recent', label: 'Recently added first', icon: 'clock-outline' },
];

/** Column widths - the table scrolls sideways rather than squeezing text. */
const COL = { name: 132, phone: 100, amount: 142, remarks: 148, view: 52, del: 52 } as const;
/** Columns + the 5 gaps between them + the row's own side padding. */
const TABLE_WIDTH =
  COL.name +
  COL.phone +
  COL.amount +
  COL.remarks +
  COL.view +
  COL.del +
  spacing.sm * 5 +
  spacing.md * 2;

/** Remarks are cut to 20 characters in this table, per the spec. */
const REMARKS_CHARS = 20;

/**
 * "All Saathi" - every Saathi created by the signed-in user.
 *
 * Name search + status filter + sort feed straight into the SQL query rather
 * than filtering in JS, so the list stays correct however long it grows. The
 * eye icon opens that Saathi's detail screen, and the bin removes them.
 *
 * Delete is on the list rather than only on the detail screen because that is
 * where a household notices the duplicate or the test entry they want gone -
 * but it is two taps, never one: the confirmation names the Saathi and says
 * what leaves with them, since removing a Saathi takes their whole Hajari
 * history with it and nothing in the app brings it back.
 */
export default function AllSaathiScreen() {
  const { status: authStatus } = useAuth();

  const [tab, setTab] = useState<StatusTab>('all');
  const [sort, setSort] = useState<SortKey>('name_asc');
  const [search, setSearch] = useState('');
  const [sortOpen, setSortOpen] = useState(false);

  /** The Saathi the confirmation is open for, or null when it is closed. */
  const [pendingDelete, setPendingDelete] = useState<EmployeeWithWage | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [removed, setRemoved] = useState<string | null>(null);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { employees, loading, error, reload } = useEmployees({ status: tab, search, sort });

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

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteEmployee(pendingDelete.id);
      // The removal is already safe on this phone; this only queues the
      // tombstones for upload, so it is fired and forgotten.
      scheduleSync();
      const name = pendingDelete.name;
      setPendingDelete(null);
      setRemoved(name);
      if (bannerTimer.current) clearTimeout(bannerTimer.current);
      bannerTimer.current = setTimeout(() => setRemoved(null), 8000);
      await reload();
    } catch (e) {
      setDeleteError(
        e instanceof Error && e.message
          ? e.message
          : 'Could not remove this Saathi. Please try again.',
      );
    } finally {
      setDeleting(false);
    }
  };

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  const openDetail = (employee: EmployeeWithWage) =>
    router.push({ pathname: '/admin/saathi/[id]', params: { id: String(employee.id) } });

  const sortLabel = SORT_OPTIONS.find((o) => o.value === sort)?.label ?? '';

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="All Saathi"
        action={{
          icon: 'account-plus',
          label: 'Add new Saathi',
          onPress: () => router.push('/admin/new-saathi'),
          testID: 'header-add-saathi',
        }}
      />

      <View style={styles.searchWrap}>
        <View style={styles.searchRow}>
          <MaterialCommunityIcons name="magnify" size={22} color={colors.textSecondary} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Search Saathi by name"
            placeholderTextColor={colors.textDisabled}
            autoCorrect={false}
            style={styles.searchInput}
            accessibilityLabel="Search Saathi by name"
          />
          {search ? (
            <Pressable
              onPress={() => setSearch('')}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Clear search"
            >
              <MaterialCommunityIcons name="close-circle" size={20} color={colors.textDisabled} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <ScrollView
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        refreshControl={
          <RefreshControl
            refreshing={loading}
            onRefresh={() => void reload()}
            colors={[colors.primary]}
            tintColor={colors.primary}
          />
        }
      >
        {removed ? (
          <View style={styles.successBanner}>
            <MaterialCommunityIcons name="check-circle" size={22} color={colors.success} />
            <Text style={styles.successText}>
              {removed + ' was removed, along with their Hajari, services and payout entries.'}
            </Text>
            <Pressable
              onPress={() => setRemoved(null)}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Hide message"
            >
              <MaterialCommunityIcons name="close" size={18} color={colors.textSecondary} />
            </Pressable>
          </View>
        ) : null}

        {/* Status filter on the left, sort icon top-right of the list. */}
        <View style={styles.listToolbar}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chips}
          >
            {STATUS_TABS.map((t) => {
              const active = t.key === tab;
              return (
                <Pressable
                  key={t.key}
                  onPress={() => setTab(t.key)}
                  style={({ pressed }) => [
                    styles.chip,
                    active && styles.chipActive,
                    pressed && styles.chipPressed,
                  ]}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={'Show ' + t.label}
                >
                  <Text style={[styles.chipText, active && styles.chipTextActive]}>{t.label}</Text>
                </Pressable>
              );
            })}
          </ScrollView>

          <Pressable
            onPress={() => setSortOpen(true)}
            style={({ pressed }) => [styles.sortBtn, pressed && styles.sortBtnPressed]}
            accessibilityRole="button"
            accessibilityLabel="Sort the list"
            accessibilityValue={{ text: sortLabel }}
          >
            <MaterialCommunityIcons name="sort-variant" size={24} color={colors.primary} />
          </Pressable>
        </View>

        <Text style={styles.summaryLine}>
          {(employees.length === 1 ? '1 Saathi' : employees.length + ' Saathi') +
            '  •  ' +
            sortLabel}
        </Text>

        <View style={styles.tableCard}>
          <ScrollView horizontal showsHorizontalScrollIndicator>
            <View style={{ width: TABLE_WIDTH }}>
              <View style={styles.headRow}>
                <Text style={[styles.headCell, { width: COL.name }]}>Name</Text>
                <Text style={[styles.headCell, { width: COL.phone }]}>Phone</Text>
                <Text style={[styles.headCell, { width: COL.amount }]}>Amount(type)</Text>
                <Text style={[styles.headCell, { width: COL.remarks }]}>Remarks</Text>
                <Text style={[styles.headCell, styles.headCellCenter, { width: COL.view }]}>
                  View
                </Text>
                <Text style={[styles.headCell, styles.headCellCenter, { width: COL.del }]}>
                  Delete
                </Text>
              </View>

              {employees.map((emp, i) => (
                <Row
                  key={emp.id}
                  employee={emp}
                  striped={i % 2 === 1}
                  onView={openDetail}
                  onDelete={(e) => {
                    setDeleteError(null);
                    setPendingDelete(e);
                  }}
                />
              ))}
            </View>
          </ScrollView>

          {loading && employees.length === 0 ? (
            <Loader label="Loading your Saathi..." />
          ) : error ? (
            <View style={styles.errorWrap}>
              <FieldError message={error} />
            </View>
          ) : employees.length === 0 ? (
            <View style={styles.empty}>
              <MaterialCommunityIcons
                name="account-search-outline"
                size={40}
                color={colors.textDisabled}
              />
              <Text style={styles.emptyText}>
                {search
                  ? 'No Saathi matches "' + search + '".'
                  : tab === 'all'
                    ? 'No Saathi yet. Tap the + icon above to add your first one.'
                    : 'No Saathi is marked ' + (tab === 'active' ? 'Working' : 'Not Working') + '.'}
              </Text>
            </View>
          ) : null}
        </View>

        {employees.length > 0 ? (
          <Text style={styles.hint}>Swipe the table sideways to see all columns.</Text>
        ) : null}
      </ScrollView>

      <OptionSheet
        visible={sortOpen}
        title="Sort by"
        value={sort}
        options={SORT_OPTIONS}
        onSelect={setSort}
        onClose={() => setSortOpen(false)}
      />

      <ConfirmDelete
        employee={pendingDelete}
        busy={deleting}
        error={deleteError}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </View>
  );
}

/**
 * Delete confirmation.
 *
 * It spells out what goes with the Saathi rather than asking "are you sure?",
 * because that is the part a household cannot guess: the Hajari already marked
 * and the payout entries already generated leave too, and a month that has
 * been paid out stops being visible anywhere. Cancel is the left, plain button
 * and Delete is the red one, so the destructive choice is never the one a
 * thumb lands on by habit.
 */
function ConfirmDelete({
  employee,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  employee: EmployeeWithWage | null;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      transparent
      visible={!!employee}
      animationType="fade"
      onRequestClose={busy ? () => {} : onCancel}
    >
      <View style={styles.scrim}>
        <View style={styles.dialog}>
          <View style={styles.dialogIcon}>
            <MaterialCommunityIcons name="account-remove" size={28} color={colors.error} />
          </View>

          <Text style={styles.dialogTitle}>{'Remove ' + (employee?.name ?? '') + '?'}</Text>
          <Text style={styles.dialogBody}>
            {'Their Hajari, their services and wages, and every payout entry generated for ' +
              'them are removed too. This cannot be undone from the app.'}
          </Text>

          {error ? (
            <View style={styles.dialogError}>
              <FieldError message={error} />
            </View>
          ) : null}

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
              accessibilityLabel="Keep this Saathi"
              testID="cancel-delete-saathi"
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
              accessibilityLabel={'Remove ' + (employee?.name ?? '') + ' and all their records'}
              testID="confirm-delete-saathi"
            >
              <Text style={styles.dialogBtnDangerText}>
                {busy ? 'Removing...' : 'Delete'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/**
 * What goes in the brackets of the wage column.
 *
 * One service reads exactly as it always did - "(Monthly)" - so nothing
 * changes for the common case. Several name the mix and the count instead of
 * listing them, because the column is one line wide and the details page shows
 * the breakdown anyway. The same reasoning as `wageTotalLabel`, which is the
 * long form used where there is room for it.
 */
function wageKind(employee: EmployeeWithWage): string {
  if (employee.service_count === 0) return 'no wage';
  if (employee.service_count === 1) return employee.wage_types;
  const kind = employee.wage_types.includes(',') ? 'mixed' : employee.wage_types;
  return kind + ', ' + employee.service_count;
}

interface RowProps {
  employee: EmployeeWithWage;
  striped: boolean;
  onView: (employee: EmployeeWithWage) => void;
  onDelete: (employee: EmployeeWithWage) => void;
}

/**
 * One table row: the cells open the detail screen, the bin asks to remove the
 * Saathi.
 *
 * The row is deliberately *not* one big Pressable with the bin inside it. On
 * web react-native-web renders a `Pressable` with `accessibilityRole="button"`
 * as a real `<button>`, so a button inside a button is invalid HTML - React
 * refuses to hydrate it and takes this screen down. (That is also why the eye
 * is decorative rather than its own button: it only ever repeated what the row
 * already does.) So the four cells and the eye live inside one Pressable, and
 * the bin is its sibling - two buttons side by side, never nested.
 */
function Row({ employee, striped, onView, onDelete }: RowProps) {
  const working = employee.status === 'active';

  return (
    <View style={[styles.row, striped && styles.rowStriped]}>
      <Pressable
        onPress={() => onView(employee)}
        style={({ pressed }) => [styles.rowMain, pressed && styles.rowPressed]}
        accessibilityRole="button"
        accessibilityLabel={
          employee.name +
          ', ' +
          wageTotalLabel(employee.wage_total, employee.wage_types, employee.service_count) +
          ', ' +
          employeeStatusLabel(employee.status)
        }
      >
        <View style={{ width: COL.name }}>
          <Text style={styles.nameText} numberOfLines={2}>
            {employee.name}
          </Text>
          <View style={styles.statusRow}>
            <View
              style={[
                styles.dot,
                { backgroundColor: working ? colors.success : colors.textDisabled },
              ]}
            />
            <Text style={styles.statusText}>{employeeStatusLabel(employee.status)}</Text>
          </View>
        </View>

        <Text style={[styles.cell, styles.mono, { width: COL.phone }]} numberOfLines={1}>
          {phoneShort(employee.phone)}
        </Text>

        {/* Spec format: 1200(Monthly) - amount and type on one line. Since v8
            the wage is the sum over the Saathi's services, so the bracket says
            how many make it up when it is more than one. */}
        <Text style={[styles.cell, { width: COL.amount }]} numberOfLines={1}>
          <Text style={styles.amountText}>{inr(employee.wage_total)}</Text>
          <Text style={styles.typeText}>{'(' + wageKind(employee) + ')'}</Text>
        </Text>

        <Text style={[styles.cell, { width: COL.remarks }]} numberOfLines={1}>
          {truncate(employee.remarks, REMARKS_CHARS)}
        </Text>

        <View style={[styles.viewCell, { width: COL.view }]}>
          {/* Decorative - the cells are the button. No accessibilityLabel
              either: the row already announces this Saathi's name. */}
          <View style={styles.eyeBtn}>
            <MaterialCommunityIcons name="eye" size={20} color={colors.primary} />
          </View>
        </View>
      </Pressable>

      <View style={[styles.viewCell, { width: COL.del }]}>
        <Pressable
          onPress={() => onDelete(employee)}
          style={({ pressed }) => [styles.binBtn, pressed && styles.binBtnPressed]}
          accessibilityRole="button"
          accessibilityLabel={'Remove ' + employee.name}
          testID={'delete-saathi-' + employee.id}
        >
          <MaterialCommunityIcons name="delete-outline" size={20} color={colors.error} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },

  searchWrap: {
    padding: spacing.lg,
    paddingBottom: spacing.md,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: MIN_TOUCH,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surface,
  },
  searchInput: { flex: 1, height: '100%', fontSize: 16, color: colors.textPrimary },

  body: { padding: spacing.lg, paddingBottom: spacing.huge },

  listToolbar: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  chips: { gap: spacing.sm, paddingRight: spacing.sm },
  chip: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderRadius: radius.pill,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  chipActive: { backgroundColor: colors.primaryTint, borderColor: colors.primary },
  chipPressed: { opacity: 0.7 },
  chipText: { ...typography.captionStrong, fontSize: 14 },
  chipTextActive: { color: colors.primaryDark },

  sortBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  sortBtnPressed: { backgroundColor: colors.primaryTint },

  summaryLine: {
    ...typography.caption,
    fontSize: 12,
    marginTop: spacing.md,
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
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    backgroundColor: colors.primaryTint,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headCell: { ...typography.captionStrong, fontSize: 12, color: colors.primaryDark },
  headCellCenter: { textAlign: 'center' },

  // The row holds two buttons side by side; `rowMain` is the one that fills
  // the width and opens the detail screen. The padding lives on the row so
  // both halves sit on the same baseline.
  rowMain: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, flex: 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  rowStriped: { backgroundColor: tints.neutral },
  rowPressed: { backgroundColor: colors.primaryTint },

  cell: { ...typography.caption, fontSize: 13, color: colors.textPrimary },
  mono: { letterSpacing: 0.3 },

  nameText: { ...typography.bodyStrong, fontSize: 15 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: 2 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  statusText: { ...typography.caption, fontSize: 11 },

  amountText: { ...typography.bodyStrong, fontSize: 13, color: colors.primaryDark },
  typeText: { ...typography.caption, fontSize: 12 },

  viewCell: { alignItems: 'center' },
  binBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    backgroundColor: tints.error,
  },
  binBtnPressed: { opacity: 0.7 },
  eyeBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    backgroundColor: colors.primaryTint,
  },

  errorWrap: { padding: spacing.lg },
  empty: { alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xl },
  emptyText: { ...typography.caption, textAlign: 'center', maxWidth: 260 },

  hint: { ...typography.caption, fontSize: 11, textAlign: 'center', marginTop: spacing.md },

  successBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: tints.success,
    borderRadius: radius.md,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  successText: { ...typography.captionStrong, color: colors.success, flex: 1, fontSize: 13 },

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
  dialogError: { marginTop: spacing.md },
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
  dialogBtnDangerText: { ...typography.button, fontSize: 15, color: colors.onColor },
});
