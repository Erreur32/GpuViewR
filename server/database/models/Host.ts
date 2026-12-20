// Multi-host registry. Sole consumer for jalon 2: the local install
// seeds a single row with id='local', kind='local'. Jalon 3 adds the
// enrollment path that creates kind='agent' rows with a bcrypt token
// hash. Jalon 5/onwards may add kind='prometheus' for byo-telemetry.
//
// The id is intentionally an opaque string (UUIDv4 for agents,
// the literal 'local' for the hub) so renaming a label or even the
// underlying hostname never breaks historical correlation in
// gpu_metrics / alert_events.

import { getDatabase } from '../connection.js';
import { hostHostname } from '../../utils/hostHostname.js';

/** Hub-side identifier for the local nvidia-smi producer. */
export const LOCAL_HOST_ID = 'local';

export type HostKind = 'local' | 'agent' | 'prometheus';
export type HostStatus = 'pending' | 'online' | 'offline' | 'disabled';
/** How the agent runs on the remote: 'docker' compose stack vs
 *  'systemd' (bare-metal). Drives which update command the UI shows
 *  per host — picking the wrong one creates a "double agent" install.
 *  'unknown' = pre-v0.5.3 agent or a developer running `node` by hand. */
export type InstallMode = 'docker' | 'systemd' | 'windows' | 'macos' | 'unknown';

export interface HostRecord {
  id: string;
  label: string;
  hostname: string | null;
  kind: HostKind;
  endpoint: string | null;
  /** bcrypt hash of the agent's token. NULL for kind='local', and until the
   *  enrollment code has been used. */
  token_hash: string | null;
  /** Quick check of the token, bound to token_hash (services/enrollment.ts). */
  token_fp: string | null;
  /** JSON string of { gpu, system, temps, processes } booleans, or null until first hello. */
  capabilities: string | null;
  agent_version: string | null;
  install_mode: InstallMode | null;
  /** 0/1 (SQLite has no real bool). When 1 and the agent's reported
   *  version < hub version AND install_mode='systemd', the hub pushes
   *  the latest agent.mjs over the WS at hello time. Default 0 (opt-in)
   *  because auto-update gives the hub binary-execution authority on
   *  the remote — admins must consciously trust this hub before
   *  flipping it on. */
  auto_update: number;
  protocol_ver: number;
  enrolled_at: number;
  last_seen: number | null;
  status: HostStatus;
  /** Unix epoch seconds. Updated every scheduler tick that considers
   *  this host (whether or not a push happens). NULL until the first
   *  tick after v0.6.5 boot. Drives the "last checked Xm ago" tooltip. */
  last_update_check_at: number | null;
  /** Unix epoch seconds of the last successful agent_update push (auto
   *  or force). NULL means we've never pushed. Survives hub restarts —
   *  bootstraps the in-memory cooldown map at startup. */
  last_update_pushed_at: number | null;
  /** Hub version that was pushed at last_update_pushed_at. NULL if
   *  never pushed. Lets the UI show "v0.6.3 → v0.6.4" in the tooltip. */
  last_update_pushed_version: string | null;
  /** Admin-picked hex color (e.g. '#c026d3'), or NULL to fall back to
   *  the index-based palette (FleetChart.tsx's hostColor()). Purely
   *  cosmetic — identifies this host consistently across the fleet
   *  chart / host cards regardless of its position in the list. */
  color: string | null;
  /** JSON array of the LAN IPv4s the agent reports (hello + pings),
   *  NULL until an agent >= v0.13.0 connects. */
  ips: string | null;
  /** Address the agent's WebSocket came from, refreshed on every connect. */
  remote_addr: string | null;
  /** SHA-256 of the pending one-time enrollment code (services/enrollment.ts). */
  enroll_hash: string | null;
  /** Unix epoch seconds. */
  enroll_expires_at: number | null;
}

/** A host without its secrets, the only shape that may leave the server. */
export type PublicHost = Omit<HostRecord, 'token_hash' | 'token_fp' | 'enroll_hash' | 'enroll_expires_at'>;

export function stripSecrets(h: HostRecord): PublicHost {
  const { token_hash: _t, token_fp: _f, enroll_hash: _h, enroll_expires_at: _e, ...rest } = h;
  return rest;
}

