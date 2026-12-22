import { z } from 'zod';
import { ATTENDANCE_STATUSES, WAGE_TYPES } from '../types/attendance';
import { fromUi, isFuture, UI_DATE } from './date';

/** Name: letters, spaces and dots only (spec: no other special characters). */
export const NAME_RE = /^[A-Za-z][A-Za-z .]*$/;
/** Indian mobile: exactly 10 digits, first digit 6-9. */
export const PHONE_RE = /^[6-9]\d{9}$/;

export const nameField = (max: number, label = 'Name') =>
  z
    .string()
    .trim()
    .min(2, `${label} must be at least 2 letters`)
    .max(max, `${label} can be at most ${max} characters`)
    .regex(NAME_RE, `${label} can only contain letters, spaces and a dot (.)`);

export const phoneRequired = z
  .string()
  .trim()
  .regex(PHONE_RE, 'Enter a valid 10-digit mobile number');

export const phoneOptional = z
  .string()
  .trim()
  .optional()
  .or(z.literal(''))
  .refine((v) => !v || PHONE_RE.test(v), 'Enter a valid 10-digit mobile number');

/**
 * Email is the sign-in credential from Phase 7 on (version_nov26.md), so on
 * the login and signup forms it is required rather than optional. Shape only -
 * Supabase proves the address exists by mailing a code to it, which is the
 * whole point of the change.
 */
export const emailRequired = z
  .string()
  .trim()
  .min(1, 'Email address is required')
  .max(120, 'Email can be at most 120 characters')
  .refine((v) => z.string().email().safeParse(v).success, 'Enter a valid email address');

/** Does this read as a dd/mm/yyyy date? `fromUi` is the single parser. */
const uiDateOk = (v: string): boolean => fromUi(v) !== null;
/** The one wording for a date that could not be read, shared by both checkers. */
const UI_DATE_HELP = `Use the ${UI_DATE.toLowerCase()} format`;

/** Required dd/mm/yyyy date that cannot be in the future - the Hajari date. */
const uiDateRequired = z
  .string()
  .trim()
  .min(1, 'Choose a date')
  .refine((v) => fromUi(v) !== null, `Use the ${UI_DATE.toLowerCase()} format`)
  .refine((v) => {
    const db = fromUi(v);
    return !db || !isFuture(db);
  }, 'You cannot mark attendance for a future date');

/** Account PIN: exactly 6 digits - it is the Supabase account password. */
export const PIN_RE = /^\d{6}$/;
const pinField = z.string().trim().regex(PIN_RE, 'PIN must be 6 digits');

/** Login popup: email + 6-digit PIN. The name comes from the profile. */
export const loginSchema = z.object({
  email: emailRequired,
  pin: pinField,
});
export type LoginForm = z.infer<typeof loginSchema>;

// ---- PHONE-VERIFY (kept for future) ----------------------------------------
// Sign-in by mobile number. Re-enable when TRAI/DLT registration completes and
// Twilio actually delivers to +91. See version_nov26.md Part A6.
//
// export const loginSchema = z.object({
//   phone: phoneRequired,
//   pin: pinField,
// });
// ----------------------------------------------------------------------------

/** Signup popup: the PIN is typed twice, since a wrong one locks the register. */
export const signupSchema = z
  .object({
    name: nameField(50),
    email: emailRequired,
    // Information only now - collected and stored, never verified, and not
    // required. phoneOptional rather than phoneRequired is the whole change.
    phone: phoneOptional,
    pin: pinField,
    confirmPin: pinField,
  })
  .refine((v) => v.pin === v.confirmPin, {
    message: 'Both PINs must match',
    path: ['confirmPin'],
  });
export type SignupForm = z.infer<typeof signupSchema>;

/**
 * Email: optional everywhere it appears. Checked for shape only - the spec
 * asks for basic validation, not a verification mail, so a well-formed address
 * is accepted without proving it exists.
 */
export const emailOptional = z
  .string()
  .trim()
  .optional()
  .or(z.literal(''))
  .refine((v) => !v || z.string().email().safeParse(v).success, 'Enter a valid email address')
  .refine((v) => !v || v.length <= 120, 'Email can be at most 120 characters');

/**
 * The Profile screen.
 *
 * The two roles swapped in Phase 7 (version_nov26.md):
 *
 * `phone` is now editable. It used to be read-only precisely because it was
 * the sign-in credential - changing it locally would have left the user
 * signing in with a number their profile no longer showed. It is ordinary
 * information now, so that reason is gone, and it is optional because an
 * email-only account may never have supplied one.
 *
 * `email` took its place and is therefore NOT editable here. Moving an account
 * to a new address needs a confirmation mail to the new one, which is a flow
 * of its own; it stays in the schema so a malformed stored value surfaces
 * rather than being saved on untouched.
 */
