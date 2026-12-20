import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { UserRepository, type User } from '../database/models/User.js';
import { beginAttempt, codeCounters, forgiveAttempt, passwordCounters, resetCounters } from './loginGuard.js';
import { createSession, deleteUserSessions, type SessionUser } from './sessionService.js';
import { canReadSecret, checkSecondFactor, createChallenge, endChallenges, hasTwoFactor, recoveryCodesLeft, takeChallenge } from './twoFactor.js';
import { logger } from '../utils/logger.js';

const SALT_ROUNDS = 10;

/** Compared against when the account doesn't exist, so that answer takes as
 *  long as a wrong password and doesn't tell which names exist. */
const DUMMY_HASH = bcrypt.hash(randomBytes(16).toString('hex'), SALT_ROUNDS);

/** Why a username is refused, or null. It lands in log lines: no control
 *  characters, so no forged lines. */
function usernameProblem(name: string): string | null {
  if (name.length < 3) return 'Username must be at least 3 characters';
  if (name.length > 64) return 'Username must be at most 64 characters';
  if (/\p{Cc}/u.test(name)) return 'Username must not contain control characters';
  return null;
}

/** Signed in, or the password was right and a code is needed. */
export type LoginResult = { user: User; token: string } | { challenge: string };

export const authService = {
  hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, SALT_ROUNDS);
  },

  verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  },

  async register(
    username: string,
    password: string,
    opts?: { callerIsAdmin?: boolean },
  ): Promise<User> {
    const trimmed = username.trim();
    const refused = usernameProblem(trimmed);
    if (refused) throw new Error(refused);
    if (password.length < 8) throw new Error('Password must be at least 8 characters');
    if (password.length > 256) throw new Error('Password must be at most 256 characters');

    const callerIsAdmin = opts?.callerIsAdmin ?? false;

    // Cheap pre-check so an obviously-rejected duplicate username fails
    // fast instead of paying the ~50-100ms bcrypt cost first. Re-checked
    // authoritatively inside doRegisterLocked's serialized section
    // below, since a concurrent request can still claim the name
    // between this read and the lock actually running. The
    // registration-closed rule (canRegister) is NOT pre-checked here on
    // top of it: routes/auth.ts already short-circuits that case before
    // ever calling register(), so duplicating it here would just be a
    // third place encoding the same rule for no real benefit — the rare
    // bootstrap-race caller that slips past the route still gets
    // rejected by doRegisterLocked, just after paying the hash cost
    // once, ever.
    if (UserRepository.findByUsername(trimmed)) {
      throw new Error('Username already taken');
    }

    // Hash BEFORE entering the serialized section below. bcrypt is the
    // slow part of registration and touches no shared state, so it's
    // safe — and much better for throughput — to run concurrently
    // across calls. Only the count()-based decisions and the INSERT
    // need to be serialized (see doRegisterLocked).
    const passwordHash = await this.hashPassword(password);

    const task = registerChain
      .catch(() => undefined)
      .then(() => doRegisterLocked(trimmed, passwordHash, callerIsAdmin));
    registerChain = task.catch(() => undefined);
    return task;
  },

  /** Self-service password change: the current password must match.
   *  Same 8-character minimum as register. Every other session of the
   *  account is signed out. */
  async changePassword(session: SessionUser, currentPassword: string, newPassword: string, ip: string): Promise<void> {
    const user = await this.checkOwnPassword(session, currentPassword, ip);
    if (newPassword.length < 8) throw new AccountChangeError('Password must be at least 8 characters', 400);
    if (newPassword.length > 256) throw new AccountChangeError('Password must be at most 256 characters', 400);
    if (newPassword === currentPassword) throw new AccountChangeError('The new password must differ from the current one', 400);
    UserRepository.updatePassword(user.id, await this.hashPassword(newPassword));
    endChallenges(user.id);
    deleteUserSessions(user.id, session.sessionId);
  },

  /** Self-service rename, gated on the current password like
   *  changePassword. */
  async changeUsername(session: SessionUser, currentPassword: string, newUsername: string, ip: string): Promise<User> {
    const user = await this.checkOwnPassword(session, currentPassword, ip);
    const trimmed = newUsername.trim();
    const refused = usernameProblem(trimmed);
    if (refused) throw new AccountChangeError(refused, 400);
    if (trimmed === user.username) throw new AccountChangeError('The new username must differ from the current one', 400);
    // No await between this check and the UPDATE (better-sqlite3 is
    // synchronous), and the UNIQUE constraint backs it up anyway.
    if (UserRepository.findByUsername(trimmed)) throw new AccountChangeError('Username already taken', 409);
    UserRepository.updateUsername(user.id, trimmed);
    return { ...user, username: trimmed };
  },

  /** The signed-in user types their password again. Counted and locked like
   *  a sign-in: it is a guessing oracle for a stolen session. */
  async checkOwnPassword(session: SessionUser, password: string, ip: string): Promise<User> {
    const user = UserRepository.findById(session.id);
    if (!user) throw new AccountChangeError('Account not found', 404);
    const counters = passwordCounters(user.username, ip);
    beginAttempt(counters);
    if (!(await this.verifyPassword(password, user.password_hash))) {
      logger.warn('auth', `Wrong password for "${user.username}" while signed in, from ${ip}`);
      throw new AccountChangeError('Current password is incorrect', 403);
    }
    forgiveAttempt(counters);
    resetCounters(counters);
    return user;
  },

  async login(username: string, password: string, ip: string): Promise<LoginResult> {
    const counters = passwordCounters(username, ip);
    beginAttempt(counters);
    const user = UserRepository.findByUsername(username.trim());
    const ok = await this.verifyPassword(password, user?.password_hash ?? (await DUMMY_HASH));
    if (!user || !ok) {
      // An unknown name is not written down: people type passwords there.
      const who = user ? `"${user.username}"` : 'an unknown account';
      logger.warn('auth', `Sign-in refused for ${who}, from ${ip}`);
      throw new SignInError('Invalid credentials');
    }
    forgiveAttempt(counters);
    // Not signed in yet: the right password alone resets nothing.
    if (hasTwoFactor(user)) return { challenge: createChallenge(user.id) };
    resetCounters(counters);
    logger.info('auth', `"${user.username}" signed in, from ${ip}`);
    return { user, token: createSession(user.id) };
  },

  /** Second step, with a code from the app or a recovery code. */
  loginWithCode(challenge: string, code: string, ip: string): { user: User; token: string } {
    const userId = takeChallenge(challenge);
    const user = userId === null ? undefined : UserRepository.findById(userId);
    if (!user) throw new SignInError('Sign in again with your password', 'CHALLENGE_OVER');
    const how = this.checkOwnCode(user, code, ip);
    endChallenges(user.id);
    resetCounters(passwordCounters(user.username, ip));
    const left = how === 'recovery' ? ` with a recovery code (${recoveryCodesLeft(user.id)} left)` : '';
    logger.info('auth', `"${user.username}" signed in${left}, from ${ip}`);
    return { user, token: createSession(user.id) };
  },

  /** Checks a second factor, counted and locked apart from the password. */
  checkOwnCode(user: User, code: string, ip: string): 'app' | 'recovery' {
    const counters = codeCounters(user.id, ip);
    beginAttempt(counters);
    const how = checkSecondFactor(user, code);
    if (how === null) {
      logger.warn('auth', `Wrong two-factor code for "${user.username}", from ${ip}`);
      throw new SignInError(canReadSecret(user)
        ? 'Wrong, expired or already used code. Try the next one.'
        : 'The hub can no longer read the two-factor secret (its encryption key changed). Use a recovery code, then set up two-factor again.');
    }
    forgiveAttempt(counters);
    resetCounters(counters);
    return how;
  },
};

