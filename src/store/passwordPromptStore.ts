import { create } from 'zustand';

interface PasswordPromptState {
  /** Set while the dialog is open (components/layout/PasswordPrompt.tsx). */
  answer: ((confirmed: boolean) => void) | null;
}

export const usePasswordPromptStore = create<PasswordPromptState>(() => ({ answer: null }));

let pending: Promise<boolean> | null = null;

/** Opens the dialog. True once the hub accepted the password, false when the
 *  user gave up. Requests waiting at the same time share one dialog. */
export function askPassword(): Promise<boolean> {
  pending ??= new Promise<boolean>((resolve) => {
    usePasswordPromptStore.setState({ answer: resolve });
  }).finally(() => {
    pending = null;
    usePasswordPromptStore.setState({ answer: null });
  });
  return pending;
}
