#!/usr/bin/env bash
# GpuViewR Agent installer — bare-metal Linux + systemd
#
# Hub URL is substituted at the time the hub serves this script,
# so the version you fetched with curl already knows where to call
# home. Re-running the installer is safe: it re-downloads the
# bundle and re-renders the systemd unit + env file.
#
# Usage (the hub UI prints the exact command with credentials):
#   curl -fsSL __HUB_URL__/install.sh | sudo bash -s -- \
#     --url __HUB_URL__ \
#     --token <host_id>.<secret>
#
# Flags:
#   --url URL          hub URL (http(s):// — script flips to ws(s):// for the agent)
#   --token TOKEN      `host_id.code` from the hub UI (one-time code, 15 minutes)
#   --pin PIN          public key of the hub (base64 SHA-256), for its own HTTPS port
#   --allow-http       accept an http:// hub URL (nothing is encrypted)
#   --interval MS      collector tick in ms (default 1000)
#   --features LIST    CSV of gpu,system,temps,processes (default all)
#   --uninstall        stop the service, remove the systemd unit + env + binary
#   --force            skip the cross-mode guard (Docker agent already on this host)
#   --no-ptrace        don't grant CAP_SYS_PTRACE (AMD: GPU processes owned by
#                      other users, e.g. root containers, won't be listed)
#   --no-hub-update    refuse the agent updates pushed by the hub (update with
#                      --upgrade instead); kept by later runs
#   --upgrade          refresh an existing install (bundle + systemd unit) from
#                      its /etc/gpuviewr-agent.env, no token needed
#
# Distro support: Debian 11+ / Ubuntu 22+ / Rocky/Alma/RHEL 9+ / Fedora 38+.
# Anything else exits 1 with a hint — install Node 22 manually then re-run.

set -euo pipefail

HUB_URL=""
TOKEN=""
PIN=""
ALLOW_HTTP=0
INTERVAL_MS=1000
FEATURES="gpu,system,temps,processes"
UNINSTALL=0
FORCE=0
PTRACE=1
HUB_UPDATES=1
UPGRADE=0

SERVICE_USER="gpuviewr-agent"
INSTALL_DIR="/opt/gpuviewr-agent"
BIN_PATH="${INSTALL_DIR}/agent.mjs"
ENV_FILE="/etc/gpuviewr-agent.env"
SVC_FILE="/etc/systemd/system/gpuviewr-agent.service"

# ──────────────────────────────────────────────────────────────────────
# Helpers
# ──────────────────────────────────────────────────────────────────────
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
say() { printf '  %s\n' "$*"; }

# ──────────────────────────────────────────────────────────────────────
# Args
# ──────────────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url)        HUB_URL="$2"; shift 2 ;;
    --token)      TOKEN="$2"; shift 2 ;;
    --pin)        PIN="$2"; shift 2 ;;
    --allow-http) ALLOW_HTTP=1; shift ;;
    --interval)   INTERVAL_MS="$2"; shift 2 ;;
    --features)   FEATURES="$2"; shift 2 ;;
    --uninstall)  UNINSTALL=1; shift ;;
    --force)      FORCE=1; shift ;;
    --no-ptrace)  PTRACE=0; shift ;;
    --no-hub-update) HUB_UPDATES=0; shift ;;
    --upgrade)    UPGRADE=1; shift ;;
    -h|--help)    sed -n '2,30p' "$0" | sed 's/^# //; s/^#//'; exit 0 ;;
    *)            die "Unknown flag: $1" ;;
  esac
done

[[ $EUID -eq 0 ]] || die "Must run as root (use sudo)."
[[ "$(uname -s)" == "Linux" ]] || die "Linux only. (See agent/README.md for Docker on macOS/WSL.)"

# ──────────────────────────────────────────────────────────────────────
# Uninstall path
# ──────────────────────────────────────────────────────────────────────
if [[ $UNINSTALL -eq 1 ]]; then
  say "Uninstalling gpuviewr-agent..."
  systemctl disable --now gpuviewr-agent 2>/dev/null || true
  rm -f "$SVC_FILE" "$ENV_FILE"
  rm -rf "${SVC_FILE}.d"
  rm -rf "$INSTALL_DIR"
  id -u "$SERVICE_USER" >/dev/null 2>&1 && userdel "$SERVICE_USER" 2>/dev/null || true
  systemctl daemon-reload
  ok "Removed."
  exit 0
