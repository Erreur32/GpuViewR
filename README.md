# GpuViewR, GPU monitoring built for local LLMs

<div align="center">

<img src="public/GpuViewR-Ban.png" alt="GpuViewR" width="628" height="458" />

[![Release](https://img.shields.io/github/v/release/Erreur32/GpuViewR?style=for-the-badge&logo=github&logoColor=white&label=Release&color=111827)](https://github.com/Erreur32/GpuViewR/releases)
![Docker](https://img.shields.io/badge/Docker-Ready-1f2937?style=for-the-badge&logo=docker&logoColor=38bdf8)
![NVIDIA](https://img.shields.io/badge/NVIDIA-GPU-111827?style=for-the-badge&logo=nvidia&logoColor=76b900)
![AMD](https://img.shields.io/badge/AMD-ROCm-111827?style=for-the-badge&logo=amd&logoColor=ed1c24)
![macOS](https://img.shields.io/badge/macOS-Apple_Silicon-111827?style=for-the-badge&logo=apple&logoColor=white)
[![API](https://img.shields.io/badge/API-read--only-111827?style=for-the-badge&logo=json&logoColor=white)](Docs/API.md)
[![MCP](https://img.shields.io/badge/MCP-powered-111827?style=for-the-badge&logo=modelcontextprotocol&logoColor=white)](Docs/API.md)
[![License](https://img.shields.io/badge/License-MIT-111827?style=for-the-badge&color=111827&labelColor=111827&logoColor=white)](LICENSE)

[![OSSF Scorecard](https://img.shields.io/ossf-scorecard/github.com/Erreur32/GpuViewR?style=for-the-badge&label=Scorecard)](https://scorecard.dev/viewer/?uri=github.com/Erreur32/GpuViewR)
[![CodeQL](https://img.shields.io/badge/CodeQL-active-brightgreen?style=for-the-badge&logo=github)](https://github.com/Erreur32/GpuViewR/security/code-scanning)
[![Snyk](https://img.shields.io/github/actions/workflow/status/Erreur32/GpuViewR/snyk.yml?style=for-the-badge&logo=snyk&logoColor=white&label=Snyk&color=111827)](https://github.com/Erreur32/GpuViewR/actions/workflows/snyk.yml)
[![SonarCloud](https://img.shields.io/sonar/quality_gate/Erreur32_GpuViewR2?server=https%3A%2F%2Fsonarcloud.io&style=for-the-badge&logo=sonarcloud&logoColor=white&label=Sonar)](https://sonarcloud.io/summary/overall?id=Erreur32_GpuViewR2)

**Real-time multi-host GPU monitoring, built for local LLMs. NVIDIA, AMD and Intel, single Docker image.**

</div>

> 🧠 **Built for AI / LLM workloads** (Ollama, llama.cpp, vLLM, ComfyUI,
> LM Studio, ...): VRAM, utilization, temperature and per-process usage
> across your whole fleet, in real time. Works just as well for gaming and
> render boxes.

<div align="center">

<table>
<tr>
<td align="center" width="20%" height="64"><img src="public/icons/nvidia.svg" height="48" alt="NVIDIA" /></td>
<td align="center" width="20%" height="64"><img src="public/icons/amd.svg" height="48" alt="AMD" /></td>
<td align="center" width="20%" height="64"><img src="public/icons/linux.svg" height="48" alt="Linux" /></td>
<td align="center" width="20%" height="64"><img src="public/icons/windows.svg" height="48" alt="Windows" /></td>
<td align="center" width="20%" height="64"><img src="public/icons/apple.svg" height="48" alt="macOS" /></td>
</tr>
<tr>
<td align="center" valign="top"><b>NVIDIA</b><br/><sub>nvidia-smi + pmon</sub></td>
<td align="center" valign="top"><b>AMD</b><br/><sub>ROCm / sysfs amdgpu</sub></td>
<td align="center" valign="top"><b>Linux</b><br/><sub>systemd / Docker</sub></td>
<td align="center" valign="top"><b>Windows</b><br/><sub>Scheduled Task - PDH</sub></td>
<td align="center" valign="top"><b>macOS</b><br/><sub>Apple Silicon - LaunchAgent</sub></td>
</tr>
</table>

**One dashboard for a mixed fleet**: NVIDIA, AMD and Intel GPUs on Linux,
Windows and macOS, each host with its own colour on every chart.

✅ **Agents used daily** on Linux (NVIDIA, AMD incl. APUs) and Windows
(NVIDIA, AMD). Other combinations: see [what is tested](#roadmap-and-help-wanted).

</div>

<div align="center">

[**Live demo**](https://erreur32.github.io/GpuViewR/) · [**Multi-host demo**](https://erreur32.github.io/GpuViewR/fleet?fleet=1) (synthetic data, runs entirely in the browser)

[Install](#install) · [Add a machine](#add-a-machine) · [Documentation](#documentation) · [Contributing](Docs/CONTRIBUTING.md)

</div>

---

<div align="center">

<img src="Docs/screenshots/dashboard.png" alt="GpuViewR GPU dashboard: live charts, PCIe link and the Ollama process using the GPU" />

<details>
<summary><b>Hosts view</b>: fleet chart and the LLM models loaded across hosts</summary>
<br />

<img src="Docs/screenshots/hosts.png" alt="GpuViewR hosts view: fleet chart and the LLM models loaded across hosts" />

</details>

</div>

## Features

- **NVIDIA, AMD, Intel**: auto-detected, multi-GPU per host
- **Multi-host**: one hub, lightweight agents on Linux (systemd or Docker), Windows and macOS; an agent can also report to several hubs
- **LLM-aware process view**: Ollama, llama.cpp, vLLM and more, model name and state (loaded / asleep / unload countdown) asked from the servers themselves, VRAM + GTT, container, "LLM only" filter, top over 24 h, process alerts
- **Alerts**: sustain + cooldown, Discord / Telegram / MQTT / webhook
- **Exports**: Prometheus, InfluxDB, MQTT
- **API and MCP powered**: a read-only REST API (`/api/v1`) and a read-only MCP server (`/mcp`) so scripts and AI assistants such as Claude Code can query your fleet; off by default, access tokens in Settings ([Docs/API.md](Docs/API.md))
- **Agent auto-update** from the hub, signed, opt-in per host
- **Secure sign-in**: lockout after wrong passwords, optional two-factor (authenticator app), HTTPS for agents without a domain name
- **Single Docker image**, multi-arch (amd64 / arm64), English / French UI

## Install

**Where the hub runs** (it ships as a Docker image only):

- **Linux + Docker** (amd64 or arm64), **stable**: full install, and the
  only one where the hub also monitors its own GPU. Needs Docker with
  Compose v2, plus the
  [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html)
  for NVIDIA. AMD only needs the `amdgpu` driver.
- **macOS + Docker Desktop**, **in development**: aggregator only, the
  Mac's own GPU is not seen. `install.sh` is Linux-only, set it up
  [by hand](Docs/INSTALL.md#hub-on-macos-docker-desktop).
- **Windows**, **in development**: no documented hub yet. Docker Desktop
  on WSL2 should run it as an aggregator, untested.

The hub on macOS and Windows needs user feedback to be finished, see
[Roadmap and help wanted](#roadmap-and-help-wanted).

The machines you monitor need no Docker: agents run natively on Linux,
Windows and macOS, see [Add a machine](#add-a-machine).

The steps below are for Linux.

**1. Run the installer** in the directory that will hold the stack:

```bash
mkdir -p /opt/gpuviewr && cd /opt/gpuviewr
curl -fsSL https://raw.githubusercontent.com/Erreur32/GpuViewR/main/install.sh | bash
```

It detects the GPU (NVIDIA, AMD or none), writes `docker-compose.yaml` and
a `.env` with random secrets, then starts the stack. No GPU, or a missing
toolkit: the hub still starts alone and tells you what to fix.

**2. Open** `http://<your-host-ip>:7510` and create the first account,
it becomes admin.

**Update:** `docker compose pull && docker compose up -d`. Docker agents
installed before v0.13.0 need one extra mount, see
[Troubleshooting](Docs/INSTALL.md#troubleshooting). Coming to v0.20.0: everyone
signs in again once, and a hub behind a reverse proxy should set `TRUST_PROXY`,
see [Behind a reverse proxy](Docs/INSTALL.md#behind-a-reverse-proxy).

| Need | See |
|---|---|
| Write the compose file yourself (hub only, NVIDIA, AMD) | [Compose examples](Docs/INSTALL.md#compose-examples) |
| Platform details and detection rules | [Supported hub platforms](Docs/INSTALL.md#supported-hub-platforms) |
| `.env` settings, first login, troubleshooting | [Docs/INSTALL.md](Docs/INSTALL.md) |

## Add a machine

In the hub: **Settings → Hosts → + Add host**. The dialog gives a
ready-to-paste install command for Linux, Docker, Windows or macOS. Linux
(NVIDIA, AMD) and Windows (NVIDIA) agents are used daily; macOS and Intel
still need testers. See
[Docs/REMOTE_HOSTS.md](Docs/REMOTE_HOSTS.md) for each platform, multi-hub
and auto-update.

## Documentation

| | |
|---|---|
| [Install & configuration](Docs/INSTALL.md) | Hub install, update, first login, `.env` reference, troubleshooting |
| [Remote hosts](Docs/REMOTE_HOSTS.md) | Linux, Docker, Windows, macOS agents, multi-hub, auto-update |
| [Agent reference](agent/README.md) | Every agent install mode and environment variable |
| [API & MCP](Docs/API.md) | Read-only REST API and MCP server, tokens, endpoints, tools |
| [Architecture](Docs/ARCHITECTURE.md) | How hub and agents fit together, collectors per platform |
| [Migration](Docs/MIGRATION.md) | Coming from bigsk1/gpu-monitor, upgrade notes |
| [Changelog](CHANGELOG.md) | Every release |

## Roadmap and help wanted

**The agents work today** on most machines: Linux with NVIDIA or AMD
(systemd or Docker, APUs included) and Windows with NVIDIA or AMD, all
reporting to a Linux hub with the LLM-aware process list. What remains is
hardware nobody has tested yet (macOS, Intel, discrete Radeon fan speed)
and the hub outside Linux.

Your reports are what moves those forward: open an
[issue](https://github.com/Erreur32/GpuViewR/issues) with what you see, even
"it works".

| Area | Status | How you can help |
|---|---|---|
| **Linux agent, NVIDIA** (systemd or Docker) | ✅ Works, used daily | Docker agent on a recent driver: keep `pid: host` (in the compose files since v0.11.15, the UI tells you if it's missing) |
| **Linux agent, AMD**, APUs included (Strix Halo) | ✅ Works, used daily; process list read from the kernel, `rocm-smi` no longer needed (v0.11.17); APU memory shown as VRAM + GTT (v0.11.21) | |
| **Windows agent, NVIDIA** | ✅ Works (RTX 3090 Ti gaming PC, Quadro RTX 4000 on a 2018 driver since v0.11.20) | |
| **Windows agent, AMD** | ✅ Works through Windows performance counters: GPU % and VRAM only, no fan, temperature or power (shown as N/A) | |
| **Hub on Linux + Docker** | ✅ Works, used daily | |
| Fan speed on discrete Radeon cards, Linux (v0.11.17) | Tested on fixtures only | Compare GpuViewR's fan % with your vendor tool |
| AMD without ROCm installed | Kernel path used daily on Jarvis; the installer on such a host is untested | Report the installer output |
| Windows agent, Intel GPU | Should work through the same counters, untested | Report whether GPU % moves under load |
| Intel GPUs on Linux, i915 / xe (v0.11.0) | Tested on fixtures only | Report GPU %, memory and the process list |
| macOS agent (Apple Silicon) | Tested on synthetic data only, never on a real Mac | Two-minute capture: [Help the macOS agent](agent/README.md#help-the-macos-agent) |
| macOS process list | Planned, needs a Mac to build against | Same capture as above |
| Hub on macOS (Docker Desktop) | Aggregator only, untested | Report whether it starts and receives agents |
| Hub on Windows (Docker Desktop / WSL2) | Untested | Same |
| Machine fan as a fallback when the GPU has none, Linux (v0.14.0) | Tested on fixtures only | Report the Fan gauge ("machine fan, not the GPU") against `sensors` |
| Filesystem handshake (replaces the sidecar bootstrap secret) | Planned | |
| Roles and permissions (RBAC) | Planned | |

## Contributing

See [Docs/CONTRIBUTING.md](Docs/CONTRIBUTING.md). Quick local dev with
fake GPUs:

```bash
npm install
npm run dev:mock     # dashboard on http://localhost:5181, API on :3015
```

License: MIT (see [LICENSE](LICENSE)).
