// Counts wrong passwords and codes, and locks for a while. In the database, so
// a restart doesn't reset it and the reset CLI can clear it.

import { getDatabase } from '../database/connection.js';
import { clientKey } from '../utils/clientIp.js';

const WINDOW_MS = 30 * 60_000;
const LOCKOUT_MS = 15 * 60_000;

/** One counter and the number of failures that locks it. `shared` ones also
 *  count other accounts: a success never resets them. */
export interface Counter {
  key: string;
  max: number;
  shared?: boolean;
}

interface AttemptRow {
  count: number;
  first_at: number;
  locked_until: number | null;
}

// Usernames are case-sensitive in the database; counting them without case
// only merges counters. 64 is the longest name an account can have.
const name = (username: string) => username.trim().toLowerCase().slice(0, 64);

const ipCounter = (ip: string): Counter => ({ key: `ip:${clientKey(ip)}`, max: 20, shared: true });

/** pair: one account from one address, the usual guessing.
 *  ip: one address over every account, higher for people behind one NAT.
 *  user: one account from everywhere, wide on purpose: a stranger's wrong
 *  passwords must not easily keep the owner out. */
export function passwordCounters(username: string, ip: string): Counter[] {
  return [
    { key: `pair:${name(username)}@${clientKey(ip)}`, max: 5 },
    ipCounter(ip),
    { key: `user:${name(username)}`, max: 100 },
  ];
}

/** Second factor, counted apart: the right password must not reset it. Lower
 *  for one account, since only someone who has the password gets here. */
export function codeCounters(userId: number, ip: string): Counter[] {
  return [
    { key: `code:${userId}@${clientKey(ip)}`, max: 5 },
    ipCounter(ip),
    { key: `code:${userId}`, max: 20 },
  ];
}

export class LockedError extends Error {
  readonly status = 429;
  constructor(until: number) {
    super(`Too many failed attempts. Try again in ${Math.max(1, Math.ceil((until - Date.now()) / 60_000))} min.`);
  }
}

const read = (key: string) =>
  getDatabase().prepare('SELECT count, first_at, locked_until FROM login_attempts WHERE key = ?').get(key) as AttemptRow | undefined;

function countOne({ key, max }: Counter, now: number): void {
  const row = read(key);
  // A new window starts when the previous one is over or its lockout expired.
  const fresh = !row || now - row.first_at > WINDOW_MS || row.locked_until !== null;
  const count = fresh ? 1 : row.count + 1;
  getDatabase()
    .prepare('INSERT OR REPLACE INTO login_attempts (key, count, first_at, locked_until) VALUES (?, ?, ?, ?)')
    .run(key, count, fresh ? now : row.first_at, count >= max ? now + LOCKOUT_MS : null);
}

/** Throws LockedError when one counter is locked, else counts the attempt as
 *  failed BEFORE the password is checked: requests sent in parallel can't all
 *  slip in while the first one is still being hashed. */
export function beginAttempt(counters: Counter[]): void {
  const now = Date.now();
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('DELETE FROM login_attempts WHERE first_at < ? AND (locked_until IS NULL OR locked_until < ?)').run(now - WINDOW_MS, now);
    const until = Math.max(0, ...counters.map((c) => read(c.key)?.locked_until ?? 0));
    if (until > now) throw new LockedError(until);
    for (const counter of counters) countOne(counter, now);
  })();
}

/** The attempt was right: it no longer counts, earlier failures still do. */
export function forgiveAttempt(counters: Counter[]): void {
  const update = getDatabase().prepare(
    'UPDATE login_attempts SET count = count - 1, locked_until = CASE WHEN count - 1 < ? THEN NULL ELSE locked_until END WHERE key = ?',
  );
  for (const { key, max } of counters) update.run(max, key);
}

/** Fully proven: the account's own counters start over. */
export function resetCounters(counters: Counter[]): void {
  const remove = getDatabase().prepare('DELETE FROM login_attempts WHERE key = ?');
  for (const { key, shared } of counters) if (!shared) remove.run(key);
}

/** Every count of an account, from any address (reset CLI). */
export function clearAccountFailures(userId: number, username: string): void {
  const owned = [`pair:${name(username)}@`, `code:${userId}@`];
  const remove = getDatabase().prepare('DELETE FROM login_attempts WHERE key = ? OR key = ? OR substr(key, 1, ?) = ?');
  for (const prefix of owned) remove.run(`user:${name(username)}`, `code:${userId}`, prefix.length, prefix);
}
