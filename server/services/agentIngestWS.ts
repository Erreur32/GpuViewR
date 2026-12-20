// WebSocket ingest path for remote agents (multi-host jalon 3).
//
// Auth model (cf. Docs/MULTI_HOST_PLAN.md §3):
//  - token + host_id arrive as handshake headers (Authorization: Bearer +
//    X-GpuViewR-Host), or as query string params from agents before v0.15
//  - host_id must NOT equal LOCAL_HOST_ID (self-loop guard)
//  - hub looks up the host by id (kind must be 'agent', not 'disabled')
//  - bcrypt.compare against the stored hash
//  - after handshake, the session's host_id is authoritative — any
//    host_id field present in incoming frames is IGNORED to defeat
//    the "compromised agent A publishes as host B" attack
//
// The rate limit (RATE_LIMIT_PER_SEC) is per-session; an offending
// agent gets 1008 Policy Violation and must reconnect with backoff.

import type { IncomingMessage } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import bcrypt from 'bcryptjs';
import { config } from '../config.js';
import { HostsRepo, LOCAL_HOST_ID, type HostRecord } from '../database/models/Host.js';
import { metricsBus } from './_metricsBus.js';
import { logger } from '../utils/logger.js';
import { clientIp } from '../utils/clientIp.js';
import { hostHostname } from '../utils/hostHostname.js';
import type { GpuSample } from './parsers/nvidia.js';
import { tokenFingerprint } from './enrollment.js';
import { agentProcessStore } from './agentProcessStore.js';
import type { GpuProcess } from './_processTypes.js';
import { parseVisibility } from './processVisibility.js';
import { llmConfig } from './llmConfig.js';
import { recordRejection, type RejectionReason } from './agentRejections.js';

const RATE_LIMIT_PER_SEC = 100;
const LAST_SEEN_THROTTLE_MS = 1000;
const PROTOCOL_VER = 1;
/** Largest frame accepted from an agent. A process list with long command
 *  lines stays far below; the ws default (100 MiB) also applied before auth. */
const MAX_FRAME_BYTES = 1024 * 1024;
/** Handshakes whose credentials are being checked at the same time. */
const MAX_PENDING_AUTH = 50;
/** Wrong tokens per caller, host and minute before refusing the upgrade. */
const MAX_AUTH_FAILURES = 30;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const MAX_TRACKED_CALLERS = 1000;
/** Tells an agent that this hub reads the token from the headers. */
const HEADER_AUTH_MARK = 'X-GpuViewR-Auth: header';
/** Cooldown between auto-update pushes to the same host. Stops a hard
 *  crash-loop on the remote (agent crashes → systemd restarts → hello
 *  with same old version → another push) from saturating the WS.
 *  Configurable via AUTO_UPDATE_COOLDOWN_MS env (default 5 min) — bumping
 *  it down to e.g. 60s is useful for testing the v0.6.5 scheduler. */
