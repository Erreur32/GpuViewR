// The sign-in routes through real HTTP: cookie, lockout, two-factor, CSRF.
// The test client connects from loopback (a trusted proxy), so the last
// X-Forwarded-For hop plays the visitor's address.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import Database from 'better-sqlite3';
import { WebSocket } from 'ws';
import { _setDatabaseForTests, closeDatabase, getDatabase } from '../database/connection.js';
import { UserRepository } from '../database/models/User.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { requireSameOrigin } from '../middleware/sameOrigin.js';
import { setupGpuWebSocket } from '../services/gpuStreamWS.js';
import { clearAccountFailures } from '../services/loginGuard.js';
import { isTrustedProxy } from '../utils/clientIp.js';
import { stepAt, totpCode } from '../utils/totp.js';
import authRoutes from './auth.js';
import hostsRoutes from './hosts.js';
import accessRoutes from './access.js';

let server: http.Server;
let base: string;
const PASSWORD = 'correct-horse-1';

before(async () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDatabaseForTests(db);
  const app = express();
  app.set('trust proxy', isTrustedProxy);
  app.use(express.json(), requireSameOrigin);
  app.use('/api/auth', authRoutes);
  app.use('/api/hosts', hostsRoutes);
  app.use('/api/access', accessRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  const wss = setupGpuWebSocket();
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  closeDatabase();
});

beforeEach(() => {
  getDatabase().exec('DELETE FROM users; DELETE FROM login_attempts;');
});

let nextIp = 1;
/** A visitor with its own address and cookie jar. */
function visitor(ip = `198.51.100.${nextIp++}`) {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(cookie && { Cookie: cookie }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.getSetCookie();
    const live = set.find((c) => !c.includes('Expires=Thu, 01 Jan 1970'));
    if (live) cookie = live.split(';')[0];
    const text = await res.text();
    return { status: res.status, set, body: (text ? JSON.parse(text) : null) as Record<string, any> };
  };
  return { call, cookie: () => cookie, post: (path: string, body: unknown = {}, headers?: Record<string, string>) => call('POST', path, body, headers), get: (path: string) => call('GET', path) };
}

async function admin(name = 'alice') {
  const v = visitor();
  assert.equal((await v.post('/auth/register', { username: name, password: PASSWORD })).status, 200);
  return v;
}

/** Turns two-factor on. Returns the secret and the recovery codes. */
async function withTwoFactor(v: ReturnType<typeof visitor>) {
  const setup = await v.post('/auth/totp/setup');
  const secret = setup.body.secret as string;
  const step = stepAt(Date.now());
  const on = await v.post('/auth/totp/enable', { code: totpCode(secret, step - 1) });
  assert.equal(on.status, 200);
  return { secret, codes: on.body.recovery_codes as string[], step };
}

const expireConfirmation = () => getDatabase().prepare('UPDATE sessions SET confirmed_at = 0').run();

test('the session is an HttpOnly cookie; signing out ends it on the server', async () => {
  const v = await admin();
  const signIn = await v.post('/auth/login', { username: 'alice', password: PASSWORD });
  assert.match(signIn.set[0], /^gpuviewr_session=[\w-]{43};.*HttpOnly; SameSite=Strict$/);
  assert.deepEqual(Object.keys(signIn.body), ['user'], 'no token in the body');
  const stolen = v.cookie();
  assert.equal((await v.post('/auth/logout')).status, 200);
  const thief = visitor();
  const r = await thief.call('GET', '/auth/me', undefined, { Cookie: stolen });
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'SIGNED_OUT');
});

test('over HTTPS the cookie is Secure and carries the __Host- prefix', async () => {
  const v = await admin();
  const r = await v.post('/auth/login', { username: 'alice', password: PASSWORD }, { 'X-Forwarded-Proto': 'https' });
  assert.match(r.set[0], /^__Host-gpuviewr_session=.*Path=\/;.*Secure/);
});

test('a change of X-Forwarded-For on every request no longer escapes the lockout', async () => {
  await admin();
  const attacker = '203.0.113.50';
  const seen: number[] = [];
  for (let i = 0; i < 8; i++) {
    const r = await visitor(`10.9.8.${i}, ${attacker}`).post('/auth/login', { username: 'alice', password: 'wrong-password' });
    seen.push(r.status);
  }
  assert.deepEqual(seen, [401, 401, 401, 401, 401, 429, 429, 429]);
  assert.equal((await visitor(attacker).post('/auth/login', { username: 'alice', password: PASSWORD })).status, 429, 'locked even with the right password');
  assert.equal((await visitor().post('/auth/login', { username: 'alice', password: PASSWORD })).status, 200, 'the owner gets in from elsewhere');
});

