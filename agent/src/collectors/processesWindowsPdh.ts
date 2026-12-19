// Windows GPU-process collector, same `ProcessCollectorHandle` contract
// as the nvidia/rocm variants. The Linux collectors lean on /proc and
// `nvidia-smi pmon`, neither exists on Windows (pmon is unsupported
// under WDDM), so this one reads the per-process PDH counters Task
// Manager uses, through the language-independent WMI classes:
//
//   GPUEngine         pid_<pid>_luid_<hi>_<lo>_phys_<n>_eng_<e>_engtype_<t>
//   GPUProcessMemory  pid_<pid>_luid_<hi>_<lo>_phys_<n>   (DedicatedUsage)
//
// That covers every vendor (NVIDIA, AMD, Intel) and gives a real
// per-pid GPU% plus dedicated VRAM, which nvidia-smi can't report in
// WDDM mode. Name, cumulative CPU time and command line come from
// Get-Process / Win32_Process in the same PowerShell loop.
//
// Rows are keyed by adapter ("luid_…_phys_<n>"). When the GPU samples
// come from the PDH collector the uuid is derived from that key; when
// they come from nvidia-smi (real GPU-xxxx uuids), the adapter → uuid
// mapping is learnt by matching pids against `nvidia-smi -q -d PIDS`.
// Under LOCAL SERVICE that list can be empty: the cards left are matched
// by vendor and name, read from the DirectX registry key (no rights needed).

import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../logger.js';
import { createPsLoop } from './_psLoop.js';
import { pdhAdapterUuid } from './gpuWindowsPdh.js';
import { classifyLLM, type LLMResolvers } from './llmClassifier.js';
import {
  parseBusUuidMap,
  parseQueryPids,
  type AgentGpuProcess,
  type GpuProcessType,
  type ProcessCollectorHandle,
  type ProcessSnapshot,
} from './processes.js';

const execFileAsync = promisify(execFile);

export type PdhProcessCollectorOptions = Readonly<{
  tickMs: number;
  /** Set when GPU samples come from nvidia-smi: processes are then
   *  attributed to the real NVIDIA uuids instead of PDH adapter keys. */
  nvidiaSmiPath?: string;
  onSnapshot: (snap: ProcessSnapshot) => void;
  llmResolvers?: LLMResolvers;
}>;

const MIN_TICK_MS = 2_000;
// PDH lists every process holding any VRAM, i.e. every window on the
// desktop (Task Manager's view). Only keep what actually explains the
// GPU load: a real VRAM footprint, or engine time in the last BUSY_HOLD_MS
// (the hold stops a 1-2 % browser row from blinking in and out).
const MIN_VRAM_MIB = 256;
const MIN_BUSY_PCT = 1;
const BUSY_HOLD_MS = 30_000;
// "System": kernel-side paging/scheduling done for other processes,
// not something the user can act on.
const SYSTEM_PID = 4;
// Retry window for the adapter → NVIDIA uuid mapping when an adapter
// stays unmapped (iGPU, Basic Render Driver: those never map).
const NVIDIA_MAP_TTL_MS = 60_000;
const NVIDIA_PCI_VENDOR = 0x10de;

const PS_SCRIPT_TEMPLATE = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# pid -> command line. Win32_Process is the slow part of the loop, so
# each pid is looked up once and dropped when it leaves the GPU.
$cmdCache = @{}

