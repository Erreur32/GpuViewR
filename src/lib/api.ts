import i18n from '../i18n';
import { hubMessage } from '../i18n/hubMessages';
import { askPassword } from '../store/passwordPromptStore';

const BASE = '/api';

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

/** Who was signed in, kept so a reload doesn't flash the login page. Holds no
 *  secret: the session is an HttpOnly cookie scripts can't read. */
export const USER_KEY = 'gpuviewr.user';

/** The hub says the session is over: back to the login page, with a banner.
 *  A full page load, so every store starts from scratch. */
function backToLogin(): void {
  if (!localStorage.getItem(USER_KEY)) return;
  localStorage.removeItem(USER_KEY);
  if (globalThis.location.pathname !== '/login') {
    globalThis.location.assign('/login?expired=1');
  }
}

export async function api<T = unknown>(
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON body (e.g. an HTML 502 from a reverse proxy): fall back to the status.
  }
  if (res.ok) return data as T;
  if (data?.code === 'SIGNED_OUT') backToLogin();
  // The hub wants the password typed again first: ask, then send it once more.
  if (data?.code === 'PASSWORD_REQUIRED' && (await askPassword())) return api<T>(path, init);
  const reason = data?.error || res.statusText || `HTTP ${res.status}`;
  throw new ApiError(res.status, hubMessage(reason, i18n.language), data?.code);
}
