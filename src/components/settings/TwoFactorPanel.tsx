import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api';
import { copyText } from '../../lib/clipboard';
import { notify } from '../../store/toastStore';
import { Field, Footer, Panel, useAccountSubmit } from './_accountParts';

interface Status { enabled: boolean; recovery_codes_left: number }
interface Setup { secret: string; qr_svg: string }
interface Codes { recovery_codes: string[] }

const post = <T,>(step: string, body: unknown = {}) =>
  api<T>(`/auth/totp/${step}`, { method: 'POST', body: JSON.stringify(body) });

/** Two-factor sign-in of the signed-in user. The hub asks for the password
 *  again when it was typed more than 10 minutes ago (handled by api()). */
export default function TwoFactorPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);

  const refresh = useCallback(() => {
    api<Status>('/auth/totp').then(setStatus).catch(() => setStatus(null));
  }, []);
  useEffect(refresh, [refresh]);

  const showCodes = (r: Codes) => {
    setSetup(null);
    setCodes(r.recovery_codes);
    refresh();
  };

  if (codes) return <RecoveryCodes codes={codes} onDone={() => setCodes(null)} />;
  if (setup) return <SetupForm setup={setup} onDone={showCodes} onCancel={() => setSetup(null)} />;
  if (!status) return null;
  if (status.enabled) return <ChangeForm left={status.recovery_codes_left} onCodes={showCodes} onOff={refresh} />;
  return <StartForm onSetup={setSetup} />;
}

const ICON = <ShieldCheck className="w-4 h-4" />;

function useTitle(on: boolean): string {
  const { t } = useTranslation();
  return `${t('settings.totp_title')} (${t(on ? 'settings.totp_on' : 'settings.totp_off').toLowerCase()})`;
}

function Help({ children }: Readonly<{ children: string }>) {
  return <p className="text-xs" style={{ color: 'var(--gv-text-muted)' }}>{children}</p>;
}

function CodeInput({ id, label, value, onChange }: Readonly<{
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
}>) {
  return (
    <Field id={id} label={label}>
      <input
        id={id}
        className="input font-mono max-w-xs"
        value={value}
        autoComplete="one-time-code"
        spellCheck={false}
        maxLength={32}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function StartForm({ onSetup }: Readonly<{ onSetup: (s: Setup) => void }>) {
  const { t } = useTranslation();
  const { busy, error, submit } = useAccountSubmit(true, async () => onSetup(await post<Setup>('setup')));
  return (
    <Panel icon={ICON} title={useTitle(false)} onSubmit={submit}>
      <Help>{t('settings.totp_off_help')}</Help>
      <Footer busy={busy} canSubmit={!busy} error={error} label={t('settings.totp_start')} />
    </Panel>
  );
}

function SetupForm({ setup, onDone, onCancel }: Readonly<{
  setup: Setup;
  onDone: (codes: Codes) => void;
  onCancel: () => void;
}>) {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const valid = code.trim() !== '';
  const { busy, error, submit } = useAccountSubmit(valid, async () => {
    onDone(await post<Codes>('enable', { code }));
    notify('success', t('settings.totp_title'), t('settings.totp_enabled'));
  });
  return (
    <Panel icon={ICON} title={useTitle(false)} onSubmit={submit}>
      <Help>{t('settings.totp_scan')}</Help>
      <div className="flex flex-wrap items-center gap-4">
        {/* White in every theme: phones read dark on light. */}
        <img
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(setup.qr_svg)}`}
          alt={t('settings.totp_qr_alt')}
          className="w-44 h-44 rounded-lg bg-white"
        />
        <div className="space-y-1 min-w-0">
          <Help>{t('settings.totp_manual')}</Help>
          <code className="block text-sm font-mono break-all">{setup.secret.match(/.{1,4}/g)?.join(' ')}</code>
        </div>
      </div>
      <CodeInput id="totp-first" label={t('settings.totp_code')} value={code} onChange={setCode} />
      <Footer busy={busy} canSubmit={valid && !busy} error={error} label={t('settings.totp_confirm')}>
        <button type="button" className="btn-ghost text-sm" onClick={onCancel}>{t('common.cancel')}</button>
      </Footer>
    </Panel>
  );
}

function RecoveryCodes({ codes, onDone }: Readonly<{ codes: string[]; onDone: () => void }>) {
  const { t } = useTranslation();
  const copy = async () => {
    const ok = await copyText(codes.join('\n'));
    notify(ok ? 'success' : 'error', t('settings.totp_title'), t(ok ? 'settings.totp_codes_copied' : 'hosts.copy_failed'));
  };
  return (
    <Panel icon={ICON} title={useTitle(true)} onSubmit={(e) => { e.preventDefault(); onDone(); }}>
      <Help>{t('settings.totp_codes_help')}</Help>
      <ul
        className="grid grid-cols-2 sm:grid-cols-5 gap-2 rounded-lg p-3 font-mono text-sm"
        style={{ background: 'var(--gv-surface-alt)', border: '1px solid var(--gv-border)' }}
      >
        {codes.map((code) => <li key={code}>{code}</li>)}
      </ul>
      <Footer busy={false} canSubmit error={null} label={t('settings.totp_codes_saved')}>
        <button type="button" className="btn-ghost text-sm" onClick={copy}>{t('settings.totp_codes_copy')}</button>
      </Footer>
    </Panel>
  );
}

function ChangeForm({ left, onCodes, onOff }: Readonly<{
  left: number;
  onCodes: (codes: Codes) => void;
  onOff: () => void;
}>) {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const valid = code.trim() !== '';
  const renew = useAccountSubmit(valid, async () => onCodes(await post<Codes>('recovery-codes', { code })));
  const disable = useAccountSubmit(valid, async () => {
    await post('disable', { code });
    notify('success', t('settings.totp_title'), t('settings.totp_disabled'));
    onOff();
  });
  const busy = renew.busy || disable.busy;
  return (
    <Panel icon={ICON} title={useTitle(true)} onSubmit={renew.submit}>
      <Help>{`${t('settings.totp_codes_left', { n: left })} ${t('settings.totp_change_help')}`}</Help>
      <CodeInput id="totp-change" label={t('settings.totp_change_code')} value={code} onChange={setCode} />
      <Footer busy={renew.busy} canSubmit={valid && !busy} error={renew.error ?? disable.error} label={t('settings.totp_new_codes')}>
        <button type="button" className="btn-danger text-sm" disabled={!valid || busy} onClick={disable.submit}>
          {t('settings.totp_disable')}
        </button>
      </Footer>
    </Panel>
  );
}