const AUTO_UPDATE_COOLDOWN_MS = (() => {
  const raw = Number.parseInt(process.env.AUTO_UPDATE_COOLDOWN_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 5 * 60_000;
})();
/** Hard cap on the bundle base64 payload size. Real bundles are
 *  ~215 KB; 2 MB is comfortable headroom and refuses anything absurd
 *  if the build pipeline goes wrong. */
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;

interface HelloFrame {
  type: 'hello';
  host_id: string;
  agent_version?: string;
  protocol_ver?: number;
  hostname?: string;
  install_mode?: 'docker' | 'systemd' | 'windows' | 'macos' | 'unknown';
  capabilities?: { gpu?: boolean; system?: boolean; temps?: boolean; processes?: boolean; ptrace?: string };
  /** v0.13.0+: real hostname + LAN IPv4s (agent/src/collectors/hostIdentity.ts). */
  host_info?: unknown;
}

interface SampleFrame {
  type: 'sample';
  ts_epoch?: number;
  samples: GpuSample[];
}

interface PingFrame {
  type: 'ping';
  ts_epoch?: number;
  host_info?: unknown;
}

interface ProcessFrame {
  type: 'processes';
  ts_epoch?: number;
  processes: GpuProcess[];
  visibility?: unknown;
}

type IncomingFrame = HelloFrame | SampleFrame | PingFrame | ProcessFrame | { type: string; [k: string]: unknown };

/**
 * Look up the host that owns this token + claimed id.
 *
 * Two auth paths:
 *  1. Bootstrap (v0.5+) — token equals config.localAgentBootstrap AND
 *     claimedHostId === LOCAL_HOST_ID. Used by the sidecar agent in
 *     the same docker compose stack. Auto-upserts the local host row
 *     as kind='agent' if missing or migrates a legacy kind='local' row.
 *     Constant-time compare to avoid leaking which envs are set.
 *  2. Regular agent — bcrypt-verify against host.token_hash, enrolled
 *     beforehand via Settings → Hosts. Bcrypt comparison is per-
 *     handshake (typically once per agent restart); LRU cache lives
 *     in MULTI_HOST_PLAN.md §13.1.1 if scale ever needs it.
 *
 * On failure the reason is returned (never the offending token) so the
 * caller can log/track it for the "rejected connections" surface
 * without ever persisting a secret.
 */
export interface AuthOutcome { host: HostRecord | null; reason?: RejectionReason }

export async function authenticateAgent(token: string, claimedHostId: string): Promise<AuthOutcome> {
  if (!token || !claimedHostId) return { host: null, reason: 'missing_credentials' };

  // Bootstrap path: only valid for LOCAL_HOST_ID + when the hub has a
  // LOCAL_AGENT_BOOTSTRAP configured (aggregator-only deployments
  // leave it empty, which disables the sidecar enrollment entirely).
  if (claimedHostId === LOCAL_HOST_ID) {
    if (!config.localAgentBootstrap) return { host: null, reason: 'unknown_host' };
    if (!constantTimeEqual(token, config.localAgentBootstrap)) return { host: null, reason: 'bad_token' };
    return { host: upsertLocalSidecarHost() };
  }

  const host = HostsRepo.findById(claimedHostId);
  if (host?.kind !== 'agent' || !host.token_hash) return { host: null, reason: 'unknown_host' };
  if (host.status === 'disabled') return { host: null, reason: 'disabled' };
  if (hasKnownToken(host, token)) return { host };
  const ok = await bcrypt.compare(token, host.token_hash);
  if (!ok) return { host: null, reason: 'bad_token' };
  // Deleted, disabled or rotated while bcrypt was running: read it again.
  const current = HostsRepo.findById(claimedHostId);
  if (!current) return { host: null, reason: 'unknown_host' };
  if (current.status === 'disabled') return { host: null, reason: 'disabled' };
  if (current.token_hash !== host.token_hash) return { host: null, reason: 'bad_token' };
  HostsRepo.setTokenFingerprint(current.id, tokenFingerprint(token, host.token_hash));
  return { host: current };
}

function hasKnownToken(host: HostRecord, token: string): boolean {
  if (!host.token_hash || !host.token_fp) return false;
  return constantTimeEqual(tokenFingerprint(token, host.token_hash), host.token_fp);
}

/** The right token, checked without bcrypt. Such a caller skips the limits
 *  below: wrong tokens sent from its address, even under its own host id,
 *  must never keep a good agent out. */
function presentsKnownToken(req: IncomingMessage): boolean {
  const { token, hostId } = readCredentials(req);
  if (!token) return false;
  if (hostId === LOCAL_HOST_ID) return config.localAgentBootstrap !== '' && constantTimeEqual(token, config.localAgentBootstrap);
  const host = HostsRepo.findById(hostId);
  return host !== undefined && hasKnownToken(host, token);
}

/** Ensures the local-host row exists as kind='agent' for the sidecar.
 *  Handles three states:
 *    - Row absent          → INSERT.
 *    - kind='local' legacy → migrate kind to 'agent' (v0.4 → v0.5).
 *    - kind='agent' already → no-op, return it.
 *  Idempotent — called on every successful sidecar handshake. */
function upsertLocalSidecarHost(): HostRecord {
  const existing = HostsRepo.findById(LOCAL_HOST_ID);
  const hostname = hostHostname();
  if (!existing) {
    HostsRepo.insert({
      id: LOCAL_HOST_ID,
      label: hostname,
      hostname,
      kind: 'agent',
      token_hash: null,   // bootstrap token isn't bcrypt-hashed; auth happens via shared-secret compare
      capabilities: JSON.stringify({ gpu: true, system: false, temps: false, processes: true }),
      agent_version: null,
      status: 'online',
    });
    logger.success('agent', `Auto-enrolled sidecar agent: ${LOCAL_HOST_ID} (label=${hostname})`);
    return HostsRepo.findById(LOCAL_HOST_ID)!;
  }
  if (existing.kind !== 'agent') {
    HostsRepo.update(LOCAL_HOST_ID, { ...existing, kind: 'agent' });
    logger.info('agent', `Migrated legacy 'local' host (kind=${existing.kind}) to kind='agent' for v0.5 sidecar.`);
    return HostsRepo.findById(LOCAL_HOST_ID)!;
  }
  return existing;
}

/** Constant-time string compare. Avoids leaking the bootstrap secret
 *  through string-length / early-exit timing differences. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a.codePointAt(i) ?? 0) ^ (b.codePointAt(i) ?? 0);
  return diff === 0;
}

function safeSend(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    logger.warn('agent', 'send failed:', (err as Error).message);
  }
}

// ── Auto-update push (v0.5.3+) ──────────────────────────────────────
//
// The hub holds the canonical agent.mjs (the same file served at
// /agent.mjs for bare-metal bootstraps). On a successful hello from
// an agent that has opted into auto-update, the hub pushes that bundle
// down the existing WS so the agent can self-replace and restart.
//
// We cache the bundle + its SHA256 once at boot. The bundle changes
// only on hub upgrade (image rebuild) so re-reading the file on every
// hello would be pure waste.
//
// Security note: the WS is already authenticated (bcrypt token or
// bootstrap shared-secret), so a connected agent already trusts the
// hub. Adding binary-replace authority on top is still a meaningful
// escalation though, which is why auto_update is opt-in per host
// (default 0) and Docker hosts are skipped entirely (their bundle
// lives in the read-only image layer, can't be replaced from inside).

const __filename = fileURLToPath(import.meta.url);
const BUNDLE_PATH = path.resolve(path.dirname(__filename), '..', '..', 'agent', 'dist', 'agent.mjs');

/** `signature` is null on a hub built without the release key: agents from
 *  v0.18 refuse such a bundle. */
interface CachedBundle { base64: string; sha256: string; size: number; version: string; signature: string | null }
let cachedBundle: CachedBundle | null = null;
/** In-memory per-host throttle: last push timestamp. Resets on hub
 *  restart, which is exactly what we want — a fresh hub means a fresh
 *  bundle, so re-pushing right away is correct behaviour. */
const lastPushedAtMs = new Map<string, number>();

/** Live WebSocket registry, keyed by canonical host_id (set after auth).
 *  Lets the REST API push agent_update frames out-of-band — without it,
 *  the only path to send is the closure inside handleConnection. Cleared
 *  on close so a stale socket can't accidentally receive a push.
 *  Exported so the v0.6.5 auto-update scheduler can iterate connected
 *  hosts without re-implementing the auth/lifecycle bookkeeping here. */
export const liveAgentSockets = new Map<string, WebSocket>();

/** Populate lastPushedAtMs from the DB at boot so the cooldown survives
 *  hub restarts. Without this, a hub bounce immediately re-pushes the
 *  same bundle on every reconnect (one push per agent), which on a fleet
 *  of N hosts means N × bundle_size egress for nothing. Called once
 *  during setupAgentIngestWS. */
function bootstrapCooldownFromDb(): void {
  let restored = 0;
  for (const h of HostsRepo.list()) {
    if (h.last_update_pushed_at) {
      lastPushedAtMs.set(h.id, h.last_update_pushed_at * 1000);
      restored++;
    }
  }
  if (restored > 0) logger.info('agent', `Auto-update cooldown bootstrapped from DB: ${restored} host(s)`);
}

/** Written next to the bundle by `agent/scripts/sign.mjs check`, in the image build. */
function readBundleSignature(sha256: string, hubVersion: string): string | null {
  try {
    const sig = JSON.parse(fs.readFileSync(`${BUNDLE_PATH}.sig`, 'utf8')) as Record<string, unknown>;
    return sig.sha256 === sha256 && sig.version === hubVersion && typeof sig.signature === 'string' ? sig.signature : null;
  } catch {
    return null;
  }
}

function loadBundle(hubVersion: string): CachedBundle | null {
  if (cachedBundle) return cachedBundle;
  if (!fs.existsSync(BUNDLE_PATH)) {
    logger.warn('agent', `Auto-update unavailable: bundle missing at ${BUNDLE_PATH}`);
    return null;
  }
  const buf = fs.readFileSync(BUNDLE_PATH);
  if (buf.length > MAX_BUNDLE_BYTES) {
    logger.warn('agent', `Auto-update disabled: bundle ${buf.length}B > cap ${MAX_BUNDLE_BYTES}B`);
    return null;
  }
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const signature = readBundleSignature(sha256, hubVersion);
  cachedBundle = { base64: buf.toString('base64'), sha256, size: buf.length, version: hubVersion, signature };
  if (!signature) logger.warn('agent', 'Agent bundle not signed: agents from v0.18 will refuse updates from this hub');
  logger.info('agent', `Auto-update bundle cached: ${buf.length}B, sha256=${sha256.slice(0, 12)}…, version=${hubVersion}`);
  return cachedBundle;
}

/** True when the agent declared a version we know is older than the
 *  hub. Same semver-ish rules as the frontend's isAgentOutdated —
 *  intentionally simple: major.minor.patch numeric compare, prerelease
 *  suffixes stripped, unparseable → false (don't push). */
function isOlder(agentVer: string | null, hubVer: string): boolean {
  if (!agentVer) return false;
  const parse = (v: string): [number, number, number] | null => {
    let clean = v;
    if (clean.startsWith('v')) clean = clean.slice(1);
    const dashAt = clean.indexOf('-');
    if (dashAt >= 0) clean = clean.slice(0, dashAt);
    const parts = clean.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
    return [parts[0], parts[1], parts[2]];
  };
  const a = parse(agentVer); const h = parse(hubVer);
  if (!a || !h) return false;
  if (a[0] !== h[0]) return a[0] < h[0];
  if (a[1] !== h[1]) return a[1] < h[1];
  return a[2] < h[2];
}

/** Force-push the current agent bundle to a connected host. Bypasses
 *  the opt-in (auto_update) and version (isOlder) and cooldown gates —
 *  this is the admin's "do it now" button — but keeps the install-mode
 *  guard: Docker agents have a read-only bundle baked in the image,
 *  pushing to them is pointless and would just confuse the agent.
 *
 *  Returns a discriminated union the route handler can map to HTTP
 *  status codes — no thrown errors, so the REST surface stays predictable.
 */
export function forceAgentUpdate(
  hostId: string,
  hubVersion: string,
): { ok: true; version: string; size: number } | { ok: false; reason: string; status: number } {
  const host = HostsRepo.findById(hostId);
  if (!host) return { ok: false, reason: 'host not found', status: 404 };
  if (host.kind !== 'agent') return { ok: false, reason: 'not an agent host', status: 400 };
  // Auto-update works on systemd (Linux), windows (launcher.ps1
  // supervisor swaps .pending into place on next iteration), and macos
  // (LaunchAgent KeepAlive relaunches after the same atomic-rename path
  // as Linux — cf. Docs/MACOS_AGENT.md §8.2). Docker can't rewrite a
  // baked-in bundle; 'unknown' is legacy / dev runs.
  if (host.install_mode !== 'systemd' && host.install_mode !== 'windows' && host.install_mode !== 'macos') {
    return { ok: false, reason: `force-update only supported on systemd/windows/macos hosts (install_mode=${host.install_mode ?? 'unknown'})`, status: 400 };
  }
  const ws = liveAgentSockets.get(hostId);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return { ok: false, reason: 'agent not connected', status: 409 };
  }
  if (refusesHubUpdates(host)) {
    return { ok: false, reason: 'this machine refuses updates from the hub (AGENT_HUB_UPDATES=0)', status: 409 };
  }
  const bundle = loadBundle(hubVersion);
  if (!bundle) return { ok: false, reason: 'bundle unavailable on this hub', status: 503 };

  // Manual triggers still update the cooldown timestamp so the
  // post-restart hello doesn't immediately re-push on top of itself.
  const nowMs = Date.now();
  lastPushedAtMs.set(hostId, nowMs);
  logger.info(
    'agent',
    `Force-update push → ${host.id} (label=${host.label}, ${host.agent_version ?? '?'} → ${hubVersion}, ${bundle.size}B)`,
  );
  safeSend(ws, {
    type: 'agent_update',
    target_version: hubVersion,
    sha256: bundle.sha256,
    size: bundle.size,
    bundle_b64: bundle.base64,
    signature: bundle.signature,
  });
  // Persist for the UI tooltip + cooldown survival across hub restarts.
  HostsRepo.update(hostId, {
    last_update_pushed_at: Math.floor(nowMs / 1000),
    last_update_pushed_version: hubVersion,
  });
  return { ok: true, version: hubVersion, size: bundle.size };
}

