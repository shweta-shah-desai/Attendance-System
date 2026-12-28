import React, { useState } from 'react';
import { Text, TextInput } from 'react-native';
import { router } from 'expo-router';
import { goBack } from '../../src/utils/navigation';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  AuthButton,
  AuthLink,
  AuthPopup,
  CodeField,
  EmailField,
  FieldError,
  PhoneField,
  authStyles,
} from '../../src/components';
import { colors } from '../../src/constants/colors';
import { useAuth } from '../../src/hooks/useAuth';
import { sanitizeName, signupSchema, type SignupForm } from '../../src/utils/validators';

const EMPTY: SignupForm = { name: '', email: '', phone: '', pin: '', confirmPin: '' };

/**
 * Creating a register: name, email, an optional mobile, and a 6-digit PIN
 * typed twice.
 *
 * The email is the credential and is confirmed by a 6-digit code Supabase
 * mails out. The mobile number is kept on the form but is now information
 * only - it is stored and synced, never verified, and may be left blank.
 * See version_nov26.md for why it stopped being the credential.
 *
 * The PIN is confirmed because it is the only secret - a mistyped one locks
 * the register until an email reset, so catching it here is cheaper than
 * catching it later. The name and the number both go into the signup
 * metadata, where the server-side handle_new_user trigger reads them to build
 * the profile row.
 */
export default function SignupScreen() {
  const { signUp } = useAuth();
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const {
    control,
    handleSubmit,
    formState: { errors },
  } = useForm<SignupForm>({
    resolver: zodResolver(signupSchema),
    defaultValues: EMPTY,
    mode: 'onTouched',
  });

  const onSubmit = async (values: SignupForm) => {
    setSubmitting(true);
    setFormError(null);
    try {
      const { needsOtp } = await signUp(values.name, values.email, values.phone ?? '', values.pin);
      if (needsOtp) {
        // The Supabase project confirms email addresses, so the account
        // exists but has no session yet - the code screen finishes the job.
        router.replace({
          pathname: '/(auth)/verify',
          params: { email: values.email, purpose: 'signup' },
        });
        return;
      }
      router.replace('/(tabs)/home');
    } catch (e) {
      setFormError(
        e instanceof Error ? e.message : 'Could not create your register. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthPopup
      open
      onCancel={() => goBack('/(auth)/login')}
      cancelLabel="Cancel signup"
      title="Sign Up"
      subtitle="Your Hajari is saved to the cloud, so it survives a lost phone."
    >
      <Text style={authStyles.label}>Your name</Text>
      <Controller
        control={control}
        name="name"
        render={({ field: { value, onChange, onBlur } }) => (
          <TextInput
            value={value}
            onChangeText={(t) => onChange(sanitizeName(t))}
            onBlur={onBlur}
            placeholder="e.g. Shweta S."
            placeholderTextColor={colors.textDisabled}
            autoCapitalize="words"
            maxLength={50}
            returnKeyType="next"
            style={[authStyles.input, !!errors.name && authStyles.inputError]}
            accessibilityLabel="Your name"
          />
        )}
      />
      <FieldError message={errors.name?.message} />

      <Controller
        control={control}
        name="email"
        render={({ field: { value, onChange, onBlur } }) => (
          <EmailField
            label="Email address"
            value={value}
            onChangeText={onChange}
            onBlur={onBlur}
            error={errors.email?.message}
            returnKeyType="next"
          />
        )}
      />

      <Controller
        control={control}
        name="phone"
        render={({ field: { value, onChange, onBlur } }) => (
          <PhoneField
            label="Mobile number (optional)"
            value={value ?? ''}
            onChangeText={onChange}
            onBlur={onBlur}
            error={errors.phone?.message}
            returnKeyType="next"
          />
        )}
      />

      <Controller
        control={control}
        name="pin"
        render={({ field: { value, onChange, onBlur } }) => (
          <CodeField
            label="Choose a 6 digit PIN"
            placeholder="6 digit PIN"
            value={value}
            onChangeText={onChange}
            onBlur={onBlur}
            error={errors.pin?.message}
            returnKeyType="next"
          />
        )}
      />

      <Controller
        control={control}
        name="confirmPin"
        render={({ field: { value, onChange, onBlur } }) => (
          <CodeField
            label="Confirm PIN"
            placeholder="Type it again"
            value={value}
            onChangeText={onChange}
            onBlur={onBlur}
            error={errors.confirmPin?.message}
            returnKeyType="done"
            onSubmitEditing={handleSubmit(onSubmit)}
          />
        )}
      />

      <FieldError message={formError ?? undefined} />

      <Text style={authStyles.note}>
        We will email a 6-digit code to confirm your address. Your mobile number
        is saved for your records only - we will not text it.
      </Text>

      <AuthButton label="Sign Up" busy={submitting} onPress={handleSubmit(onSubmit)} />

      <AuthLink
        lead="Already have a register?"
        action="Log In"
        onPress={() => goBack('/(auth)/login')}
        disabled={submitting}
      />
    </AuthPopup>
  );
}