test('wrong passwords sent in parallel do not slip past the count', async () => {
  await admin();
  const ip = '203.0.113.51';
  const all = await Promise.all(Array.from({ length: 12 }, () => visitor(ip).post('/auth/login', { username: 'alice', password: 'wrong-password' })));
  assert.equal(all.filter((r) => r.status === 401).length, 5);
});

test('one address over many accounts is locked; a success gives its attempt back', async () => {
  await admin();
  const ip = '203.0.113.52';
  for (let i = 0; i < 18; i++) {
    assert.equal((await visitor(ip).post('/auth/login', { username: `name-${i}`, password: 'wrong-password' })).status, 401);
  }
  assert.equal((await visitor(ip).post('/auth/login', { username: 'alice', password: PASSWORD })).status, 200);
  const count = getDatabase().prepare('SELECT count FROM login_attempts WHERE key = ?').get(`ip:${ip}`) as { count: number };
  assert.equal(count.count, 18);
});

test('the reset CLI lifts the lockout of an account', async () => {
  await admin();
  const ip = '203.0.113.53';
  for (let i = 0; i < 5; i++) await visitor(ip).post('/auth/login', { username: 'alice', password: 'wrong-password' });
  clearAccountFailures(UserRepository.findByUsername('alice')!.id, 'alice');
  assert.equal((await visitor(ip).post('/auth/login', { username: 'alice', password: PASSWORD })).status, 200);
});

test('cross-origin writes are refused, our own page and non-browsers pass', async () => {
  const v = await admin();
  const origin = (value: string, extra = {}) => v.post('/auth/confirm', { password: PASSWORD }, { Origin: value, ...extra });
  assert.equal((await origin('https://evil.example')).status, 403);
  assert.equal((await origin('null')).status, 403);
  assert.equal((await origin(base)).status, 200);
  assert.equal((await origin('https://gpu.example', { 'X-Forwarded-Host': 'gpu.example' })).status, 200);
  assert.equal((await v.post('/auth/confirm', { password: PASSWORD })).status, 200);
});

test('adding an agent, rotating its token and creating an API token ask for the password again', async () => {
  const v = await admin();
  const host = await v.post('/hosts', { label: 'box' });
  assert.equal(host.status, 201, 'just signed in: nothing more to type');
  expireConfirmation();
  for (const [path, body] of [['/hosts', { label: 'b2' }], [`/hosts/${host.body.host.id}/rotate-token`, {}], ['/access/tokens', { name: 'x' }], ['/auth/totp/setup', {}], ['/auth/register', { username: 'bob', password: PASSWORD }]] as const) {
    const r = await v.post(path, body);
    assert.equal(r.status, 403, path);
    assert.equal(r.body.code, 'PASSWORD_REQUIRED', path);
  }
  assert.equal((await v.post('/auth/confirm', { password: 'wrong-password' })).status, 403);
  assert.equal((await v.post('/auth/confirm', { password: PASSWORD })).status, 200);
  assert.equal((await v.post('/hosts', { label: 'b2' })).status, 201);
});

test('an admin who adds an account stays signed in as themselves', async () => {
  const v = await admin();
  assert.equal((await v.post('/auth/register', { username: 'bob', password: PASSWORD })).body.user.role, 'user');
  assert.equal((await v.get('/auth/me')).body.user.username, 'alice');
  assert.equal((await visitor().post('/auth/register', { username: 'eve', password: PASSWORD })).status, 403);
});

test('two-factor: the password alone opens nothing, each code works once', async () => {
  const v = await admin();
  const other = visitor();
  await other.post('/auth/login', { username: 'alice', password: PASSWORD });
  const { secret, step } = await withTwoFactor(v);
  assert.equal((await v.get('/auth/me')).status, 200);
  assert.equal((await other.get('/auth/me')).status, 401, 'sessions opened with the password alone are closed');
  assert.doesNotMatch(UserRepository.findByUsername('alice')!.totp_secret!, new RegExp(secret), 'encrypted in the database');

  const phone = visitor();
  const first = await phone.post('/auth/login', { username: 'alice', password: PASSWORD });
  assert.deepEqual(Object.keys(first.body), ['challenge']);
  assert.equal(phone.cookie(), '');
  const code = totpCode(secret, step);
  assert.equal((await phone.post('/auth/login/code', { challenge: first.body.challenge, code })).status, 200);
  assert.equal((await phone.get('/auth/me')).status, 200);

  const replay = visitor();
  const second = await replay.post('/auth/login', { username: 'alice', password: PASSWORD });
  assert.equal((await replay.post('/auth/login/code', { challenge: second.body.challenge, code })).status, 401, 'same code again');
  assert.equal((await replay.post('/auth/login/code', { challenge: first.body.challenge, code })).body.code, 'CHALLENGE_OVER');
});