/** Re-sends the LLM config to connected agents after a change: one host,
 *  or every agent when `hostId` is omitted (global rules). */
export function pushLlmConfig(hostId?: string): void {
  for (const [id, ws] of liveAgentSockets) {
    if (hostId === undefined || id === hostId) safeSend(ws, llmConfig.frameFor(id));
  }
}

/** Why an admin action cuts a live agent. 4003 is reversible (the agent
 *  keeps retrying); 4001 is what its next handshake would get anyway. */
const DISCONNECT_CLOSE = {
  disabled: [4003, 'Host disabled by admin'],
  removed: [4001, 'Host removed'],
  rotated: [4001, 'Token rotated'],
} as const;

/** Force-closes a connected agent after it was disabled, deleted or had its
 *  token rotated: the token is only checked at the handshake. Returns false
 *  if the agent wasn't connected. The socket leaves the registry at once, so
 *  frames sent by an agent that ignores the close are dropped. */
export function disconnectAgent(hostId: string, why: keyof typeof DISCONNECT_CLOSE): boolean {
  const ws = liveAgentSockets.get(hostId);
  if (!ws) return false;
  liveAgentSockets.delete(hostId);
  if (ws.readyState !== WebSocket.OPEN) return false;
  const [code, reason] = DISCONNECT_CLOSE[why];
  ws.close(code, reason);
  return true;
}

