// Browser-side mock for /api/* in the public demo build.
import { isFleetDemo, fakeFleetHosts, fakeFleetHealth, findDemoHost } from './mockFleet';
// All write endpoints are no-ops that return shapes the UI expects, so
// nothing leaves the tab and nothing is persisted server-side.
import {
  DEMO_GPUS,
  bucketForRange,
  buildHistory,
  fakeAlertEvents,
  fakeAlertPresets,
  fakeAlertRules,
  fakeChangelog,
  fakeDb,
  fakeExportsConfig,
  fakeExportsInfo,
  fakeLogs,
  fakeProcesses,
  fakeStats,
  fakeSystem,
  fakeUpdateConfig,
  fakeUpdateResult,
  fakeWindowsProcesses,
  rangeToSec,
  sampleAt,
  type DemoRule,
} from './data';

const realFetch = globalThis.fetch.bind(globalThis);

// Cosmetic random suffix for the demo's fake enrollment token. The value
// never leaves the browser tab — the modal just needs *something* that
// looks like a token. Uses crypto.getRandomValues so static analyzers
// (Sonar S2245) don't flag the call as weak PRNG even though the
// security model here is "demo, no real auth ever".
function demoTokenSuffix(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function gpuParam(url: URL): number {
  return Math.max(0, Number.parseInt(url.searchParams.get('gpu') || '0', 10) || 0);
}

function specOrDefault(idx: number) {
  return DEMO_GPUS.find((g) => g.index === idx) ?? DEMO_GPUS[0];
}

// Mutable in-memory state so toggling alert rules / installing presets
// feels real for the duration of the demo session. Cleared on reload.
let demoRules: DemoRule[] = fakeAlertRules();
let demoEvents: ReturnType<typeof fakeAlertEvents> = fakeAlertEvents();
let demoExports = fakeExportsConfig();
let demoUpdateConfig = fakeUpdateConfig().config;

interface RouteCtx {
  url: URL;
  method: string;
  body: unknown;
}

type RuleBody = Partial<DemoRule> & {
  enabled?: number | boolean;
  notify_browser?: number | boolean;
  notify_sound?: number | boolean;
  notify_webhook?: number | boolean;
};

function toBit(v: unknown): 0 | 1 | undefined {
  if (v === undefined) return undefined;
  return v ? 1 : 0;
}

function applyRulePatch(prev: DemoRule, body: RuleBody): DemoRule {
  return {
    ...prev,
    ...body,
    enabled: toBit(body.enabled) ?? prev.enabled,
    notify_browser: toBit(body.notify_browser) ?? prev.notify_browser,
    notify_sound: toBit(body.notify_sound) ?? prev.notify_sound,
    notify_webhook: toBit(body.notify_webhook) ?? prev.notify_webhook,
  } as DemoRule;
}

function handleAuth(ctx: RouteCtx): Response | null {
  if (ctx.url.pathname === '/api/auth/status') {
    return json({ hasUsers: true });
  }
  if (ctx.url.pathname === '/api/auth/login' && ctx.method === 'POST') {
    return json({ token: 'demo.token', user: { id: 1, username: 'demo', role: 'admin' } });
  }
  if (ctx.url.pathname === '/api/auth/register' && ctx.method === 'POST') {
    return json({ token: 'demo.token', user: { id: 1, username: 'demo', role: 'admin' } });
  }
  // Nothing is stored in the demo: accept the change, keep the token.
  if (ctx.url.pathname === '/api/auth/password' && ctx.method === 'POST') {
    return json({ ok: true, token: 'demo.token' });
  }
  if (ctx.url.pathname === '/api/auth/username' && ctx.method === 'POST') {
    const raw = (ctx.body as { new_username?: unknown } | undefined)?.new_username;
    const name = typeof raw === 'string' ? raw.trim() : 'demo';
    return json({ token: 'demo.token', user: { id: 1, username: name, role: 'admin' } });
  }
  return null;
}

function handleHealthSystem(ctx: RouteCtx): Response | null {
  if (ctx.url.pathname === '/api/health') {
    if (isFleetDemo()) return json(fakeFleetHealth());
    return json({
      ok: true,
      nodeEnv: 'demo',
      mockGpu: true,
      version: '0.0.0-demo',
      uptime: Math.floor(performance.now() / 1000),
    });
  }
  if (ctx.url.pathname === '/api/hosts') {
    // Fleet demo: return the 5 fake hosts. Single demo: just the
    // local row so the FleetIndicator stays hidden (≤1 host).
    const now = Math.floor(Date.now() / 1000);
    if (isFleetDemo()) return json({ hosts: fakeFleetHosts(), now });
    return json({ now, hosts: [{
      id: 'local', label: 'demo-hub', hostname: 'demo-hub.local', kind: 'local',
      endpoint: null, capabilities: null, agent_version: null, install_mode: null, auto_update: 0,
      protocol_ver: 1, enrolled_at: Math.floor(Date.now() / 1000) - 86400,
      last_seen: Math.floor(Date.now() / 1000) - 2, status: 'online',
    }] });
  }
  // Demo-only stub: enrollment returns a synthetic one-shot token so
  // the modal flow looks realistic; no state is persisted.
  if (ctx.url.pathname === '/api/hosts' && ctx.method === 'POST') {
    return json({
      host: {
        id: crypto.randomUUID(),
        label: (ctx.body as { label?: string })?.label ?? 'demo-host',
        hostname: null, kind: 'agent', endpoint: null,
        capabilities: null, agent_version: null, install_mode: null, auto_update: 0, protocol_ver: 1,
        enrolled_at: Math.floor(Date.now() / 1000), last_seen: null,
        status: 'pending',
      },
      code: 'demo-host.gpvc_demo-code-not-real-' + demoTokenSuffix(),
    });
  }
  if (ctx.url.pathname === '/api/system') return json(fakeSystem());
  if (ctx.url.pathname === '/api/system/db') return json(fakeDb());
  if (ctx.url.pathname === '/api/system/db/retention' && ctx.method === 'PUT') {
    return json({ retentionDays: (ctx.body as { days?: number })?.days ?? 14 });
  }
  if (ctx.url.pathname === '/api/system/db/purge') return json({ removed: 0 });
  if (ctx.url.pathname === '/api/info/changelog') return json(fakeChangelog());
  return null;
}

function handleGpu(ctx: RouteCtx): Response | null {
  if (ctx.url.pathname === '/api/gpu/history') {
    const idx = gpuParam(ctx.url);
    const range = ctx.url.searchParams.get('range') || '10m';
    const rangeSec = rangeToSec(range);
    const bucketSec = bucketForRange(rangeSec);
    const history = buildHistory(specOrDefault(idx), rangeSec, bucketSec);
    return json({ gpuIndex: idx, range, count: history.length, bucketSec, history });
  }
  if (ctx.url.pathname === '/api/gpu/stats') {
    const idx = gpuParam(ctx.url);
    const rangeSec = rangeToSec(ctx.url.searchParams.get('range') || '10m');
    return json({ gpuIndex: idx, range: ctx.url.searchParams.get('range'), stats: fakeStats(specOrDefault(idx), rangeSec) });
  }
  if (ctx.url.pathname === '/api/processes') {
    const idx = gpuParam(ctx.url);
    const timestamp_epoch = Math.floor(Date.now() / 1000);
    const installMode = isFleetDemo() ? findDemoHost(ctx.url.searchParams.get('host'))?.installMode : null;
    // macOS agents send no process snapshot yet: mirror the hub's reply.
    if (installMode === 'macos') {
      return json({
        timestamp_epoch, count: 0, processes: [],
        reason: 'no recent process snapshot from this agent (capability disabled or agent offline)',
      });
    }
    const processes = installMode === 'windows' ? fakeWindowsProcesses(idx) : fakeProcesses(idx);
    return json({ timestamp_epoch, count: processes.length, processes });
  }
  return null;
}

function handleAlerts(ctx: RouteCtx): Response | null {
  return handleAlertRules(ctx) ?? handleAlertRuleById(ctx) ?? handleAlertEvents(ctx);
}

function handleAlertRules(ctx: RouteCtx): Response | null {
  const p = ctx.url.pathname;
  if (p === '/api/alerts/rules') {
    if (ctx.method === 'GET') return json({ rules: demoRules });
    if (ctx.method === 'POST') {
      const body = (ctx.body as RuleBody) ?? {};
      const newId = Math.max(0, ...demoRules.map((r) => r.id)) + 1;
      const newRule = applyRulePatch(
        { ...demoRules[0], id: newId, name: 'New rule' },
        body,
      );
      newRule.id = newId;
      demoRules = [...demoRules, newRule];
      return json({ rule: newRule });
    }
  }
  if (p === '/api/alerts/presets') return json({ presets: fakeAlertPresets() });
  if (p === '/api/alerts/presets/install' && ctx.method === 'POST') {
    const ids = (ctx.body as { ids?: string[] })?.ids ?? [];
    return json({ created: ids.length });
  }
  return null;
}

function handleAlertRuleById(ctx: RouteCtx): Response | null {
  const p = ctx.url.pathname;
  const ruleMatch = /^\/api\/alerts\/rules\/(\d+)$/.exec(p);
  if (ruleMatch) {
    const id = Number.parseInt(ruleMatch[1], 10);
    if (ctx.method === 'PATCH') {
      const body = (ctx.body as RuleBody) ?? {};
      demoRules = demoRules.map((r) => (r.id === id ? applyRulePatch(r, body) : r));
      const rule = demoRules.find((r) => r.id === id);
      if (!rule) return json({ error: 'Not found' }, 404);
      return json({ rule });
    }
    if (ctx.method === 'DELETE') {
      demoRules = demoRules.filter((r) => r.id !== id);
      return json({ ok: true });
    }
  }
  return null;
}

function handleAlertEvents(ctx: RouteCtx): Response | null {
  const p = ctx.url.pathname;
  if (p === '/api/alerts/events') {
    if (ctx.method === 'GET') return json({ events: demoEvents });
    if (ctx.method === 'DELETE') {
      const count = demoEvents.length;
      demoEvents = [];
      return json({ ok: true, count });
    }
  }
  const eventMatch = /^\/api\/alerts\/events\/(\d+)$/.exec(p);
  if (eventMatch && ctx.method === 'DELETE') {
    const id = Number.parseInt(eventMatch[1], 10);
    const before = demoEvents.length;
    demoEvents = demoEvents.filter((e) => e.id !== id);
    return json({ ok: before !== demoEvents.length });
  }
  return null;
}

function handleExports(ctx: RouteCtx): Response | null {
  const p = ctx.url.pathname;
  if (p === '/api/exports') return json(demoExports);
  if (p === '/api/exports/info') return json(fakeExportsInfo());
  const m = /^\/api\/exports\/([a-z]+)(?:\/(test))?$/.exec(p);
  if (m) {
    const kind = m[1] as keyof typeof demoExports;
    if (m[2] === 'test') return json({ ok: true, message: '[demo] dispatch simulated successfully' });
    if (ctx.method === 'PUT') {
      const patch = (ctx.body as Record<string, unknown>) ?? {};
      demoExports = { ...demoExports, [kind]: { ...demoExports[kind], ...patch } };
      return json({ ok: true });
    }
  }
  return null;
}

function handleLogsUpdates(ctx: RouteCtx): Response | null {
  if (ctx.url.pathname === '/api/logs') return json(fakeLogs(ctx.url.searchParams));
  if (ctx.url.pathname === '/api/updates/config') {
    if (ctx.method === 'GET') return json({ config: demoUpdateConfig });
    // Same contract as server/routes/updates.ts: PATCH with the changed fields.
    if (ctx.method === 'PATCH') {
      const body = (ctx.body as Partial<typeof demoUpdateConfig>) ?? {};
      demoUpdateConfig = { ...demoUpdateConfig, ...body };
      return json({ config: demoUpdateConfig });
    }
  }
  if (ctx.url.pathname === '/api/updates/check') return json(fakeUpdateResult());
  return null;
}

// Settings > LLM and the v0.11.0 process views. Kept in memory for the tab.
let demoLlmRules: unknown[] = [];
const demoLlmHosts = new Map<string, unknown>();

function handleLlm(ctx: RouteCtx): Response | null {
  const p = ctx.url.pathname;
  if (p === '/api/llm/rules') {
    if (ctx.method === 'PUT') demoLlmRules = ((ctx.body as { rules?: unknown[] })?.rules ?? []).slice(0, 50);
    return json({ rules: demoLlmRules });
  }
  const host = /^\/api\/llm\/hosts\/([^/]+)$/.exec(p);
  if (host) {
    if (ctx.method === 'PUT') demoLlmHosts.set(host[1], (ctx.body as { config?: unknown })?.config);
    return json({ config: demoLlmHosts.get(host[1]) ?? { endpoints: [], ollama_manifests_dir: null } });
  }
  if (p === '/api/processes/history') {
    const now = Math.floor(Date.now() / 1000);
    return json({
      top: [
        { pkey: 'llamacpp:Qwen3-Coder-30B', name: 'llama-server', runtime: 'llamacpp', model: 'Qwen3-Coder-30B-A3B-Instruct-GGUF:Q5_K_M', gpu_index: null, vram_max: 26804, vram_avg: 14210, gpu_avg: 31.5, minutes: 412, last_seen: now - 60 },
        { pkey: 'ollama:qwen3-4b-instruct:64k', name: 'llama-server', runtime: 'ollama', model: 'qwen3-4b-instruct:64k', gpu_index: null, vram_max: 13377, vram_avg: 13100, gpu_avg: 18.2, minutes: 95, last_seen: now - 60 },
        { pkey: 'python3', name: 'python3', runtime: null, model: null, gpu_index: null, vram_max: 4416, vram_avg: 4380, gpu_avg: 57, minutes: 1440, last_seen: now - 60 },
      ],
    });
  }
  if (p === '/api/processes/llm') {
    const processes = DEMO_GPUS.flatMap((g) => fakeProcesses(g.index)
      .filter((x) => 'llm_runtime' in x)
      .map((x) => ({ ...x, host_id: 'local', host_label: 'demo', gpu_name: g.name })));
    return json({ processes });
  }
  return null;
}

// Settings > Chart thresholds (global + per GPU), kept in memory for the tab.
let demoThresholds: unknown = { global: null, gpus: {} };

function handleThresholds(ctx: RouteCtx): Response | null {
  if (ctx.url.pathname !== '/api/thresholds') return null;
  if (ctx.method === 'PUT') demoThresholds = ctx.body;
  return json(demoThresholds);
}

// Settings > API / MCP: switches and tokens kept in memory for the tab.
const demoAccess = {
  api_enabled: false,
  mcp_enabled: false,
  tokens: [] as Array<{ id: number; name: string; prefix: string; created_at: number; last_used_at: number | null }>,
  max_tokens: 20,
  mcp_tools: [
    { name: 'list_hosts', description: 'Every monitored machine with its status.' },
    { name: 'list_gpus', description: 'Latest reading of every GPU.' },
    { name: 'list_llm_processes', description: 'Every local LLM process in the fleet.' },
  ],
};

function handleAccess(ctx: RouteCtx): Response | null {
  const p = ctx.url.pathname;
  if (p === '/api/access/tokens' && ctx.method === 'POST') {
    const name = String((ctx.body as { name?: string } | null)?.name ?? 'token');
    const token = `gvk_demo${demoTokenSuffix()}`;
    const record = { id: Date.now(), name, prefix: token.slice(0, 8), created_at: Math.floor(Date.now() / 1000), last_used_at: null };
    demoAccess.tokens.unshift(record);
    return json({ token, record }, 201);
  }
  const del = /^\/api\/access\/tokens\/(\d+)$/.exec(p);
  if (del && ctx.method === 'DELETE') {
    demoAccess.tokens = demoAccess.tokens.filter((t) => t.id !== Number(del[1]));
    return json({ ok: true });
  }
  if (p !== '/api/access') return null;
  if (ctx.method === 'PUT') {
    const body = (ctx.body ?? {}) as { api_enabled?: boolean; mcp_enabled?: boolean };
    if (typeof body.api_enabled === 'boolean') demoAccess.api_enabled = body.api_enabled;
    if (typeof body.mcp_enabled === 'boolean') demoAccess.mcp_enabled = body.mcp_enabled;
  }
  return json(demoAccess);
}

const handlers = [handleAccess, handleAuth, handleHealthSystem, handleGpu, handleAlerts, handleExports, handleLogsUpdates, handleLlm, handleThresholds];

function parseBody(init?: RequestInit): unknown {
  if (!init || typeof init.body !== 'string') return null;
  try { return JSON.parse(init.body); } catch { return null; }
}

function resolveUrl(input: RequestInfo | URL): URL {
  let raw: string;
  if (typeof input === 'string') raw = input;
  else if (input instanceof URL) raw = input.toString();
  else raw = input.url;
  return new URL(raw, globalThis.location.origin);
}

export function installMockFetch(): void {
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let url: URL;
    try { url = resolveUrl(input); } catch { return realFetch(input as RequestInfo, init); }
    if (!url.pathname.startsWith('/api/')) return realFetch(input as RequestInfo, init);
    const ctx: RouteCtx = {
      url,
      method: (init?.method || 'GET').toUpperCase(),
      body: parseBody(init),
    };
    for (const h of handlers) {
      const r = h(ctx);
      if (r) return Promise.resolve(r);
    }
    return Promise.resolve(json({ error: `[demo] ${ctx.method} ${url.pathname} not implemented` }, 404));
  };
}

// Live snapshot used by the WebSocket stub so charts and badges share the
// same generator and stay in sync visually.
export function liveSamples() {
  const now = Date.now();
  return DEMO_GPUS.map((spec) => sampleAt(spec, now));
}
