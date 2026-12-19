// Multi-host registry API. All endpoints require auth; mutating ones
// also require admin. The enrollment endpoint is the only place the
// plaintext token ever exists — it's returned ONCE, then only the
// bcrypt hash is on disk and no further read can recover it.

import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { HostsRepo, LOCAL_HOST_ID, type HostRecord, type HostStatus } from '../database/models/Host.js';
import { forceAgentUpdate, disconnectAgent } from '../services/agentIngestWS.js';
import { metricsBus } from '../services/_metricsBus.js';
import { listRejections, clearRejections } from '../services/agentRejections.js';

// Same lookup as server/index.ts readVersion(). Kept local so the
// force-update handler stays self-contained and doesn't import from
// index.ts (which would tangle the boot graph).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
function readHubVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const SALT_ROUNDS = 10;
const TOKEN_PREFIX = 'gpvr_';
const LABEL_MAX = 64;

function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

type PublicHost = Omit<HostRecord, 'token_hash'>;

function stripSensitive(h: HostRecord): PublicHost {
  const { token_hash: _omit, ...rest } = h;
  return rest;
}

const router = Router();

router.use(requireAuth);

// -------- Read endpoints (any authenticated user) --------

router.get('/', (_req, res) => {
  // `now` lets the UI measure the hub-vs-browser clock offset and shift
  // every hub-stamped last_seen into the browser's own clock before
  // comparing with Date.now(). See clockOffsetS in src/store/hostsStore.ts.
  res.json({ hosts: HostsRepo.list().map(stripSensitive), now: Math.floor(Date.now() / 1000) });
});

// Must be registered before `/:id` — otherwise Express would swallow
// this path as a host-id lookup for a host literally named "rejected".
router.get('/rejected', (_req, res) => {
  res.json({ attempts: listRejections() });
});

router.get('/:id', (req, res) => {
  const host = HostsRepo.findById(req.params.id);
  if (!host) return res.status(404).json({ error: 'Not found' });
  res.json({ host: stripSensitive(host) });
});

router.get('/:id/status', (req, res) => {
  const host = HostsRepo.findById(req.params.id);
  if (!host) return res.status(404).json({ error: 'Not found' });
  const now = Math.floor(Date.now() / 1000);
  res.json({
    id: host.id,
    status: host.status,
    last_seen: host.last_seen,
    lag_seconds: host.last_seen ? Math.max(0, now - host.last_seen) : null,
  });
});

// -------- Mutating endpoints (admin only) --------

router.use(requireAdmin);

router.post('/', (req, res) => {
  void handleEnroll(req, res);
});

async function handleEnroll(req: Request, res: Response): Promise<void> {
  const labelRaw = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  if (labelRaw.length === 0 || labelRaw.length > LABEL_MAX) {
    res.status(400).json({ error: `label required (1-${LABEL_MAX} chars)` });
    return;
  }
  const id = randomUUID();
  const token = generateToken();
  const token_hash = await bcrypt.hash(token, SALT_ROUNDS);
  const host = HostsRepo.insert({
    id,
    label: labelRaw,
    kind: 'agent',
    token_hash,
    status: 'pending',
  });
  res.status(201).json({
    host: stripSensitive(host),
    token, // shown once — caller MUST copy now
  });
}

type HostPatch = Partial<Omit<HostRecord, 'id' | 'enrolled_at'>>;

/** null clears the override so the UI falls back to the index-based
 *  palette (FleetChart.tsx's hostColor()). Otherwise a strict #rrggbb hex
 *  string: the value is used directly as a CSS color on the client, so
 *  validating the shape here keeps the DB from ever holding something
 *  that isn't safe to drop straight into a style attribute. */
function isHostColor(color: unknown): color is string | null {
  return color === null || (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color));
}

/** Validates the editable fields of a PATCH body. Returns the patch, or
 *  the 400 message for the first invalid field. */
function parseHostPatch(body: Record<string, unknown> | undefined): { patch: HostPatch } | { error: string } {
  const patch: HostPatch = {};
  if (typeof body?.label === 'string') {
    const l = body.label.trim();
    if (l.length === 0 || l.length > LABEL_MAX) return { error: `label (1-${LABEL_MAX} chars)` };
    patch.label = l;
  }
  if (typeof body?.status === 'string') {
    const allowed: HostStatus[] = ['pending', 'online', 'offline', 'disabled'];
    if (!allowed.includes(body.status as HostStatus)) {
      return { error: `status must be one of ${allowed.join(', ')}` };
    }
    patch.status = body.status as HostStatus;
  }
  if (body?.auto_update !== undefined) {
    // Accept boolean from the UI; stored as 0/1 because SQLite has no
    // native bool. Reject any other shape so a fat-fingered PATCH
    // can't insert a string here.
    if (typeof body.auto_update !== 'boolean') return { error: 'auto_update must be a boolean' };
    patch.auto_update = body.auto_update ? 1 : 0;
  }
  if (body?.color !== undefined) {
    if (!isHostColor(body.color)) return { error: 'color must be a #rrggbb hex string or null' };
    patch.color = body.color;
  }
  return { patch };
}