/** The machine's own setting (AGENT_HUB_UPDATES=0), declared in hello. The
 *  agent enforces it; this only avoids pushing a bundle for nothing. */
function refusesHubUpdates(host: HostRecord): boolean {
  if (!host.capabilities) return false;
  try {
    const caps = JSON.parse(host.capabilities) as { hub_updates?: unknown } | null;
    return caps?.hub_updates === false;
  } catch {
    return false;
  }
}

/** Exported so the v0.6.5 scheduler (server/services/agentUpdateScheduler.ts)
 *  can re-use the exact same gate logic on its periodic tick — no risk of
 *  the scheduler and the welcome-time path drifting apart. */
export function maybePushAutoUpdate(ws: WebSocket, host: HostRecord, hubVersion: string): void {
  // Gate 1: opt-in.
  if (!host.auto_update) return;
  // Gate 2: bare-metal only — Docker agents can't rewrite a baked-in
  // bundle. The 'unknown' bucket (legacy agents, dev runs) is also
  // skipped: better to surface the manual pill than push to something
  // we can't reliably restart. 'windows' is allowed: launcher.ps1
  // supervises node + atomically swaps agent.mjs.pending on the next
  // iteration of its while-loop (same effective semantics as systemd's
  // ExecStart restart, ~5 s downtime). 'macos' is allowed: LaunchAgent
  // KeepAlive relaunches node within ~1s of the agent's own exit(0),
  // same atomic-rename path as systemd (cf. Docs/MACOS_AGENT.md §8.2).
  if (host.install_mode !== 'systemd' && host.install_mode !== 'windows' && host.install_mode !== 'macos') return;
  if (refusesHubUpdates(host)) return;
  // Gate 3: outdated.
  if (!isOlder(host.agent_version, hubVersion)) return;
  // Gate 4: cooldown — protect against crash-loop amplification.
  const lastAt = lastPushedAtMs.get(host.id) ?? 0;
  if (Date.now() - lastAt < AUTO_UPDATE_COOLDOWN_MS) {
    logger.info('agent', `Auto-update skipped for ${host.id}: cooldown active`);
    return;
  }
  const bundle = loadBundle(hubVersion);
  if (!bundle) return;
  const nowMs = Date.now();
  lastPushedAtMs.set(host.id, nowMs);
  logger.info(
    'agent',
    `Auto-update push → ${host.id} (label=${host.label}, ${host.agent_version} → ${hubVersion}, ${bundle.size}B)`,
  );
  safeSend(ws, {
    type: 'agent_update',
    target_version: hubVersion,
    sha256: bundle.sha256,
    size: bundle.size,
    bundle_b64: bundle.base64,
    signature: bundle.signature,
  });
  // Persist for the UI tooltip + cooldown survival across hub restarts.
  HostsRepo.update(host.id, {
    last_update_pushed_at: Math.floor(nowMs / 1000),
    last_update_pushed_version: hubVersion,
  });
}

