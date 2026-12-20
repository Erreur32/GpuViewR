import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { Send, Activity, Database, Webhook, Save, PlayCircle, BellRing, Eye, EyeOff, Home, HelpCircle, Filter } from 'lucide-react';
import { api } from '../../lib/api';
import { hubMessage } from '../../i18n/hubMessages';
import { useAuthStore } from '../../store/authStore';
import { useHostsStore } from '../../store/hostsStore';
import { useGpuStore } from '../../store/gpuStore';
import { notify } from '../../store/toastStore';

type SubTab = 'notification' | 'homeassistant' | 'prometheus' | 'influxdb';

// Shared shape for every exporter: an on/off switch and the
// optional host-stats inclusion flag. Each concrete config extends
// this base so we don't repeat the two lines four times.
//
// Mirrors server/services/exportService.ts HostGpuFilter:
//   {} (empty)             = no filter, all hosts/GPUs
//   { hostA: null }         = host included, all its GPUs
//   { hostA: [0, 2] }       = host included, only these gpu_index
//   (host absent from key)  = host excluded
type HostGpuFilter = Record<string, number[] | null>;

interface ExporterBase {
  enabled: boolean;
  includeSystemStats: boolean;
  hostFilter: HostGpuFilter;
}

interface PrometheusConfig extends ExporterBase {}
interface MqttConfig extends ExporterBase {
  url: string;
  username?: string;
  password?: string;
  topicPrefix: string;
  haDiscovery: boolean;
  intervalSeconds: number;
}
interface InfluxConfig extends ExporterBase {
  url: string;
  token: string;
  org: string;
  bucket: string;
  measurement: string;
  intervalSeconds: number;
}
type WebhookType = 'generic' | 'discord' | 'telegram';
type WebhookMode = 'metrics' | 'alerts';

const WEBHOOK_PAYLOAD_FIELDS = [
  'gpu_index', 'name', 'uuid', 'driver_version',
  'utilization',
  'memory_used', 'memory_total',
  'fan_speed',
  'temperature',
  'power',
  'clock_graphics', 'clock_memory',
  'timestamp', 'timestamp_epoch',
] as const;
type WebhookPayloadField = (typeof WEBHOOK_PAYLOAD_FIELDS)[number];

interface WebhookConfig extends ExporterBase {
  type: WebhookType;
  mode: WebhookMode;
  url: string;
  method: 'POST' | 'PUT';
  headers: Record<string, string>;
  intervalSeconds: number;
  payloadFields: WebhookPayloadField[];
  language: 'en' | 'fr';
  token?: string;
  chatId?: string;
}
interface AllConfigs {
  prometheus: PrometheusConfig;
  mqtt: MqttConfig;
  influxdb: InfluxConfig;
  webhook: WebhookConfig;
}

interface PrometheusDispatchInfo {
  enabled: boolean;
  endpoint: { method: 'GET'; path: string; url: string };
  metrics: Array<{ name: string; help: string; type: 'gauge' | 'counter'; unit: string }>;
  hostMetrics?: Array<{ name: string; help: string; type: 'gauge' | 'counter'; unit: string }>;
}
interface MqttDispatchInfo {
  enabled: boolean;
  broker: string;
  connected: boolean;
  intervalSeconds: number;
  stateTopicPattern: string;
  resolvedStateTopics: string[];
  payloadKeys: string[];
  host?: { stateTopic: string; payloadKeys: string[] };
  haDiscovery:
    | { enabled: false }
    | {
        enabled: true;
        configTopicPattern: string;
        sensors: Array<{ key: string; name: string; unit: string; cls?: string }>;
        host?: {
          configTopicPattern: string;
          sensors: Array<{ key: string; name: string; unit: string; cls?: string }>;
        };
      };
}
interface InfluxDispatchInfo {
  enabled: boolean;
  writeUrl: string;
  measurement: string;
  intervalSeconds: number;
  tagKeys: string[];
  fieldKeys: string[];
  hostFieldKeys?: string[];
}
interface DispatchInfo {
  prometheus: PrometheusDispatchInfo;
  mqtt: MqttDispatchInfo;
  influxdb: InfluxDispatchInfo;
}

