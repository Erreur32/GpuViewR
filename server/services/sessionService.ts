// Browser sessions: a random token in an HttpOnly cookie, its SHA-256 in the
// database. Signing out deletes the row, so a copied cookie stops working.

import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Response } from 'express';
import { getDatabase } from '../database/connection.js';
import type { User } from '../database/models/User.js';
import { isHttps } from '../utils/requestOrigin.js';

export const SESSION_TTL_MS = 7 * 24 * 3_600_000;
/** Sliding expiry, extended at most once a day rather than on every request. */
const REFRESH_AFTER_MS = 24 * 3_600_000;
/** How long the password typed last is enough for a sensitive change. */
const RECENT_AUTH_MS = 10 * 60_000;

/** Two names: over HTTPS the __Host- prefix makes the browser refuse a cookie
 *  planted by a sibling domain, and a plain-HTTP visit to the same name can't
 *  collide with it. */
const COOKIE_HTTPS = '__Host-gpuviewr_session';
const COOKIE_HTTP = 'gpuviewr_session';

/** 'revoked' (userId): sessions of this account were just closed, so live
 *  sockets (gpuStreamWS) re-check theirs now. */
export const sessionEvents = new EventEmitter();

export interface SessionUser {
  id: number;
  username: string;
  role: User['role'];
  sessionId: string;
  confirmedAt: number;
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
export const newToken = (): string => randomBytes(32).toString('base64url');

export function createSession(userId: number): string {
  const token = newToken();
  const now = Date.now();
  const db = getDatabase();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  // Signing in is typing the password: confirmed from the start.
  db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at) VALUES (?, ?, ?, ?, ?)')
    .run(sha256(token), userId, now, now + SESSION_TTL_MS, now);
  return token;
}

/** The account behind a token. Name and role come from the users row, so a
 *  rename shows at once and a deleted account is out. */
export function resolveSession(token: string): (SessionUser & { expiresAt: number }) | null {
  if (!token) return null;
  const row = getDatabase()
    .prepare(`SELECT u.id, u.username, u.role, s.id AS sessionId, s.confirmed_at AS confirmedAt, s.expires_at AS expiresAt
              FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?`)
    .get(sha256(token), Date.now());
  return (row as (SessionUser & { expiresAt: number }) | undefined) ?? null;
}

export function confirmSession(sessionId: string): void {
  getDatabase().prepare('UPDATE sessions SET confirmed_at = ? WHERE id = ?').run(Date.now(), sessionId);
}

export const isRecentlyConfirmed = (session: SessionUser): boolean => Date.now() - session.confirmedAt <= RECENT_AUTH_MS;

export function deleteSession(session: SessionUser): void {
  getDatabase().prepare('DELETE FROM sessions WHERE id = ?').run(session.sessionId);
  sessionEvents.emit('revoked', session.id);
}

/** Signs the account out everywhere, except the given session if any. */
export function deleteUserSessions(userId: number, exceptSessionId = ''): void {
  getDatabase().prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(userId, exceptSessionId);
  sessionEvents.emit('revoked', userId);
}

// -------- Cookie --------

function readCookie(header: string | undefined, name: string): string {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

/** Session token of a request, also usable on a WebSocket upgrade. */
export function sessionToken(req: IncomingMessage): string {
  return readCookie(req.headers.cookie, COOKIE_HTTPS) || readCookie(req.headers.cookie, COOKIE_HTTP);
}

export function setSessionCookie(req: IncomingMessage, res: Response, token: string): void {
  const secure = isHttps(req);
  res.cookie(secure ? COOKIE_HTTPS : COOKIE_HTTP, token, {
    httpOnly: true, sameSite: 'strict', path: '/', secure, maxAge: SESSION_TTL_MS,
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(COOKIE_HTTP, { httpOnly: true, sameSite: 'strict', path: '/' });
  res.clearCookie(COOKIE_HTTPS, { httpOnly: true, sameSite: 'strict', path: '/', secure: true });
}

/** Resolves the caller's session and pushes its expiry back once a day. */
export function requestSession(req: IncomingMessage, res: Response): SessionUser | null {
  const token = sessionToken(req);
  const session = resolveSession(token);
  if (!session) return null;
  const now = Date.now();
  if (session.expiresAt - now < SESSION_TTL_MS - REFRESH_AFTER_MS) {
    getDatabase().prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(now + SESSION_TTL_MS, session.sessionId);
    setSessionCookie(req, res, token);
  }
  return session;
}