fi

# ──────────────────────────────────────────────────────────────────────
# Upgrade path: reuse the identity and settings of the existing install
# ──────────────────────────────────────────────────────────────────────
# Value of KEY in the env file (last occurrence), empty if absent. Read,
# never sourced: only the keys we need come out of it.
env_get() {
  local line
  line="$(grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -n 1 || true)"
  printf '%s' "${line#*=}"
}

if [[ $UPGRADE -eq 1 ]]; then
  [[ -f "$ENV_FILE" ]] || die "--upgrade: no ${ENV_FILE}, the agent is not installed here. Use the install command from the hub UI (Add host)."
  [[ -z "$TOKEN" ]] || die "--upgrade keeps the current identity, don't pass --token (use the full install command to re-enroll)."
  HOST_ID="$(env_get HOST_ID)"
  SECRET="$(env_get AGENT_TOKEN)"
  [[ -n "$HOST_ID" && -n "$SECRET" ]] || die "--upgrade: HOST_ID or AGENT_TOKEN missing from ${ENV_FILE}. Re-run the full install command from the hub UI."
  # The env file holds the agent's ws(s)://host/agent URL; --url wins.
  if [[ -z "$HUB_URL" ]]; then
    HUB_URL="$(env_get HUB_URL)"
    HUB_URL="${HUB_URL%/agent}"
    # Same address as before: how to reach it was settled at install time.
    ALLOW_HTTP=1
    PIN="${PIN:-$(env_get HUB_PIN)}"
  fi
  [[ -n "$HUB_URL" ]] || die "--upgrade: HUB_URL missing from ${ENV_FILE}, pass --url."
  INTERVAL_MS="$(env_get TICK_MS)"; INTERVAL_MS="${INTERVAL_MS:-1000}"
  FEATURES_ENV="$(env_get FEATURES)"; FEATURES="${FEATURES_ENV:-$FEATURES}"
  # An install made with --no-ptrace stays without it.
  [[ "$(env_get GPUVIEWR_NO_PTRACE)" != "1" ]] || PTRACE=0
fi
LOG_LEVEL_VALUE="$(env_get LOG_LEVEL)"; LOG_LEVEL_VALUE="${LOG_LEVEL_VALUE:-info}"
# A machine that refuses hub updates keeps refusing them.
[[ "$(env_get AGENT_HUB_UPDATES)" != "0" ]] || HUB_UPDATES=0

# ──────────────────────────────────────────────────────────────────────
# Validate required flags (fresh install)
# ──────────────────────────────────────────────────────────────────────
if [[ $UPGRADE -eq 0 ]]; then
[[ -n "$HUB_URL" ]] || die "Missing --url (use the one printed by the hub UI)."
[[ -n "$TOKEN"   ]] || die "Missing --token (printed once by the hub on enrollment)."

# Token format: <host_id>.<secret>. The hub UI concatenates these so the
# install line stays single-flag à la Beszel. A no-dot token typically
# comes from copying just the rotated secret out of the UI (the v0.6.3
# rotate-token endpoint returned only the secret half — fixed in v0.6.4
# but old installs of the hub still ship the broken response). Detect
# this explicitly so the failure mode is "die with a helpful message"
# instead of "install with a garbage HOST_ID that silently never auths".
[[ "$TOKEN" == *.* ]] \
  || die "Invalid --token: missing '.'. Expected format <host_id>.<secret> from the hub's 'Add Host' modal. Got: $TOKEN"
HOST_ID="${TOKEN%%.*}"
SECRET="${TOKEN#*.}"
HOST_ID="${HOST_ID#gpvr_}"  # tolerate a "gpvr_" prefix if the user pasted whole
[[ -n "$HOST_ID" && -n "$SECRET" && "$HOST_ID" != "$SECRET" ]] \
  || die "Invalid --token (expected <host_id>.<secret>; got: $TOKEN)"
