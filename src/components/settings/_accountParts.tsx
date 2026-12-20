// Form pieces shared by the account panels (username, password, two-factor)
// and the password dialog.

import { useState, type FormEvent, type ReactNode, type SyntheticEvent } from "react";
import { useTranslation } from "react-i18next";
import { Check, Eye, EyeOff } from "lucide-react";
import { focusOnMount } from "../../lib/focus";

/** Shared busy/error plumbing of the two forms: `run` only fires when
 *  `canSubmit`, and a thrown error lands in `error`. */
export function useAccountSubmit(canSubmit: boolean, run: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    if (!canSubmit || busy) return;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

export function Panel({ icon, title, onSubmit, children }: Readonly<{
  icon: ReactNode;
  title: string;
  onSubmit: (e: FormEvent) => void;
  children: ReactNode;
}>) {
  return (
    <form
      onSubmit={onSubmit}
      className="rounded-xl p-4 flex flex-col gap-3"
      style={{ border: "1px solid var(--gv-border)", background: "color-mix(in srgb, var(--gv-text) 3%, transparent)" }}
    >
      <h3 className="text-sm font-semibold flex items-center gap-2">{icon} {title}</h3>
      {children}
    </form>
  );
}

export function Field({ id, label, hint, ok, children }: Readonly<{
  id: string;
  label: string;
  hint?: string | null;
  ok?: string | null;
  children: ReactNode;
}>) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium" style={{ color: "var(--gv-text-muted)" }}>
        {label}
      </label>
      {children}
      {hint && <p className="text-xs" style={{ color: "var(--gv-warn)" }}>{hint}</p>}
      {!hint && ok && (
        <p className="text-xs flex items-center gap-1" style={{ color: "var(--gv-ok)" }}>
          <Check className="w-3.5 h-3.5" /> {ok}
        </p>
      )}
    </div>
  );
}

export function SecretInput({ id, value, onChange, autoComplete, focus = false }: Readonly<{
  id: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete: string;
  /** Put the cursor here when it appears. */
  focus?: boolean;
}>) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="relative">
      <input
        id={id}
        ref={focus ? focusOnMount : undefined}
        type={revealed ? "text" : "password"}
        className="input pr-10"
        value={value}
        autoComplete={autoComplete}
        spellCheck={false}
        maxLength={256}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        onClick={() => setRevealed((v) => !v)}
        aria-label={revealed ? t("settings.password_hide") : t("settings.password_show")}
        aria-pressed={revealed}
        className="absolute top-1/2 right-2 -translate-y-1/2 p-1 rounded hover:bg-[var(--gv-surface)] transition-colors"
        style={{ color: "var(--gv-text-muted)" }}
      >
        {revealed ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
      </button>
    </div>
  );
}

export function Footer({ busy, canSubmit, error, label, children }: Readonly<{
  busy: boolean;
  canSubmit: boolean;
  error: string | null;
  label: string;
  /** Buttons before the main one. */
  children?: ReactNode;
}>) {
  const { t } = useTranslation();
  return (
    <div className="mt-auto pt-1 flex flex-wrap items-center justify-end gap-3">
      {error && <span className="text-xs mr-auto" style={{ color: "var(--gv-danger)" }}>{error}</span>}
      {children}
      <button type="submit" className="btn-primary text-sm" disabled={!canSubmit}>
        {busy ? t("common.loading") : label}
      </button>
    </div>
  );
}