export interface HostInsertInput {
  id: string;
  label: string;
  hostname?: string | null;
  kind: HostKind;
  endpoint?: string | null;
  token_hash?: string | null;
  capabilities?: string | null;
  agent_version?: string | null;
  install_mode?: InstallMode | null;
  auto_update?: number;
  protocol_ver?: number;
  status?: HostStatus;
  color?: string | null;
}

const DDL = `
CREATE TABLE IF NOT EXISTS hosts (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  hostname      TEXT,
  kind          TEXT NOT NULL,
  endpoint      TEXT,
  token_hash    TEXT,
  token_fp      TEXT,
  capabilities  TEXT,
  agent_version TEXT,
  install_mode  TEXT,
  auto_update   INTEGER NOT NULL DEFAULT 0,
  protocol_ver  INTEGER NOT NULL DEFAULT 1,
  enrolled_at   INTEGER NOT NULL,
  last_seen     INTEGER,
  status        TEXT NOT NULL DEFAULT 'pending',
  last_update_check_at       INTEGER,
  last_update_pushed_at      INTEGER,
  last_update_pushed_version TEXT,
  color         TEXT,
  ips           TEXT,
  remote_addr   TEXT,
  enroll_hash       TEXT,
  enroll_expires_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_hosts_status ON hosts(status);
CREATE INDEX IF NOT EXISTS idx_hosts_kind   ON hosts(kind);
`;

export function ensureHostsSchema(db = getDatabase()): void {
  db.exec(DDL);
}

const ENROLL_CODE_VALID = "id = ? AND enroll_hash = ? AND enroll_expires_at > ? AND status <> 'disabled'";

