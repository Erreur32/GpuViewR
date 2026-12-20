#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────────────────────
# GpuViewR — remote agent install (Docker variant)
#
# One-liner displayed by the hub UI's Add Host modal:
#   curl -fsSL <hub>/install-agent.sh | bash -s -- \
#     --hub <hub-url> --token <host_id>.<secret>
#
# What it does:
#   1. Parses --hub and --token args.
#   2. Detects local GPU vendor (nvidia-smi + toolkit, then rocm-smi
#      or an amdgpu card with /dev/kfd).
#   3. Downloads docker-compose.agent.{nvidia,amd}.yaml.
#   4. Generates .env (HUB_URL, HOST_ID, AGENT_TOKEN from --token).
#   5. Runs `docker compose up -d` and prints the agent status.
#
# Idempotent: re-running on an existing install keeps the .env intact
# and only pulls the latest compose + restarts.
# ──────────────────────────────────────────────────────────────────────────────
set -euo pipefail

if [ -t 1 ]; then
  R="\033[0m"; B="\033[1m"; G="\033[32m"; Y="\033[33m"; C="\033[36m"; RED="\033[31m"
else
  R=""; B=""; G=""; Y=""; C=""; RED=""
fi

HUB_HTTP=""
TOKEN_COMPOSITE=""
PIN=""
ALLOW_HTTP=0
BRANCH="${GPUVIEWR_BRANCH:-main}"
RAW_URL="https://raw.githubusercontent.com/Erreur32/GpuViewR/${BRANCH}"
FORCE=0

# ── Args ─────────────────────────────────────────────────────────────────────
while [ $# -gt 0 ]; do
  case "$1" in
    --hub)        HUB_HTTP="$2"; shift 2 ;;
    --token)      TOKEN_COMPOSITE="$2"; shift 2 ;;
    --pin)        PIN="$2"; shift 2 ;;
    --allow-http) ALLOW_HTTP=1; shift ;;
    --branch)     BRANCH="$2"; RAW_URL="https://raw.githubusercontent.com/Erreur32/GpuViewR/${BRANCH}"; shift 2 ;;
    --force)      FORCE=1; shift ;;
    -h|--help)
      echo "Usage: $0 --hub <url> --token <host_id>.<secret>"
      echo "  --hub URL       e.g. https://hub.example.com"
      echo "  --token TOKEN   composite token shown by the hub UI"
      echo "                  (format: <uuid>.<opaque-secret>)"
      echo "  --pin PIN       public key of the hub, for its own HTTPS port"
      echo "  --allow-http    accept an http:// hub URL (nothing is encrypted)"
      echo "  --branch NAME   override GitHub branch (default: main)"
      echo "  --force         skip the cross-mode guard (systemd agent already on this host)"
      exit 0 ;;
    *) echo -e "${RED}Unknown arg:${R} $1"; exit 1 ;;
  esac
done

if [ -z "$HUB_HTTP" ] || [ -z "$TOKEN_COMPOSITE" ]; then
  echo -e "${RED}Error:${R} --hub and --token are required."
  echo "Usage: $0 --hub <url> --token <host_id>.<secret>"
  exit 1
fi

echo ""
echo -e "${C}${B}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${R}"
echo -e "${C}${B}  GpuViewR — remote agent install (Docker)${R}"
echo -e "${C}${B}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${R}"
echo ""

# ── Preflight ────────────────────────────────────────────────────────────────
need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo -e "${RED}Error:${R} required command '$1' not found in PATH."
    exit 1
  }
}
need curl
need docker
docker compose version >/dev/null 2>&1 || {
  echo -e "${RED}Error:${R} 'docker compose' v2 plugin is required."
  exit 1
}

# ── Cross-mode guard ─────────────────────────────────────────────────────────
# Refuse if a systemd agent is already running on this host — running it
# alongside a Docker agent double-reports the same GPU under two different
# host_ids, confusing the hub UI. Pass --force to install anyway (e.g.
# deliberately migrating from systemd to Docker — stop the service yourself
# afterwards).
if [ "$FORCE" != "1" ] && command -v systemctl >/dev/null 2>&1 \
   && systemctl list-unit-files 2>/dev/null | grep -q '^gpuviewr-agent\.service'; then
  echo -e "${RED}Error:${R} A systemd agent (gpuviewr-agent.service) already exists on this host."
  echo -e "  Running it alongside a Docker agent double-reports this GPU."
  echo -e "  Stop/remove it first: ${C}sudo systemctl disable --now gpuviewr-agent${R}"
  echo -e "  or re-run with ${C}--force${R} to install anyway."
  exit 1
fi

# ── Split token: <HOST_ID>.<SECRET> on the FIRST dot ─────────────────────────
HOST_ID="${TOKEN_COMPOSITE%%.*}"
AGENT_TOKEN="${TOKEN_COMPOSITE#*.}"
if [ -z "$HOST_ID" ] || [ "$HOST_ID" = "$TOKEN_COMPOSITE" ] || [ -z "$AGENT_TOKEN" ]; then
  echo -e "${RED}Error:${R} --token must be in '<host_id>.<secret>' format."
  exit 1