export const profileSchema = z.object({
  name: nameField(50),
  phone: phoneOptional,
  email: emailRequired,
  address: z
    .string()
    .trim()
    .max(120, 'Address can be at most 120 characters')
    .optional()
    .or(z.literal('')),
});
export type ProfileForm = z.infer<typeof profileSchema>;

/** Forgot-PIN step one: just the address the code is sent to. */
export const emailOnlySchema = z.object({ email: emailRequired });
export type EmailOnlyForm = z.infer<typeof emailOnlySchema>;

// ---- PHONE-VERIFY (kept for future) ----------------------------------------
// export const phoneOnlySchema = z.object({ phone: phoneRequired });
// export type PhoneOnlyForm = z.infer<typeof phoneOnlySchema>;
// ----------------------------------------------------------------------------

/** Forgot-PIN step three: the new PIN, typed twice like at signup. */
export const pinResetSchema = z
  .object({ pin: pinField, confirmPin: pinField })
  .refine((v) => v.pin === v.confirmPin, {
    message: 'Both PINs must match',
    path: ['confirmPin'],
  });
export type PinResetForm = z.infer<typeof pinResetSchema>;

/** The confirmation code Supabase emails at signup. */
export const otpSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from the email'),
});
export type OtpForm = z.infer<typeof otpSchema>;

/** New Saathi / Employee entry form. */
export const employeeSchema = z
  .object({
    name: nameField(50),
    phone: phoneOptional,
    address: z
      .string()
      .trim()
      .max(120, 'Address can be at most 120 characters')
      .optional()
      .or(z.literal('')),
    // wage_type and wage_amt left the Saathi form in v8, and Kaam From /
    // Kaam Till followed them in v10: all four now live on
    // `employee_services`, one row per thing the Saathi is paid to do, because
    // someone can start the cooking in January and take on the laundry in
    // June. A list of those cannot be a set of scalar fields, so it is held
    // beside this form as its own state and checked by `validateServiceDrafts`
    // below - react-hook-form field arrays would work too, but the list has
    // its own component, its own per-row errors and its own running total, so
    // it is clearer owning its own state than threaded through a resolver.
    remarks: z
      .string()
      .trim()
      .max(150, 'Remarks can be at most 150 characters')
      .optional()
      .or(z.literal('')),
    status: z.enum(['active', 'inactive']),
  });
export type EmployeeForm = z.infer<typeof employeeSchema>;

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const timeOptional = z
  .string()
  .trim()
  .optional()
  .or(z.literal(''))
  .refine((v) => !v || HHMM_RE.test(v), 'Use 24-hour time, e.g. 09:30');

/** Manual attendance entry form. */
export const attendanceSchema = z
  .object({
    emp_id: z.string().uuid('Choose a Saathi'),
    date: z
      .string()
      .min(1, 'Choose a date')
      .refine((v) => !isFuture(v), 'You cannot mark attendance for a future date'),
    status: z.enum(ATTENDANCE_STATUSES, { errorMap: () => ({ message: 'Choose a status' }) }),
    time_in: timeOptional,
    time_out: timeOptional,
    remarks: z
      .string()
      .trim()
      .max(200, 'Remarks can be at most 200 characters')
      .optional()
      .or(z.literal('')),
  })
  .refine((v) => !v.time_in || !v.time_out || v.time_out > v.time_in, {
    message: 'Out time must be after In time',
    path: ['time_out'],
  })
  .refine((v) => !(v.status === 'Absent' && (v.time_in || v.time_out)), {
    message: 'An absent day cannot have In/Out times',
    path: ['time_in'],
  });
export type AttendanceForm = z.infer<typeof attendanceSchema>;

/**
 * Hajari (Attendance) screen: the everyday form. Deliberately narrower than
 * attendanceSchema above - Present/Absent only, no in/out times - because that
 * is all the spec asks the user for.
 *
 * emp_id is carried as text (like wage_amt on the Saathi form) so the picker can
 * start out empty; it is filled only by choosing a name from the suggestions,
 * which is what makes the id trustworthy.
 */
export const HAJARI_STATUSES = ['Present', 'Absent'] as const;
export type HajariStatus = (typeof HAJARI_STATUSES)[number];

export const hajariSchema = z.object({
  date: uiDateRequired,
  name: z
    .string()
    .trim()
    .min(1, 'Enter the Saathi name')
    .max(50, 'Name can be at most 50 characters'),
  emp_id: z.string().trim().uuid('Pick the Saathi from the suggestion list'),
  status: z.enum(HAJARI_STATUSES, { errorMap: () => ({ message: 'Choose Present or Absent' }) }),
  remarks: z
    .string()
    .trim()
    .max(200, 'Remarks can be at most 200 characters')
    .optional()
    .or(z.literal('')),
});
export type HajariForm = z.infer<typeof hajariSchema>;

