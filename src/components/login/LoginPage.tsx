import { FormEvent, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LogIn, UserPlus, AlertTriangle, ShieldCheck } from 'lucide-react';
import { useAuthStore } from '../../store/authStore';
import { focusOnMount } from '../../lib/focus';

/** Browser autofill hint: suggest a new password when creating the first
 *  account, the saved one when logging in. */
const PASSWORD_AUTOCOMPLETE = { register: 'new-password', login: 'current-password' } as const;

export default function LoginPage() {
  const { t } = useTranslation();
  const { login, register, hasUsers, challenge, error, loading } = useAuthStore();

  const isRegister = !hasUsers;
  let submitLabel = t(isRegister ? 'auth.submit_register' : 'auth.submit_login');
  if (loading) submitLabel = t('common.loading');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // ?expired=1 lands here when api.ts auto-logs-out on a 401 (stale
  // session after a hub reset, a sign-out elsewhere...). Show a banner so
  // the user doesn't think it's a random bug.
  const [sessionExpired, setSessionExpired] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(globalThis.location.search);
    if (params.get('expired') === '1') {
      setSessionExpired(true);
      // Clean the query string from the URL bar — pure cosmetic, so
      // a future reload of /login doesn't keep the banner.
      const url = new URL(globalThis.location.href);
      url.searchParams.delete('expired');
      globalThis.history.replaceState({}, '', url.toString());
    }
  }, []);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    // Errors land in the store.
    await (isRegister ? register : login)(username, password);
  };

  return (
    <div className="min-h-screen w-full grid place-items-center bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 px-4">
      <div className="w-full max-w-md">
        <div className="flex flex-col items-center gap-3 mb-8">
          <img
            src={`${import.meta.env.BASE_URL}GPUViewR.png`}
            alt="GpuViewR"
            width={72}
            height={72}
            className="w-18 h-18 rounded-2xl object-contain"
            style={{
              width: 72,
              height: 72,
              background: 'color-mix(in srgb, var(--gv-accent) 18%, transparent)',
              border: '1px solid color-mix(in srgb, var(--gv-accent) 35%, transparent)',
              padding: 6,
            }}
          />
          <h1 className="text-3xl font-bold tracking-tight">{t('app.title')}</h1>
          <p className="text-sm text-slate-400">{t('app.subtitle')}</p>
        </div>

        {challenge ? <CodeForm /> : (
          <form onSubmit={onSubmit} className="card p-6 space-y-4">
            <h2 className="text-lg font-semibold flex items-center gap-2">
              {isRegister ? <UserPlus className="w-5 h-5" /> : <LogIn className="w-5 h-5" />}
              {isRegister ? t('auth.register') : t('auth.login')}
            </h2>

            <div>
              <label className="label">{t('auth.username')}</label>
              <input
                ref={focusOnMount}
                autoComplete="username"
                className="input"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
              />
            </div>

            <div>
              <label className="label">{t('auth.password')}</label>
              <input
                type="password"
                autoComplete={PASSWORD_AUTOCOMPLETE[isRegister ? 'register' : 'login']}
                className="input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={isRegister ? 8 : undefined}
              />
            </div>

            {sessionExpired && !error && (
              <div
                className="text-sm flex items-start gap-2 rounded-lg px-3 py-2"
                style={{
                  color: 'var(--gv-warn)',
                  background: 'color-mix(in srgb, var(--gv-warn) 12%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--gv-warn) 30%, transparent)',
                }}
              >
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{t('auth.session_expired')}</span>
              </div>
            )}

            <FormError error={error} />

            {isRegister && (
              <p className="text-xs text-slate-400">{t('auth.first_user_hint')}</p>
            )}

            <button type="submit" className="btn-primary w-full" disabled={loading}>
              {submitLabel}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

function FormError({ error }: Readonly<{ error: string | null }>) {
  if (!error) return null;
  return (
    <div className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
      {error}
    </div>
  );
}

/** Second step, for an account with two-factor sign-in. */
function CodeForm() {
  const { t } = useTranslation();
  const { submitCode, cancelCode, error, loading } = useAuthStore();
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  // On arrival, and after a refusal: the clicked button was disabled meanwhile,
  // which takes the cursor out of the page.
  useEffect(() => {
    if (!loading) input.current?.focus();
  }, [loading]);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await submitCode(code);
    setCode('');
  };
  return (
    <form onSubmit={onSubmit} className="card p-6 space-y-4">
      <h2 className="text-lg font-semibold flex items-center gap-2">
        <ShieldCheck className="w-5 h-5" /> {t('auth.code_title')}
      </h2>
      <div>
        <label className="label" htmlFor="login-code">{t('auth.code_label')}</label>
        <input
          id="login-code"
          ref={input}
          autoComplete="one-time-code"
          spellCheck={false}
          maxLength={32}
          className="input font-mono"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          required
        />
        <p className="text-xs text-slate-400 mt-1">{t('auth.code_help')}</p>
      </div>
      <FormError error={error} />
      <button type="submit" className="btn-primary w-full" disabled={loading || code.trim() === ''}>
        {loading ? t('common.loading') : t('auth.submit_login')}
      </button>
      <button type="button" className="btn-ghost w-full" onClick={cancelCode}>{t('auth.code_back')}</button>
    </form>
  );
}
