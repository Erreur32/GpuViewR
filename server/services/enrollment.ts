// One-time enrollment codes. The install command shown by the UI carries a
// code, valid 15 minutes and usable once; the installer trades it for the
// agent's permanent token, which is therefore never displayed nor left in
// a shell history. Only hashes are stored.

import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { HostsRepo } from '../database/models/Host.js';

const SALT_ROUNDS = 10;
const TOKEN_PREFIX = 'gpvr_';
/** Differs from TOKEN_PREFIX: the installers recognize a code by it. */
const CODE_PREFIX = 'gpvc_';
const CODE_TTL_S = 15 * 60;

const nowS = () => Math.floor(Date.now() / 1000);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
/** Fast check of a token already accepted once. A token is 256 random bits,
 *  so a plain hash gives nothing away. Bound to the bcrypt hash: rotating the
 *  token makes the old fingerprint worthless by itself. */
export const tokenFingerprint = (token: string, tokenHash: string) => sha256(`${token}\n${tokenHash}`);
const randomSecret = () => randomBytes(32).toString('base64url');

export interface EnrollmentCode {
  /** `<host_id>.<code>`, what the installers take as --token. */
  code: string;
  /** Unix epoch seconds. */
  expires_at: number;
}

/** New code for a host; replaces a pending one. */
export function issueCode(hostId: string): EnrollmentCode {
  const code = CODE_PREFIX + randomSecret();
  const expires_at = nowS() + CODE_TTL_S;
  HostsRepo.setEnrollCode(hostId, sha256(code), expires_at);
  return { code: `${hostId}.${code}`, expires_at };
}

/** Trades `<host_id>.<code>` for the agent's token, or null when the code is
 *  unknown, expired, already used or the host is disabled. */
export async function redeemCode(composite: string): Promise<string | null> {
  const dot = composite.indexOf('.');
  if (dot <= 0) return null;
  const hostId = composite.slice(0, dot);
  const codeHash = sha256(composite.slice(dot + 1));
  // Checked before the costly hash, then again by the atomic update.
  if (!HostsRepo.hasEnrollCode(hostId, codeHash, nowS())) return null;
  const token = TOKEN_PREFIX + randomSecret();
  const tokenHash = await bcrypt.hash(token, SALT_ROUNDS);
  return HostsRepo.redeemEnrollCode(hostId, codeHash, nowS(), tokenHash, tokenFingerprint(token, tokenHash)) ? token : null;
}