export default function ExportsSettings() {
  const { t, i18n } = useTranslation();
  const isAdmin = useAuthStore((s) => s.user?.role === 'admin');
  const [cfg, setCfg] = useState<AllConfigs | null>(null);
  const [info, setInfo] = useState<DispatchInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [sub, setSub] = useState<SubTab>(() => {
    const saved = localStorage.getItem('gpuviewr.exportsSubTab');
    // 'metrics' is the legacy combined tab from <= 0.1.27; land it on
    // prometheus (the first half of the split) so existing users keep a
    // recognisable destination after upgrade.
    if (saved === 'metrics') return 'prometheus';
    if (saved === 'notification' || saved === 'homeassistant' || saved === 'prometheus' || saved === 'influxdb') return saved;
    return 'notification';
  });
  const selectSub = (id: SubTab) => {
    setSub(id);
    localStorage.setItem('gpuviewr.exportsSubTab', id);
  };

  const load = () => {
    api<AllConfigs>('/exports').then(setCfg).catch((e: Error) => notify('error', t('common.error'), e.message));
    // Best-effort; the dispatch panel just stays empty if this fails (e.g. on a
    // build before the route shipped). Don't surface an error toast for it.
    api<DispatchInfo>('/exports/info').then(setInfo).catch(() => setInfo(null));
  };
  useEffect(() => { load(); }, []);

  const save = async <K extends keyof AllConfigs>(kind: K, patch: AllConfigs[K]) => {
    setBusy(true);
    try {
      await api(`/exports/${kind}`, { method: 'PUT', body: JSON.stringify(patch) });
      notify('success', t('settings.saved'));
      load();
    } catch (err) {
      notify('error', t('common.error'), (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Test the pending form state instead of the previously-saved config.
  // The block passes its current `s` here; the backend merges it onto
  // the stored config (masked secrets preserved) and runs the test
  // against that. This avoids the trap where filling the URL field
  // then hitting Test would test the EMPTY stored URL and surface a
  // misleading "ECONNREFUSED 127.0.0.1:1883".
  const testIt = async <K extends keyof AllConfigs>(kind: K, draft?: AllConfigs[K]) => {
    setBusy(true);
    try {
      const r = await api<{ ok: boolean; message: string }>(`/exports/${kind}/test`, {
        method: 'POST',
        body: draft ? JSON.stringify(draft) : undefined,
      });
      notify(r.ok ? 'success' : 'warn', hubMessage(r.message, i18n.language));
    } catch (err) {
      notify('error', t('common.error'), (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!cfg) return null;

  return (
    <section className="card p-5 space-y-5">
      <h2 className="font-semibold flex items-center gap-2">
        <Send className="w-4 h-4" /> {t('settings.exports_title')}
      </h2>
      <p className="text-xs" style={{ color: 'var(--gv-text-muted)' }}>
        {t('settings.exports_help')}
      </p>

      <div role="tablist" className="seg flex-wrap">
        <button
          role="tab"
          aria-selected={sub === 'notification'}
          className="seg-btn inline-flex items-center gap-2"
          onClick={() => selectSub('notification')}
        >
          <BellRing className="w-4 h-4" /> {t('settings.exports_sub_notification')}
          <ActiveDot active={cfg.webhook.enabled} title={t('settings.exports_active')} />
        </button>
        <button
          role="tab"
          aria-selected={sub === 'homeassistant'}
          className="seg-btn inline-flex items-center gap-2"
          onClick={() => selectSub('homeassistant')}
        >
          <Home className="w-4 h-4" /> {t('settings.exports_sub_homeassistant')}
          <ActiveDot
            active={cfg.mqtt.enabled && !!info?.mqtt?.connected}
            title={t('settings.exports_active_connected')}
          />
        </button>
        <button
          role="tab"
          aria-selected={sub === 'prometheus'}
          className="seg-btn inline-flex items-center gap-2"
          onClick={() => selectSub('prometheus')}
        >
          <Activity className="w-4 h-4" /> {t('settings.exports_sub_prometheus')}
          <ActiveDot active={cfg.prometheus.enabled} title={t('settings.exports_active')} />
        </button>
        <button
          role="tab"
          aria-selected={sub === 'influxdb'}
          className="seg-btn inline-flex items-center gap-2"
          onClick={() => selectSub('influxdb')}
        >
          <Database className="w-4 h-4" /> {t('settings.exports_sub_influxdb')}
          <ActiveDot active={cfg.influxdb.enabled} title={t('settings.exports_active')} />
        </button>
      </div>

      {sub === 'notification' && (
        <WebhookBlock cfg={cfg.webhook} disabled={!isAdmin || busy} onSave={(p) => save('webhook', p)} onTest={(p) => testIt('webhook', p)} />
      )}

      {sub === 'homeassistant' && (
        <div className="space-y-4">
          <MqttBlock cfg={cfg.mqtt} info={info?.mqtt} disabled={!isAdmin || busy} onSave={(p) => save('mqtt', p)} onTest={(p) => testIt('mqtt', p)} />
          <HomeAssistantHelp />
        </div>
      )}

      {sub === 'prometheus' && (
        <PrometheusBlock cfg={cfg.prometheus} info={info?.prometheus} disabled={!isAdmin || busy} onSave={(p) => save('prometheus', p)} />
      )}

      {sub === 'influxdb' && (
        <InfluxBlock cfg={cfg.influxdb} info={info?.influxdb} disabled={!isAdmin || busy} onSave={(p) => save('influxdb', p)} onTest={(p) => testIt('influxdb', p)} />
      )}
    </section>
  );
}

// ── Subcomponents ──────────────────────────────────────────────────────────

/** Collapsible per-host / per-GPU filter. Collapsed by default because
 *  most installs want "export everything"; admins who want to scope a
 *  push opt in by expanding the disclosure. The summary line announces
 *  the current state ("tous les hôtes" or "2/4 hôtes") so users can
 *  see at a glance whether a filter is active without expanding.
 *
 *  Empty filter object = no filter applied (passthrough on the server).
 *  This is the default for fresh installs and the result of fully
 *  toggling everything off then on again. Keeps an upgrade path clean
 *  for the v0.5.2 → v0.5.4 transition where this field was added. */
function HostFilterDisclosure({ value, onChange, disabled }: Readonly<{
  value: HostGpuFilter;
  onChange: (next: HostGpuFilter) => void;
  disabled?: boolean;
}>) {
  const { t } = useTranslation();
  const hosts = useHostsStore((s) => s.hosts);
  const latestByHost = useGpuStore((s) => s.latestByHost);

  // GPU indices observed for each host. We read from live samples
  // rather than the agent capabilities frame so this stays accurate
  // for hosts that haven't pushed a hello with GPU enumeration yet.
  const gpusByHost = useMemo(() => {
    const m = new Map<string, number[]>();
    for (const host of hosts) {
      const fromLive = latestByHost.get(host.id);
      const indices = fromLive ? Array.from(fromLive.keys()).sort((a, b) => a - b) : [];
      m.set(host.id, indices);
    }
    return m;
  }, [hosts, latestByHost]);

  const filterEmpty = Object.keys(value).length === 0;
  const totalHosts = hosts.length;
  const selectedHosts = filterEmpty ? totalHosts : Object.keys(value).length;
  const summary = filterEmpty
    ? t('settings.exports_filter_summary_all')
    : t('settings.exports_filter_summary_partial', { selected: selectedHosts, total: totalHosts });

  // Build the "everything on" snapshot we synthesise on the first
  // user interaction with the filter — flipping one host off shouldn't
  // silently include zero other hosts. Once at least one entry is
  // explicit (filterEmpty=false), we only mutate the entries the user
  // touches.
  const buildBaseline = (): HostGpuFilter => (filterEmpty
    ? Object.fromEntries(hosts.map((h) => [h.id, null] as const))
    : { ...value });

  // Final canonicalisation step: when every host is back to "all GPUs",
  // collapse to {} so the saved shape is unique and the summary reads
  // "tous les hôtes" instead of "4/4 hôtes". Single source of truth so
  // toggleHost / toggleGpu can't drift apart on this rule.
  const commit = (next: HostGpuFilter) => {
    const allOn = hosts.length > 0
      && hosts.every((h) => h.id in next && next[h.id] === null);
    onChange(allOn ? {} : next);
  };

  const toggleHost = (hostId: string, on: boolean) => {
    const next = buildBaseline();
    if (on) next[hostId] = null;
    else delete next[hostId];
    commit(next);
  };

  const toggleGpu = (hostId: string, gpuIdx: number, on: boolean) => {
    const next = buildBaseline();
    const cur = next[hostId];
    const all = gpusByHost.get(hostId) ?? [];
    let chosen: number[];
    if (cur === null || cur === undefined) {
      chosen = on ? [...all] : all.filter((g) => g !== gpuIdx);
    } else {
      const set = new Set(cur);
      if (on) set.add(gpuIdx); else set.delete(gpuIdx);
      chosen = Array.from(set).sort((a, b) => a - b);
    }
    if (chosen.length === 0) {
      delete next[hostId];
    } else if (all.length > 0 && chosen.length === all.length) {
      // user re-checked every GPU on this host → collapse to null
      // (= "all GPUs of this host") so the saved shape is canonical.
      next[hostId] = null;
    } else {
      next[hostId] = chosen;
    }
    commit(next);
  };

  return (
    <details className="rounded-lg" style={{ border: '1px solid var(--gv-border)' }}>
      <summary
        className="px-3 py-2 cursor-pointer flex items-center gap-2 text-xs"
        style={{ color: 'var(--gv-text-muted)' }}
      >
        <Filter className="w-3.5 h-3.5" />
        <span className="font-medium">{t('settings.exports_filter_title')}</span>
        <span style={{ color: filterEmpty ? 'var(--gv-text-dim)' : 'var(--gv-accent)' }}>· {summary}</span>
      </summary>
      <div className="px-3 py-2 border-t space-y-1.5" style={{ borderColor: 'var(--gv-border)' }}>
        <p className="text-[11px] mb-2" style={{ color: 'var(--gv-text-dim)' }}>
          {t('settings.exports_filter_help')}
        </p>
        {hosts.length === 0 ? (
          <p className="text-xs italic" style={{ color: 'var(--gv-text-dim)' }}>
            {t('settings.exports_filter_no_hosts')}
          </p>
        ) : (
          hosts.map((host) => {
            const isOn = filterEmpty || host.id in value;
            const hostGpus = gpusByHost.get(host.id) ?? [];
            const gpuFilter = filterEmpty || !isOn ? null : value[host.id];
            return (
              <div key={host.id} className="flex items-center gap-3 flex-wrap text-sm">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isOn}
                    disabled={disabled}
                    onChange={(e) => toggleHost(host.id, e.target.checked)}
                  />
                  <span className="font-medium">{host.label}</span>
                  <span className="text-[10px]" style={{ color: 'var(--gv-text-dim)' }}>
                    ({hostGpus.length} GPU)
                  </span>
                </label>
                {isOn && hostGpus.length > 0 && (
                  <div className="flex gap-2 ml-2">
                    {hostGpus.map((gpuIdx) => {
                      const gpuOn = gpuFilter === null ? true : gpuFilter.includes(gpuIdx);
                      return (
                        <label key={gpuIdx} className="inline-flex items-center gap-1 cursor-pointer text-xs">
                          <input
                            type="checkbox"
                            checked={gpuOn}
                            disabled={disabled}
                            onChange={(e) => toggleGpu(host.id, gpuIdx, e.target.checked)}
                          />
                          <span>GPU{gpuIdx}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </details>
  );
}

/** Bind a HostGpuFilter field to a single-state setter — saves the
 *  three identical {value, onChange} props on MQTT / Influx / Webhook
 *  blocks (PrometheusBlock uses its own per-field setters and doesn't
 *  benefit from this helper). Setter shape mirrors useState's
 *  Dispatch<SetStateAction<S>> so callers can pass setS straight in. */
function bindHostFilter<S extends { hostFilter?: HostGpuFilter }>(
  s: S,
  setS: Dispatch<SetStateAction<S>>,
): { value: HostGpuFilter; onChange: (next: HostGpuFilter) => void } {
  return {
    value: s.hostFilter ?? {},
    onChange: (hostFilter) => setS({ ...s, hostFilter }),
  };
}

/** Save + Test pair shared across MQTT / Influx / Webhook blocks.
 *  Hands the current form state to both callbacks so a click on Test
 *  runs against unsaved values (server merges onto stored config
 *  with masked secrets preserved). PromBlock skips this — it has no
 *  Test action because Prometheus is pull-based. */
function SaveTestButtons<S>({ s, disabled, onSave, onTest }: Readonly<{
  s: S;
  disabled?: boolean;
  onSave: (s: S) => void;
  onTest: (s: S) => void;
}>) {
  const { t } = useTranslation();
  return (
    <div className="flex gap-2">
      <button className="btn-primary" disabled={disabled} onClick={() => onSave(s)}>
        <Save className="w-4 h-4" /> {t('common.save')}
      </button>
      <button className="btn-ghost" disabled={disabled} onClick={() => onTest(s)}>
        <PlayCircle className="w-4 h-4" /> {t('settings.exports_test')}
      </button>
    </div>
  );
}

function Toggle({ label, checked, onChange, disabled }: Readonly<{
  label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean;
}>) {
  return (
    <label className="inline-flex items-center gap-2 cursor-pointer text-sm">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="sr-only peer" />
      <span className="w-10 h-5 rounded-full transition-colors relative" style={{
        background: checked ? 'var(--gv-accent)' : 'var(--gv-surface-alt)',
      }}>
        <span className="absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform"
              style={{ transform: checked ? 'translateX(20px)' : 'translateX(0)' }} />
      </span>
      {label}
    </label>
  );
}

// Single toggle + helper-text block reused by every exporter to gate
// the host-stats inclusion. Centralises the markup so changes to its
// spacing/colour land in one place and SonarCloud doesn't flag the
// repetition as duplicated code.
function SystemStatsToggle({ labelKey, helpKey, checked, onChange, disabled }: Readonly<{
  labelKey: string;
  helpKey: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}>) {
  const { t } = useTranslation();
  return (
    <div className="pt-2">
      <Toggle label={t(labelKey)} checked={checked} onChange={onChange} disabled={disabled} />
      <p className="text-[11px] mt-1" style={{ color: 'var(--gv-text-dim)' }}>
        {t(helpKey)}
      </p>
    </div>
  );
}

function ActiveDot({ active, title }: Readonly<{ active: boolean; title: string }>) {
  if (!active) return null;
  return (
    <span
      aria-label={title}
      title={title}
      className="inline-block w-2 h-2 rounded-full"
      style={{
        background: 'var(--gv-ok)',
        boxShadow: '0 0 6px color-mix(in srgb, var(--gv-ok) 60%, transparent)',
      }}
    />
  );
}

function Block({ icon, title, children }: Readonly<{ icon: React.ReactNode; title: string; children: React.ReactNode }>) {
  return (
    <div className="rounded-xl p-4 space-y-3" style={{ background: 'var(--gv-surface-alt)' }}>
      <div className="flex items-center gap-2 font-medium">
        {icon}<span>{title}</span>
      </div>
      {children}
    </div>
  );
}

function PrometheusBlock({ cfg, info, disabled, onSave }: Readonly<{
  cfg: PrometheusConfig; info?: PrometheusDispatchInfo; disabled?: boolean; onSave: (c: PrometheusConfig) => void;
}>) {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(cfg.enabled);
  const [includeSys, setIncludeSys] = useState(cfg.includeSystemStats === true);
  const [hostFilter, setHostFilter] = useState<HostGpuFilter>(cfg.hostFilter ?? {});
  useEffect(() => { setEnabled(cfg.enabled); }, [cfg.enabled]);
  useEffect(() => { setIncludeSys(cfg.includeSystemStats === true); }, [cfg.includeSystemStats]);
  useEffect(() => { setHostFilter(cfg.hostFilter ?? {}); }, [cfg.hostFilter]);
  return (
    <Block icon={<Activity className="w-4 h-4" />} title="Prometheus">
      <Toggle label={t('settings.exports_enabled')} checked={enabled} onChange={setEnabled} disabled={disabled} />
      <p className="text-xs" style={{ color: 'var(--gv-text-muted)' }}>
        {t('settings.exports_prom_help')} <code>GET /metrics</code>
      </p>
      <SystemStatsToggle
        labelKey="settings.exports_prom_include_system"
        helpKey="settings.exports_prom_include_system_help"
        checked={includeSys}
        onChange={setIncludeSys}
        disabled={disabled}
      />
      <HostFilterDisclosure value={hostFilter} onChange={setHostFilter} disabled={disabled} />
      <button className="btn-primary" disabled={disabled} onClick={() => onSave({ enabled, includeSystemStats: includeSys, hostFilter })}>
        <Save className="w-4 h-4" /> {t('common.save')}
      </button>
      {cfg.enabled && info && (
        <DispatchPanel
          rows={[
            { label: t('settings.exports_info_endpoint'), value: <code>{info.endpoint.method} {info.endpoint.url}</code> },
            { label: t('settings.exports_info_metrics_count'), value: String(info.metrics.length + (info.hostMetrics?.length ?? 0)) },
          ]}
          listTitle={t('settings.exports_info_metrics')}
          listItems={[...info.metrics, ...(info.hostMetrics ?? [])].map((m) => ({
            id: m.name,
            primary: <code>{m.name}</code>,
            secondary: `${m.help} · ${m.type}`,
          }))}
        />
      )}
    </Block>
  );
}

function MqttBlock({ cfg, info, disabled, onSave, onTest }: Readonly<{
  cfg: MqttConfig; info?: MqttDispatchInfo; disabled?: boolean; onSave: (c: MqttConfig) => void; onTest: (c: MqttConfig) => void;
}>) {
  const { t } = useTranslation();
  const [s, setS] = useState(cfg);
  useEffect(() => { setS(cfg); }, [cfg]);
  return (
    <Block icon={<Send className="w-4 h-4" />} title="MQTT / Home Assistant">
      <Toggle label={t('settings.exports_enabled')} checked={s.enabled} onChange={(v) => setS({ ...s, enabled: v })} disabled={disabled} />
      <Field label={t('settings.exports_mqtt_url')} value={s.url} onChange={(v) => setS({ ...s, url: v })} disabled={disabled} placeholder="mqtts://broker:8883" />
      <div className="grid grid-cols-2 gap-2">
        <Field label={t('settings.exports_user')} value={s.username ?? ''} onChange={(v) => setS({ ...s, username: v })} disabled={disabled} />
        <Field label={t('settings.exports_pass')} value={s.password ?? ''} onChange={(v) => setS({ ...s, password: v })} disabled={disabled} type="password" />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Field label={t('settings.exports_mqtt_prefix')} value={s.topicPrefix} onChange={(v) => setS({ ...s, topicPrefix: v })} disabled={disabled} />
        <Field label={t('settings.exports_interval')} value={String(s.intervalSeconds)} onChange={(v) => setS({ ...s, intervalSeconds: Number.parseInt(v, 10) || 10 })} disabled={disabled} type="number" />
      </div>
      <Toggle label={t('settings.exports_mqtt_ha')} checked={s.haDiscovery} onChange={(v) => setS({ ...s, haDiscovery: v })} disabled={disabled} />
      <p className="text-[11px] mt-1" style={{ color: 'var(--gv-text-dim)' }}>
        {t('settings.exports_mqtt_help')}
      </p>
      <SystemStatsToggle
        labelKey="settings.exports_mqtt_include_system"
        helpKey="settings.exports_mqtt_include_system_help"
        checked={s.includeSystemStats === true}
        onChange={(v) => setS({ ...s, includeSystemStats: v })}
        disabled={disabled}
      />
      <HostFilterDisclosure {...bindHostFilter(s, setS)} disabled={disabled} />
      <SaveTestButtons s={s} disabled={disabled} onSave={onSave} onTest={onTest} />
      {cfg.enabled && info && (
        <>
          {/* Connection / runtime status — kept outside the "what's
              being sent" panel so the broker URL, connected state and
              push interval stay visible at a glance without expanding
              the details disclosure. */}
          <dl
            className="rounded-lg p-3 text-xs grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1"
            style={{ background: 'var(--gv-surface-alt)', border: '1px solid var(--gv-border)' }}
          >
            <dt style={{ color: 'var(--gv-text-dim)' }}>{t('settings.exports_info_broker')}</dt>
            <dd style={{ color: 'var(--gv-text)' }}><code>{info.broker || '—'}</code></dd>
            <dt style={{ color: 'var(--gv-text-dim)' }}>{t('settings.exports_info_status')}</dt>
            <dd style={{ color: info.connected ? 'var(--gv-ok)' : 'var(--gv-warn)' }}>
              {info.connected ? t('settings.exports_info_connected') : t('settings.exports_info_disconnected')}
            </dd>
            <dt style={{ color: 'var(--gv-text-dim)' }}>{t('settings.exports_info_interval')}</dt>
            <dd style={{ color: 'var(--gv-text)' }}>{info.intervalSeconds}s</dd>
          </dl>

          <DispatchPanel
            rows={[
              { label: t('settings.exports_info_topic_pattern'), value: <code>{info.stateTopicPattern}</code> },
              ...(info.resolvedStateTopics.length > 0
                ? [{ label: t('settings.exports_info_resolved_topics'), value: <code>{info.resolvedStateTopics.join(', ')}</code> }]
                : []),
              ...(info.host
                ? [{ label: t('settings.exports_info_host_topic'), value: <code>{info.host.stateTopic}</code> }]
                : []),
            ]}
            listTitle={t('settings.exports_info_payload_keys')}
            listItems={info.payloadKeys.map((k) => ({ id: k, primary: <code>{k}</code> }))}
            extra={(
              <>
                {info.host && (
                  <DispatchPanel
                    rows={[]}
                    listTitle={t('settings.exports_info_host_payload_keys')}
                    listItems={info.host.payloadKeys.map((k) => ({ id: k, primary: <code>{k}</code> }))}
                    embedded
                  />
                )}
                {info.haDiscovery.enabled && (
                  <DispatchPanel
                    rows={[
                      { label: t('settings.exports_info_ha_topic_pattern'), value: <code>{info.haDiscovery.configTopicPattern}</code> },
                      ...(info.haDiscovery.host
                        ? [{ label: t('settings.exports_info_ha_host_topic_pattern'), value: <code>{info.haDiscovery.host.configTopicPattern}</code> }]
                        : []),
                    ]}
                    listTitle={t('settings.exports_info_ha_sensors')}
                    listItems={[
                      ...info.haDiscovery.sensors.map((s) => ({ s, id: `gpu:${s.key}` })),
                      ...(info.haDiscovery.host?.sensors ?? []).map((s) => ({ s, id: `host:${s.key}` })),
                    ].map(({ s, id }) => ({
                      id,
                      primary: <code>{s.key}</code>,
                      secondary: formatHaSensorMeta(s),
                    }))}
                    embedded
                  />
                )}
              </>
            )}
          />
        </>
      )}
    </Block>
  );
}

function InfluxBlock({ cfg, info, disabled, onSave, onTest }: Readonly<{
  cfg: InfluxConfig; info?: InfluxDispatchInfo; disabled?: boolean; onSave: (c: InfluxConfig) => void; onTest: (c: InfluxConfig) => void;
}>) {
  const { t } = useTranslation();
  const [s, setS] = useState(cfg);
  useEffect(() => { setS(cfg); }, [cfg]);
  return (
    <Block icon={<Database className="w-4 h-4" />} title="InfluxDB v2">
      <Toggle label={t('settings.exports_enabled')} checked={s.enabled} onChange={(v) => setS({ ...s, enabled: v })} disabled={disabled} />
      <Field label="URL" value={s.url} onChange={(v) => setS({ ...s, url: v })} disabled={disabled} placeholder="https://influxdb:8086" />
      <div className="grid grid-cols-2 gap-2">
        <Field label="Org" value={s.org} onChange={(v) => setS({ ...s, org: v })} disabled={disabled} />
        <Field label="Bucket" value={s.bucket} onChange={(v) => setS({ ...s, bucket: v })} disabled={disabled} />
      </div>
      <Field label="Token" value={s.token} onChange={(v) => setS({ ...s, token: v })} disabled={disabled} type="password" />
      <div className="grid grid-cols-2 gap-2">
        <Field label={t('settings.exports_inf_measurement')} value={s.measurement} onChange={(v) => setS({ ...s, measurement: v })} disabled={disabled} />
        <Field label={t('settings.exports_interval')} value={String(s.intervalSeconds)} onChange={(v) => setS({ ...s, intervalSeconds: Number.parseInt(v, 10) || 10 })} disabled={disabled} type="number" />
      </div>
      <SystemStatsToggle
        labelKey="settings.exports_inf_include_system"
        helpKey="settings.exports_inf_include_system_help"
        checked={s.includeSystemStats === true}
        onChange={(v) => setS({ ...s, includeSystemStats: v })}
        disabled={disabled}
      />
      <HostFilterDisclosure {...bindHostFilter(s, setS)} disabled={disabled} />
      <SaveTestButtons s={s} disabled={disabled} onSave={onSave} onTest={onTest} />
      {cfg.enabled && info && (
        <DispatchPanel
          rows={[
            { label: t('settings.exports_info_write_url'), value: <code className="break-all">{info.writeUrl || '—'}</code> },
            { label: t('settings.exports_inf_measurement'), value: <code>{info.measurement}</code> },
            { label: t('settings.exports_info_interval'), value: `${info.intervalSeconds}s` },
            { label: t('settings.exports_info_tag_keys'), value: <code>{info.tagKeys.join(', ')}</code> },
            ...(info.hostFieldKeys?.length
              ? [{ label: t('settings.exports_info_host_measurement'), value: <code>{info.measurement}_host</code> }]
              : []),
          ]}
          listTitle={t('settings.exports_info_field_keys')}
          listItems={[
            ...info.fieldKeys.map((k) => ({ id: `gpu:${k}`, primary: <code>{k}</code> })),
            ...(info.hostFieldKeys ?? []).map((k) => ({
              id: `host:${k}`,
              primary: <code>{k}</code>,
              secondary: t('settings.exports_info_host_field') as string,
            })),
          ]}
        />
      )}
    </Block>
  );
}

function WebhookBlock({ cfg, disabled, onSave, onTest }: Readonly<{
  cfg: WebhookConfig; disabled?: boolean; onSave: (c: WebhookConfig) => void; onTest: (c: WebhookConfig) => void;
}>) {
  const { t } = useTranslation();
  const [s, setS] = useState(cfg);
  useEffect(() => { setS(cfg); }, [cfg]);
  const placeholderForType: Record<WebhookType, string> = {
    generic:  'https://example.com/hook',
    discord:  'https://discord.com/api/webhooks/...',
    telegram: '',
  };
  return (
    <Block icon={<Webhook className="w-4 h-4" />} title="Webhook">
      <Toggle label={t('settings.exports_enabled')} checked={s.enabled} onChange={(v) => setS({ ...s, enabled: v })} disabled={disabled} />

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="label">{t('settings.exports_webhook_type')}</label>
          <select
            className="input"
            value={s.type}
            disabled={disabled}
            onChange={(e) => setS({ ...s, type: e.target.value as WebhookType })}
          >
            <option value="generic">Generic (JSON)</option>
            <option value="discord">Discord</option>
            <option value="telegram">Telegram</option>
          </select>
        </div>
        <div>
          <label className="label">{t('settings.exports_webhook_mode')}</label>
          <select
            className="input"
            value={s.mode}
            disabled={disabled}
            onChange={(e) => setS({ ...s, mode: e.target.value as WebhookMode })}
          >
            <option value="alerts">{t('settings.exports_webhook_mode_alerts')}</option>
            <option value="metrics">{t('settings.exports_webhook_mode_metrics')}</option>
          </select>
        </div>
      </div>

      <p className="text-xs" style={{ color: 'var(--gv-text-muted)' }}>
        {s.mode === 'alerts'
          ? t('settings.exports_webhook_mode_alerts_help')
          : t('settings.exports_webhook_mode_metrics_help')}
      </p>

      {s.mode === 'alerts' && (
        <div>
          <label className="label">{t('settings.exports_webhook_language')}</label>
          <select
            className="input"
            value={s.language ?? 'en'}
            disabled={disabled}
            onChange={(e) => setS({ ...s, language: e.target.value as 'en' | 'fr' })}
          >
            <option value="en">English</option>
            <option value="fr">Français</option>
          </select>
          <p className="text-[11px] mt-1" style={{ color: 'var(--gv-text-dim)' }}>
            {t('settings.exports_webhook_language_help')}
          </p>
        </div>
      )}

      <SystemStatsToggle
        labelKey="settings.exports_webhook_include_system"
        helpKey="settings.exports_webhook_include_system_help"
        checked={s.includeSystemStats !== false}
        onChange={(v) => setS({ ...s, includeSystemStats: v })}
        disabled={disabled}
      />

      {s.type !== 'telegram' && (
        <Field
          label="URL"
          value={s.url}
          onChange={(v) => setS({ ...s, url: v })}
          disabled={disabled}
          placeholder={placeholderForType[s.type]}
        />
      )}

      {s.type === 'telegram' && (
        <div className="grid grid-cols-2 gap-2">
          <Field
            label="Bot Token"
            value={s.token ?? ''}
            onChange={(v) => setS({ ...s, token: v })}
            disabled={disabled}
            type="password"
            placeholder="123:ABC-..."
          />
          <Field
            label="Chat ID"
            value={s.chatId ?? ''}
            onChange={(v) => setS({ ...s, chatId: v })}
            disabled={disabled}
            placeholder="-1001234567890"
          />
        </div>
      )}

      {s.type === 'generic' && (
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label" htmlFor="webhook-method">Method</label>
            <select id="webhook-method" className="input" value={s.method} disabled={disabled} onChange={(e) => setS({ ...s, method: e.target.value as 'POST' | 'PUT' })}>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
            </select>
          </div>
        </div>
      )}

      {/* Interval applies to every webhook type in metrics mode (the
          server schedules the push regardless of generic/discord/telegram). */}
      {s.mode === 'metrics' && (
        <Field
          label={t('settings.exports_interval')}
          value={String(s.intervalSeconds)}
          onChange={(v) => setS({ ...s, intervalSeconds: Number.parseInt(v, 10) || 30 })}
          disabled={disabled}
          type="number"
        />
      )}

      {/* Field picker — only meaningful for raw JSON (generic) in metrics mode.
          Discord/Telegram payloads are reformatted into embeds/text by the
          server so per-field selection is ignored there. */}
      {s.mode === 'metrics' && s.type === 'generic' && (
        <PayloadFieldsPicker
          selected={s.payloadFields ?? [...WEBHOOK_PAYLOAD_FIELDS]}
          disabled={disabled}
          onChange={(next) => setS({ ...s, payloadFields: next })}
        />
      )}

      {s.type === 'generic' && (
        <HeadersEditor
          headers={s.headers ?? {}}
          disabled={disabled}
          onChange={(next) => setS({ ...s, headers: next })}
        />
      )}

      <HostFilterDisclosure {...bindHostFilter(s, setS)} disabled={disabled} />

      <SaveTestButtons s={s} disabled={disabled} onSave={onSave} onTest={onTest} />
    </Block>
  );
}

function HeadersEditor({ headers, disabled, onChange }: Readonly<{
  headers: Record<string, string>;
  disabled?: boolean;
  onChange: (next: Record<string, string>) => void;
}>) {
  const { t } = useTranslation();
  // Render as an ordered array internally so the user can have multiple in-flight
  // edits with empty keys without React reordering rows under them.
  const entries = Object.entries(headers);
  // One stable id per row for the React key: the header name can't be the
  // key (typing in it would remount the input and drop the focus).
  const rowIds = useRef<number[]>([]);
  const nextRowId = useRef(0);
  while (rowIds.current.length < entries.length) rowIds.current.push(nextRowId.current++);
  rowIds.current.length = entries.length;
  const update = (idx: number, key: string, value: string) => {
    const next: Record<string, string> = {};
    entries.forEach(([k, v], i) => {
      const useK = i === idx ? key : k;
      const useV = i === idx ? value : v;
      if (useK.trim()) next[useK] = useV;
    });
    onChange(next);
  };
  const add = () => {
    // Append a placeholder pair the user can fill in.
    const next = { ...headers, '': '' };
    onChange(next);
  };
  const remove = (idx: number) => {
    rowIds.current.splice(idx, 1);
    const next: Record<string, string> = {};
    entries.forEach(([k, v], i) => { if (i !== idx && k.trim()) next[k] = v; });
    onChange(next);
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <label className="label">{t('settings.exports_webhook_headers')}</label>
        <button
          type="button"
          className="btn-ghost text-xs"
          disabled={disabled}
          onClick={add}
        >
          + {t('settings.exports_webhook_headers_add')}
        </button>
      </div>
      {entries.length === 0 && (
        <p className="text-xs" style={{ color: 'var(--gv-text-dim)' }}>
          {t('settings.exports_webhook_headers_empty')}
        </p>
      )}
      {entries.map(([k, v], i) => (
        <div key={rowIds.current[i]} className="grid grid-cols-[1fr_1fr_auto] gap-2">
          <input
            type="text"
            className="input"
            value={k}
            disabled={disabled}
            placeholder="X-Header-Name"
            onChange={(e) => update(i, e.target.value, v)}
          />
          <input
            type="text"
            className="input"
            value={v}
            disabled={disabled}
            placeholder="value"
            onChange={(e) => update(i, k, e.target.value)}
          />
          <button
            type="button"
            className="btn-ghost text-xs"
            disabled={disabled}
            onClick={() => remove(i)}
            aria-label={t('settings.exports_webhook_headers_remove')}
            title={t('settings.exports_webhook_headers_remove')}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

function PayloadFieldsPicker({ selected, disabled, onChange }: Readonly<{
  selected: WebhookPayloadField[];
  disabled?: boolean;
  onChange: (next: WebhookPayloadField[]) => void;
}>) {
  const { t } = useTranslation();
  const set = new Set<WebhookPayloadField>(selected);
  const toggle = (f: WebhookPayloadField) => {
    const next = new Set(set);
    if (next.has(f)) next.delete(f);
    else next.add(f);
    // Preserve canonical order so the JSON keys stay predictable.
    onChange(WEBHOOK_PAYLOAD_FIELDS.filter((k) => next.has(k)));
  };
  const allOn = set.size === WEBHOOK_PAYLOAD_FIELDS.length;
  return (
    <div>
      <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
        <label className="label !mb-0">{t('settings.exports_webhook_fields')}</label>
        <div className="flex gap-1">
          <button
            type="button"
            className="btn-ghost text-[10px] !px-2 !py-0.5"
            disabled={disabled}
            onClick={() => onChange([...WEBHOOK_PAYLOAD_FIELDS])}
            aria-pressed={allOn}
          >
            {t('settings.exports_webhook_fields_all')}
          </button>
          <button
            type="button"
            className="btn-ghost text-[10px] !px-2 !py-0.5"
            disabled={disabled}
            onClick={() => onChange([])}
          >
            {t('settings.exports_webhook_fields_none')}
          </button>
        </div>
      </div>
      <p className="text-[11px] mb-2" style={{ color: 'var(--gv-text-dim)' }}>
        {t('settings.exports_webhook_fields_help')}
      </p>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
        {WEBHOOK_PAYLOAD_FIELDS.map((f) => {
          const checked = set.has(f);
          return (
            <label
              key={f}
              className="inline-flex items-center gap-2 text-xs cursor-pointer rounded-md px-2 py-1"
              style={{
                background: checked ? 'color-mix(in srgb, var(--gv-accent) 12%, transparent)' : 'var(--gv-surface-alt)',
                border: `1px solid ${checked ? 'color-mix(in srgb, var(--gv-accent) 35%, transparent)' : 'var(--gv-border)'}`,
                opacity: disabled ? 0.6 : 1,
              }}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={() => toggle(f)}
                className="accent-current"
              />
              <span className="font-mono tabular-nums">{f}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

function DispatchPanel({ rows, listTitle, listItems, extra, embedded }: Readonly<{
  rows: Array<{ label: string; value: React.ReactNode }>;
  listTitle: string;
  /** `id` is the React key: unique within the list. */
  listItems: Array<{ id: string; primary: React.ReactNode; secondary?: string }>;
  extra?: React.ReactNode;
  embedded?: boolean;
}>) {
  const { t } = useTranslation();
  return (
    <details
      className="rounded-lg p-3 text-xs"
      style={{
        background: embedded ? 'transparent' : 'var(--gv-surface)',
        border: '1px dashed var(--gv-border)',
      }}
    >
      <summary
        className="cursor-pointer select-none flex items-center gap-2 font-medium"
        style={{ color: 'var(--gv-text-muted)' }}
      >
        <Eye className="w-3.5 h-3.5" />
        {t('settings.exports_info_title')}
      </summary>
      <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        {rows.map((r) => (
          <div key={r.label} className="contents">
            <dt style={{ color: 'var(--gv-text-dim)' }}>{r.label}</dt>
            <dd style={{ color: 'var(--gv-text)' }}>{r.value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-3">
        <div style={{ color: 'var(--gv-text-dim)' }} className="mb-1">{listTitle}</div>
        <ul className="space-y-0.5">
          {listItems.map((item) => (
            <li key={item.id} className="flex items-baseline gap-2">
              <span>{item.primary}</span>
              {item.secondary && <span style={{ color: 'var(--gv-text-dim)' }}>— {item.secondary}</span>}
            </li>
          ))}
        </ul>
      </div>
      {extra && <div className="mt-3">{extra}</div>}
    </details>
  );
}

// Builds the secondary line for a Home Assistant sensor entry without
// nested template literals (Sonar S6606): joins the optional unit and
// device-class fragments around the sensor name with " · ".
function formatHaSensorMeta(s: { name: string; unit: string; cls?: string }): string {
  const parts: string[] = [s.name];
  if (s.unit) parts.push(s.unit);
  if (s.cls) parts.push(`class=${s.cls}`);
  return parts.join(' · ');
}

function HomeAssistantHelp() {
  const { t } = useTranslation();
  const steps: string[] = t('settings.exports_ha_help_steps', { returnObjects: true }) as string[];
  return (
    <details
      className="rounded-xl p-4 text-sm"
      style={{ background: 'var(--gv-surface-alt)', border: '1px dashed var(--gv-border)' }}
    >
      <summary
        className="cursor-pointer select-none flex items-center gap-2 font-medium"
        style={{ color: 'var(--gv-text)' }}
      >
        <HelpCircle className="w-4 h-4" style={{ color: 'var(--gv-info)' }} />
        {t('settings.exports_ha_help_title')}
      </summary>
      <p className="mt-3 text-xs" style={{ color: 'var(--gv-text-muted)' }}>
        {t('settings.exports_ha_help_intro')}
      </p>
      <ol className="mt-3 space-y-2 text-xs">
        {steps.map((s, idx) => (
          <li
            key={s}
            className="flex items-start gap-3 rounded-lg px-3 py-2"
            style={{
              background: 'color-mix(in srgb, var(--gv-info) 6%, transparent)',
              border: '1px solid color-mix(in srgb, var(--gv-info) 18%, transparent)',
            }}
          >
            <span
              className="inline-flex shrink-0 items-center justify-center w-5 h-5 rounded-full text-[10px] font-bold tabular-nums"
              style={{
                background: 'var(--gv-info)',
                color: 'var(--gv-bg)',
              }}
              aria-hidden
            >
              {idx + 1}
            </span>
            <HelpStepText text={s} />
          </li>
        ))}
      </ol>
      <p
        className="mt-3 text-xs rounded-lg px-3 py-2"
        style={{
          color: 'var(--gv-text)',
          background: 'color-mix(in srgb, var(--gv-warn) 8%, transparent)',
          border: '1px solid color-mix(in srgb, var(--gv-warn) 25%, transparent)',
        }}
      >
        {t('settings.exports_ha_help_note')}
      </p>
    </details>
  );
}

type HelpToken =
  | { kind: 'text';        text: string; offset: number }
  | { kind: 'quoted';      text: string; offset: number }   // single-quoted label
  | { kind: 'placeholder'; text: string; offset: number };  // <name> tag

// Linear scanner used by HelpStepText. We deliberately don't use a
// regex with `[^']+` / `[^>]+` quantifiers (Sonar S5852 flags those
// as super-linear / ReDoS-prone even when they aren't) — a hand-rolled
// scan over the string is O(n), exits cleanly on missing closers and
// keeps the React keys content-derived via the offset.
function tokenizeHelpStep(text: string): HelpToken[] {
  const tokens: HelpToken[] = [];
  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      tokens.push({ kind: 'text', text: text.slice(plainStart, end), offset: plainStart });
    }
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '<') {
      const closer = ch === "'" ? "'" : '>';
      const end = text.indexOf(closer, i + 1);
      // Fall back to plain text if there's no matching closer.
      if (end === -1) { i += 1; continue; }
      flushPlain(i);
      const inner = text.slice(i, end + 1);
      tokens.push({
        kind: ch === "'" ? 'quoted' : 'placeholder',
        text: inner,
        offset: i,
      });
      i = end + 1;
      plainStart = i;
    } else {
      i += 1;
    }
  }
  flushPlain(text.length);
  return tokens;
}

// Render a step body with breadcrumb arrows and obvious tokens (paths
// containing →, single-quoted names) emphasized so the eye picks up
// menu paths and field names without re-reading the whole sentence.
function HelpStepText({ text }: Readonly<{ text: string }>) {
  const tokens = tokenizeHelpStep(text);
  return (
    <span style={{ color: 'var(--gv-text)' }}>
      {tokens.map((tok) => {
        const key = `${tok.offset}:${tok.kind}`;
        if (tok.kind === 'quoted') {
          return (
            <code
              key={key}
              className="px-1 py-0.5 rounded text-[11px]"
              style={{
                background: 'color-mix(in srgb, var(--gv-accent) 14%, transparent)',
                color: 'var(--gv-accent)',
                border: '1px solid color-mix(in srgb, var(--gv-accent) 25%, transparent)',
              }}
            >
              {tok.text.slice(1, -1)}
            </code>
          );
        }
        if (tok.kind === 'placeholder') {
          return (
            <code
              key={key}
              className="px-1 py-0.5 rounded text-[11px] font-mono"
              style={{
                background: 'color-mix(in srgb, var(--gv-info) 14%, transparent)',
                color: 'var(--gv-info)',
                border: '1px solid color-mix(in srgb, var(--gv-info) 25%, transparent)',
              }}
            >
              {tok.text}
            </code>
          );
        }
        return <span key={key}>{tok.text}</span>;
      })}
    </span>
  );
}

function Field({ label, value, onChange, disabled, type = 'text', placeholder }: Readonly<{
  label: string; value: string; onChange: (v: string) => void; disabled?: boolean; type?: string; placeholder?: string;
}>) {
  // Password fields get an eye-toggle inline so admins can verify
  // what they typed (or what was preserved from a previous save) —
  // helps avoid the "wrong password but I can't see why" loop. The
  // toggle only flips the input type locally; nothing is logged.
  const isPassword = type === 'password';
  const [revealed, setRevealed] = useState(false);
  return (
    <div>
      <label className="label">{label}</label>
      <div className="relative">
        <input
          type={isPassword && !revealed ? 'password' : 'text'}
          className={'input' + (isPassword ? ' pr-9' : '')}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
        {isPassword && (
          <button
            type="button"
            onClick={() => setRevealed((v) => !v)}
            disabled={disabled}
            tabIndex={-1}
            aria-label={revealed ? 'Hide' : 'Show'}
            className="absolute top-1/2 right-2 -translate-y-1/2 p-1 rounded hover:bg-[var(--gv-surface-alt)] transition-colors"
            style={{ color: 'var(--gv-text-muted)' }}
          >
            {revealed ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
        )}
      </div>
    </div>
  );
}
