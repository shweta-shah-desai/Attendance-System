import React, { useState } from 'react';
import { Text } from 'react-native';
import { router } from 'expo-router';
import { goBack } from '../../src/utils/navigation';
import { useForm, Controller } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  AuthButton,
  AuthLink,
  AuthPopup,
  EmailField,
  FieldError,
  authStyles,
} from '../../src/components';
import { useAuth } from '../../src/hooks/useAuth';
import { emailOnlySchema, type EmailOnlyForm } from '../../src/utils/validators';

/**
 * Forgotten PIN, step one: confirm which address to mail.
 *
 * The PIN is genuinely recoverable: an emailed code proves the address is
 * yours, and the next two screens take a new PIN. `shouldCreateUser` is off in
 * the store, so an unknown address is reported as such instead of quietly
 * creating a register.
 *
 * This used to text the code. Phase 7 moved it to email along with the rest of
 * auth - see version_nov26.md - which also makes it the one flow that was
 * completely unusable before, since no SMS was ever delivered.
 */
export default function ForgotPinScreen() {
  const { requestOtp } = useAuth();
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const {
    control,
    handleSubmit,
    formState: { errors },
  } = useForm<EmailOnlyForm>({
    resolver: zodResolver(emailOnlySchema),
    defaultValues: { email: '' },
    mode: 'onTouched',
  });

  const onSubmit = async (values: EmailOnlyForm) => {
    setSubmitting(true);
    setFormError(null);
    try {
      await requestOtp(values.email, 'reset');
      router.replace({
        pathname: '/(auth)/verify',
        params: { email: values.email, purpose: 'reset' },
      });
    } catch (e) {
      setFormError(e instanceof Error ? e.message : 'Could not send the code.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthPopup
      open
      onCancel={() => goBack('/(auth)/login')}
      cancelLabel="Cancel PIN reset"
      title="Forgot your PIN?"
      subtitle="We will email a code to your registered address so you can set a new PIN."
    >
      <Controller
        control={control}
        name="email"
        render={({ field: { value, onChange, onBlur } }) => (
          <EmailField
            label="Registered email address"
            value={value}
            onChangeText={onChange}
            onBlur={onBlur}
            error={errors.email?.message}
            returnKeyType="done"
            onSubmitEditing={handleSubmit(onSubmit)}
          />
        )}
      />

      <FieldError message={formError ?? undefined} />

      <Text style={authStyles.note}>
        Your Hajari records are not touched by a PIN reset - only the PIN changes.
      </Text>

      <AuthButton label="Send code" busy={submitting} onPress={handleSubmit(onSubmit)} />

      <AuthLink action="Back to Log In" onPress={() => goBack('/(auth)/login')} disabled={submitting} />
    </AuthPopup>
  );
}
