#!/usr/bin/env node
import './load-env.js';
import { randomUUID } from 'node:crypto';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { fileURLToPath } from 'url';

import express from 'express';
import compression from 'compression';


import {
  assertFreshExternalTmuxTarget,
  assertTmuxPaneIdentity,
  attachCapabilityService,
  closeSessionsWatcher,
  createDiscoveryCollector,
  watchClaudeActivity,
  getCurrentTmuxPaneIdentity,
  getCurrentTmuxPaneIdentityState,
  initializeSessionsWatcher,
  onTranscriptChanged,
  readTmuxPaneIdentity,
  runTmux,
} from './modules/providers/index.js';
import { createWebSocketServer } from './modules/websocket/index.js';
import { findAppRoot, getModuleDir } from './utils/runtime-paths.js';
import {
  stripAnsiSequences,
  normalizeDetectedUrl,
  extractUrlsFromText,
  shouldAutoOpenUrlFromOutput,
} from './utils/url-detection.js';
import authRoutes from './routes/auth.js';
import { registerApiNotFound, registerRemovedApiNamespaces, registerSpaFallback } from './routes/fallbacks.js';
import settingsRoutes from './routes/settings.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { createDodoTakeoverRouter, startDodoTranscriptPush } from './routes/dodo-takeover.js';
import { CodexTasks } from './modules/codex-tasks/index.js';
import { createCodexTaskRouter } from './routes/codex-tasks.js';
import { createDodoStatusRouter } from './routes/dodo-status.js';
import { buildExternalCliRuntimePath } from './modules/providers/services/external-cli-sessions.service.js';
import { createDiagnosticsRouter } from './routes/diagnostics.js';
import { initializeDatabase, sessionsDb, viewportEvents } from './modules/database/index.js';
import {
  notifyTmuxInputRequiredIfWatched,
  startCompletionOutboxDispatcher,
  startExternalTurnMonitor,
  trackClaudeWaiting,
  startCodexTaskMonitor,
  startStatusAlertMonitor,
} from './modules/notifications/index.js';
import { isReleaseInstall } from './cli-commands/paths.js';
import { claudeQuestions, claudeQuotaIntegration, removeLegacyClaudeHooks } from './modules/status/index.js';
import { configureWebPush } from './services/vapid-keys.js';
import { authenticateToken, authenticateWebSocket } from './middleware/auth.js';
import {
  createStrictOriginGuard,
  createTransportGuard,
  isTrustedPeer,
  resolveClientAddress,
} from './security/proxy-guard.js';
import { requireProductionConfig } from './security/deployment-config.js';
import { c } from './utils/colors.js';

const __dirname = getModuleDir(import.meta.url);
const APP_ROOT = findAppRoot(__dirname);
const RUNNING_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
  } catch {
    return null;
  }
})();
const SERVER_BOOT_ID = randomUUID();

process.env.PATH = buildExternalCliRuntimePath();

const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.dodomux', 'local-server.json');