/**
 * Returns the WSS in noServer mode. The HTTP `upgrade` event is
 * dispatched centrally in index.ts (see gpuStreamWS for the rationale).
 */
export function setupAgentIngestWS(hubVersion: string): WebSocketServer {
  // Bootstrap cooldown map BEFORE the WSS starts accepting connections.
  // Otherwise a fast-reconnecting agent could welcome+isOlder before
  // we'd loaded its last_update_pushed_at, and we'd re-push the bundle
  // for free.
  bootstrapCooldownFromDb();

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    verifyClient: ({ req }, done) => {
      if (presentsKnownToken(req)) return done(true);
      if (pendingAuth >= MAX_PENDING_AUTH) return done(false, 503, 'Busy');
      if (tooManyFailures(callerKey(req))) return done(false, 429, 'Too Many Requests');
      done(true);
    },
  });
  wss.on('headers', (headers) => headers.push(HEADER_AUTH_MARK));

  wss.on('connection', (ws, req) => {
    handleConnection(ws, req, hubVersion).catch((err) => {
      logger.error('agent', 'connection handler crashed:', (err as Error).message);
      try { ws.close(1011, 'server error'); } catch { /* ignore */ }
    });
  });

  logger.success('agent', 'Agent WebSocket ready on /agent');
  return wss;
}

