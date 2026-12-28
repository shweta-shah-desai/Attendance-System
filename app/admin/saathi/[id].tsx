import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Redirect, router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { goBack } from '../../../src/utils/navigation';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import {
  Card,
  DateField,
  Dropdown,
  Field,
  FieldError,
  IndiaFlag,
  Loader,
  ScreenHeader,
  ServicesEditor,
  newServiceDraft,
  type DropdownOption,
  type ServiceDraft,
  type ServiceDraftError,
} from '../../../src/components';
import { colors, tints } from '../../../src/constants/colors';
import { radius, spacing, MIN_TOUCH } from '../../../src/constants/spacing';
import { typography } from '../../../src/constants/typography';
import { findEmployeeByPhone, updateEmployee } from '../../../src/db/queries/employees';
import { listServices, replaceServices } from '../../../src/db/queries/employee-services';
import { scheduleSync } from '../../../src/services/sync';
import { useAuth } from '../../../src/hooks/useAuth';
import { useEmployeeDetail } from '../../../src/hooks/useEmployees';
import { serviceRatePerDay } from '../../../src/types/attendance';
import type {
  Employee,
  EmployeeService,
  EmployeeWithWage,
} from '../../../src/types/attendance';
import { fromUi, toUi } from '../../../src/utils/date';
import {
  employeeStatusLabel,
  initials,
  inr,
  inrPrecise,
  phoneUi,
  wageTotalLabel,
} from '../../../src/utils/formatters';
import {
  employeeSchema,
  sanitizeName,
  sanitizePhone,
  validateServiceDrafts,
  type EmployeeForm,
} from '../../../src/utils/validators';

/** A service row as the editor holds it, as the query wants it. */
const toNewService = (row: ServiceDraft) => ({
  service_name: row.service_name.trim(),
  wage_amt: Number(row.wage_amt),
  wage_type: row.wage_type,
  // Kaam From / Kaam Till belong to the service since v10 - see
  // ../new-saathi.tsx for the `fromUi` conversion.
  start_date: fromUi(row.start_date),
  end_date: fromUi(row.end_date),
});

/** A stored service row, in the shape the editor works in. */
const toServiceDraft = (s: EmployeeService): ServiceDraft =>
  newServiceDraft({
    service_name: s.service_name,
    wage_amt: String(Math.round(s.wage_amt)),
    wage_type: s.wage_type,
    start_date: toUi(s.start_date),
    end_date: toUi(s.end_date),
  });

/** employees.status is active/inactive in the table, Working/Not Working here. */
const STATUS_OPTIONS: ReadonlyArray<DropdownOption<EmployeeForm['status']>> = [
  { value: 'active', label: 'Working', hint: 'Comes to work - appears in attendance lists' },
  { value: 'inactive', label: 'Not Working', hint: 'Left or on a long break - hidden from marking' },
];

/** The order errors are listed in the summary - same order as the form. */
const FIELD_ORDER: Array<{ key: keyof EmployeeForm; label: string }> = [
  { key: 'name', label: 'Name' },
  { key: 'phone', label: 'Phone' },
  { key: 'address', label: 'Address' },
  { key: 'remarks', label: 'Remarks' },
  { key: 'status', label: 'Status' },
];

/** The stored row, in the shape the form works in. */
const toForm = (e: Employee): EmployeeForm => ({
  name: e.name,
  phone: e.phone ?? '',
  address: e.resi_address ?? '',
  remarks: e.remarks ?? '',
  status: e.status,
});

const EMPTY_FORM: EmployeeForm = {
  name: '',
  phone: '',
  address: '',
  remarks: '',
  status: 'active',
};

/**
 * "Saathi Details" - one Saathi, shown as a form.
 *
 * Opened by the eye icon on the All Saathi table. It shows every field the New
 * Saathi form collects and opens read-only; the pencil beside the title turns
 * the same fields into the same inputs, validated by the same schema, so a
 * value that could not be typed on the way in cannot be edited in either.
 *
 * Since v8 that includes the service list: the wage is no longer two fields on
 * the Saathi but a row per thing they are paid to do, so this screen carries
 * the same `ServicesEditor` the New Saathi form does, held beside the resolver
 * for the same reason - the list has its own per-row errors and its own
 * running total. Saving writes the Saathi row and then replaces the list; the
 * two are reported separately, because a Saathi whose name saved but whose
 * wage did not is the one outcome the household must not be left guessing at.
 */