fi

# ──────────────────────────────────────────────────────────────────────
# Cross-mode guard — refuse if a Docker agent container is already
# running on this host. Running a systemd agent alongside a Docker
# agent means two processes race to report the same GPU under two
# different host_ids, confusing the hub UI (duplicate/flickering
# host rows). Pass --force to install anyway (e.g. deliberately
# migrating from Docker to systemd — stop the container yourself
# afterwards).
# ──────────────────────────────────────────────────────────────────────
if [[ $FORCE -eq 0 ]] && command -v docker >/dev/null 2>&1 \
   && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx 'gpuviewr-agent'; then
  die "A Docker agent container ('gpuviewr-agent') already exists on this host. Running it alongside a systemd agent double-reports this GPU. Stop/remove it first (cd to its install dir && docker compose down, or 'docker rm -f gpuviewr-agent'), or re-run with --force to install anyway."
fi

# ──────────────────────────────────────────────────────────────────────
# Arch + distro probe
# ──────────────────────────────────────────────────────────────────────
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64)   ARCH=x64 ;;
  aarch64|arm64)  ARCH=arm64 ;;
  *)              die "Unsupported architecture: $ARCH (need x86_64 or aarch64)." ;;
esac

. /etc/os-release 2>/dev/null || die "/etc/os-release missing; can't detect distro."
case "${ID:-}" in
  debian|ubuntu)              PKG_FAMILY=apt ;;
  rhel|rocky|almalinux|fedora) PKG_FAMILY=dnf ;;
  *)                           PKG_FAMILY="" ;;
esac

# ──────────────────────────────────────────────────────────────────────
# Pre-flight: vendor smi binary (nvidia-smi or rocm-smi), or an amdgpu card
# ──────────────────────────────────────────────────────────────────────
VENDOR_BIN=""
if command -v nvidia-smi >/dev/null 2>&1; then
  VENDOR_BIN="nvidia-smi"
  say "$(nvidia-smi --query-gpu=name --format=csv,noheader | head -1) detected."
elif command -v rocm-smi >/dev/null 2>&1 || [[ -x /opt/rocm/bin/rocm-smi ]]; then
  VENDOR_BIN="rocm-smi"
  ROCM_BIN="$(command -v rocm-smi || echo /opt/rocm/bin/rocm-smi)"
  AMD_GPU="$("$ROCM_BIN" --showid --json 2>/dev/null | head -1 || true)"
  say "AMD GPU detected via ${ROCM_BIN}."
elif grep -qsx 'DRIVER=amdgpu' /sys/class/drm/card[0-9]*/device/uevent; then
  # No ROCm: the agent reads GPU metrics from /sys/class/drm directly
  # and the process list from DRM fdinfo, so the amdgpu driver is enough.
  VENDOR_BIN="amdgpu-sysfs"
  say "AMD GPU detected (amdgpu driver, no ROCm: metrics OK, process list from DRM fdinfo)."
elif grep -qsxE 'DRIVER=(i915|xe)' /sys/class/drm/card[0-9]*/device/uevent; then
  # Intel: no vendor tool needed, metrics and processes come from sysfs
  # and DRM fdinfo.
  VENDOR_BIN="intel-sysfs"
  say "Intel GPU detected (i915/xe driver: metrics + process list from sysfs and DRM fdinfo)."
else
  die "No NVIDIA, AMD or Intel GPU found (no nvidia-smi, rocm-smi, amdgpu or i915/xe card). Install the vendor driver then re-run."
fi

# ──────────────────────────────────────────────────────────────────────
# Node 22+ (install via NodeSource if missing or too old)
# ──────────────────────────────────────────────────────────────────────
need_node=0
if ! command -v node >/dev/null 2>&1; then
  need_node=1
else
  NODE_MAJOR="$(node -v | sed 's/^v//; s/\..*//')"
  [[ "${NODE_MAJOR:-0}" -lt 22 ]] && need_node=1
fi

