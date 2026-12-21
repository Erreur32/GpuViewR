# Remote hosts (agents)

Every monitored machine runs a small agent that pushes its GPU samples to
the hub over a WebSocket. The local GPUs of the hub machine go through the
same path (a sidecar agent in the compose stack, see [Install](INSTALL.md)).
Agent internals and every environment variable are in
[`agent/README.md`](../agent/README.md).

- [Enroll a host](#enroll-a-host)
- [Linux (systemd)](#linux-systemd)
- [Linux (Docker)](#linux-docker)
- [Windows](#windows)
- [macOS (Apple Silicon)](#macos-apple-silicon)
- [One agent, several hubs](#one-agent-several-hubs)
- [Auto-update](#auto-update)

## Enroll a host

1. On the hub: **Settings → Hosts → + Add host**. Type a label, hit
   Generate. The modal shows the install command, with a tab per platform.
2. Run that command on the remote machine within 15 minutes.

The hub serves the install scripts itself. `--url` accepts `http://`,
`https://`, `ws://` and `wss://`: the scripts convert as needed.

The command carries a **one-time code** (`<host_id>.gpvc_...`), not the
agent's token: the installer trades it for the token, which is never
displayed. Code expired or already used, or agent to reinstall: **Rotate
token** on the host's row gives a new command (it cuts the current agent
off). Tokens of agents installed before v0.16 keep working.

To write the config yourself (Docker Compose by hand, Ansible), trade the
code with one request, it answers with the value of `AGENT_TOKEN`:

```bash
curl -fsS -X POST -H 'Authorization: Bearer <host_id>.<code>' \
  http://<your-hub>:7510/api/agent-enroll
```

## Linux (systemd)

The recommended install: no Docker needed on the remote machine.

```bash
curl -fsSL http://<your-hub>:7510/install.sh | sudo bash -s -- \
  --url https://<your-hub> \
  --token <host_id>.<code>
```

Works on Debian / Ubuntu / RHEL / Rocky / Alma / Fedora, x86_64 and arm64.
Installs Node 22 if missing and sets up a systemd unit in
`/opt/gpuviewr-agent/`. NVIDIA needs the driver (`nvidia-smi`), AMD the
amdgpu driver (ROCm optional), Intel the i915 or xe driver.

**Intel GPUs (experimental, not yet validated on real hardware)**: metrics and
the process list come from sysfs and DRM fdinfo, no vendor tool. GPU % is
measured on i915 only (xe reports engine cycles, not time), memory total is
unknown, and an integrated GPU shows the system memory mapped to it. For a
Docker agent, set `GPU_VENDOR=intel`, pass `/dev/dri` and keep
`cap_add: [SYS_PTRACE]` and `security_opt: [apparmor:unconfined]` (start from `docker-compose.agent.amd.yaml`).

## Linux (Docker)

Copy `docker-compose.agent.nvidia.yaml` or `docker-compose.agent.amd.yaml`
from this repo to the remote machine, fill `HUB_URL` / `HOST_ID` /
`AGENT_TOKEN` in a `.env`, then `docker compose up -d`. Details in
[`agent/README.md`](../agent/README.md#docker-compose).

## Windows

Windows 10 1709+ / 11, Node 22+. In an **elevated** PowerShell:

```powershell
Set-ExecutionPolicy Bypass -Scope Process -Force
$env:GPVR_HUB_URL = 'http://<your-hub>:7510'
$env:GPVR_TOKEN   = '<host_id>.<code>'
iex (iwr "$env:GPVR_HUB_URL/install.ps1" -UseBasicParsing).Content
```

- NVIDIA cards are read through `nvidia-smi.exe` (ships with the driver).
- AMD and Intel GPUs fall back to the Windows performance counters (PDH),
  the same source as Task Manager: utilization and VRAM only, no
  temperature or power.
- The process list comes from the per-process PDH counters, filtered to
  processes holding 256+ MiB of VRAM or active on the GPU in the last 30
  seconds.
- The installer registers a Scheduled Task that survives reboots and
  supervises the agent. Logs (from an elevated PowerShell):
  `C:\ProgramData\GpuViewR-Agent\agent.log`.
- From v0.19 the agent runs as LOCAL SERVICE, an account with almost no
  rights, instead of SYSTEM, and only its own task can read the token. An
  agent already installed changes when you run the installer again (**Rotate
  token** gives the command).
- LOCAL SERVICE cannot read the command line of other users' processes: some
  model names may be missing from the process list. Node.js must be installed
  for all users. With two identical NVIDIA cards the process list may be
  empty. To run as SYSTEM as before, add `-AsSystem`.

## macOS (Apple Silicon)

```bash
curl -fsSL http://<your-hub>:7510/install.mac.sh | bash -s -- \
  --url https://<your-hub> \
  --token <host_id>.<code>
```

Requires Node 22+ (`brew install node@22`). The installer adds a sudoers
rule scoped to `/usr/bin/powermetrics` (the only way to read Apple Silicon
GPU counters) and a per-user LaunchAgent. Apple Silicon has no discrete
VRAM, so the UI labels the memory metric "Unified". Intel Macs are not
supported. No process list yet.

> **Mac users wanted.** The macOS agent has only been tested against
> synthetic data. A two-minute capture from a real Apple Silicon Mac helps
> a lot, see [Help the macOS agent](../agent/README.md#help-the-macos-agent).

## One agent, several hubs

For failover, or to share a GPU box between dashboards:

```env
HUB_URLS=wss://hub1.example.com/agent,wss://hub2.example.com/agent
HOST_IDS=<id-on-hub1>,<id-on-hub2>
AGENT_TOKENS=<token-on-hub1>,<token-on-hub2>
```

The agent keeps one connection and one buffer per hub, so a slow hub
doesn't hold back the others.

## Auto-update

Off by default: turning it on lets the hub replace the agent's code on the
remote machine, so it is an explicit admin choice. Toggle it per host in
**Settings → Hosts** (circular arrows icon). The **Update now** button on
the same row pushes immediately.

The hub pushes the new `agent.mjs` over the existing WebSocket when an
agent reconnects with an older version, and on a periodic check (hourly by
default, `AUTO_UPDATE_CHECK_INTERVAL_MS`). From v0.18 the agent installs a
bundle only if it carries the project's release signature (Ed25519, public
key built into the agent) and is not older than the running version: a
compromised hub cannot push its own code. The bundle is then swapped
atomically and the agent restarts:

| Install | How the new version starts |
|---|---|
| Linux systemd | Written to `/opt/gpuviewr-agent/agent.mjs`, `Restart=always` brings it back |
| Windows | Written as `agent.mjs.pending`, the launcher swaps it in (about 5 s downtime) |
| macOS | Swapped in place, `launchctl kickstart -k` restarts the LaunchAgent |
| Docker | Not supported: the bundle lives in the read-only image. Use `docker compose pull && docker compose up -d` |

**Hub built from source.** The signature only covers the official agent.
Agents of a hub built with a modified one refuse its updates: re-run the installer
(`--upgrade` on Linux) after each hub update.

**Refusing hub updates on a machine.** The toggle lives on the hub, so it
only decides what the hub sends. To decide on the machine
itself, install with `--no-hub-update` (`-NoHubUpdate` on Windows) or set
`AGENT_HUB_UPDATES=0` in the agent's config: the agent then ignores every
pushed bundle, and later installer runs keep the choice. Update it by
re-running the installer (`--upgrade` on Linux). Docker agents always refuse.

A cooldown (`AUTO_UPDATE_COOLDOWN_MS`, 5 minutes) prevents update loops.
The toggle's tooltip shows the last check and last push per host.

Auto-update replaces `agent.mjs` only, never the agent's config file. To
change an agent's settings, re-run its installer.

## Connection security

- The agent sends its token in the `Authorization` header. Against a hub
  older than v0.15 it falls back to the query string, where a reverse proxy
  may log it: update the hub first.
- `ws://` is not encrypted: anyone on the path can read the token or alter
  the install script. Use `wss://`, through a reverse proxy with a
  certificate or through the hub's own HTTPS port below.
- The installers refuse an `http://` hub unless `--allow-http` (`-AllowHttp`
  on Windows) is given. The commands shown by the UI carry it when the hub has
  no HTTPS at all. `--upgrade` keeps the address chosen at install time.
- The code and the token are never sent on to a redirect: give the final
  address of the hub.
- Wrong tokens never keep a good agent out, even from the same address.
- Adding a host or rotating a token asks for your password again when it was
  typed more than 10 minutes ago.
- Deleting a host, disabling it or rotating its token cuts the running agent
  at once.

### The hub's own HTTPS port

For a hub reached by IP, without a domain or a certificate authority. Add to
the `hub` service of your `docker-compose.yaml`, then `docker compose up -d`:

```yaml
    ports:
      - "7511:3016"
    environment:
      AGENT_TLS_PORT: 7511
```

The hub makes a key and a certificate once, in `data/agent-tls/`. From then
on, the commands shown by the UI (opened over `http://`) use this port and
carry `--pin`, the SHA-256 of the hub's public key. The installer reads the
hub's certificate over a connection checked with it, and the agent then trusts
that certificate only.

- **Moving an agent already installed (Linux)**: run the same command as an
  upgrade, it keeps the host's identity:
  `... | sudo bash -s -- --upgrade --url https://<your-hub>:7511 --pin '<pin>'`.
  On Docker, set `HUB_URL=wss://<your-hub>:7511/agent` and `HUB_CERT` in `.env`
  (with a compose file from v0.17). Its value is the answer of
  `curl -fsSk --pinnedpubkey 'sha256//<pin>' https://<your-hub>:7511/agent-cert`. On Windows and macOS, use **Rotate token**.
- **Back up `data/agent-tls/`**: a new key cuts every pinned agent off until it
  is enrolled again.
- Windows needs `curl.exe` (Windows 10 1803 or later). Pinning has not been
  tested on real Windows and macOS machines yet.