export const HostsRepo = {
  list(): HostRecord[] {
    return getDatabase()
      .prepare('SELECT * FROM hosts ORDER BY enrolled_at ASC')
      .all() as HostRecord[];
  },

  findById(id: string): HostRecord | undefined {
    return getDatabase()
      .prepare('SELECT * FROM hosts WHERE id = ?')
      .get(id) as HostRecord | undefined;
  },

  findByTokenHash(token_hash: string): HostRecord | undefined {
    return getDatabase()
      .prepare('SELECT * FROM hosts WHERE token_hash = ?')
      .get(token_hash) as HostRecord | undefined;
  },

  insert(input: HostInsertInput): HostRecord {
    const now = Math.floor(Date.now() / 1000);
    getDatabase()
      .prepare(
        `INSERT INTO hosts
         (id, label, hostname, kind, endpoint, token_hash, capabilities,
          agent_version, install_mode, auto_update, protocol_ver, enrolled_at, last_seen, status, color)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        input.id,
        input.label,
        input.hostname ?? null,
        input.kind,
        input.endpoint ?? null,
        input.token_hash ?? null,
        input.capabilities ?? null,
        input.agent_version ?? null,
        input.install_mode ?? null,
        input.auto_update ?? 0,
        input.protocol_ver ?? 1,
        now,
        input.status ?? 'pending',
        input.color ?? null,
      );
    return this.findById(input.id)!;
  },

  update(id: string, patch: Partial<Omit<HostRecord, 'id' | 'enrolled_at'>>): HostRecord | undefined {
    const cur = this.findById(id);
    if (!cur) return undefined;
    const m = { ...cur, ...patch };
    getDatabase()
      .prepare(
        `UPDATE hosts SET
           label = ?, hostname = ?, kind = ?, endpoint = ?, token_hash = ?,
           capabilities = ?, agent_version = ?, install_mode = ?, auto_update = ?,
           protocol_ver = ?, last_seen = ?, status = ?,
           last_update_check_at = ?, last_update_pushed_at = ?, last_update_pushed_version = ?,
           color = ?
         WHERE id = ?`,
      )
      .run(
        m.label, m.hostname, m.kind, m.endpoint, m.token_hash,
        m.capabilities, m.agent_version, m.install_mode, m.auto_update,
        m.protocol_ver, m.last_seen, m.status,
        m.last_update_check_at, m.last_update_pushed_at, m.last_update_pushed_version,
        m.color,
        id,
      );
    return this.findById(id);
  },

  /** Real hostname + LAN IPs from the agent. Writes only on change: pings
   *  carry them every 15 s. */
  setIdentity(id: string, hostname: string | null, ips: string[]): void {
    const json = JSON.stringify(ips);
    getDatabase()
      .prepare('UPDATE hosts SET hostname = ?, ips = ? WHERE id = ? AND (hostname IS NOT ? OR ips IS NOT ?)')
      .run(hostname, json, id, hostname, json);
  },

  setEnrollCode(id: string, hash: string, expiresAt: number): void {
    getDatabase().prepare('UPDATE hosts SET enroll_hash = ?, enroll_expires_at = ? WHERE id = ?').run(hash, expiresAt, id);
  },

  hasEnrollCode(id: string, hash: string, now: number): boolean {
    return getDatabase().prepare(`SELECT 1 FROM hosts WHERE ${ENROLL_CODE_VALID}`).get(id, hash, now) !== undefined;
  },

  /** Swaps a valid code for a token in one statement, so it works once. */
  redeemEnrollCode(id: string, hash: string, now: number, tokenHash: string, tokenFp: string): boolean {
    return getDatabase()
      .prepare(`UPDATE hosts SET token_hash = ?, token_fp = ?, enroll_hash = NULL, enroll_expires_at = NULL WHERE ${ENROLL_CODE_VALID}`)
      .run(tokenHash, tokenFp, id, hash, now).changes > 0;
  },

  setTokenFingerprint(id: string, fp: string): void {
    getDatabase().prepare('UPDATE hosts SET token_fp = ? WHERE id = ?').run(fp, id);
  },

  setRemoteAddr(id: string, addr: string | null): void {
    getDatabase().prepare('UPDATE hosts SET remote_addr = ? WHERE id = ?').run(addr, id);
  },

  delete(id: string): boolean {
    const r = getDatabase().prepare('DELETE FROM hosts WHERE id = ?').run(id);
    return Number(r.changes || 0) > 0;
  },

  /** Touch `last_seen` to now and flip status to 'online' if it was offline/pending. */
  markSeen(id: string): void {
    const now = Math.floor(Date.now() / 1000);
    getDatabase()
      .prepare(
        `UPDATE hosts
         SET last_seen = ?, status = CASE WHEN status IN ('offline','pending') THEN 'online' ELSE status END
         WHERE id = ?`,
      )
      .run(now, id);
  },

  setStatus(id: string, status: HostStatus): void {
    getDatabase().prepare('UPDATE hosts SET status = ? WHERE id = ?').run(status, id);
  },

  /**
   * v0.5 boot maintenance for the local host row.
   *
   * - Refreshes hostname + auto-set labels (Docker container id, legacy
   *   'local', or label equal to old hostname) on every boot.
   * - Migrates a legacy kind='local' row (v0.4.x) to kind='agent'. The
   *   sidecar agent in v0.5+ is just another agent on the wire, so the
   *   kind column needs to reflect that for the watchdog + UI to treat
   *   it consistently. Token_hash stays NULL — sidecar auth goes
   *   through the bootstrap shared-secret path, not bcrypt.
   * - No INSERT here anymore: the row is auto-created on the sidecar's
   *   first handshake via upsertLocalSidecarHost in agentIngestWS.ts.
   *   In aggregator-only mode (no sidecar), no row exists for 'local'
   *   and that's correct.
   *
   * Called from runMigrations() after the table is created.
   */
  seedLocalIfMissing(db = getDatabase()): void {
    const sysHostname = hostHostname();
    const existing = db.prepare('SELECT id, label, hostname, kind FROM hosts WHERE id = ?').get(LOCAL_HOST_ID) as
      | { id: string; label: string; hostname: string | null; kind: string }
      | undefined;
    if (!existing) return;
    // 1. Hostname refresh + label backfill (mirrors v0.4 behaviour)
    const looksLikeContainerId = /^[0-9a-f]{12}$/.test(existing.label);
    const wasAutoSet = existing.label === 'local'
      || existing.label === existing.hostname
      || looksLikeContainerId;
    db.prepare('UPDATE hosts SET hostname = ? WHERE id = ?').run(sysHostname, LOCAL_HOST_ID);
    if (wasAutoSet && sysHostname && sysHostname !== existing.label) {
      db.prepare('UPDATE hosts SET label = ? WHERE id = ?').run(sysHostname, LOCAL_HOST_ID);
    }
    // 2. v0.4 → v0.5 kind migration. Token_hash stays as-is (NULL on
    // legacy rows; shared-secret auth doesn't need it).
    if (existing.kind !== 'agent') {
      db.prepare("UPDATE hosts SET kind = 'agent' WHERE id = ?").run(LOCAL_HOST_ID);
    }
  },
};