if [[ $need_node -eq 1 ]]; then
  say "Node 22+ not detected; setting up NodeSource repository..."
  # NodeSource keyring + repo config done manually instead of `curl | bash`
  # so the script never runs unaudited remote shell code (Scorecard
  # Pinned-Dependencies). Mirrors what setup_22.x would do but with a
  # readable, reviewable code path.
  case "$PKG_FAMILY" in
    apt)
      install -d -m 0755 /etc/apt/keyrings
      curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
        | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
      chmod 0644 /etc/apt/keyrings/nodesource.gpg
      echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
        > /etc/apt/sources.list.d/nodesource.list
      apt-get update
      apt-get install -y nodejs
      ;;
    dnf)
      rpm --import https://rpm.nodesource.com/gpgkey/nodesource-repo.gpg.key
      cat > /etc/yum.repos.d/nodesource-nodejs.repo <<'EOF'
[nodesource-nodejs]
name=Node.js Packages for Linux RPM based distros - $basearch
baseurl=https://rpm.nodesource.com/pub_22.x/nodistro/nodejs/$basearch
priority=9
enabled=1
gpgcheck=1
gpgkey=https://rpm.nodesource.com/gpgkey/nodesource-repo.gpg.key
module_hotfixes=1
EOF
      dnf install -y nodejs
      ;;
    *)
      die "Unsupported distro ($ID). Install Node 22+ manually, then re-run."
      ;;
  esac
  ok "Node $(node -v) installed."
fi

# ──────────────────────────────────────────────────────────────────────
# User + install dir
# ──────────────────────────────────────────────────────────────────────
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --shell /usr/sbin/nologin --home-dir "$INSTALL_DIR" --no-create-home "$SERVICE_USER"
fi
install -d -m 0755 -o "$SERVICE_USER" -g "$SERVICE_USER" "$INSTALL_DIR"

# ──────────────────────────────────────────────────────────────────────
# Derive the HTTP form of the hub URL for the bundle download. curl can't
# speak ws:// — passing it as-is yields "Empty reply from server". The
# user can give us http(s):// or ws(s):// interchangeably; we normalize
# both directions here so the downstream lines (download + env file)
# never have to care which scheme the input used.
HTTP_URL="${HUB_URL/#ws:/http:}"
HTTP_URL="${HTTP_URL/#wss:/https:}"