/** A refused sign-in. `code` tells the login page to go back to the password. */
export class SignInError extends Error {
  readonly status = 401;
  constructor(message: string, readonly code?: 'CHALLENGE_OVER') {
    super(message);
  }
}

/** A refused password change or rename, with the HTTP status the route returns. */
export class AccountChangeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Shared between routes/auth.ts's cheap pre-check and the
 *  authoritative re-check in doRegisterLocked below, so the two error
 *  paths can't drift apart in wording. */
export const REGISTRATION_CLOSED_MESSAGE = 'Registration is closed. Ask an admin to create your account.';

/** The one source of truth for "is registration open to this caller?":
 *  either no user exists yet (bootstrap) or the caller is already an
 *  authenticated admin. Used by both routes/auth.ts's fast pre-check
 *  (evaluated once, before ever calling register()) and
 *  doRegisterLocked's authoritative re-check (evaluated again inside
 *  the lock) — two different points in time on purpose, for the
 *  race-safety reasons explained on doRegisterLocked, but one rule. */
export function canRegister(existingUserCount: number, callerIsAdmin: boolean): boolean {
  return existingUserCount === 0 || callerIsAdmin;
}

// Serialization lock for register(): resolves once the previous
// register() call's doRegisterLocked (success or failure) has fully
// settled, so the next one's count()->role check can't run until the
// prior INSERT (or rejection) has landed. See the comment on
// authService.register. better-sqlite3 is synchronous, so everything
// inside doRegisterLocked below effectively runs atomically once its
// turn in the chain comes up — no awaits inside it to yield on.
let registerChain: Promise<unknown> = Promise.resolve();

function doRegisterLocked(
  trimmed: string,
  passwordHash: string,
  callerIsAdmin: boolean,
): User {
  if (UserRepository.findByUsername(trimmed)) {
    throw new Error('Username already taken');
  }
  // Authoritative check, now serialized: the route's own count()>0
  // guard runs before entering this lock, so two concurrent bootstrap
  // requests can both pass it with count()===0 and both queue up here.
  // Re-checking with a count() taken *after* acquiring the lock is
  // what makes only one of them actually win.
  const existingCount = UserRepository.count();
  if (!canRegister(existingCount, callerIsAdmin)) {
    throw new Error(REGISTRATION_CLOSED_MESSAGE);
  }
  // First user becomes admin automatically
  const role: 'admin' | 'user' = existingCount === 0 ? 'admin' : 'user';
  return UserRepository.create(trimmed, passwordHash, role);
}