test('two-factor: a recovery code works once, even when the secret cannot be decrypted', async () => {
  const { codes } = await withTwoFactor(await admin());
  getDatabase().prepare("UPDATE users SET totp_secret = 'gvr1:AAAA:AAAA:AAAA'").run();
  const signIn = async (code: string) => {
    const v = visitor();
    const { body } = await v.post('/auth/login', { username: 'alice', password: PASSWORD });
    assert.ok(body.challenge, 'the second factor is still asked');
    return (await v.post('/auth/login/code', { challenge: body.challenge, code })).status;
  };
  assert.equal(await signIn(codes[0].toUpperCase()), 200);
  assert.equal(await signIn(codes[0]), 401);
  assert.equal(await signIn(codes[1]), 200);
  const v = visitor();
  const { body } = await v.post('/auth/login', { username: 'alice', password: PASSWORD });
  assert.match((await v.post('/auth/login/code', { challenge: body.challenge, code: '123456' })).body.error, /Use a recovery code/);
});

test('two-factor: wrong codes lock, and a new password step does not reset the count', async () => {
  await withTwoFactor(await admin());
  const ip = '203.0.113.54';
  const seen: number[] = [];
  for (let i = 0; i < 7; i++) {
    const v = visitor(ip);
    const { body } = await v.post('/auth/login', { username: 'alice', password: PASSWORD });
    seen.push((await v.post('/auth/login/code', { challenge: body.challenge, code: 'zzzz-zzzz-zz' })).status);
  }
  assert.deepEqual(seen, [401, 401, 401, 401, 401, 429, 429]);
  const row = getDatabase().prepare('SELECT count FROM login_attempts WHERE key = ?').get(`ip:${ip}`) as { count: number };
  assert.equal(row.count, 5, 'wrong codes also count against the address');
});

test('two-factor: the right password alone does not reset the wrong ones', async () => {
  const { codes } = await withTwoFactor(await admin());
  const v = visitor('203.0.113.55');
  const pair = () => (getDatabase().prepare("SELECT count FROM login_attempts WHERE key = 'pair:alice@203.0.113.55'").get() as { count: number } | undefined)?.count;
  for (let i = 0; i < 3; i++) await v.post('/auth/login', { username: 'alice', password: 'wrong-password' });
  const { body } = await v.post('/auth/login', { username: 'alice', password: PASSWORD });
  assert.equal(pair(), 3);
  await v.post('/auth/login/code', { challenge: body.challenge, code: codes[0] });
  assert.equal(pair(), undefined, 'a complete sign-in does');
});

test('two-factor: turning it off needs a code', async () => {
  const v = await admin();
  const { codes } = await withTwoFactor(v);
  assert.equal((await v.post('/auth/totp/disable', { code: '000' })).status, 401);
  assert.equal((await v.get('/auth/totp')).body.enabled, true);
  const renewed = await v.post('/auth/totp/recovery-codes', { code: codes[0] });
  assert.equal(renewed.body.recovery_codes.length, 10);
  assert.equal((await v.post('/auth/totp/disable', { code: codes[1] })).status, 401, 'old codes are gone');
  assert.equal((await v.post('/auth/totp/disable', { code: renewed.body.recovery_codes[0] })).status, 200);
  assert.deepEqual((await v.get('/auth/totp')).body, { enabled: false, recovery_codes_left: 0 });
});

/** Close code, or 'open' once the first second passed without a close. */
function socket(headers: Record<string, string>, path = '/ws/gpu') {
  const ws = new WebSocket(base.replace('http', 'ws') + path, { headers });
  const closed = new Promise<number>((resolve) => ws.on('close', resolve));
  const opened = new Promise<void>((resolve) => ws.on('open', resolve));
  return { ws, closed, opened };
}

test('live socket: needs the cookie and our origin, closes on sign-out', async () => {
  const v = await admin();
  assert.equal(await socket({}).closed, 4001);
  assert.equal(await socket({}, `/ws/gpu?token=${v.cookie().split('=')[1]}`).closed, 4001, 'no token in the address any more');
  assert.equal(await socket({ Cookie: v.cookie(), Origin: 'https://evil.example' }).closed, 1008);
  const live = socket({ Cookie: v.cookie(), Origin: base });
  await live.opened;
  // A round trip: the server has handled the connection by then.
  await new Promise<void>((resolve) => { live.ws.on('pong', () => resolve()); live.ws.ping(); });
  await v.post('/auth/logout');
  assert.equal(await live.closed, 4001);
});
