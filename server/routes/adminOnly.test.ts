// A plain account reads everything but changes nothing. Walks the routers
// themselves, so a new route without its check fails here.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Router } from 'express';
import Database from 'better-sqlite3';
import { _setDatabaseForTests, closeDatabase } from '../database/connection.js';
import { ensureAlertSchema } from '../database/models/Alert.js';
import { UserRepository } from '../database/models/User.js';
import { createSession } from '../services/sessionService.js';
import access from './access.js';
import alerts from './alerts.js';
import exportsRoutes from './exports.js';
import gpu from './gpu.js';
import hosts from './hosts.js';
import info from './info.js';
import llm from './llm.js';
import logs from './logs.js';
import processes from './processes.js';
import system from './system.js';
import thresholds from './thresholds.js';
import updates from './updates.js';

const ROUTERS: Record<string, Router> = {
  access, alerts, exports: exportsRoutes, gpu, hosts, info, llm, logs, processes, system, thresholds, updates,
};

interface Layer { route?: { path: string; methods: Record<string, boolean> } }

const changes = Object.entries(ROUTERS).flatMap(([name, router]) =>
  (router.stack as unknown as Layer[]).flatMap(({ route }) =>
    Object.keys(route?.methods ?? {}).filter((m) => m !== 'get')
      .map((method) => ({ method: method.toUpperCase(), path: `/${name}${route!.path.replace(/:\w+/g, '1')}` }))));

let server: http.Server;
let base: string;
let cookie: string;

before(async () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  _setDatabaseForTests(db);
  ensureAlertSchema();
  const user = UserRepository.create('reader', 'unused-hash', 'user');
  cookie = `gpuviewr_session=${createSession(user.id)}`;
  const app = express();
  app.use(express.json());
  for (const [name, router] of Object.entries(ROUTERS)) app.use(`/${name}`, router);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  closeDatabase();
});

test('a plain account is refused on every route that changes something', async () => {
  assert.ok(changes.length >= 18, `only ${changes.length} routes found: did Express change shape?`);
  const open: string[] = [];
  for (const { method, path } of changes) {
    const res = await fetch(base + path, { method, headers: { cookie } });
    if (res.status !== 403) open.push(`${method} ${path} ${res.status}`);
  }
  assert.deepEqual(open, []);
});

test('and can still read', async () => {
  assert.equal((await fetch(`${base}/alerts/events`, { headers: { cookie } })).status, 200);
});