export function createDodoAppInstance({ serveStaticSpa = true } = {}) {
  const app = express();
  // Only loopback and the declared TRUSTED_PROXIES may speak for a client
  // (req.ip / req.secure / req.hostname); every other peer is taken literally.
  app.set('trust proxy', (address) => isTrustedPeer(address));
  const server = http.createServer(app);

  const strictOriginGuard = createStrictOriginGuard();

  const discoveryCollector = createDiscoveryCollector();
  app.locals.discoveryCollector = discoveryCollector;
  trackClaudeWaiting(discoveryCollector);
  const stopClaudeActivity = watchClaudeActivity(discoveryCollector, notifyTmuxInputRequiredIfWatched);
  const stopTranscriptDiscoveryRefresh = onTranscriptChanged(() => {
    discoveryCollector.forceRefresh();
  });

  // WebSocket server with strict `Origin === PUBLIC_ORIGIN` anti-CSWSH handshake check
  // and 25s Ping keepalive.
  const wss = createWebSocketServer(server, {
    verifyClient: {
      authenticateWebSocket,
      checkCrossSite: strictOriginGuard.checkWebSocketUpgrade,
    },
    serverInfo: {
      version: RUNNING_VERSION,
      bootId: SERVER_BOOT_ID,
    },
    shell: {
      resolveProviderSessionId: (sessionId) => {
        const dbSession = sessionsDb.getSessionById(sessionId);
        return dbSession ? dbSession.provider_session_id ?? null : null;
      },
      stripAnsiSequences,
      normalizeDetectedUrl,
      extractUrlsFromText,
      shouldAutoOpenUrlFromOutput,
      assertFreshExternalTmuxTarget,
      assertTmuxPaneIdentity,
      attachCapabilities: attachCapabilityService,
      getCurrentTmuxPaneIdentity,
      getCurrentTmuxPaneIdentityState,
      readTmuxPaneIdentity,
      runTmux,
    },
    discovery: discoveryCollector,
  });

  app.locals.wss = wss;
  // Phones refetch the open conversation when a Claude/Codex transcript changes.
  const stopTranscriptPush = startDodoTranscriptPush(wss);
  // ... and when Claude asks a question, which its transcript does not show yet.
  const stopQuestionPush = startDodoTranscriptPush(wss, (listener) => claudeQuestions.subscribe(listener));

  // HTTPS-only edge: HSTS, refuse proxied plain-HTTP requests and foreign Host headers.
  app.use(createTransportGuard());

  app.use((req, res, next) => {
    if (req.path === '/health' || req.path.startsWith('/health/') || req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // Enforce strict Origin === PUBLIC_ORIGIN on `/api/*`
  app.use('/api', strictOriginGuard.httpMiddleware);

  app.use(
    compression({
      filter: (req, res) => {
        const contentType = String(res.getHeader('Content-Type') || '');
        if (contentType.includes('text/event-stream')) {
          return false;
        }
        return compression.filter(req, res);
      },
    }),
  );

  app.use('/api/dodo/diagnostics', authenticateToken, createDiagnosticsRouter());

  app.use(
    '/api/auth',
    express.json({
      limit: '64kb',
      type: (req) => (req.headers['content-type'] || '').includes('json'),
    }),
  );
  app.use('/api/auth', express.urlencoded({ limit: '64kb', extended: true }));

  app.use(
    express.json({
      limit: '25mb',
      type: (req) => {
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('multipart/form-data')) {
          return false;
        }
        return contentType.includes('json');
      },
    }),
  );
  app.use(
    express.urlencoded({
      limit: '25mb',
      extended: true,
      type: (req) => (req.headers['content-type'] || '').includes('application/x-www-form-urlencoded'),
    }),
  );

  // Public health endpoint (zero sensitive paths or tokens exposed)
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      product: 'dodomux',
      protocolVersion: 2,
      timestamp: new Date().toISOString(),
      version: RUNNING_VERSION,
      bootId: SERVER_BOOT_ID,
    });
  });

  // Reverse-proxy self-check for `dodo doctor`: reports how this request was
  // attributed so a proxy that passes client-supplied IP headers through can be detected.
  app.get('/health/probe', (req, res) => {
    const client = resolveClientAddress(req);
    const proto = req.headers['x-forwarded-proto'];
    res.json({
      product: 'dodomux',
      bootId: SERVER_BOOT_ID,
      clientIp: client.ip,
      clientIpSource: client.source,
      forwardedProto: typeof proto === 'string' ? proto.split(',')[0].trim().toLowerCase() : null,
    });
  });

  // WebAuthn Passkey & `dodo pair` authentication routes
  app.use('/api/auth', authRoutes);

  // Mobile-first DodoMux tmux takeover routes (protected by Passkey session)
  // Status page: machine readings and Claude / Codex usage limits (protected by Passkey session)
  const codexTasks = new CodexTasks();
  server.once('close', () => codexTasks.close());
  app.use('/api/dodo/codex-tasks', authenticateToken, createCodexTaskRouter(codexTasks));
  app.use('/api/dodo/status', authenticateToken, createDodoStatusRouter());
  app.use('/api/dodo', authenticateToken, createDodoTakeoverRouter());

  // Push subscription and notification settings, and starting a new agent in tmux (protected)
  app.use('/api/settings', authenticateToken, settingsRoutes);
  app.use('/api/providers', authenticateToken, providerRoutes);

  // Explicitly block removed updater & multi-PC fleet namespaces
  registerRemovedApiNamespaces(app);

  // Dynamic service worker revision injection
  app.get('/sw.js', (_req, res) => {
    const source = fs
      .readFileSync(path.join(APP_ROOT, 'public', 'sw.js'), 'utf8')
      .replaceAll('__DODOMUX_RUNNING_VERSION__', String(RUNNING_VERSION || '2.0.0'));
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(source);
  });

  app.use(express.static(path.join(APP_ROOT, 'public')));

  registerApiNotFound(app);

  if (serveStaticSpa) {
    app.use(
      express.static(path.join(APP_ROOT, 'dist'), {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );

    registerSpaFallback(app, path.join(APP_ROOT, 'dist', 'index.html'));
  }

  app.use((err, _req, res, _next) => {
    const status = Number(err?.statusCode || err?.status) || 500;
    res.status(status).json({
      error: err?.message || 'Internal server error',
      code: err?.code || 'INTERNAL_ERROR',
    });
  });

  return {
    app,
    server,
    wss,
    discoveryCollector,
    codexTasks,
    stopClaudeActivity,
    stopTranscriptDiscoveryRefresh,
    stopTranscriptPush,
    stopQuestionPush,
    appRoot: APP_ROOT,
  };
}

export async function initializeDodoBackgroundServices(discoveryCollector, codexTasks) {
  await initializeDatabase();
  configureWebPush();
  const completionOutboxDispatcher = startCompletionOutboxDispatcher();
  await initializeSessionsWatcher();

  const ensureSharedDiscovery = async () => {
    await discoveryCollector.ensureFresh(2_000, true);
    return discoveryCollector.currentDetailed();
  };
  startExternalTurnMonitor(2_000, async () => {
    const latest = await ensureSharedDiscovery();
    return latest.external ?? { ok: false, sessions: [] };
  });

  // The Claude status-line scripts name this process's Node.js: rewrite them in
  // case an upgrade moved the runtime. A failure only affects the capture.
  await claudeQuotaIntegration.repair().catch((error) => {
    console.warn('[status] could not refresh the Claude status-line capture:', error?.message ?? error);
  });
  await claudeQuestions.repair().catch((error) => {
    console.warn('[status] could not refresh the Claude question hook:', error?.message ?? error);
  });
  if (isReleaseInstall()) {
    await removeLegacyClaudeHooks().catch(() => console.warn('[status] Could not remove legacy Claude hooks. Check Claude Code settings.'));
  }
  const statusAlertMonitor = startStatusAlertMonitor();

  // Shared Codex tasks: waiting and finished turns. It only reads the task list.
  const codexTaskMonitor = codexTasks ? startCodexTaskMonitor(() => codexTasks.list(), (id) => codexTasks.latestReply(id)) : { stop() {} };

  const pruneDiagnostics = () => {
    try { viewportEvents.prune(); } catch { /* Retry on the next upload or scheduled cleanup. */ }
  };
  pruneDiagnostics();
  const diagnosticsTimer = setInterval(pruneDiagnostics, 3600_000).unref();
  return { completionOutboxDispatcher, statusAlertMonitor, codexTaskMonitor, diagnosticsTimer };
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

async function writeLocalServerMarker(host, port) {
  const marker = {
    pid: process.pid,
    host,
    port: Number.parseInt(String(port), 10),
    url: `http://${formatHostForUrl(host)}:${port}`,
    appRoot: APP_ROOT,
    updatedAt: new Date().toISOString(),
  };
  await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
  await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

export async function startStandaloneDodoServer() {
  // Fail closed: a published server must have an HTTPS origin, a matching RP_ID,
  // and either a loopback bind or an explicit TRUSTED_PROXIES allowlist.
  const config = requireProductionConfig();
  const { bindHost: host, port } = config;

  const runtime = createDodoAppInstance({ serveStaticSpa: true });

  // Drop every TCP peer that is neither loopback nor a declared reverse proxy,
  // before any byte of HTTP is parsed. With the default loopback bind this is
  // a no-op; with HOST=0.0.0.0 it is what keeps the plain-HTTP port private.
  runtime.server.on('connection', (socket) => {
    if (!isTrustedPeer(socket.remoteAddress)) {
      socket.destroy();
    }
  });

  const bg = await initializeDodoBackgroundServices(runtime.discoveryCollector, runtime.codexTasks);

  runtime.server.listen(port, host, async () => {
    await writeLocalServerMarker(host, port).catch(() => {});
    console.log('');
    console.log(c.dim('═'.repeat(63)));
    console.log(`  ${c.bright('DodoMux (`dodo`) — Server Ready')}`);
    console.log(c.dim('═'.repeat(63)));
    console.log(`  ${c.info('Listen:')}   ${c.bright(`http://${formatHostForUrl(host)}:${port}`)} (plain HTTP; publish it only through your HTTPS reverse proxy)`);
    if (config.trustedProxies.length > 0) {
      console.log(`  ${c.info('Proxies:')}  ${c.bright(config.trustedProxies.join(', '))} (all other peers are dropped)`);
    }
    console.log(`  ${c.info('Origin:')}   ${c.bright(config.publicOrigin)}`);
    console.log(`  ${c.info('RP_ID:')}    ${c.bright(config.rpId)}`);
    console.log(`  ${c.info('Client IP:')} ${c.bright(config.clientIpHeader)}${config.clientIpHeader === 'none' ? c.dim(' (auth rate limit uses one shared budget)') : ''}`);
    console.log(`  ${c.tip('Pair:')}     Run ${c.bright('dodo pair')} to bind your mobile Passkey via QR code`);
    console.log('');
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await closeSessionsWatcher();
    runtime.stopTranscriptDiscoveryRefresh();
    runtime.stopTranscriptPush();
    runtime.stopQuestionPush();
    claudeQuestions.close();
    runtime.stopClaudeActivity();
    runtime.discoveryCollector.dispose();
    runtime.server.close();
    for (const client of runtime.wss.clients) client.terminate();
    runtime.wss.close();
    clearInterval(bg.diagnosticsTimer);
    bg.statusAlertMonitor.stop();
    bg.codexTaskMonitor.stop();
    await bg.completionOutboxDispatcher.stop().catch(() => {});
    await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH).catch(() => {});
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  // A closed terminal sends SIGHUP; without a handler Node exits at once and
  // skips detaching the tmux observers.
  process.on('SIGHUP', () => void shutdown());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStandaloneDodoServer().catch((error) => {
    console.error('[ERROR] Failed to start DodoMux server:', error?.name === 'DeploymentConfigError' ? error.message : error);
    process.exit(1);
  });
}