let pendingAuth = 0;
const authFailures = new Map<string, { count: number; since: number }>();

/** Address and claimed host: agents behind one proxy or NAT must not lock
 *  each other out. */
function callerKey(req: IncomingMessage): string {
  return `${clientIp(req)}|${readCredentials(req).hostId}`;
}

function tooManyFailures(key: string): boolean {
  const entry = authFailures.get(key);
  if (!entry) return false;
  if (Date.now() - entry.since > AUTH_FAILURE_WINDOW_MS) {
    authFailures.delete(key);
    return false;
  }
  return entry.count >= MAX_AUTH_FAILURES;
}

function countFailure(key: string): void {
  const now = Date.now();
  const entry = authFailures.get(key);
  if (entry && now - entry.since <= AUTH_FAILURE_WINDOW_MS) {
    entry.count++;
    return;
  }
  // Insertion order: the first key is the oldest window.
  if (authFailures.size >= MAX_TRACKED_CALLERS) {
    const oldest = authFailures.keys().next().value;
    if (oldest !== undefined) authFailures.delete(oldest);
  }
  authFailures.delete(key);
  authFailures.set(key, { count: 1, since: now });
}

/** Credentials of a handshake: headers first, query string for agents
 *  before v0.15. */
function readCredentials(req: IncomingMessage): { token: string; hostId: string } {
  const authz = req.headers.authorization ?? '';
  const hostHeader = req.headers['x-gpuviewr-host'];
  if (authz.startsWith('Bearer ') && typeof hostHeader === 'string') {
    return { token: authz.slice('Bearer '.length).trim(), hostId: hostHeader };
  }
  const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
  return { token: query.get('token') ?? '', hostId: query.get('host_id') ?? '' };
}

/** Throttles the actual log line per (ip, host_id) pair so a fast
 *  reconnect loop from an unauthenticated caller can't flood
 *  `docker compose logs hub`. Every attempt is still recorded in the
 *  rejected-attempts ring buffer regardless of this throttle — that's
 *  cheap bounded array bookkeeping, not a log write. */
const lastRejectionWarnAt = new Map<string, number>();
const REJECTION_WARN_THROTTLE_MS = 30_000;

function warnRejectionThrottled(ip: string, hostId: string, reason: RejectionReason): void {
  const key = `${ip}|${hostId}`;
  const now = Date.now();
  const last = lastRejectionWarnAt.get(key) ?? 0;
  if (now - last < REJECTION_WARN_THROTTLE_MS) return;
  if (lastRejectionWarnAt.size >= MAX_TRACKED_CALLERS) lastRejectionWarnAt.clear();
  lastRejectionWarnAt.set(key, now);
  logger.warn('agent', `Rejected connection from ${ip} (host_id=${hostId || '-'}, reason=${reason})`);
}

