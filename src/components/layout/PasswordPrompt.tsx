import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { usePasswordPromptStore } from '../../store/passwordPromptStore';
import { ModalShell } from '../settings/_modalParts';
import { Field, Footer, SecretInput, useAccountSubmit } from '../settings/_accountParts';

/** Opened by api() when the hub wants the password typed again. */
export default function PasswordPrompt() {
  const answer = usePasswordPromptStore((s) => s.answer);
  // settings-area: same filled buttons as the settings dialogs it opens over.
  return answer && <div className="settings-area"><Dialog answer={answer} /></div>;
}

function Dialog({ answer }: Readonly<{ answer: (confirmed: boolean) => void }>) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const { busy, error, submit } = useAccountSubmit(password !== '', async () => {
    await api('/auth/confirm', { method: 'POST', body: JSON.stringify({ password }) });
    answer(true);
  });
  return (
    <ModalShell title={t('auth.confirm_title')} hint={t('auth.confirm_hint')} onClose={() => answer(false)} maxWidth="max-w-md">
      <form onSubmit={submit} className="flex flex-col gap-3">
        <Field id="confirm-password" label={t('settings.password_current')}>
          <SecretInput id="confirm-password" value={password} onChange={setPassword} autoComplete="current-password" focus />
        </Field>
        <Footer busy={busy} canSubmit={password !== '' && !busy} error={error} label={t('auth.confirm_submit')} />
      </form>
    </ModalShell>
  );
}