export default function SaathiDetailScreen() {
  const { status: authStatus, user } = useAuth();
  const params = useLocalSearchParams<{ id?: string }>();
  const id = params.id ?? null;

  const { employee, loading, error, reload } = useEmployeeDetail(id);

  /**
   * The Saathi's services (v8). Read separately from the row rather than
   * joined onto it: the detail screen needs every service in full, while every
   * list in the app needs only the aggregates `EmployeeWithWage` carries.
   */
  const [services, setServices] = useState<EmployeeService[]>([]);
  const [servicesError, setServicesError] = useState<string | null>(null);
  /** The same list in the shape the editor works in, while editing. */
  const [drafts, setDrafts] = useState<ServiceDraft[]>([]);
  const [serviceErrors, setServiceErrors] = useState<Record<string, ServiceDraftError>>({});

  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Set when Save is pressed with invalid fields; drives the summary banner.
  const [showSummary, setShowSummary] = useState(false);

  const {
    control,
    handleSubmit,
    reset,
    watch,
    setError,
    formState: { errors },
  } = useForm<EmployeeForm>({
    resolver: zodResolver(employeeSchema),
    defaultValues: EMPTY_FORM,
    mode: 'onTouched',
  });

  // The row arrives after the first render, and again after every save.
  useEffect(() => {
    if (employee) reset(toForm(employee));
  }, [employee, reset]);

  const reloadServices = useCallback(async () => {
    if (!id) return;
    setServicesError(null);
    try {
      setServices(await listServices(id));
    } catch (e) {
      setServicesError(
        e instanceof Error ? e.message : "Could not load this Saathi's services",
      );
    }
  }, [id]);

  useEffect(() => {
    void reloadServices();
  }, [reloadServices]);

  useFocusEffect(
    useCallback(() => {
      void reload();
      void reloadServices();
    }, [reload, reloadServices]),
  );

  const address = watch('address') ?? '';
  const remarks = watch('remarks') ?? '';

  const summary = useMemo(
    () =>
      FIELD_ORDER.map(({ key, label }) => {
        const message = errors[key]?.message;
        return message ? label + ': ' + message : null;
      }).filter(Boolean) as string[],
    [errors],
  );

  if (authStatus === 'unauthenticated') return <Redirect href="/(auth)/login" />;

  /**
   * One blank row when the Saathi somehow has no service: the editor refuses
   * to save an empty list, and an empty editor with no row to type in would
   * leave the household looking at a wage they cannot fix.
   */
  const seedDrafts = () =>
    setDrafts(services.length > 0 ? services.map(toServiceDraft) : [newServiceDraft()]);

  const startEdit = () => {
    if (employee) reset(toForm(employee));
    seedDrafts();
    setServiceErrors({});
    setSaveError(null);
    setShowSummary(false);
    setEditing(true);
  };

  const onCancel = () => {
    if (employee) reset(toForm(employee));
    seedDrafts();
    setServiceErrors({});
    setSaveError(null);
    setShowSummary(false);
    setEditing(false);
  };

  const onValid = async (values: EmployeeForm) => {
    if (!employee) return;
    setShowSummary(false);
    setSaveError(null);

    // The service list is not part of the resolver, so it is checked here -
    // before anything is written, because a Saathi saved without a wage is
    // worse than one not saved at all.
    const serviceProblem = validateServiceDrafts(drafts);
    setServiceErrors(serviceProblem?.errors ?? {});
    if (serviceProblem) {
      setSaveError(serviceProblem.message);
      setShowSummary(true);
      return;
    }

    setSaving(true);
    try {
      const phone = values.phone?.trim() ?? '';
      if (phone) {
        const clash = await findEmployeeByPhone(phone, user?.id ?? null);
        // The Saathi's own number is not a clash with themselves.
        if (clash && clash.id !== employee.id) {
          setError('phone', {
            message: clash.name + ' is already saved with this number',
          });
          setShowSummary(true);
          return;
        }
      }

      await updateEmployee(employee.id, {
        name: values.name.trim(),
        phone,
        resi_address: values.address?.trim() || null,
        status: values.status,
        remarks: values.remarks?.trim() || null,
      });

      // Straight after the row, never skipped: since v8 the wage lives on
      // `employee_services`, so the list is the half of this form that decides
      // what the Saathi is paid. `replaceServices` is one transaction, so the
      // Saathi is never briefly priced on a mixture of the old and new rows.
      try {
        await replaceServices(employee.id, employee.owner_id, drafts.map(toNewService));
      } catch (e) {
        throw new Error(
          values.name.trim() +
            "'s details were saved, but their services were not: " +
            (e instanceof Error ? e.message : 'unknown error'),
        );
      }

      scheduleSync();

      setEditing(false);
      // Straight back to All Saathi, which reloads on focus and so already
      // shows the change. Going back rather than replacing keeps the search
      // and sort the user was browsing with.
      goBack('/admin/employees');
    } catch (e) {
      setSaveError(
        e instanceof Error && e.message
          ? 'Could not save: ' + e.message
          : 'Could not save this Saathi. Please try again.',
      );
    } finally {
      setSaving(false);
    }
  };

  const working = employee?.status === 'active';

  return (
    <View style={styles.root}>
      <ScreenHeader
        title="Saathi Details"
        subtitle={editing ? 'Update mode' : 'View only'}
        backTo={'/admin/employees'}
        action={
          editing || !employee
            ? undefined
            : {
                icon: 'pencil',
                label: 'Update these details',
                onPress: startEdit,
                testID: 'header-update',
              }
        }
      />

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          {loading && !employee ? (
            <Loader label="Loading..." />
          ) : error || !employee ? (
            <Card>
              <FieldError message={error ?? 'This Saathi could not be found'} />
              <Pressable
                onPress={() => router.replace('/admin/employees')}
                style={({ pressed }) => [styles.link, pressed && styles.linkPressed]}
                accessibilityRole="button"
                accessibilityLabel="Back to All Saathi"
              >
                <Text style={styles.linkText}>Back to All Saathi</Text>
              </Pressable>
            </Card>
          ) : (
            <>
              {showSummary && summary.length > 0 ? (
                <View style={styles.errorBanner}>
                  <View style={styles.errorBannerHead}>
                    <MaterialCommunityIcons name="alert-circle" size={22} color={colors.error} />
                    <Text style={styles.errorBannerTitle}>
                      {summary.length === 1
                        ? 'Please correct 1 field'
                        : 'Please correct ' + summary.length + ' fields'}
                    </Text>
                  </View>
                  {summary.map((line) => (
                    <Text key={line} style={styles.errorBannerLine}>
                      {'•  ' + line}
                    </Text>
                  ))}
                </View>
              ) : null}

              {/* Who this is, so the form below never has to be read to know. */}
              <Card>
                <View style={styles.identity}>
                  <View style={styles.avatar}>
                    <Text style={styles.avatarText}>{initials(employee.name)}</Text>
                  </View>
                  <View style={styles.identityText}>
                    <Text style={styles.name}>{employee.name}</Text>
                    <View style={[styles.chip, working ? styles.chipWorking : styles.chipNot]}>
                      <Text
                        style={[
                          styles.chipText,
                          { color: working ? colors.success : colors.textSecondary },
                        ]}
                      >
                        {employeeStatusLabel(employee.status)}
                      </Text>
                    </View>
                  </View>
                </View>
              </Card>

              <Card
                title="Saathi details"
                subtitle={
                  editing ? 'Fields marked * are must' : 'Tap the pencil above to edit'
                }
              >
                <Field label="Name" required error={errors.name?.message}>
                  {editing ? (
                    <Controller
                      control={control}
                      name="name"
                      render={({ field: { value, onChange, onBlur } }) => (
                        <TextInput
                          value={value}
                          onChangeText={(t) => onChange(sanitizeName(t))}
                          onBlur={onBlur}
                          placeholder="e.g. Ramesh Kumar"
                          placeholderTextColor={colors.textDisabled}
                          autoCapitalize="words"
                          maxLength={50}
                          style={[styles.input, errors.name && styles.inputError]}
                          accessibilityLabel="Name"
                        />
                      )}
                    />
                  ) : (
                    <ReadOnly value={employee.name} icon="account" />
                  )}
                </Field>

                <Field
                  label="Phone"
                  hint={editing ? 'Optional - Indian mobile number' : undefined}
                  error={errors.phone?.message}
                >
                  {editing ? (
                    <Controller
                      control={control}
                      name="phone"
                      render={({ field: { value, onChange, onBlur } }) => (
                        <View style={[styles.phoneRow, errors.phone && styles.inputError]}>
                          <View style={styles.prefix}>
                            <IndiaFlag width={22} />
                            <Text style={styles.prefixText}>+91</Text>
                          </View>
                          <TextInput
                            value={value ?? ''}
                            onChangeText={(t) => onChange(sanitizePhone(t))}
                            onBlur={onBlur}
                            placeholder="10 digit number"
                            placeholderTextColor={colors.textDisabled}
                            keyboardType="number-pad"
                            maxLength={10}
                            style={styles.phoneInput}
                            accessibilityLabel="Phone"
                          />
                        </View>
                      )}
                    />
                  ) : (
                    <ReadOnly value={phoneUi(employee.phone)} icon="phone" />
                  )}
                </Field>

                <Field
                  label="Address"
                  counter={editing ? address.length + '/120' : undefined}
                  error={errors.address?.message}
                >
                  {editing ? (
                    <Controller
                      control={control}
                      name="address"
                      render={({ field: { value, onChange, onBlur } }) => (
                        <TextInput
                          value={value ?? ''}
                          onChangeText={onChange}
                          onBlur={onBlur}
                          placeholder="House / area where the Saathi stays"
                          placeholderTextColor={colors.textDisabled}
                          multiline
                          maxLength={120}
                          style={[
                            styles.input,
                            styles.inputMultiline,
                            errors.address && styles.inputError,
                          ]}
                          accessibilityLabel="Address"
                        />
                      )}
                    />
                  ) : (
                    <ReadOnly value={employee.resi_address || '-'} icon="map-marker" tall />
                  )}
                </Field>

                {/* Services & Wages - the v8 replacement for the Wages
                    Type / Wages Amount pair. Read-only it is a list with the
                    total under it; editing it is the same component the New
                    Saathi form uses. */}
                <View style={styles.servicesHead}>
                  <Text style={styles.servicesTitle}>
                    Services &amp; Wages{editing ? <Text style={styles.servicesStar}> *</Text> : null}
                  </Text>
                  <Text style={styles.servicesHint}>
                    {editing
                      ? 'What this Saathi is paid to do. Add one line per job - the wages add up,' +
                        ' and every job is paid for the same days marked.'
                      : 'What this Saathi is paid to do. Every job is paid for the same days marked.'}
                  </Text>
                </View>

                {servicesError ? <FieldError message={servicesError} /> : null}

                {editing ? (
                  <ServicesEditor
                    value={drafts}
                    onChange={(next) => {
                      setDrafts(next);
                      setSaveError(null);
                    }}
                    errors={serviceErrors}
                    disabled={saving}
                  />
                ) : (
                  <ServiceList employee={employee} services={services} />
                )}

                <Field
                  label="Remarks"
                  counter={editing ? remarks.length + '/150' : undefined}
                  error={errors.remarks?.message}
                >
                  {editing ? (
                    <Controller
                      control={control}
                      name="remarks"
                      render={({ field: { value, onChange, onBlur } }) => (
                        <TextInput
                          value={value ?? ''}
                          onChangeText={onChange}
                          onBlur={onBlur}
                          placeholder="Anything to remember - work done, timings, etc."
                          placeholderTextColor={colors.textDisabled}
                          multiline
                          maxLength={150}
                          style={[
                            styles.input,
                            styles.inputMultiline,
                            errors.remarks && styles.inputError,
                          ]}
                          accessibilityLabel="Remarks"
                        />
                      )}
                    />
                  ) : (
                    <ReadOnly value={employee.remarks || '-'} icon="note-text" tall />
                  )}
                </Field>

                {/* Kaam From / Kaam Till are not here any more: since v10 the
                    period belongs to the job, so each service card carries its
                    own pair - and the read-only list above shows them. See
                    src/components/ServicesEditor.tsx. */}

                <Field label="Status" error={errors.status?.message}>
                  {editing ? (
                    <Controller
                      control={control}
                      name="status"
                      render={({ field: { value, onChange } }) => (
                        <Dropdown
                          title="Status"
                          value={value}
                          options={STATUS_OPTIONS}
                          onChange={onChange}
                          invalid={!!errors.status}
                        />
                      )}
                    />
                  ) : (
                    <ReadOnly
                      value={employeeStatusLabel(employee.status)}
                      icon={working ? 'account-check' : 'account-off'}
                    />
                  )}
                </Field>

                {saveError ? <FieldError message={saveError} /> : null}

                {/* Save is the default action: filled, raised and listed first. */}
                <View style={styles.actions}>
                  <Pressable
                    onPress={handleSubmit(onValid, () => setShowSummary(true))}
                    disabled={!editing || saving}
                    style={({ pressed }) => [
                      styles.btn,
                      styles.btnPrimary,
                      pressed && styles.btnPrimaryPressed,
                      (!editing || saving) && styles.btnDisabled,
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel="Save these changes"
                    accessibilityState={{ disabled: !editing || saving }}
                    testID="detail-save"
                  >
                    <MaterialCommunityIcons
                      name="content-save"
                      size={20}
                      color={colors.onColor}
                    />
                    <Text style={styles.btnPrimaryText}>{saving ? 'Saving...' : 'Save'}</Text>
                  </Pressable>

                  <Pressable
                    onPress={onCancel}
                    disabled={!editing || saving}
                    style={({ pressed }) => [
                      styles.btn,
                      styles.btnGhost,
                      pressed && styles.btnGhostPressed,
                      (!editing || saving) && styles.btnDisabled,
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel="Cancel and keep the saved details"
                    accessibilityState={{ disabled: !editing || saving }}
                    testID="detail-cancel"
                  >
                    <Text style={styles.btnGhostText}>Cancel</Text>
                  </Pressable>
                </View>

                {!editing ? (
                  <Text style={styles.modeHint}>
                    These buttons work once you tap the pencil beside the title.
                  </Text>
                ) : null}
              </Card>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

/** One service's Kaam period, in words. */
function servicePeriod(service: EmployeeService): string {
  const from = toUi(service.start_date);
  const till = toUi(service.end_date);
  if (!from && !till) return 'No Kaam dates - counted for every month';
  if (from && !till) return 'From ' + from + ', still going';
  if (!from && till) return 'Until ' + till;
  return from + ' to ' + till;
}

/**
 * The service list, read-only: a row per job with its wage, what that comes to
 * per day, its Kaam period, and the total under it.
 *
 * The per-day rate is spelled out on every row because it is the number the
 * payout is actually worked out from - a 9,000 monthly wage and a 300 Rokadi
 * one are the same money per day, and only this column says so. The total
 * repeats what the All Saathi list shows, so the two screens cannot be read as
 * disagreeing.
 */
function ServiceList({
  employee,
  services,
}: {
  employee: EmployeeWithWage;
  services: EmployeeService[];
}) {
  if (services.length === 0) {
    return (
      <View style={styles.noServices}>
        <MaterialCommunityIcons name="tag-off" size={20} color={colors.warning} />
        <Text style={styles.noServicesText}>
          {employee.name +
            ' has no service with a wage on it, so they cannot be paid. Tap the pencil' +
            ' beside the title to add one.'}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.serviceList}>
      {services.map((service) => (
        <View
          key={service.id}
          style={styles.serviceRow}
          accessibilityLabel={
            service.service_name + ': ' + inr(service.wage_amt) + ' ' + service.wage_type
          }
        >
          <MaterialCommunityIcons
            name={service.wage_type === 'Rokadi' ? 'cash-clock' : 'calendar-month'}
            size={20}
            color={colors.primary}
          />
          <View style={styles.serviceText}>
            <Text style={styles.serviceName}>{service.service_name}</Text>
            <Text style={styles.serviceHint}>
              {service.wage_type +
                '  •  ' +
                inrPrecise(serviceRatePerDay(service.wage_type, service.wage_amt)) +
                ' / day'}
            </Text>
            {/* The Kaam period of this job (v10). Spelled out rather than left
                blank when it is open-ended, because "no dates" and "still
                going" are different facts and a household cannot tell two
                empty boxes apart. */}
            <Text style={styles.serviceHint}>{servicePeriod(service)}</Text>
          </View>
          <Text style={styles.serviceAmt}>{inr(service.wage_amt)}</Text>
        </View>
      ))}

      <View style={[styles.serviceRow, styles.serviceTotalRow]}>
        <MaterialCommunityIcons name="sigma" size={20} color={colors.primary} />
        <View style={styles.serviceText}>
          <Text style={styles.serviceName}>Total</Text>
          <Text style={styles.serviceHint}>
            {wageTotalLabel(employee.wage_total, employee.wage_types, employee.service_count)}
          </Text>
        </View>
        <Text style={styles.serviceTotalAmt}>{inr(employee.wage_total)}</Text>
      </View>
    </View>
  );
}

/** A field that looks like an input but cannot be typed in. */
function ReadOnly({ value, icon, tall }: { value: string; icon: string; tall?: boolean }) {
  return (
    <View style={[styles.readOnly, tall && styles.readOnlyTall]}>
      <MaterialCommunityIcons name={icon as never} size={22} color={colors.primary} />
      <Text style={styles.readOnlyText}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  flex: { flex: 1 },

  servicesHead: { marginTop: spacing.xl },
  servicesTitle: { ...typography.captionStrong, fontSize: 14 },
  servicesStar: { color: colors.error, fontWeight: '700' },
  servicesHint: { ...typography.caption, fontSize: 12, marginTop: 2, lineHeight: 18 },

  serviceList: {
    marginTop: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
  },
  serviceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  serviceText: { flex: 1 },
  serviceName: { ...typography.bodyStrong, fontSize: 15 },
  serviceHint: { ...typography.caption, fontSize: 12, marginTop: 2 },
  serviceAmt: { ...typography.bodyStrong, fontSize: 15 },
  serviceTotalRow: { backgroundColor: colors.primaryTint, borderBottomWidth: 0 },
  serviceTotalAmt: { ...typography.bodyStrong, fontSize: 17, color: colors.primaryDark },

  noServices: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'center',
    backgroundColor: tints.warning,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  noServicesText: { ...typography.caption, fontSize: 13, flex: 1, lineHeight: 19 },

  body: { padding: spacing.lg, paddingBottom: spacing.huge, gap: spacing.lg },

  errorBanner: {
    backgroundColor: tints.error,
    borderRadius: radius.md,
    padding: spacing.md,
    gap: spacing.xxs,
  },
  errorBannerHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  errorBannerTitle: { ...typography.bodyStrong, color: colors.error, fontSize: 15, flex: 1 },
  errorBannerLine: { ...typography.caption, color: colors.error, marginLeft: spacing.xl },

  identity: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  avatar: {
    width: 58,
    height: 58,
    borderRadius: radius.pill,
    backgroundColor: colors.primaryTint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { ...typography.h2, color: colors.primary },
  identityText: { flex: 1, gap: spacing.xs },
  name: typography.h2,
  chip: {
    alignSelf: 'flex-start',
    paddingHorizontal: spacing.md,
    paddingVertical: 3,
    borderRadius: radius.pill,
  },
  chipWorking: { backgroundColor: tints.success },
  chipNot: { backgroundColor: tints.neutral },
  chipText: { fontSize: 12, fontWeight: '700' },

  readOnly: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: MIN_TOUCH,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.background,
  },
  readOnlyTall: { minHeight: 76, alignItems: 'flex-start', paddingVertical: spacing.md },
  readOnlyText: { ...typography.body, flex: 1 },

  input: {
    minHeight: MIN_TOUCH,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    fontSize: 16,
    color: colors.textPrimary,
    backgroundColor: colors.surface,
  },
  inputMultiline: { minHeight: 76, textAlignVertical: 'top' },
  inputError: { borderColor: colors.error },

  phoneRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: MIN_TOUCH,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: colors.surface,
  },
  prefix: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    height: '100%',
    backgroundColor: colors.primaryTint,
    borderRightWidth: 1,
    borderRightColor: colors.border,
  },
  prefixText: { ...typography.bodyStrong, color: colors.primaryDark },
  phoneInput: {
    flex: 1,
    height: '100%',
    paddingHorizontal: spacing.md,
    fontSize: 16,
    letterSpacing: 1,
    color: colors.textPrimary,
  },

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
    ...typography.h3,
    paddingHorizontal: spacing.md,
    height: '100%',
    lineHeight: MIN_TOUCH,
    color: colors.primaryDark,
    backgroundColor: colors.primaryTint,
  },
  amountInput: {
    flex: 1,
    height: '100%',
    paddingHorizontal: spacing.md,
    fontSize: 18,
    fontWeight: '700',
    color: colors.textPrimary,
  },

  dateRow: { flexDirection: 'row', gap: spacing.md },
  dateCol: { flex: 1 },

  actions: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.xl },
  btn: {
    flex: 1,
    height: 54,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1.5,
  },
  btnPrimary: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
    shadowColor: colors.primaryDark,
    shadowOpacity: 0.3,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 3,
  },
  btnPrimaryPressed: { backgroundColor: colors.primaryDark },
  btnPrimaryText: { ...typography.button, color: colors.onColor },
  btnGhost: { backgroundColor: colors.surface, borderColor: colors.border },
  btnGhostPressed: { backgroundColor: colors.background },
  btnGhostText: { ...typography.button, color: colors.textSecondary },
  btnDisabled: { opacity: 0.45 },

  modeHint: { ...typography.caption, fontSize: 12, textAlign: 'center', marginTop: spacing.sm },

  link: { marginTop: spacing.lg, alignSelf: 'flex-start' },
  linkPressed: { opacity: 0.6 },
  linkText: {
    ...typography.captionStrong,
    fontSize: 14,
    color: colors.primary,
    textDecorationLine: 'underline',
  },
});