async function handleConnection(ws: WebSocket, req: IncomingMessage, hubVersion: string): Promise<void> {
  // Before anything async: an 'error' without a listener (bad frame,
  // frame too large) would take the whole hub down, even before auth.
  let authenticatedId: string | null = null;
  ws.on('error', (err) => {
    if (authenticatedId) logger.warn('agent', `Socket error from ${authenticatedId}:`, err.message);
    else logger.debug('agent', 'Socket error before authentication:', err.message);
  });

  const { token, hostId: claimedHostId } = readCredentials(req);
  pendingAuth++;
  let auth: AuthOutcome;
  try {
    auth = await authenticateAgent(token, claimedHostId);
  } finally {
    pendingAuth--;
  }
  if (!auth.host) {
    const ip = clientIp(req);
    const reason = auth.reason ?? 'unknown_host';
    // Only a known host costs a bcrypt compare: that is what gets limited.
    if (reason === 'bad_token') countFailure(callerKey(req));
    // Caller-supplied, and it lands in the logs and the API.
    const shownHostId = claimedHostId.slice(0, 64).replace(/[^\w.-]/g, '?');
    recordRejection({ ip, host_id: shownHostId || '(empty)', reason });
    warnRejectionThrottled(ip, shownHostId, reason);
    // 'disabled' gets the same code as the live force-disconnect (4003)
    // instead of the generic 4001 — an admin toggle is reversible at any
    // time, unlike a bad/rotated token, so the agent must tell these
    // apart to know whether giving up permanently is ever appropriate.
    ws.close(reason === 'disabled' ? 4003 : 4001, reason === 'disabled' ? 'Host disabled by admin' : 'Unauthorized');
    return;
  }
  const host = auth.host;
  // Gone while its credentials were checked: 'close' has already fired.
  if (ws.readyState !== WebSocket.OPEN) return;
  authenticatedId = host.id;

  logger.success('agent', `Agent connected: ${host.id} (label=${host.label})`);
  HostsRepo.setRemoteAddr(host.id, normalizeRemoteAddr(clientIp(req)));

  // Replace any previous socket for this host_id. A reconnect from the
  // same agent (e.g. after `systemctl restart`) hits this path before
  // the old socket's 'close' has fired, so eviction by id is the safe
  // ordering — last writer wins, matches what the agent expects.
  const previous = liveAgentSockets.get(host.id);
  if (previous && previous !== ws) {
    try { previous.close(1000, 'replaced by new connection'); } catch { /* ignore */ }
  }
  liveAgentSockets.set(host.id, ws);

  safeSend(ws, { type: 'welcome', hub_version: hubVersion, protocol_ver: PROTOCOL_VER, tick_ms: 1000 });
  // LLM naming rules + per-host endpoints (Settings > LLM). Older agents
  // ignore the frame.
  safeSend(ws, llmConfig.frameFor(host.id));

  HostsRepo.markSeen(host.id);
  metricsBus.emit('host_status', {
    host_id: host.id,
    status: 'online',
    last_seen: Math.floor(Date.now() / 1000),
  });

  let lastSeenWroteAt = Date.now();
  const messageWindow: number[] = [];
  // Throttle the rate-limit warning: a single misbehaving agent can
  // emit hundreds of frames in the same event-loop tick before the
  // close round-trips, and every one triggered a warn line. Log once,
  // close, move on.
  let rateLimitWarned = false;

  ws.on('message', (data) => {
    // Replaced or cut by an admin action: the close may still be pending.
    if (liveAgentSockets.get(host.id) !== ws) return;
    const now = Date.now();

    messageWindow.push(now);
    while (messageWindow.length > 0 && now - messageWindow[0] > 1000) messageWindow.shift();
    if (messageWindow.length > RATE_LIMIT_PER_SEC) {
      if (!rateLimitWarned) {
        rateLimitWarned = true;
        logger.warn('agent', `Rate limit exceeded for ${host.id} (${messageWindow.length} frames/s > ${RATE_LIMIT_PER_SEC}), closing`);
      }
      ws.close(1008, 'Rate limit exceeded');
      return;
    }

    let frame: IncomingFrame;
    try {
      frame = JSON.parse(data.toString()) as IncomingFrame;
    } catch {
      logger.warn('agent', `Bad JSON from ${host.id}`);
      return;
    }

    dispatchFrame(ws, host, frame, hubVersion);

    if (now - lastSeenWroteAt > LAST_SEEN_THROTTLE_MS) {
      HostsRepo.markSeen(host.id);
      lastSeenWroteAt = now;
    }
  });

  ws.on('close', (code, reason) => {
    const reasonStr = reason.toString('utf8');
    logger.info('agent', `Agent disconnected: ${host.id} (label=${host.label}, code=${code}, reason=${reasonStr || '-'})`);
    // Only un-register if WE are still the registered socket — a
    // reconnect that landed BEFORE this close fired has already
    // overwritten the slot, and clearing it here would orphan the
    // newly-connected session.
    if (liveAgentSockets.get(host.id) === ws) liveAgentSockets.delete(host.id);
    // Don't flip offline here — the watchdog handles transient drops
    // so a 200ms blip during reconnect doesn't toggle the UI dot.
  });
}

function dispatchFrame(ws: WebSocket, host: HostRecord, frame: IncomingFrame, hubVersion: string): void {
  switch (frame.type) {
    case 'hello':
      handleHello(ws, host, frame as HelloFrame, hubVersion);
      return;
    case 'sample':
      handleSample(host, frame as SampleFrame);
      return;
    case 'ping':
      applyHostInfo(host.id, (frame as PingFrame).host_info);
      safeSend(ws, { type: 'pong', ts_epoch: Math.floor(Date.now() / 1000) });
      return;
    case 'processes':
      handleProcesses(host, frame as ProcessFrame);
      return;
    case 'system':
    case 'temps':
      // Reserved for jalon 5+. Accept as heartbeat (already drove
      // the throttled markSeen above) but don't dispatch on the bus yet.
      return;
    default:
      logger.warn('agent', `Unknown frame type from ${host.id}: ${frame.type}`);
  }
}

