import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import express from 'express';
import { _setDatabaseForTests, closeDatabase, getDatabase } from '../database/connection.js';
import { HostsRepo } from '../database/models/Host.js';
import agentEnrollRoutes from '../routes/agentEnroll.js';
import { listHosts } from './readOnlyData.js';
import { authenticateAgent } from './agentIngestWS.js';
import { issueCode, redeemCode } from './enrollment.js';

let server: http.Server;
let url: string;

before(async () => {
  _setDatabaseForTests(new Database(':memory:'));
  const app = express();
  app.use('/api/agent-enroll', agentEnrollRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent-enroll`;
});

after(() => {
  server.close();
  closeDatabase();
});

function addHost(id: string): void {
  HostsRepo.insert({ id, label: id, kind: 'agent', token_hash: null, status: 'pending' });
}

test('a code gives a working token, once', async () => {
  addHost('once');
  const { code } = issueCode('once');
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${code}` } });
  assert.equal(res.status, 200);
  const token = await res.text();
  assert.match(token, /^gpvr_[\w-]{43}$/);
  assert.equal((await authenticateAgent(token, 'once')).host?.id, 'once');
  const again = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${code}` } });
  assert.equal(again.status, 401);
});

test('the code itself does not open a connection', async () => {
  addHost('code-only');
  const { code } = issueCode('code-only');
  assert.equal((await authenticateAgent(code.split('.')[1]!, 'code-only')).host, null);
});

test('two requests with the same code: only one gets a token', async () => {
  addHost('race');
  const { code } = issueCode('race');
  const tokens = await Promise.all([redeemCode(code), redeemCode(code)]);
  assert.equal(tokens.filter(Boolean).length, 1);
});

test('expired, replaced, foreign or malformed codes are refused', async () => {
  addHost('a');
  addHost('b');
  const expired = issueCode('a').code;
  getDatabase().prepare('UPDATE hosts SET enroll_expires_at = 1 WHERE id = ?').run('a');
  assert.equal(await redeemCode(expired), null);
  const replaced = issueCode('a').code;
  const current = issueCode('a').code;
  assert.equal(await redeemCode(replaced), null);
  assert.equal(await redeemCode(`b.${current.split('.')[1]}`), null);
  for (const bad of ['', '.', 'a', 'a.', '.x', 'nope.gpvc_x']) assert.equal(await redeemCode(bad), null);
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
});

test('a disabled host cannot enroll', async () => {
  addHost('off');
  const { code } = issueCode('off');
  HostsRepo.update('off', { status: 'disabled' });
  assert.equal(await redeemCode(code), null);
});

test('neither hash leaves through the read-only API', () => {
  issueCode('a');
  const text = JSON.stringify(listHosts());
  assert.doesNotMatch(text, /enroll_hash|enroll_expires_at|token_hash/);
});
