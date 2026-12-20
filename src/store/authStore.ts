import { create } from 'zustand';
import { api, ApiError, USER_KEY } from '../lib/api';

export interface AuthUser {
  id: number;
  username: string;
  role: 'admin' | 'user';
}

interface AuthState {
  /** Signed in or not: what the routes are gated on. */
  user: AuthUser | null;
  hasUsers: boolean;
  /** Set between the password and the two-factor code. */
  challenge: string | null;
  loading: boolean;
  error: string | null;

  fetchStatus: () => Promise<void>;
  setUser: (user: AuthUser | null) => void;
  login: (username: string, password: string) => Promise<void>;
  submitCode: (code: string) => Promise<void>;
  cancelCode: () => void;
  register: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

/** Read synchronously, so the very first render knows where to go: the auth
 *  gate would otherwise flash the login page and lose the target route on a
 *  hard refresh of /settings, /alerts... A session that is over is found out
 *  by the first API call. */
function rememberedUser(): AuthUser | null {
  try {
    // Session token of hubs before v0.20.0.
    localStorage.removeItem('gpuviewr.token');
    return JSON.parse(localStorage.getItem(USER_KEY) ?? 'null') as AuthUser | null;
  } catch {
    return null;
  }
}

const post = <T>(path: string, body: unknown) => api<T>(path, { method: 'POST', body: JSON.stringify(body) });

export const useAuthStore = create<AuthState>((set, get) => {
  /** Shared by the sign-in forms: busy flag, and the error shown inline. */
  const attempt = async (run: () => Promise<void>) => {
    set({ loading: true, error: null });
    try {
      await run();
    } catch (err) {
      // Too late or too many codes: start again from the password.
      const over = err instanceof ApiError && err.code === 'CHALLENGE_OVER';
      set({ error: (err as Error).message, ...(over && { challenge: null }) });
    } finally {
      set({ loading: false });
    }
  };

  return {
    user: rememberedUser(),
    hasUsers: true,
    challenge: null,
    loading: false,
    error: null,

    fetchStatus: async () => {
      try {
        const r = await api<{ hasUsers: boolean; user: AuthUser | null }>('/auth/status');
        set({ hasUsers: r.hasUsers });
        if (r.user) get().setUser(r.user);
      } catch {
        // ignore: if API unreachable the login page will surface it
      }
    },

    setUser: (user) => {
      if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
      else localStorage.removeItem(USER_KEY);
      set({ user, challenge: null });
    },

    login: (username, password) => attempt(async () => {
      const r = await post<{ user: AuthUser } | { challenge: string }>('/auth/login', { username, password });
      if ('challenge' in r) set({ challenge: r.challenge });
      else get().setUser(r.user);
    }),

    submitCode: (code) => attempt(async () => {
      get().setUser((await post<{ user: AuthUser }>('/auth/login/code', { challenge: get().challenge, code })).user);
    }),

    cancelCode: () => set({ challenge: null, error: null }),

    register: (username, password) => attempt(async () => {
      const r = await post<{ user: AuthUser }>('/auth/register', { username, password });
      set({ hasUsers: true });
      get().setUser(r.user);
    }),

    // The hub first: forgetting the user here while the session stays open
    // there would only look like a sign-out.
    logout: async () => {
      await post('/auth/logout', {});
      get().setUser(null);
    },
  };
});