/**
 * Auto Hajari (Attendance) carries no schema of its own.
 *
 * Its three inputs - the Saathi, the month and the year - all come from
 * dropdowns over lists the screen itself built, so there is no free text to
 * validate and nothing a user could type that the pickers do not already
 * allow. The one rule that does need stating - Monthly wage only - is a
 * property of the Saathi rather than of the form, so it is enforced in
 * `autoMarkMonthPresent` where no caller can route around it.
 */

/** The fields of one service row that `validateServiceDrafts` looks at. */
export interface ServiceDraftFields {
  key: string;
  service_name: string;
  wage_amt: string;
  /** dd/mm/yyyy as typed, or '' - the Kaam period moved here in v10. */
  start_date?: string;
  end_date?: string;
}

/** Per-row messages, keyed the same way the resolver keys the rest of the form. */
export interface ServiceDraftErrors {
  service_name?: string;
  wage_amt?: string;
  start_date?: string;
  end_date?: string;
}

/**
 * The rules the service list must satisfy before a Saathi can be saved.
 *
 * Deliberately the same shape of answer as the zod resolver gives the rest of
 * the form - a per-row map of messages - so the Saathi screens can render both
 * the same way. The checks are duplicated in `replaceServices`, which is the
 * one that matters: the form can be bypassed, the query cannot.
 *
 * Returns `null` when the list is good, so a caller can treat it as a guard.
 */
export function validateServiceDrafts(
  rows: ServiceDraftFields[],
): { errors: Record<string, ServiceDraftErrors>; message: string } | null {
  const errors: Record<string, ServiceDraftErrors> = {};

  if (rows.length === 0) {
    return {
      errors,
      message: 'A Saathi needs at least one service, with the wage for it.',
    };
  }

  const seen = new Map<string, number>();
  for (const row of rows) {
    const name = row.service_name.trim();
    if (!name) seen.set('', (seen.get('') ?? 0) + 1);
    else seen.set(name.toLowerCase(), (seen.get(name.toLowerCase()) ?? 0) + 1);
  }

  for (const row of rows) {
    const name = row.service_name.trim();
    const rowErrors: ServiceDraftErrors = {};

    if (!name) rowErrors.service_name = 'Service name is required';
    else if (name.length > 40) rowErrors.service_name = 'Name can be at most 40 characters';
    else if ((seen.get(name.toLowerCase()) ?? 0) > 1) {
      // Worth its own message rather than a generic one: entering a service
      // twice is the mistake that silently doubles somebody's wage.
      rowErrors.service_name = 'This service is listed twice';
    }

    const amt = row.wage_amt.trim();
    if (!amt) rowErrors.wage_amt = 'Wage amount is required';
    else if (!/^\d+$/.test(amt)) {
      rowErrors.wage_amt = 'Amount must be a whole number in INR (no decimals)';
    } else if (Number(amt) <= 0) rowErrors.wage_amt = 'Amount must be more than 0';
    else if (Number(amt) > 1000000) rowErrors.wage_amt = 'Amount looks too large';

    // Kaam From / Kaam Till, per service since v10. Both are optional - open
    // at either end is a real answer - but a Till before its From is a window
    // no day can fall inside, so the service would quietly stop being markable
    // with nothing on screen to say why.
    const from = (row.start_date ?? '').trim();
    const till = (row.end_date ?? '').trim();
    if (from && !uiDateOk(from)) rowErrors.start_date = UI_DATE_HELP;
    if (till && !uiDateOk(till)) rowErrors.end_date = UI_DATE_HELP;
    if (!rowErrors.start_date && !rowErrors.end_date && from && till) {
      const a = fromUi(from);
      const b = fromUi(till);
      if (a && b && b < a) rowErrors.end_date = 'Kaam Till cannot be before Kaam From';
    }

    if (
      rowErrors.service_name ||
      rowErrors.wage_amt ||
      rowErrors.start_date ||
      rowErrors.end_date
    ) {
      errors[row.key] = rowErrors;
    }
  }

  if (Object.keys(errors).length === 0) return null;
  return {
    errors,
    message:
      Object.keys(errors).length === 1
        ? 'One service still needs fixing.'
        : Object.keys(errors).length + ' services still need fixing.',
  };
}

/** Strips everything but digits and clamps to 10 - used by the phone inputs. */
export const sanitizePhone = (raw: string): string => raw.replace(/\D/g, '').slice(0, 10);
/** Blocks disallowed characters while typing a name. */
export const sanitizeName = (raw: string): string => raw.replace(/[^A-Za-z .]/g, '').slice(0, 50);
/** PIN and OTP inputs: digits only, 6 at most. */
export const sanitizePin = (raw: string): string => raw.replace(/\D/g, '').slice(0, 6);
/** Trims stray spaces while typing an email; case is left to the user. */
export const sanitizeEmail = (raw: string): string => raw.replace(/\s/g, '').slice(0, 120);
export const sanitizeAmount = (raw: string): string => raw.replace(/\D/g, '').slice(0, 7);