# Display adapters known to DirectX, re-read when a new one shows up in the
# counters (a driver restart changes the LUID).
$adapters = @()
$seenKeys = @{}
function Read-Adapters {
  foreach ($k in @(Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\DirectX' -ErrorAction SilentlyContinue)) {
    $a = Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue
    if ($null -eq $a.AdapterLuid) { continue }
    $hex = ([int64]$a.AdapterLuid).ToString('X16')
    [ordered]@{
      luid   = 'luid_0x' + $hex.Substring(0, 8) + '_0x' + $hex.Substring(8)
      vendor = [int64]$a.VendorId
      name   = [string]$a.Description
    }
  }
}

function Emit-Snapshot {
  $engines = $null
  $mem = $null
  try { $engines = Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction SilentlyContinue } catch {}
  try { $mem     = Get-CimInstance -ClassName Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction SilentlyContinue } catch {}

  if ((-not $engines) -and (-not $mem)) {
    Write-Output '{"procs":[],"err":"no_counters"}'
    return
  }

  $rows = @{}
  if ($engines) {
    foreach ($e in $engines) {
      if ($e.Name -match '^pid_(\d+)_(luid_0x[0-9a-fA-F]+_0x[0-9a-fA-F]+_phys_\d+)_eng_\d+_engtype_(.*)$') {
        $k = "$($matches[1])|$($matches[2])"
        $engType = $matches[3]
        if (-not $rows.ContainsKey($k)) {
          $rows[$k] = [ordered]@{ Pid = [int]$matches[1]; Key = $matches[2]; Util = 0; DedBytes = 0; G = $false; C = $false }
        }
        $u = [int]$e.UtilizationPercentage
        if ($u -gt $rows[$k].Util) { $rows[$k].Util = $u }
        if ($u -gt 0) {
          if ($engType -match '^(3D|Graphics)') { $rows[$k].G = $true }
          elseif ($engType -match '^(Compute|Cuda)') { $rows[$k].C = $true }
        }
      }
    }
  }

  if ($mem) {
    foreach ($m in $mem) {
      if ($m.Name -match '^pid_(\d+)_(luid_0x[0-9a-fA-F]+_0x[0-9a-fA-F]+_phys_\d+)$') {
        $k = "$($matches[1])|$($matches[2])"
        if (-not $rows.ContainsKey($k)) {
          $rows[$k] = [ordered]@{ Pid = [int]$matches[1]; Key = $matches[2]; Util = 0; DedBytes = 0; G = $false; C = $false }
        }
        $rows[$k].DedBytes = [int64]$m.DedicatedUsage
      }
    }
  }

  # Same population as Task Manager's GPU columns: anything holding
  # dedicated VRAM or currently busy on an engine. pid 0 is the idle
  # pseudo-process.
  $active = @($rows.Values | Where-Object { $_.Pid -ne 0 -and ($_.Util -gt 0 -or $_.DedBytes -gt 0) })
  $pids = @($active | ForEach-Object { $_.Pid } | Sort-Object -Unique)

  $info = @{}
  if ($pids.Count -gt 0) {
    foreach ($p in @(Get-Process -Id $pids -ErrorAction SilentlyContinue)) {
      $path = $null
      $cpu = $null
      try { $path = $p.Path } catch {}
      try { $cpu = $p.TotalProcessorTime.TotalSeconds } catch {}
      $info[[int]$p.Id] = @{ Name = $p.ProcessName; Path = $path; Cpu = $cpu }
    }
    $missing = @($pids | Where-Object { -not $cmdCache.ContainsKey($_) })
    if ($missing.Count -gt 0) {
      $filter = ($missing | ForEach-Object { "ProcessId=$_" }) -join ' OR '
      try {
        foreach ($w in @(Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId,CommandLine -ErrorAction SilentlyContinue)) {
          $cmdCache[[int]$w.ProcessId] = [string]$w.CommandLine
        }
      } catch {}
      # Unreadable or already gone: remember the miss, don't re-query every tick.
      foreach ($id in $missing) { if (-not $cmdCache.ContainsKey($id)) { $cmdCache[$id] = '' } }
    }
  }
  foreach ($id in @($cmdCache.Keys)) { if ($pids -notcontains $id) { $cmdCache.Remove($id) } }

  $list = New-Object System.Collections.ArrayList
  foreach ($r in $active) {
    $i = $info[$r.Pid]
    [void]$list.Add([ordered]@{
      pid    = $r.Pid
      key    = $r.Key
      util   = $r.Util
      ded_mb = [int]([math]::Round($r.DedBytes / 1MB))
      g      = $r.G
      c      = $r.C
      name   = if ($i) { $i.Name } else { $null }
      path   = if ($i) { $i.Path } else { $null }
      cpu_s  = if ($i) { $i.Cpu } else { $null }
      cmd    = $cmdCache[$r.Pid]
    })
  }

  $newKeys = @($rows.Values | ForEach-Object { $_.Key } | Where-Object { -not $seenKeys.ContainsKey($_) })
  if ($newKeys.Count -gt 0) {
    foreach ($k in $newKeys) { $seenKeys[$k] = $true }
    $script:adapters = @(Read-Adapters)
  }

  $payload = @{ procs = $list; adapters = $adapters } | ConvertTo-Json -Compress -Depth 4
  Write-Output $payload
}

while ($true) {
  try { Emit-Snapshot } catch {
    $msg = $_.Exception.Message -replace '"','\"' -replace "[\r\n]+", ' '
    Write-Output ('{"procs":[],"err":"' + $msg + '"}')
  }
  Start-Sleep -Milliseconds __TICK_MS__
}
`;

/** One (pid, adapter) row as printed by the PowerShell loop. */
export interface PdhProcRow {
  pid: number;
  key: string;
  util: number;
  ded_mb: number;
  g: boolean;
  c: boolean;
  name: string | null;
  path: string | null;
  cpu_s: number | null;
  cmd: string | null;
}

/** A display adapter from the DirectX registry key. `luid` is the start of
 *  the rows' `key`. */
export interface PdhAdapter {
  luid: string;
  vendor: number;
  name: string;
}

interface PdhProcPayload {
  procs: PdhProcRow[];
  adapters: PdhAdapter[];
  err?: string;
}

/** Parse one JSON line; null when it isn't valid JSON. */
export function parsePdhProcLine(line: string): PdhProcPayload | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { procs?: unknown; adapters?: unknown; err?: unknown };
  const procs = Array.isArray(obj.procs)
    ? obj.procs.filter((p): p is PdhProcRow =>
        !!p && typeof p === 'object' && Number.isFinite((p as PdhProcRow).pid) && typeof (p as PdhProcRow).key === 'string')
    : [];
  const adapters = Array.isArray(obj.adapters)
    ? obj.adapters.filter((a): a is PdhAdapter =>
        !!a && typeof a === 'object' && typeof (a as PdhAdapter).luid === 'string' && typeof (a as PdhAdapter).name === 'string')
    : [];
  return { procs, adapters, ...(typeof obj.err === 'string' ? { err: obj.err } : {}) };
}

/** Executable basename for the name column, like nvidia-smi rows. */
export function pdhDisplayName(row: Pick<PdhProcRow, 'path' | 'name'>): string {
  if (row.path) return win32.basename(row.path);
  if (row.name) return `${row.name}.exe`;
  return 'unknown';
}

/** Engine-based type for this tick; null when no 3D/compute engine was busy. */
export function pdhType(row: Pick<PdhProcRow, 'g' | 'c'>): GpuProcessType {
  if (row.g && row.c) return 'G+C';
  if (row.g) return 'G';
  if (row.c) return 'C';
  return null;
}

/** Whether a row explains GPU load (see MIN_VRAM_MIB / BUSY_HOLD_MS). */
export function pdhKeepRow(
  row: Pick<PdhProcRow, 'pid' | 'ded_mb'>,
  lastBusyAt: number | undefined,
  now: number,
): boolean {
  if (row.pid === SYSTEM_PID) return false;
  if (row.ded_mb >= MIN_VRAM_MIB) return true;
  return lastBusyAt !== undefined && now - lastBusyAt <= BUSY_HOLD_MS;
}

/**
 * Map PDH adapter keys to NVIDIA uuids from pid overlap. A process
 * drawing on two adapters (dwm.exe, browsers) votes for both, so each
 * uuid goes to the adapter with the most matching pids, and each
 * adapter gets at most one uuid. Unmatched adapters (iGPU) stay absent.
 */
export function matchAdaptersToUuids(
  rows: ReadonlyArray<Pick<PdhProcRow, 'pid' | 'key'>>,
  uuidByPid: ReadonlyMap<number, string>,
): Map<string, string> {
  const votes = new Map<string, number>();
  for (const r of rows) {
    const uuid = uuidByPid.get(r.pid);
    if (!uuid) continue;
    const k = `${r.key}\n${uuid}`;
    votes.set(k, (votes.get(k) ?? 0) + 1);
  }
  const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
  const result = new Map<string, string>();
  const usedUuids = new Set<string>();
  for (const [k] of ranked) {
    const [key, uuid] = k.split('\n');
    if (result.has(key) || usedUuids.has(uuid)) continue;
    result.set(key, uuid);
    usedUuids.add(uuid);
  }
  return result;
}

const cardName = (name: string): string => name.trim().toLowerCase().replace(/^nvidia /, '');

/**
 * Same mapping without pids: the only NVIDIA adapter left is the only card
 * left, else a name carried by one adapter and one card. Two identical cards
 * stay unmapped rather than risk swapping them.
 */
export function matchAdaptersByName(
  keys: Iterable<string>,
  adapters: ReadonlyArray<PdhAdapter>,
  nameByUuid: ReadonlyMap<string, string>,
): Map<string, string> {
  const nvidia = adapters.filter((a) => a.vendor === NVIDIA_PCI_VENDOR);
  const left: Array<{ key: string; name: string }> = [];
  for (const key of new Set(keys)) {
    const adapter = nvidia.find((a) => key.toLowerCase().startsWith(`${a.luid.toLowerCase()}_`));
    if (adapter) left.push({ key, name: cardName(adapter.name) });
  }
  const cards = [...nameByUuid].map(([uuid, name]) => ({ uuid, name: cardName(name) }));
  if (left.length === 1 && cards.length === 1) return new Map([[left[0].key, cards[0].uuid]]);
  const result = new Map<string, string>();
  for (const { key, name } of left) {
    const sameName = cards.filter((c) => c.name === name);
    if (sameName.length === 1 && left.filter((l) => l.name === name).length === 1) result.set(key, sameName[0].uuid);
  }
  return result;
}

interface NvidiaAdapterMap {
  uuidFor(key: string): string | null;
  refresh(rows: ReadonlyArray<PdhProcRow>, adapters: ReadonlyArray<PdhAdapter>): Promise<void>;
}

function createNvidiaAdapterMap(nvidiaSmiPath: string): NvidiaAdapterMap {
  let byKey = new Map<string, string>();
  let refreshedAt = 0;
  let warned = false;

  async function smi(args: string[]): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(nvidiaSmiPath, args, { timeout: 10_000, windowsHide: true });
      return stdout;
    } catch (err) {
      logger.debug('proc', `nvidia-smi ${args[0]} failed: ${(err as Error).message}`);
      return null;
    }
  }

  return {
    uuidFor: (key) => byKey.get(key) ?? null,
    async refresh(rows, adapters): Promise<void> {
      if (rows.every((r) => byKey.has(r.key))) return;
      if (Date.now() - refreshedAt < NVIDIA_MAP_TTL_MS) return;
      refreshedAt = Date.now();
      const [busOut, pidsOut] = await Promise.all([
        smi(['--query-gpu=pci.bus_id,uuid,name', '--format=csv,noheader']),
        smi(['-q', '-d', 'PIDS']),
      ]);
      if (busOut === null) return;
      const uuidByBus = parseBusUuidMap(busOut);
      const uuidByPid = new Map<number, string>();
      for (const e of parseQueryPids(pidsOut ?? '')) {
        const uuid = uuidByBus.get(e.busId);
        if (uuid) uuidByPid.set(e.pid, uuid);
      }
      byKey = matchAdaptersToUuids(rows, uuidByPid);
      const mapped = new Set(byKey.values());
      const nameByUuid = new Map<string, string>();
      for (const line of busOut.split('\n')) {
        const [, uuid, name] = line.split(',').map((s) => s.trim());
        if (uuid && name && !mapped.has(uuid)) nameByUuid.set(uuid, name);
      }
      const keys = rows.map((r) => r.key).filter((k) => !byKey.has(k));
      for (const [key, uuid] of matchAdaptersByName(keys, adapters, nameByUuid)) byKey.set(key, uuid);
      if (byKey.size === 0 && rows.length > 0 && !warned) {
        warned = true;
        logger.warn('proc', 'GPU processes found, but none could be attributed to an NVIDIA card: the process list stays empty');
      }
    },
  };
}

export function createPdhProcessCollector(opts: PdhProcessCollectorOptions): ProcessCollectorHandle {
  const tickMs = Math.max(opts.tickMs, MIN_TICK_MS);
  const nvidiaMap = opts.nvidiaSmiPath ? createNvidiaAdapterMap(opts.nvidiaSmiPath) : null;
  const uuidFor = (key: string): string | null => (nvidiaMap ? nvidiaMap.uuidFor(key) : pdhAdapterUuid(key));
  // Engines only flag a type while busy; keep the last one seen so an
  // idle row doesn't flicker between "G" and blank.
  const lastType = new Map<number, GpuProcessType>();
  const prevCpu = new Map<number, { cpuS: number; ts: number }>();
  const lastBusyAt = new Map<number, number>();
  let lastErrLogged = '';
  let inflight = false;

  function cpuPct(pid: number, cpuS: number | null, now: number): number | null {
    if (cpuS === null || !Number.isFinite(cpuS)) return null;
    const before = prevCpu.get(pid);
    prevCpu.set(pid, { cpuS, ts: now });
    if (!before) return null;
    const dt = (now - before.ts) / 1000;
    const dCpu = cpuS - before.cpuS;
    if (dt <= 0 || dCpu < 0) return null;
    return Math.round((dCpu / dt) * 100 * 10) / 10;
  }

  async function handleLine(line: string): Promise<void> {
    const payload = parsePdhProcLine(line);
    if (!payload) {
      logger.debug('proc', `pdh: bad JSON: ${line.slice(0, 120)}`);
      return;
    }
    if (payload.err && payload.err !== lastErrLogged) {
      lastErrLogged = payload.err;
      logger.warn('proc', `pdh: PowerShell reported: ${payload.err}`);
    }
    if (nvidiaMap) await nvidiaMap.refresh(payload.procs, payload.adapters);

    const now = Date.now();
    const alive = new Set<number>();
    // A pid listed on two adapters is sampled once and shown on both rows.
    const cpuThisTick = new Map<number, number | null>();
    const processes: AgentGpuProcess[] = [];
    for (const row of payload.procs) {
      if (row.util >= MIN_BUSY_PCT) lastBusyAt.set(row.pid, now);
    }
    for (const row of payload.procs) {
      const uuid = uuidFor(row.key);
      if (!uuid) continue; // adapter the hub has no card for
      if (!pdhKeepRow(row, lastBusyAt.get(row.pid), now)) continue;
      alive.add(row.pid);
      const type = pdhType(row) ?? lastType.get(row.pid) ?? null;
      if (type) lastType.set(row.pid, type);
      const command = row.cmd || null;
      const llm = classifyLLM(command, opts.llmResolvers, row.pid);
      if (!cpuThisTick.has(row.pid)) cpuThisTick.set(row.pid, cpuPct(row.pid, row.cpu_s, now));
      processes.push({
        pid: row.pid,
        process_name: pdhDisplayName(row),
        gpu_uuid: uuid,
        used_memory: Number.isFinite(row.ded_mb) ? row.ded_mb : 0,
        type,
        command,
        cpu_pct: cpuThisTick.get(row.pid) ?? null,
        gpu_pct: Number.isFinite(row.util) ? row.util : null,
        llm_runtime: llm.runtime,
        llm_model: llm.model,
        llm_hint: llm.hint,
      });
    }
    for (const pid of prevCpu.keys()) if (!alive.has(pid)) prevCpu.delete(pid);
    for (const pid of lastType.keys()) if (!alive.has(pid)) lastType.delete(pid);
    for (const [pid, at] of lastBusyAt) if (now - at > BUSY_HOLD_MS) lastBusyAt.delete(pid);
    opts.onSnapshot({ tsEpoch: Math.floor(now / 1000), processes });
  }

  const loop = createPsLoop({
    tag: 'proc',
    label: 'pdh',
    script: PS_SCRIPT_TEMPLATE.replace('__TICK_MS__', String(tickMs)),
    onLine: (line) => {
      // Drop a tick rather than queue it while the nvidia-smi lookup runs.
      if (inflight) return;
      inflight = true;
      void handleLine(line).finally(() => { inflight = false; });
    },
  });

  return {
    available(): boolean {
      return process.platform === 'win32';
    },
    start(): void {
      const source = nvidiaMap ? 'mapped to nvidia-smi uuids' : 'PDH adapters';
      logger.success('proc', `PDH process collector started (tick=${tickMs}ms, ${source})`);
      loop.start();
    },
    stop(): void {
      loop.stop();
    },
  };
}