router.patch('/:id', (req, res) => {
  if (req.params.id === LOCAL_HOST_ID) {
    return res.status(400).json({ error: 'cannot modify local host' });
  }
  const parsed = parseHostPatch(req.body);
  if ('error' in parsed) return res.status(400).json({ error: parsed.error });
  const { patch } = parsed;
  const updated = HostsRepo.update(req.params.id, patch);
  if (!updated) return res.status(404).json({ error: 'Not found' });
  if (patch.status) {
    // Cuts an already-connected agent immediately instead of waiting for
    // it to notice the rejected auth on its own reconnect cycle, and
    // pushes the new dot color to every connected browser right away.
    if (patch.status === 'disabled') disconnectAgent(updated.id, 'disabled');
    metricsBus.emit('host_status', { host_id: updated.id, status: patch.status, last_seen: updated.last_seen });
  }
  res.json({ host: stripSensitive(updated) });
});

router.post('/:id/rotate-token', (req, res) => {
  void handleRotate(req, res);
});

async function handleRotate(req: Request, res: Response): Promise<void> {
  // Cast to string: express's untyped Request<> generic widens req.params
  // to string|string[] when used outside an inline router handler. Same
  // workaround as in routes/alerts.ts handlers.
  const idParam = req.params.id as string;
  if (idParam === LOCAL_HOST_ID) {
    res.status(400).json({ error: 'local host has no token' });
    return;
  }
  const cur = HostsRepo.findById(idParam);
  if (!cur) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (cur.kind !== 'agent') {
    res.status(400).json({ error: 'not an agent host' });
    return;
  }
  const token = generateToken();
  const token_hash = await bcrypt.hash(token, SALT_ROUNDS);
  HostsRepo.update(cur.id, { token_hash });
  disconnectAgent(cur.id, 'rotated');
  // Return <host_id>.<token> so the rotated value is install-script
  // compatible out of the box — matches the enroll modal's bundle
  // format. The bcrypt hash is still computed on the raw secret half;
  // the host_id prefix is just for UX (install.sh splits on the dot).
  res.json({ token: `${cur.id}.${token}` });
}

/** Force-push the current hub bundle to a connected systemd agent.
 *  Bypasses the auto_update opt-in, the version compare, AND the 5-min
 *  cooldown — this is the admin's "do it now" override. Keeps the
 *  install_mode=systemd guard because Docker bundles are baked into a
 *  read-only image layer and can't be live-replaced.
 *
 *  Returns
 *    200 { ok: true, version, size }   on success
 *    400 not an agent / not systemd
 *    404 host not found
 *    409 agent not currently connected, or it refuses hub updates
 *    503 bundle missing on this hub (build pipeline issue)
 */
router.post('/:id/force-update', (req, res) => {
  const result = forceAgentUpdate(req.params.id, readHubVersion());
  // Strict equality on the discriminant — `!result.ok` is correct in
  // strict mode but TS narrowing under the express Response-returning
  // pattern occasionally widens it back; the literal compare guarantees
  // the narrow lands.
  if (result.ok === false) {
    return res.status(result.status).json({ error: result.reason });
  }
  res.json({ ok: true, version: result.version, size: result.size });
});

// Same ordering constraint as the GET above.
router.delete('/rejected', (_req, res) => {
  clearRejections();
  res.status(204).end();
});

router.delete('/:id', (req, res) => {
  if (req.params.id === LOCAL_HOST_ID) {
    return res.status(400).json({ error: 'cannot delete local host' });
  }
  const ok = HostsRepo.delete(req.params.id);
  if (!ok) return res.status(404).json({ error: 'Not found' });
  disconnectAgent(req.params.id, 'removed');
  // Note: associated gpu_metrics / gpu_devices / alert_events rows are
  // kept by design for forensic / audit reasons. Jalon 5 will add an
  // optional ?purge_metrics=1 flag.
  res.status(204).end();
});

export default router;
