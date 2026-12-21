# Migration

Two cases: [coming from a 0.x release](#from-0x-to-10) of GpuViewR, or
[coming from bigsk1/gpu-monitor](#from-bigsk1gpu-monitor).

## From 0.x to 1.0

Nothing to do from 0.20.x: `docker compose pull && docker compose up -d`.
The database upgrades itself and agents keep their token.

From an older 0.x release, read the upgrade notes of each version you
skip in the [changelog](../CHANGELOG.md). The ones that need a step by hand:

- **Before 0.13.0**: Docker agents need one extra mount, see
  [Troubleshooting](INSTALL.md#troubleshooting).
- **Before 0.20.0**: everyone signs in again once, and a hub behind a
  reverse proxy that isn't on its machine (or with Docker) needs
  `TRUST_PROXY`, see [Behind a reverse proxy](INSTALL.md#behind-a-reverse-proxy).
- **Before 0.20.2**: Docker agents on a host with AppArmor need the two
  `security_opt` lines of the official compose file, or processes started
  on the host are missing from the list.

Old 0.x agents still report to a 1.0 hub; turn on auto-update for them in
Settings → Hosts, or reinstall them from the Add host dialog.

## From bigsk1/gpu-monitor

GpuViewR is a from-scratch reimplementation but preserves the **`gpu_metrics`
SQLite schema** so existing histories can be imported optionally.

### Option A: Fresh start (recommended)

Simplest path. Stop the old container, start GpuViewR, register the first user.

```bash
# stop old
docker compose -f /path/to/old/gpu-monitor/docker-compose.yml down

# start new: see Docs/INSTALL.md for the curl recipe matching
# your GPU vendor (NVIDIA / AMD / aggregator-only)
cd ~/GpuViewR
docker compose up -d
```

Open `http://localhost:7510`: register the first account (becomes admin).
You lose the old historical data, but you start clean on the new schema
(extra columns: gpu_index, fan_speed, clocks).

### Option B: Import old history

The old DB lives at `<old-dir>/history/gpu_metrics.db`. Run the importer once:

```bash
sqlite3 data/gpuviewr.db <<'SQL'
ATTACH DATABASE '/path/to/old/history/gpu_metrics.db' AS legacy;

INSERT INTO gpu_metrics
  (gpu_index, timestamp, timestamp_epoch, temperature, utilization,
   memory_used, memory_total, power, fan_speed, clock_graphics, clock_memory)
SELECT
  0,
  timestamp,
  timestamp_epoch,
  temperature,
  utilization,
  memory,        -- legacy "memory" column → memory_used
  NULL,          -- memory_total unknown in legacy schema
  power,
  NULL, NULL, NULL
FROM legacy.gpu_metrics
WHERE NOT EXISTS (
  SELECT 1 FROM gpu_metrics m
  WHERE m.gpu_index = 0 AND m.timestamp_epoch = legacy.gpu_metrics.timestamp_epoch
);

DETACH DATABASE legacy;
SQL
```

Then start GpuViewR: your old history is now visible in the dashboard.

## v0.2.x → v0.3.x : multi-host migration

v0.3.0 introduces the [multi-host architecture](MULTI_HOST_PLAN.md). The
upgrade is **zero-touch for the database**: the boot-time migration
backfills every existing `gpu_metrics` / `gpu_devices` / `alert_events`
row with `host_id='local'` and seeds the `hosts` table with a row for
the hub itself. Your history is preserved.

What **does** change is the wire format of the exports. Mono-host
installs continue to work but the labels / tags / topics evolved:

### Prometheus (`/metrics`)

Every series now carries an extra `host="<id>"` label. For mono-host
installs the value is the literal `local`. A side metric
`gpuviewr_host_info{host="<id>"} 1` is emitted per enrolled host so
dashboards can join on the human label later.

**Impact on existing Grafana dashboards**: queries that don't filter
on `host` keep working (they aggregate over every host, which is just
"local" for mono-host installs). Queries that group by `gpu` will
need to be rewritten to `sum by (gpu) (...)` if you want the old
"sum across whatever-host-this-was" behaviour. For a multi-host fleet,
this is exactly what you want.

Hub-side host metrics (CPU / load / memory) also gained the
`host="local"` label and renamed the OS-hostname dimension from
`host=...` to `os_hostname=...`. Update PromQL templates accordingly.

### InfluxDB

The GPU measurement now carries a `host=<id>` tag (in addition to
the existing `gpu_index`, `name`, `uuid`).

The hub-system measurement (`*_host`) renamed its `host=<hostname>`
tag to `os_host=<hostname>` to avoid colliding with the new
multi-host `host` tag.

### MQTT

Topic shape changed from `gpuviewr/gpu<N>/state` to
`gpuviewr/<host_id>/gpu<N>/state`. Mono-host installs see
`gpuviewr/local/gpu0/state` etc.

**Home Assistant Discovery**: discovery topics and `unique_id`s now
include the host id, so previously-discovered entities will look
"deleted" and new ones will appear under host-prefixed names. To
clean up, in Home Assistant: Settings → Integrations → MQTT → expand
device → "Delete" the orphans before the new ones get picked up.

### Webhook

Payload gained a `samples_by_host` key (object of `host_id → samples[]`).
The flat `samples` array is preserved for compatibility with
existing v0.2.x receivers. Alert event payloads now also carry
`host_id` and the digest message used by Discord/Telegram prefixes
multi-host alerts with the host id so you know which machine is hot.

### Alert rules

Every alert rule gained an optional `host_id` field. `NULL` (the
default) means "applies to every host", symmetric with the existing
`gpu_index NULL = all GPUs` convention. Set it to a specific host id
to scope a rule.

## Port and environment changes

| Old (`gpu-monitor`) | New (`GpuViewR`) |
|---|---|
| Port `8081` | Port `7510` host → `3015` container (configurable via `DASHBOARD_PORT`) |
| No auth | First user becomes admin (set `JWT_SECRET` in `.env`) |
| `./history`, `./logs` volumes | `./data` (single volume) |
| Bash + Python | Node 22 (TypeScript) |
| Polling 5 to 30 s | WebSocket streaming 1 s |

## v0.4.x → v0.5.x

v0.5.0 drops the hub-local GPU collector: local GPU monitoring goes
through a sidecar agent in the same docker compose stack. The
auto-migration renames the DB row `id='local'` (kind='local') to
`id='local-sidecar-{hostname}'` (kind='agent') on first boot and
re-parents the `gpu_metrics` / `gpu_devices` / `alert_events` rows.

If the migration fails or you don't care about historical metrics:

```bash
docker compose down -v   # ⚠️ drops the SQLite DB
rm -rf ./data
docker compose up -d
```

The migration is idempotent (safe to re-run after a crash) and runs
before the hub accepts agent connections. One known edge case: if the
machine was renamed between v0.4 and v0.5, the history stays under the old
`local-sidecar-{old-hostname}` row and the sidecar enrolls as a second
host. Delete the stale one from Settings → Hosts.