function handleProcesses(host: HostRecord, frame: ProcessFrame): void {
  if (!Array.isArray(frame.processes)) return;
  // Empty list is a legitimate signal ("no GPU processes right now") —
  // we keep it so a stale snapshot clears as soon as the host idles.
  const visibility = parseVisibility(frame.visibility);
  agentProcessStore.set(host.id, {
    ts: frame.ts_epoch ?? Math.floor(Date.now() / 1000),
    processes: frame.processes,
    ...(visibility ? { visibility } : {}),
  });
  metricsBus.emit('processes', { host_id: host.id, processes: frame.processes });
}

function handleHello(ws: WebSocket, host: HostRecord, frame: HelloFrame, hubVersion: string): void {
  if (frame.host_id !== host.id) {
    // Session was authenticated; the frame's host_id mismatch is
    // either a bug in the agent or an attempt to confuse the hub.
    // Log + ignore — don't tear down the session.
    logger.warn('agent', `hello: claimed ${frame.host_id} but session is ${host.id}`);
    return;
  }
  const caps = frame.capabilities ? JSON.stringify(frame.capabilities) : null;
  // host_info (v0.13.0+ agents) owns the hostname; older agents send
  // only `hostname`, often the container id or null.
  const withInfo = applyHostInfo(host.id, frame.host_info);
  // install_mode: only overwrite when the agent declares it. A NULL
  // payload (pre-v0.5.3 agent) leaves the DB column alone, so we don't
  // wipe a previously-recorded mode on protocol downgrade.
  HostsRepo.update(host.id, {
    ...(withInfo ? {} : { hostname: frame.hostname ?? host.hostname }),
    agent_version: frame.agent_version ?? host.agent_version,
    install_mode: frame.install_mode ?? host.install_mode,
    capabilities: caps ?? host.capabilities,
    protocol_ver: frame.protocol_ver ?? host.protocol_ver,
  });
  // Re-read with the freshly-merged values: maybePushAutoUpdate gates
  // on install_mode + agent_version, both of which may have just been
  // populated by this hello (a v0.5.3+ remote that's connecting for
  // the first time after upgrade has them in `frame`, not in `host`).
  const refreshed = HostsRepo.findById(host.id);
  if (refreshed) maybePushAutoUpdate(ws, refreshed, hubVersion);
}

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const MAX_HOST_IPS = 16;

/** Validated host_info from an agent frame, or null when absent/malformed.
 *  The agent is authenticated but its payload still lands in the API. */
export function parseHostInfo(raw: unknown): { hostname: string | null; ips: string[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { hostname, ips } = raw as { hostname?: unknown; ips?: unknown };
  if (!Array.isArray(ips)) return null;
  const cleanIps = [...new Set(ips.filter((ip): ip is string => typeof ip === 'string' && IPV4_RE.test(ip)))].slice(0, MAX_HOST_IPS);
  const name = typeof hostname === 'string' ? hostname.trim() : '';
  const cleanName = name && name.length <= 253 && !/[\s\p{Cc}]/u.test(name) ? name : null;
  return { hostname: cleanName, ips: cleanIps };
}

/** Hub's own hostname when it is a real one (not a container id). */
function hubRealHostname(): string | null {
  const name = hostHostname();
  return /^[0-9a-f]{12}$/.test(name) ? null : name;
}

/** Stores host_info; true when the frame carried a valid one. The
 *  sidecar agent may lack the /etc/hostname mount the hub has. */
function applyHostInfo(hostId: string, raw: unknown): boolean {
  const info = parseHostInfo(raw);
  if (!info) return false;
  const hostname = info.hostname ?? (hostId === LOCAL_HOST_ID ? hubRealHostname() : null);
  HostsRepo.setIdentity(hostId, hostname, info.ips);
  return true;
}

/** `::ffff:192.168.1.5` -> `192.168.1.5`; null when not an IP (the
 *  X-Forwarded-For value is caller-supplied and lands in the API). */
export function normalizeRemoteAddr(addr: string): string | null {
  const ip = addr.startsWith('::ffff:') && IPV4_RE.test(addr.slice(7)) ? addr.slice(7) : addr;
  return isIP(ip) ? ip : null;
}

function handleSample(host: HostRecord, frame: SampleFrame): void {
  if (!Array.isArray(frame.samples) || frame.samples.length === 0) return;
  // The session host_id is authoritative — any host_id in the frame
  // payload is dropped on the floor. Security invariant (§3 of plan).
  metricsBus.emit('sample', { host_id: host.id, samples: frame.samples });
}
