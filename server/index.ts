import 'dotenv/config';
import express from 'express';
import compression from 'compression';
import helmet from 'helmet';
import cors from 'cors';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { CorsOptions } from 'cors';
import { config, getPublicUrl } from './config.js';
import { initializeDatabase, closeDatabase } from './database/connection.js';
import { logger } from './utils/logger.js';
import { errorHandler } from './middleware/errorHandler.js';
import { requireSameOrigin } from './middleware/sameOrigin.js';
import { isTrustedProxy, warnUndeclaredProxy } from './utils/clientIp.js';
import { apiLimiter, authLimiter, metricsLimiter } from './middleware/rateLimit.js';
import { startRetentionJob } from './services/retentionJob.js';
import { processHistory } from './services/processHistory.js';
import { mockAgentSeeder } from './services/mockAgentSeeder.js';
import { setupGpuWebSocket } from './services/gpuStreamWS.js';
import { setupAgentIngestWS } from './services/agentIngestWS.js';
import { startAgentTls } from './services/agentTls.js';
import { startAutoUpdateScheduler } from './services/agentUpdateScheduler.js';
import { startHostsWatchdog } from './services/hostsWatchdog.js';
import { startAgentMetricsPersistor, stopAgentMetricsPersistor } from './services/agentMetricsPersistor.js';
import { alertService } from './services/alertService.js';
import { updateService } from './services/updateService.js';
import { exportService } from './services/exportService.js';
import { startSystemStats } from './services/systemStats.js';
import { ensurePortFreeOrExit, getDisplayIP, renderBanner } from './utils/banner.js';