# Plain HTTP shows the code, the token and this very script to anyone on the
# path, who can also change them: it has to be asked for.
if [[ $ALLOW_HTTP -ne 1 && ! "$HTTP_URL" =~ ^(https://|http://(localhost|127\.0\.0\.1)([:/]|$)) ]]; then
  die "${HTTP_URL} is not encrypted. Use the hub's https:// address (or its own HTTPS port with --pin), or add --allow-http on a network you trust."
fi

# With --pin, the hub is recognized by its public key instead of a
# certificate authority: -k only skips the CA check, the pin still applies.
# --max-redirs 0: the code and the token only go to the address given here.
CURL=(curl -fsSL --max-redirs 0)
PIN_HINT=""
HUB_CERT=""
if [[ -n "$PIN" ]]; then
  [[ "$PIN" =~ ^[A-Za-z0-9+/]{43}=$ ]] || die "Invalid --pin: copy the whole command from the hub UI."
  [[ "$HTTP_URL" == https://* ]] || die "--pin needs an https:// hub URL."
  CURL+=(-k --pinnedpubkey "sha256//${PIN}")
  PIN_HINT="-k --pinnedpubkey 'sha256//${PIN}' "
  # Checked against the pin by curl; from now on the agent trusts only this.
  HUB_CERT="$("${CURL[@]}" "${HTTP_URL%/}/agent-cert")" || die "Can't read the hub's certificate (curl error 90 = wrong key)."
  [[ "$HUB_CERT" =~ ^[A-Za-z0-9+/]+=*$ ]] || die "Unexpected answer from ${HTTP_URL%/}/agent-cert."
fi

# Download bundle from the hub (the hub serves /agent.mjs)
# ──────────────────────────────────────────────────────────────────────
say "Downloading agent bundle from ${HTTP_URL%/}/agent.mjs..."
"${CURL[@]}" --retry 3 -o "$BIN_PATH" "${HTTP_URL%/}/agent.mjs"
chmod 0644 "$BIN_PATH"
chown "$SERVICE_USER:$SERVICE_USER" "$BIN_PATH"

# A one-time code (gpvc_...) from the hub UI is traded for the agent's own
# token. Done late, so a failed preflight doesn't use the code up. Passed on
# stdin: command lines are visible to every user of the machine.
if [[ "$SECRET" == gpvc_* ]]; then
  SECRET="$(printf 'Authorization: Bearer %s.%s\n' "$HOST_ID" "$SECRET" \
    | "${CURL[@]}" -X POST -H @- "${HTTP_URL%/}/api/agent-enroll")" \
    || die "The hub refused the enrollment code: it works once and for 15 minutes. Get a new one in Settings > Hosts > Rotate token."
  [[ "$SECRET" == gpvr_* ]] || die "Unexpected answer from ${HTTP_URL%/}/api/agent-enroll."
fi

# ──────────────────────────────────────────────────────────────────────
# Env file (chmod 600, root-owned, agent reads via systemd EnvironmentFile)
# ──────────────────────────────────────────────────────────────────────
# http(s):// from the user → ws(s):// for the agent. The hub's /agent
# WS endpoint is on the same origin as the HTTP API.
WS_URL="${HUB_URL/#http:/ws:}"
WS_URL="${WS_URL/#https:/wss:}"
umask 077
# Keep variables the operator added by hand (OLLAMA_MANIFESTS_DIR,
# LOG_LEVEL=debug, ...): a re-run rewrites the managed keys only.
MANAGED_KEYS='^(HUB_URL|HUB_PIN|HUB_CERT|HOST_ID|AGENT_TOKEN|TICK_MS|FEATURES|LOG_LEVEL|GPU_VENDOR|ROCM_SMI_PATH|GPUVIEWR_NO_PTRACE|AGENT_HUB_UPDATES)='
EXTRA_ENV=""
if [[ -f "$ENV_FILE" ]]; then
  EXTRA_ENV="$(grep -Ev "$MANAGED_KEYS" "$ENV_FILE" | grep -E '^[A-Za-z_][A-Za-z0-9_]*=' || true)"
fi
cat > "$ENV_FILE" <<EOF
HUB_URL=${WS_URL%/}/agent
HOST_ID=${HOST_ID}
AGENT_TOKEN=${SECRET}
TICK_MS=${INTERVAL_MS}
FEATURES=${FEATURES}
LOG_LEVEL=${LOG_LEVEL_VALUE}
EOF
# HUB_CERT is for the agent, HUB_PIN for a later --upgrade.
[[ -z "$PIN" ]] || printf 'HUB_PIN=%s\nHUB_CERT=%s\n' "$PIN" "$HUB_CERT" >> "$ENV_FILE"
# Remembered so a later --upgrade doesn't grant what was declined.
[[ $PTRACE -eq 1 ]] || echo "GPUVIEWR_NO_PTRACE=1" >> "$ENV_FILE"
[[ $HUB_UPDATES -eq 1 ]] || echo "AGENT_HUB_UPDATES=0" >> "$ENV_FILE"
# Pin the vendor + smi path we already detected above instead of letting
# the agent re-probe on its own: 'rocm-smi' often only resolves via the
# absolute /opt/rocm/bin path (not on $PATH for a systemd service's
# minimal environment), so the agent's own auto-detect would fail the
# probe and silently fall back to nvidia on Linux — crash-looping with
# "nvidia smi not found" on an AMD-only box.
if [[ "$VENDOR_BIN" == "rocm-smi" ]]; then
  {
    echo "GPU_VENDOR=amd"
    echo "ROCM_SMI_PATH=${ROCM_BIN}"
  } >> "$ENV_FILE"
elif [[ "$VENDOR_BIN" == "intel-sysfs" ]]; then
  echo "GPU_VENDOR=intel" >> "$ENV_FILE"
elif [[ "$VENDOR_BIN" == "amdgpu-sysfs" ]]; then
  echo "GPU_VENDOR=amd" >> "$ENV_FILE"
else
  echo "GPU_VENDOR=nvidia" >> "$ENV_FILE"
fi
[[ -n "$EXTRA_ENV" ]] && printf '%s\n' "$EXTRA_ENV" >> "$ENV_FILE"
chmod 0600 "$ENV_FILE"
chown root:root "$ENV_FILE"

# ──────────────────────────────────────────────────────────────────────
# systemd unit
# ──────────────────────────────────────────────────────────────────────
NODE_BIN="$(command -v node)"
# CAP_SYS_PTRACE lets the agent read /proc/<pid>/fdinfo and
# /proc/<pid>/root of processes owned by other users (root containers
# such as Ollama or a llama.cpp Vulkan server). On AMD, fdinfo is the
# only way to see GPU clients that skip /dev/kfd, and /proc/<pid>/root
# is where a containerised Ollama keeps the manifests naming its models.
# Ambient so the unprivileged service user gets it; bounded to that one
# capability. The capability alone would also allow ptrace(ATTACH) on
# root processes, so the syscalls that act on another process (attach,
# memory read/write, fd theft) are filtered out: only the /proc read
# checks remain. --no-ptrace skips all of it.
PTRACE_UNIT=""
# Drop-in the v0.10.2 UI suggested before --upgrade existed: the unit
# below now carries the same lines, and it would override --no-ptrace.
rm -f "${SVC_FILE}.d/ptrace.conf"
rmdir "${SVC_FILE}.d" 2>/dev/null || true
if [[ $PTRACE -eq 1 ]]; then
  PTRACE_UNIT="AmbientCapabilities=CAP_SYS_PTRACE
CapabilityBoundingSet=CAP_SYS_PTRACE
SystemCallArchitectures=native
SystemCallFilter=~ptrace process_vm_readv process_vm_writev pidfd_getfd
SystemCallErrorNumber=EPERM"
fi
cat > "$SVC_FILE" <<EOF
[Unit]
Description=GpuViewR Agent
Documentation=https://github.com/Erreur32/GpuViewR
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${BIN_PATH}
# Restart=always (not on-failure): the agent self-replaces its binary on
# hub-pushed updates and exits 0 to let the supervisor pick up the new
# code. on-failure would treat that as success and leave the service dead.
Restart=always
RestartSec=5

# Hardening — agent only needs network out + read /proc + spawn nvidia-smi.
NoNewPrivileges=true
ProtectSystem=strict
# read-only, not true: model stores often live under /home (Ollama's
# Docker bind mount of ~/.ollama). Unix permissions still apply, the
# service user only reads what any local user can.
ProtectHome=read-only
PrivateTmp=true
# Carved out from ProtectSystem=strict so hub-pushed agent_update frames
# can atomically swap agent.mjs (writeFileSync + renameSync). Without it,
# every update attempt EROFSes and spams the journal every welcome.
# The dir is chown'd to the service user above; no other path is writable.
ReadWritePaths=${INSTALL_DIR}
# /proc is needed for the processes feature; keep it readable.
ProcSubset=all
${PTRACE_UNIT}

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable gpuviewr-agent
# restart, not start: on --upgrade (or any re-run) the running agent must
# pick up the new unit and bundle.
systemctl restart gpuviewr-agent

if [[ $UPGRADE -eq 1 ]]; then
  ok "Upgraded and restarted (same host identity)."
else
  ok "Installed and started."
fi
say "Hub URL  : ${WS_URL%/}/agent"
say "Host ID  : ${HOST_ID}"
say "Bundle   : ${BIN_PATH}"
say "Service  : gpuviewr-agent.service"
say ""
say "Watch the agent connect:"
say "  journalctl -u gpuviewr-agent -f"
say ""
say "To refresh this install later (bundle + unit, no token):"
say "  curl -fsSL ${PIN_HINT}${HTTP_URL%/}/install.sh | sudo bash -s -- --upgrade"
say ""
say "To uninstall later:"
say "  curl -fsSL ${PIN_HINT}${HTTP_URL%/}/install.sh | sudo bash -s -- --uninstall"