fi

# ── Convert HUB_HTTP → HUB_WS ────────────────────────────────────────────────
# Hub UI URL (http://...:7510) → agent WS endpoint (ws://...:7510/agent)
case "$HUB_HTTP" in
  https://*)  HUB_WS="${HUB_HTTP/https:\/\//wss://}/agent" ;;
  http://*)   HUB_WS="${HUB_HTTP/http:\/\//ws://}/agent" ;;
  ws://*|wss://*)  HUB_WS="$HUB_HTTP" ;;
  *) echo -e "${RED}Error:${R} --hub must start with http:// https:// ws:// or wss://"; exit 1 ;;
esac
# Strip trailing /agent if user already wrote it once (re-add cleanly)
HUB_WS="${HUB_WS//\/agent\/agent/\/agent}"
# Plain HTTP shows the code and the token to anyone on the path: it has to be
# asked for. An install that already has its .env keeps its address.
if [ "$ALLOW_HTTP" != "1" ] && [[ ! "$HUB_WS" =~ ^(wss://|ws://(localhost|127\.0\.0\.1)[:/]) ]]; then
  echo -e "${RED}Error:${R} ${HUB_HTTP} is not encrypted."
  echo -e "  Use the hub's https:// address (or its own HTTPS port with ${C}--pin${R}),"
  echo -e "  or add ${C}--allow-http${R} on a network you trust."
  exit 1
fi

# ── Vendor detection ─────────────────────────────────────────────────────────
# AMD GPU metrics only need the amdgpu kernel driver (the agent reads
# /sys/class/drm), ROCm is optional. Same check as the master install.sh.
has_amdgpu() {
  local u
  for u in /sys/class/drm/card[0-9]*/device/uevent; do
    grep -qx 'DRIVER=amdgpu' "$u" 2>/dev/null && return 0
  done
  return 1
}

VENDOR=""
if command -v nvidia-smi >/dev/null 2>&1; then
  VENDOR=nvidia
  # The compose GPU reservation (driver: nvidia) needs the NVIDIA
  # Container Toolkit: Docker only offers that driver when the toolkit's
  # hook is on PATH or the nvidia runtime is registered.
  if ! command -v nvidia-container-runtime-hook >/dev/null 2>&1 \
     && ! docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"nvidia":'; then
    echo -e "${RED}Error:${R} NVIDIA GPU found, but the NVIDIA Container Toolkit is not installed."
    echo -e "  Install it (https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html),"
    echo -e "  run ${C}sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker${R},"
    echo -e "  then re-run this command. Or use the systemd agent install, which needs no toolkit."
    exit 1
  fi
  echo -e "  ${G}✓${R} Detected NVIDIA GPU (nvidia-smi + NVIDIA Container Toolkit)"
elif command -v rocm-smi >/dev/null 2>&1 || [ -x /opt/rocm/bin/rocm-smi ] || has_amdgpu; then
  VENDOR=amd
  # docker-compose.agent.amd.yaml maps /dev/kfd: without it the container
  # can't even be created.
  if [ ! -e /dev/kfd ]; then
    echo -e "${RED}Error:${R} AMD GPU found, but ${C}/dev/kfd${R} is missing (amdgpu KFD not available)."
    echo -e "  Load the amdgpu driver with KFD support, or use the systemd agent install."
    exit 1
  fi
  if command -v rocm-smi >/dev/null 2>&1 || [ -x /opt/rocm/bin/rocm-smi ]; then
    echo -e "  ${G}✓${R} Detected AMD GPU (rocm-smi present)"
  else
    echo -e "  ${G}✓${R} Detected AMD GPU (amdgpu driver, no ROCm: metrics OK, process list may be partial)"
  fi
else
  echo -e "${RED}Error:${R} No NVIDIA or AMD GPU found on this host (no nvidia-smi, rocm-smi or amdgpu card)."
  echo -e "  ${Y}○${R} An agent without a GPU has nothing to report, install aborted."
  exit 1
fi

# ── Install dir ──────────────────────────────────────────────────────────────
# Same CWD-respecting logic as install.sh, with a different fallback name
# so the master install doesn't get clobbered if both ran in $HOME.
if [ -n "${GPUVIEWR_INSTALL_DIR:-}" ]; then
  INSTALL_DIR="$GPUVIEWR_INSTALL_DIR"
elif [ "$PWD" = "/" ] || [ "$PWD" = "$HOME" ] || [ "$PWD" = "/tmp" ] || [ "$PWD" = "/root" ]; then
  # Build a stable, short suffix from the hub hostname so multiple agents
  # to different hubs land in distinct directories.
  HUB_SUFFIX=$(echo "$HUB_HTTP" | sed -E 's|^https?://||; s|:.*||; s|[^a-zA-Z0-9.-]|_|g' | head -c 40)
  INSTALL_DIR="$HOME/gpuviewr-agent-${HUB_SUFFIX:-default}"
else
  INSTALL_DIR="$PWD"
fi
mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"
echo -e "  ${G}✓${R} Install dir: ${C}${INSTALL_DIR}${R}"

# ── Refuse to clobber a master install in the same dir ───────────────────────
if [ -f docker-compose.yaml ] && grep -q "container_name: gpuviewr-hub" docker-compose.yaml 2>/dev/null; then
  echo -e "${RED}Error:${R} This directory already contains a master install (gpuviewr-hub service detected)."
  echo -e "  Pick a different directory:"
  echo -e "    ${C}mkdir ~/gpuviewr-agent-${HUB_SUFFIX:-target}${R}"
  echo -e "    ${C}cd ~/gpuviewr-agent-${HUB_SUFFIX:-target}${R}"
  echo -e "    ${C}<re-run the curl one-liner>${R}"
  exit 1
fi

# ── Pull compose ─────────────────────────────────────────────────────────────
echo -e "  ${B}→${R} Pulling docker-compose.agent.${VENDOR}.yaml from branch ${C}${BRANCH}${R}..."
curl -fsSL -o docker-compose.yaml \
  "${RAW_URL}/docker-compose.agent.${VENDOR}.yaml"

# ── .env (idempotent — keep existing) ────────────────────────────────────────
if [ ! -f .env ]; then
  HUB_BASE="${HUB_WS/#ws/http}"; HUB_BASE="${HUB_BASE%/agent}"
  # No -L: the code only goes to the address given here.
  CURL=(curl -fsS)
  HUB_CERT=""
  if [ -n "$PIN" ]; then
    # -k only skips the CA check: the hub is recognized by its pinned key,
    # then the agent trusts only the certificate read here.
    CURL+=(-k --pinnedpubkey "sha256//${PIN}")
    HUB_CERT="$("${CURL[@]}" "${HUB_BASE%/}/agent-cert")" || {
      echo -e "${RED}Error:${R} can't read the hub's certificate (curl error 90 = wrong key)."
      exit 1
    }
  fi
  # A one-time code (gpvc_...) from the hub UI is traded for the agent's own
  # token. Passed on stdin: command lines are visible to every local user.
  case "$AGENT_TOKEN" in gpvc_*)
    AGENT_TOKEN="$(printf 'Authorization: Bearer %s.%s\n' "$HOST_ID" "$AGENT_TOKEN" \
      | "${CURL[@]}" -X POST -H @- "${HUB_BASE%/}/api/agent-enroll")" || {
      echo -e "${RED}Error:${R} the hub refused the enrollment code: it works once and for 15 minutes."
      echo -e "  Get a new one in Settings > Hosts > Rotate token."
      exit 1
    } ;;
  esac
  TZ="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo 'Europe/Paris')"
  cat > .env <<EOF
# GpuViewR remote agent — generated by install-agent.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)
HUB_URL=${HUB_WS}
HUB_CERT=${HUB_CERT}
HOST_ID=${HOST_ID}
AGENT_TOKEN=${AGENT_TOKEN}
TZ=${TZ}

# Tick rate (ms) — how often the agent samples the GPU.
TICK_MS=1000

# Override the GIDs if 'getent group video render' shows different numbers
# (AMD only — required to access /dev/kfd + /dev/dri).
# VIDEO_GID=44
# RENDER_GID=109

# Set to 1 only against a hub with a self-signed cert on private LAN.
# TLS_INSECURE=0
EOF
  chmod 600 .env
  echo -e "  ${G}✓${R} Generated ${C}.env${R} (mode 600)"
else
  echo -e "  ${Y}○${R} ${C}.env${R} already exists — leaving untouched."
  echo -e "    To enroll again with a new code, move it away first."
fi

# ── Up ───────────────────────────────────────────────────────────────────────
echo ""
echo -e "  ${B}→${R} Pulling image..."
docker compose pull || true

echo -e "  ${B}→${R} Starting agent..."
docker compose up -d

# ── Final hint ───────────────────────────────────────────────────────────────
echo ""
echo -e "${G}${B}Done.${R}"
echo -e "  ${B}Vendor:${R}  ${C}${VENDOR}${R}"
echo -e "  ${B}Pushing to:${R} ${C}${HUB_WS}${R}"
echo -e "  ${B}Host ID:${R} ${C}${HOST_ID}${R}"
echo ""
echo -e "  Logs:    ${C}cd ${INSTALL_DIR} && docker compose logs -f${R}"
echo -e "  Update:  ${C}cd ${INSTALL_DIR} && docker compose pull && docker compose up -d${R}"
echo -e "  Stop:    ${C}cd ${INSTALL_DIR} && docker compose down${R}"
echo ""
echo -e "  Check the agent's status on the hub UI — Settings → Hosts."
echo ""