import authRoutes from './routes/auth.js';
import gpuRoutes from './routes/gpu.js';
import healthRoutes from './routes/health.js';
import alertsRoutes from './routes/alerts.js';
import logsRoutes from './routes/logs.js';
import updatesRoutes from './routes/updates.js';
import systemRoutes from './routes/system.js';
import exportsRoutes from './routes/exports.js';
import metricsRoutes from './routes/metrics.js';
import infoRoutes from './routes/info.js';
import processesRoutes from './routes/processes.js';
import hostsRoutes from './routes/hosts.js';
import agentEnrollRoutes from './routes/agentEnroll.js';
import llmRoutes from './routes/llm.js';
import thresholdsRoutes from './routes/thresholds.js';
import agentDistributionRoutes from './routes/agentDistribution.js';
import accessRoutes from './routes/access.js';
import publicApiRoutes from './routes/publicApi.js';
import mcpRoutes from './routes/mcp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// Top-level await is supported under Node 22 + ESM ("type": "module" in
// package.json + "module": "ES2022" in tsconfig). Inlining the boot
// sequence avoids the function indirection Sonar flagged (S7059) and
// makes any unhandled rejection bubble up to the runtime instead of the
// silent `void bootstrap()` swallow we used to have.
async function bootstrap(): Promise<void> {
  await ensurePortFreeOrExit(config.port, 'backend');

  initializeDatabase();
  alertService.init();
  processHistory.init();
  updateService.init();
  exportService.init();
  startSystemStats();

  const app = express();
  app.disable('x-powered-by');
  // HTTP security headers (helmet). The CSP is tailored to the Vite SPA:
  // all scripts and styles ship as same-origin files under /assets (no
  // inline <script>), so script-src stays 'self'. style-src keeps
  // 'unsafe-inline' because charting (Recharts) and a few UI libs set
  // inline style attributes at runtime; img-src allows data:/blob: for
  // logos and canvas exports, plus img.shields.io for the badges of
  // Settings > About (same list as the demo's CSP); connect-src allows ws:/wss: for the two
  // live WebSocket endpoints (/ws/gpu, /agent) alongside same-origin
  // fetch. frame-ancestors 'self' is the anti-clickjacking guard.
  // HSTS is left to helmet's default — browsers only honour it over
  // HTTPS, so a plain-HTTP LAN deployment is unaffected.
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'self'"],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'img-src': ["'self'", 'data:', 'blob:', 'https://img.shields.io'],
          'font-src': ["'self'", 'data:'],
          'connect-src': ["'self'", 'ws:', 'wss:'],
          'worker-src': ["'self'", 'blob:'],
          'manifest-src': ["'self'"],
          'object-src': ["'none'"],
          'base-uri': ["'self'"],
          'frame-ancestors': ["'self'"],
          // Off on purpose: plain-HTTP LAN installs must keep working, so we
          // don't force the browser to rewrite requests to https.
          'upgrade-insecure-requests': null,
        },
      },
      // The dashboard never embeds cross-origin resources that would need
      // COEP, and enabling it breaks some embedded media; keep it off.
      crossOriginEmbedderPolicy: false,
    }),
  );
  // req.ip (rate limits, sign-in lockout) only follows X-Forwarded-For
  // through declared proxies: believing any caller let it change address
  // on every request and never be limited.
  app.set('trust proxy', isTrustedProxy);
  // CORS: in production the frontend is served by Express itself, so
  // browsers never need cross-origin requests. We restrict CORS to the
  // configured public URL (if any) and explicitly allow Vite's dev
  // server during development. This avoids the permissive
  // Access-Control-Allow-Origin: * default flagged by Sonar S5122.
  const allowedOrigins = new Set<string>();
  const publicUrl = getPublicUrl();
  if (publicUrl) allowedOrigins.add(publicUrl);
  if (config.nodeEnv !== 'production') {
    const vitePort = Number.parseInt(process.env.VITE_PORT || '5181', 10);
    allowedOrigins.add(`http://localhost:${vitePort}`);
    allowedOrigins.add(`http://127.0.0.1:${vitePort}`);
  }
  const corsOptions: CorsOptions = {
    origin: (origin, cb) => {
      // Same-origin requests (no Origin header) are always allowed.
      if (!origin) return cb(null, true);
      if (allowedOrigins.has(origin)) return cb(null, true);
      return cb(null, false);
    },
    credentials: true,
  };
  app.use(cors(corsOptions));
  // gzip for the SPA bundle (1 MB of JS, ~290 KB gzipped) and the JSON
  // history / process responses. WebSocket upgrades don't go through
  // Express middleware, so the live streams are unaffected.
  app.use(compression());
  app.use(express.json({ limit: '256kb' }));

  app.use((req, _res, next) => { warnUndeclaredProxy(req); next(); });
  app.use('/api', apiLimiter, requireSameOrigin);
  app.use('/api/health', healthRoutes);
  app.use('/api/auth', authLimiter, authRoutes);
  app.use('/api/gpu', gpuRoutes);
  app.use('/api/alerts', alertsRoutes);
  app.use('/api/logs', logsRoutes);
  app.use('/api/updates', updatesRoutes);
  app.use('/api/system', systemRoutes);
  app.use('/api/exports', exportsRoutes);
  app.use('/api/info', infoRoutes);
  app.use('/api/processes', processesRoutes);
  app.use('/api/hosts', hostsRoutes);
  app.use('/api/agent-enroll', agentEnrollRoutes);
  app.use('/api/llm', llmRoutes);
  app.use('/api/thresholds', thresholdsRoutes);
  app.use('/api/access', accessRoutes);
  app.use('/api/v1', publicApiRoutes);
  app.use('/mcp', apiLimiter, mcpRoutes);
  app.use('/metrics', metricsLimiter, metricsRoutes);
  // /install.sh + /agent.mjs — unauthenticated by design, the agent
  // token itself is the auth. Mounted at root, before the SPA
  // catch-all below, so the bash + JS bodies aren't shadowed by
  // index.html on hub installs that serve the dist bundle.
  app.use(agentDistributionRoutes);

  const distDir = path.resolve(__dirname, '..', 'dist');
  if (fs.existsSync(distDir)) {
    const assetsDir = path.join(distDir, 'assets') + path.sep;
    app.use(express.static(distDir, {
      setHeaders: (res, filePath) => {
        // Vite puts a content hash in every /assets file name, so a URL
        // never changes content: browsers may keep it for a year.
        // index.html, sw.js and the rest keep the default revalidation.
        if (filePath.startsWith(assetsDir)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }));
    app.get(/^(?!\/api\/|\/ws\/|\/mcp(?:$|\/)|\/metrics(?:$|\/)).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else if (config.nodeEnv === 'production') {
    logger.warn('boot', `dist/ not found at ${distDir}`);
  }

  app.use(errorHandler);

  const server = http.createServer(app);
  // Two WS endpoints share the same http server. The `ws` library's
  // `path:` option doesn't work when multiple WebSocketServer instances
  // attach to the same server (the first one rejects every other
  // path with 400). Use noServer mode + a central upgrade router.
  const gpuWss = setupGpuWebSocket();
  const agentWss = setupAgentIngestWS(readVersion());
  server.on('upgrade', (req, socket, head) => {
    const path = (req.url || '/').split('?')[0];
    if (path === '/ws/gpu') {
      gpuWss.handleUpgrade(req, socket, head, (ws) => gpuWss.emit('connection', ws, req));
    } else if (path === '/agent') {
      agentWss.handleUpgrade(req, socket, head, (ws) => agentWss.emit('connection', ws, req));
    } else {
      socket.destroy();
    }
  });

  const agentTls = config.agentTlsPort
    ? startAgentTls({
        dataDir: config.dataDir,
        listenPort: config.agentTlsListenPort,
        publicPort: config.agentTlsPort,
        onRequest: app,
        onAgentUpgrade: (req, socket, head) =>
          agentWss.handleUpgrade(req, socket, head, (ws) => agentWss.emit('connection', ws, req)),
      })
    : null;

  mockAgentSeeder.start();
  startRetentionJob();
  startAutoUpdateScheduler(readVersion());
  startHostsWatchdog();
  // Persists samples from agents (local sidecar + remote) to SQLite.
  // The hub no longer runs its own collector in v0.5+; all GPU samples
  // come through the agent WS ingest path.
  startAgentMetricsPersistor();

  server.listen(config.port, '0.0.0.0', () => {
    printBoot();
  });

  const shutdown = (signal: string) => {
    logger.info('boot', `Received ${signal}, shutting down...`);
    mockAgentSeeder.stop();
    stopAgentMetricsPersistor();
    exportService.shutdown();
    agentTls?.close();
    server.close(() => {
      closeDatabase();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

function printBoot(): void {
  const version = readVersion();
  const isProd = config.nodeEnv === 'production';
  const isDocker = !!process.env.CONTAINER_NAME || fs.existsSync('/.dockerenv');

  const containerName = process.env.CONTAINER_NAME
    || (isDocker ? (os.hostname() || 'gpuviewr') : 'NPM DEV');

  const ip = getDisplayIP();
  const publicUrl = getPublicUrl();

  // In Docker, DASHBOARD_PORT is the host port mapped to the container's PORT.
  // The banner must show that *external* port to be openable from a browser
  // (the container-internal port: config.port: would be unreachable from the host).
  const dashboardPort = Number.parseInt(process.env.DASHBOARD_PORT || String(config.port), 10);

  // In dev, the user opens Vite (5181 by default); in Docker prod, Express serves dist/ directly.
  const vitePort = Number.parseInt(process.env.VITE_PORT || '5181', 10);

  let frontendWeb: string;
  let frontendLocal: string;
  let backendApi: string;
  let wsUrl: string;

  if (publicUrl && isProd) {
    // Reverse-proxy / public domain configured: use it for everything.
    frontendWeb = publicUrl;
    frontendLocal = publicUrl;
    backendApi = publicUrl;
    wsUrl = publicUrl.replace(/^http/, 'ws') + '/ws/gpu';
  } else if (isDocker) {
    // Docker: external URL uses host IP + DASHBOARD_PORT; localhost line uses
    // the same external port (the container-internal port is hidden from users).
    frontendWeb = `http://${ip}:${dashboardPort}`;
    frontendLocal = `http://localhost:${dashboardPort}`;
    backendApi = frontendWeb;
    wsUrl = frontendWeb.replace(/^http/, 'ws') + '/ws/gpu';
  } else if (isProd) {
    // Bare-metal `npm start`: Express serves the bundle directly on PORT.
    frontendWeb = `http://${ip}:${config.port}`;
    frontendLocal = `http://localhost:${config.port}`;
    backendApi = frontendWeb;
    wsUrl = frontendWeb.replace(/^http/, 'ws') + '/ws/gpu';
  } else {
    // npm run dev: Vite on VITE_PORT, backend on config.port, both on the dev box.
    frontendWeb = `http://${ip}:${vitePort}`;
    frontendLocal = `http://localhost:${vitePort}`;
    backendApi = `http://${ip}:${config.port}`;
    wsUrl = backendApi.replace(/^http/, 'ws') + '/ws/gpu';
  }

  let envLabel: string;
  if (isProd && isDocker) envLabel = `Docker · v${version}`;
  else if (isDocker) envLabel = `Docker DEV · v${version}`;
  else if (isProd) envLabel = `Production · v${version}`;
  else envLabel = `NPM DEV · v${version}`;

  const banner = renderBanner({
    title: 'GpuViewR',
    subtitle: 'Multi-host GPU monitoring, built for LLMs',
    version,
    envLabel,
    containerName,
    frontendWeb,
    frontendLocal,
    backendApi,
    websocket: wsUrl,
    features: [
      'Sign-in with optional two-factor',
      'Live GPU streaming (WebSocket)',
      'Multi-GPU + 5 themes + arc/bar gauges',
      'Alerts engine (sustain + cooldown)',
      'Filterable server logs',
    ],
  });

  // eslint-disable-next-line no-console
  console.log(banner);

  // Compact summary into the persistent log buffer (visible in /logs page).
  logger.success('boot', `Listening on ${backendApi} (env: ${envLabel}, ip: ${ip})`);
  logger.info('boot', `Frontend WEB:   ${frontendWeb}`);
  logger.info('boot', `Frontend Local: ${frontendLocal}`);
  logger.info('boot', `Backend  API:   ${backendApi}/api/health`);
  logger.info('boot', `WebSocket:      ${wsUrl}`);
}

await bootstrap();
