import { WebSocketServer, WebSocket } from 'ws';
import { resolveSession, sessionEvents, sessionToken } from './sessionService.js';
import { isSameOrigin } from '../utils/requestOrigin.js';
import { metricsBus, type SampleEvent, type HostStatusEvent } from './_metricsBus.js';
import { LOCAL_HOST_ID } from '../database/models/Host.js';
import { alertService } from './alertService.js';
import { logger } from '../utils/logger.js';
import type { AlertEvent, AlertRule } from '../database/models/Alert.js';

const SESSION_RECHECK_MS = 60_000;

/**
 * Returns the WebSocketServer in noServer mode. The HTTP `upgrade`
 * event is dispatched centrally in index.ts so multiple WS endpoints
 * (/ws/gpu + /agent) can coexist on the same http.Server — the `ws`
 * library's `path:` option is an anti-pattern when more than one
 * WSS attaches to the same server (the first one to handle 'upgrade'
 * rejects everything else with 400).
 */
export function setupGpuWebSocket(): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws, req) => {
    // Browsers open sockets to any site and attach the cookie.
    if (!isSameOrigin(req)) {
      logger.warn('ws', 'Cross-origin connection refused. Behind a reverse proxy, set PUBLIC_URL');
      ws.close(1008, 'Cross-origin');
      return;
    }
    const token = sessionToken(req);
    const payload = resolveSession(token);
    if (!payload) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    logger.info('ws', `client connected (user=${payload.username})`);
    const connectedAt = Date.now();

    // Initial snapshot for the client = the local sidecar's latest
    // samples (if any). Remote agents' samples will arrive via the
    // metricsBus 'sample' subscription below as they tick.
    const snapshot = metricsBus.getLatestByHost(LOCAL_HOST_ID);
    if (snapshot.length) safeSend(ws, { type: 'snapshot', samples: snapshot });

    // Unwrap the bus envelope: legacy clients on /ws/gpu still expect
    // { type:'sample', samples:[...] } without host_id. host_id is added
    // to the payload so v0.3.1 fleet UI can dispatch per-host without
    // breaking single-host clients that ignore extra fields.
    const onSample = (e: SampleEvent) =>
      safeSend(ws, { type: 'sample', host_id: e.host_id, samples: e.samples });
    const onHostStatus = (e: HostStatusEvent) =>
      safeSend(ws, { type: 'host_status', host_id: e.host_id, status: e.status, last_seen: e.last_seen });
    const onAlert = (event: AlertEvent, rule: AlertRule) =>
      safeSend(ws, { type: 'alert', event, notify_browser: !!rule.notify_browser, notify_sound: !!rule.notify_sound });

    // The cookie is only presented at connect, so re-check it while the
    // socket lives: at once on a sign-out or password change, and
    // every minute for what happens elsewhere (reset CLI, deleted
    // account, plain expiry). 4001 sends the browser to the login page.
    const closeIfRevoked = () => {
      if (!resolveSession(token)) ws.close(4001, 'Session revoked');
    };
    const onRevoked = (userId: number) => {
      if (userId === payload.id) closeIfRevoked();
    };
    const recheck = setInterval(closeIfRevoked, SESSION_RECHECK_MS);

    metricsBus.on('sample', onSample);
    metricsBus.on('host_status', onHostStatus);
    alertService.on('event', onAlert);
    sessionEvents.on('revoked', onRevoked);

    ws.on('close', (code, reason) => {
      clearInterval(recheck);
      metricsBus.off('sample', onSample);
      metricsBus.off('host_status', onHostStatus);
      alertService.off('event', onAlert);
      sessionEvents.off('revoked', onRevoked);
      const uptimeS = Math.round((Date.now() - connectedAt) / 1000);
      // Elevated to warn when the socket lived less than 5s — a healthy
      // browser tab holds this open indefinitely, so a sub-5s lifetime
      // means something (proxy timeout, flapping reconnect loop) is
      // killing it almost immediately after open, the exact pattern
      // that produces a "lagging" flicker on every connected host.
      const level = uptimeS < 5 ? 'warn' : 'info';
      const reasonStr = reason.toString('utf8');
      logger[level]('ws', `client disconnected (user=${payload.username}, code=${code}, reason=${reasonStr || '-'}, uptime=${uptimeS}s)`);
    });
    ws.on('error', (err) => logger.warn('ws', 'socket error:', err.message));
  });

  logger.success('ws', 'GPU WebSocket ready on /ws/gpu');
  return wss;
}

function safeSend(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    logger.warn('ws', 'send failed:', (err as Error).message);
  }
}
