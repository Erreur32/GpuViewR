// Two-factor sign-in: an authenticator app, or one of ten recovery codes. The
// secret is encrypted at rest; recovery codes are only kept as hashes, so they
// still work when the encryption key was changed.

import { getDatabase } from '../database/connection.js';
import type { User } from '../database/models/User.js';
import { decryptSecret, encryptSecret } from '../utils/atRestCrypto.js';
import { newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, verifyTotp } from '../utils/totp.js';
import { newToken, sha256 } from './sessionService.js';

/** Time to type the code after the password, and wrong codes allowed. */
const CHALLENGE_TTL_MS = 5 * 60_000;
const CHALLENGE_MAX_ATTEMPTS = 5;

/** The date decides, not the secret: one that can't be decrypted any more
 *  must not turn the second factor off. */
export const hasTwoFactor = (user: User): boolean => user.totp_enabled_at !== null;

/** False when ENCRYPTION_KEY / JWT_SECRET changed: only recovery codes work then. */
export const canReadSecret = (user: User): boolean => decryptSecret(user.totp_secret ?? '') !== '';

function takeStep(userId: number, step: number): boolean {
  // The WHERE is what makes a code single use.
  return getDatabase()
    .prepare('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)')
    .run(step, userId, step).changes === 1;
}

/** How the second factor was proven, null when it was not. */
export function checkSecondFactor(user: User, typed: string): 'app' | 'recovery' | null {
  const step = verifyTotp(decryptSecret(user.totp_secret ?? ''), typed, user.totp_last_step);
  if (step !== null) return takeStep(user.id, step) ? 'app' : null;
  const code = normalizeRecoveryCode(typed);
  if (code === null) return null;
  const used = getDatabase()
    .prepare('DELETE FROM recovery_codes WHERE user_id = ? AND code_hash = ?')
    .run(user.id, sha256(code)).changes;
  return used === 1 ? 'recovery' : null;
}

/** A new secret. It only counts once a first code proves the app has it. */
export function startSetup(userId: number): string {
  const secret = newTotpSecret();
  getDatabase()
    .prepare('UPDATE users SET totp_secret = ?, totp_last_step = NULL WHERE id = ? AND totp_enabled_at IS NULL')
    .run(encryptSecret(secret), userId);
  return secret;
}

/** Turns it on with the first code. Returns the recovery codes, null when the code is wrong. */
export function finishSetup(user: User, code: string): string[] | null {
  const step = verifyTotp(decryptSecret(user.totp_secret ?? ''), code, null);
  if (step === null) return null;
  getDatabase().prepare('UPDATE users SET totp_enabled_at = ?, totp_last_step = ? WHERE id = ?').run(Date.now(), step, user.id);
  return replaceRecoveryCodes(user.id);
}

/** New codes replace the old ones; returned this once. */
export function replaceRecoveryCodes(userId: number): string[] {
  const codes = newRecoveryCodes();
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    const insert = db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?, ?)');
    for (const code of codes) insert.run(userId, sha256(normalizeRecoveryCode(code)!));
  })();
  return codes;
}

export function recoveryCodesLeft(userId: number): number {
  return (getDatabase().prepare('SELECT COUNT(*) AS c FROM recovery_codes WHERE user_id = ?').get(userId) as { c: number }).c;
}

/** Back to the password alone. */
export function removeTwoFactor(userId: number): void {
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = ?').run(userId);
    db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM login_challenges WHERE user_id = ?').run(userId);
  })();
}

// -------- Between the password and the code --------

export function createChallenge(userId: number): string {
  const db = getDatabase();
  db.prepare('DELETE FROM login_challenges WHERE expires_at <= ?').run(Date.now());
  const token = newToken();
  db.prepare('INSERT INTO login_challenges (id, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + CHALLENGE_TTL_MS);
  return token;
}

/** The account a challenge belongs to, counting one more try on it. Null when
 *  it is unknown, expired or used up: the password must be typed again. */
export function takeChallenge(token: string): number | null {
  const row = getDatabase()
    .prepare('UPDATE login_challenges SET attempts = attempts + 1 WHERE id = ? AND expires_at > ? AND attempts < ? RETURNING user_id')
    .get(sha256(token), Date.now(), CHALLENGE_MAX_ATTEMPTS) as { user_id: number } | undefined;
  return row?.user_id ?? null;
}

export function endChallenges(userId: number): void {
  getDatabase().prepare('DELETE FROM login_challenges WHERE user_id = ?').run(userId);
}
