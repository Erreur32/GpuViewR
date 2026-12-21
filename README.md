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

**Version 1.0: stable.**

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
<td align="center" valign="top"><b>AMD</b><br/><sub>sysfs amdgpu, ROCm optional</sub></td>
<td align="center" valign="top"><b>Linux</b><br/><sub>systemd / Docker</sub></td>
<td align="center" valign="top"><b>Windows</b><br/><sub>Scheduled Task, PDH</sub></td>
<td align="center" valign="top"><b>macOS</b><br/><sub>Apple Silicon, experimental</sub></td>
</tr>
</table>

[**Live demo**](https://erreur32.github.io/GpuViewR/) · [**Multi-host demo**](https://erreur32.github.io/GpuViewR/fleet?fleet=1) (synthetic data, runs entirely in the browser)

[Install](#install) · [Add a machine](#add-a-machine) · [What is supported](#what-is-supported) · [Documentation](#documentation)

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

- **One dashboard for a mixed fleet**: GPUs auto-detected, several per host; one hub, lightweight agents on Linux (systemd or Docker), Windows and macOS, each host with its own colour on every chart; an agent can report to several hubs
- **LLM-aware process view**: Ollama, llama.cpp, vLLM and more, with the model name and its state (loaded, asleep, unload countdown) asked from the servers themselves, VRAM + GTT, container, "LLM only" filter, top over 24 h
- **Alerts** on GPU metrics and on processes: sustain and cooldown, Discord, Telegram, MQTT, webhook
- **Agent auto-update** from the hub, opt-in per host
- **Exports**: Prometheus, InfluxDB, MQTT
- **API and MCP**: a read-only REST API (`/api/v1`) and MCP server (`/mcp`) so scripts and AI assistants such as Claude Code can query your fleet; off by default ([Docs/API.md](Docs/API.md))
- **Secure by default**: HttpOnly session, lockout after wrong passwords, optional two-factor sign-in, HTTPS port with a pinned certificate for agents, agent updates signed by the owner and checked before they run
- **Single Docker image**, multi-arch (amd64, arm64), English and French UI

## Install

The hub runs on **Linux with Docker** (Compose v2). For NVIDIA it also
needs the
[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/install-guide.html);
AMD only needs the `amdgpu` driver.

```bash
mkdir -p /opt/gpuviewr && cd /opt/gpuviewr
curl -fsSL https://raw.githubusercontent.com/Erreur32/GpuViewR/main/install.sh | bash
```

The installer detects the GPU (NVIDIA, AMD or none), writes
`docker-compose.yaml` and a `.env` with random secrets, then starts the
stack. Open `http://<your-host-ip>:7510` and create the first account: it
becomes admin.

**Update:** `docker compose pull && docker compose up -d`. The images
are tagged `latest`, `1` (any 1.x release, never a breaking change),
`1.0` and `1.0.0`: pin the one you prefer in `docker-compose.yaml`.

Compose files to write by hand, `.env` settings, reverse proxy, hub on
macOS: [Docs/INSTALL.md](Docs/INSTALL.md).

## Add a machine

In the hub: **Settings → Hosts → + Add host**. The dialog gives a
ready-to-paste install command for Linux, Docker, Windows or macOS. The
machines you monitor need no Docker. Details for each platform,
multi-hub and auto-update: [Docs/REMOTE_HOSTS.md](Docs/REMOTE_HOSTS.md).

## What is supported

**Stable** (used daily, covered by the 1.x promise below):

| | |
|---|---|
| Hub | Linux + Docker, amd64 and arm64 |
| Linux agent, NVIDIA | systemd or Docker |
| Linux agent, AMD | systemd or Docker, APUs included (Strix Halo), no ROCm needed |
| Windows agent, NVIDIA | Scheduled Task |
| Windows agent, AMD | GPU % and VRAM only, no fan, temperature or power (Windows does not expose them) |

**Experimental** (works on test data, never confirmed on real hardware).
A report, even "it works", moves it to stable: open an
[issue](https://github.com/Erreur32/GpuViewR/issues).

| | How you can help |
|---|---|
| macOS agent (Apple Silicon) | Two-minute capture: [Help the macOS agent](agent/README.md#help-the-macos-agent) |
| Intel GPUs, Linux (i915 / xe) and Windows | Report GPU %, memory and the process list |
| Fan speed on discrete Radeon cards, Linux | Compare the fan % with your vendor tool |
| Machine fan shown when the GPU has none, Linux | Compare the Fan gauge with `sensors` |
| Hub on macOS or Windows (Docker Desktop), aggregator only | Report whether it starts and receives agents |

**Planned**: process list on macOS, roles and permissions (RBAC).

## Stability

GpuViewR follows [Semantic Versioning](https://semver.org/). From 1.0.0,
every 1.x release keeps working with what you already have:

- agents of any 1.x version talk to a hub of any 1.x version;
- the REST API (`/api/v1`), the MCP tools, the Prometheus metric names and
  the `.env` settings keep their names and meaning;
- the database upgrades itself, no step by hand.

Anything that breaks one of these waits for 2.0 and is announced in the
[changelog](CHANGELOG.md). Experimental features are outside this promise.

## Documentation

| | |
|---|---|
| [Install & configuration](Docs/INSTALL.md) | Hub install, update, first login, `.env` reference, reverse proxy, troubleshooting |
| [Remote hosts](Docs/REMOTE_HOSTS.md) | Linux, Docker, Windows, macOS agents, multi-hub, auto-update |
| [Agent reference](agent/README.md) | Every agent install mode and environment variable |
| [API & MCP](Docs/API.md) | Read-only REST API and MCP server, tokens, endpoints, tools |
| [Architecture](Docs/ARCHITECTURE.md) | How hub and agents fit together, collectors per platform |
| [Migration](Docs/MIGRATION.md) | Coming from bigsk1/gpu-monitor or from a 0.x release |
| [Changelog](CHANGELOG.md) | Every release |

## Contributing

See [Docs/CONTRIBUTING.md](Docs/CONTRIBUTING.md). Quick local dev with
fake GPUs:

```bash
npm install
npm run dev:mock     # dashboard on http://localhost:5181, API on :3015
```

License: MIT (see [LICENSE](LICENSE)).
