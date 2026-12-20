import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { _setDatabaseForTests, closeDatabase } from '../database/connection.js';
import { UserRepository } from '../database/models/User.js';
import { authService, canRegister, AccountChangeError } from './authService.js';
import { createSession, deleteSession, resolveSession, sessionEvents } from './sessionService.js';
import { getDatabase } from '../database/connection.js';

before(() => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDatabaseForTests(db);
});

after(() => {
  closeDatabase();
});

beforeEach(() => {
  for (const u of UserRepository.findAll()) UserRepository.delete(u.id);
  getDatabase().exec('DELETE FROM login_attempts');
});

const IP = '203.0.113.7';

/** A registered account with an open session. */
// No "password" in the test values: CodeQL would take the session token that
// comes back for a password, and report its fast hash.
async function signedIn(name: string, password: string) {
  const user = await authService.register(name, password, { callerIsAdmin: false });
  const token = createSession(user.id);
  return { user, token, session: resolveSession(token)! };
}

/** HTTP status of a refused change, 0 when accepted. */
async function status(p: Promise<unknown>): Promise<number> {
  try { await p; return 0; } catch (e) { return e instanceof AccountChangeError ? e.status : -1; }
}

test('register: first user becomes admin', async () => {
  const user = await authService.register('alice', 'password123');
  assert.equal(user.role, 'admin');
});

test('register: second user (caller not admin) is rejected once an admin exists', async () => {
  await authService.register('alice', 'password123');
  await assert.rejects(
    () => authService.register('mallory', 'password123'),
    /Registration is closed/,
  );
});

test('register: an admin caller can create further accounts, as plain users', async () => {
  await authService.register('alice', 'password123');
  const user = await authService.register('bob', 'password123', { callerIsAdmin: true });
  assert.equal(user.role, 'user');
});

test('register: concurrent bootstrap requests only ever produce ONE admin', async () => {
  // Regression test for a TOCTOU race: two concurrent unauthenticated
  // registrations both reaching the count()===0 bootstrap window used
  // to both win and both get promoted to 'admin'. authService.register
  // now serializes internally, so only the first to actually run
  // becomes admin — the other correctly loses the race and is either
  // rejected (registration now closed) or created as a plain user,
  // but never a second admin.
  const results = await Promise.allSettled([
    authService.register('racer-a', 'password123'),
    authService.register('racer-b', 'password123'),
  ]);

  const admins = UserRepository.findAll().filter((u) => u.role === 'admin');
  assert.equal(admins.length, 1, `expected exactly 1 admin, got ${admins.length}`);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  assert.ok(fulfilled.length >= 1, 'at least the winning racer should succeed');
});

test('canRegister: open for the zero-user bootstrap case, regardless of caller', () => {
  assert.equal(canRegister(0, false), true);
  assert.equal(canRegister(0, true), true);
});

test('canRegister: closed once a user exists, unless the caller is an admin', () => {
  assert.equal(canRegister(1, false), false);
  assert.equal(canRegister(5, false), false);
  assert.equal(canRegister(1, true), true);
});

test('changePassword: right current password, new one works for login', async () => {
  const { session } = await signedIn('pwuser', 'old-password-1');
  await authService.changePassword(session, 'old-password-1', 'new-password-2', IP);
  await assert.rejects(authService.login('pwuser', 'old-password-1', IP));
  assert.ok('token' in (await authService.login('pwuser', 'new-password-2', IP)));
});

test('changePassword: wrong current, too short, unchanged or unknown account are refused', async () => {
  const { session } = await signedIn('pwuser', 'old-password-1');
  assert.equal(await status(authService.changePassword(session, 'wrong-password', 'new-password-2', IP)), 403);
  assert.equal(await status(authService.changePassword(session, 'old-password-1', 'short', IP)), 400);
  assert.equal(await status(authService.changePassword(session, 'old-password-1', 'old-password-1', IP)), 400);
  assert.equal(await status(authService.changePassword({ ...session, id: 9999 }, 'old-password-1', 'new-password-2', IP)), 404);
  assert.ok('token' in (await authService.login('pwuser', 'old-password-1', IP)), 'unchanged after refusals');
});

test('changeUsername: renamed account logs in under the new name, open sessions show it', async () => {
  const { user, token, session } = await signedIn('olduser', 'correct-horse-1');
  assert.equal((await authService.changeUsername(session, 'correct-horse-1', '  newuser  ', IP)).username, 'newuser');
  assert.equal(resolveSession(token)?.username, 'newuser');
  await assert.rejects(authService.login('olduser', 'correct-horse-1', IP));
  const again = await authService.login('newuser', 'correct-horse-1', IP);
  assert.equal('user' in again && again.user.id, user.id);
});

test('changeUsername: wrong password, too short, unchanged, forged, taken or unknown account are refused', async () => {
  const { user, session } = await signedIn('olduser', 'correct-horse-1');
  await authService.register('taken', 'correct-horse-1', { callerIsAdmin: true });
  const rename = (password: string, name: string, who = session) => status(authService.changeUsername(who, password, name, IP));
  assert.equal(await rename('wrong-password', 'newuser'), 403);
  assert.equal(await rename('correct-horse-1', 'ab'), 400);
  assert.equal(await rename('correct-horse-1', 'olduser'), 400);
  assert.equal(await rename('correct-horse-1', 'evil\n[INFO] forged'), 400);
  assert.equal(await rename('correct-horse-1', 'taken'), 409);
  assert.equal(await rename('correct-horse-1', 'newuser', { ...session, id: 9999 }), 404);
  assert.equal(UserRepository.findById(user.id)?.username, 'olduser', 'unchanged after refusals');
});

test('sessions: a password change closes the others and keeps this one', async () => {
  const { user, token, session } = await signedIn('sess', 'correct-horse-1');
  const other = createSession(user.id);
  await authService.changePassword(session, 'correct-horse-1', 'password-456', IP);
  assert.equal(resolveSession(other), null);
  assert.equal(resolveSession(token)?.id, user.id);
});

test('sessions: signing out, expiry and a deleted account end them; the token is not in the database', async () => {
  const { user, token, session } = await signedIn('sess', 'correct-horse-1');
  assert.notEqual(session.sessionId, token);
  deleteSession(session);
  assert.equal(resolveSession(token), null);

  const expired = createSession(user.id);
  getDatabase().prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1);
  assert.equal(resolveSession(expired), null);

  const orphan = createSession(user.id);
  UserRepository.delete(user.id);
  assert.equal(resolveSession(orphan), null);
});

test('sessionEvents: a password change emits revoked with the user id, a rename does not', async () => {
  const { user, session } = await signedIn('evt', 'correct-horse-1');
  const seen: number[] = [];
  const onRevoked = (id: number) => seen.push(id);
  sessionEvents.on('revoked', onRevoked);
  try {
    await authService.changeUsername(session, 'correct-horse-1', 'evt2', IP);
    assert.deepEqual(seen, []);
    await authService.changePassword(session, 'correct-horse-1', 'password-456', IP);
    assert.deepEqual(seen, [user.id]);
  } finally {
    sessionEvents.off('revoked', onRevoked);
  }
});
