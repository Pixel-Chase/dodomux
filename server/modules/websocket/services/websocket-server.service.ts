import type { Server as HttpServer } from 'node:http';

import { WebSocketServer, type RawData, type VerifyClientCallbackSync, type WebSocket } from 'ws';

import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { createWebSocketAuthorizationCheck, verifyWebSocketClient } from '@/modules/websocket/services/websocket-auth.service.js';
import { onTokenRevocation } from '@/middleware/auth.js';
import { AuthorizedWebSocket } from '@/modules/websocket/services/authorized-websocket.js';
import { handleShellConnection } from '@/modules/websocket/services/shell-websocket.service.js';
import { createDiscoveryStream } from '@/modules/websocket/services/discovery-stream.service.js';
import type { DiscoveryCollector } from '@/modules/providers/index.js';
import { createPaneOutputStream } from '@/modules/providers/index.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

export const WS_HEARTBEAT_INTERVAL_MS = 25_000;

type WebSocketServerDependencies = {
  verifyClient: Parameters<typeof verifyWebSocketClient>[1];
  shell: Parameters<typeof handleShellConnection>[1];
  discovery?: DiscoveryCollector;
  panes?: ReturnType<typeof createPaneOutputStream>;
  serverInfo?: { version: string | null; bootId: string };
};

function sendPaneProtocolError(ws: WebSocket, error: unknown): void {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({
    kind: 'protocol_error',
    code: 'INVALID_PANE_SUBSCRIPTION',
    error: error instanceof Error ? error.message : 'Invalid pane subscription.',
    sessionId: null,
    timestamp: new Date().toISOString(),
  }));
}

/**
 * Creates and wires the server-wide WebSocket gateway for `/ws` and `/shell`.
 * Multi-PC fleet paths (`/remote-shell`, `/remote-chat`) are stripped in DodoMux,
 * and server-to-client `Ping` heartbeat is fixed at 25s (`25_000` ms) to survive
 * `frpc`/`frps`, Nginx, and mobile carrier NAT idle timeouts.
 */
export function createWebSocketServer(
  server: HttpServer,
  dependencies: WebSocketServerDependencies
): WebSocketServer {
  const wss = new WebSocketServer({
    server,
    WebSocket: AuthorizedWebSocket,
    verifyClient: ((
      info: Parameters<VerifyClientCallbackSync<AuthenticatedWebSocketRequest>>[0]
    ) => verifyWebSocketClient(info, dependencies.verifyClient)),
  });
  const releaseRevocations = onTokenRevocation(() => {
    for (const socket of wss.clients) socket.isAuthorized();
  });
  wss.once('close', releaseRevocations);
  const discovery = dependencies.discovery ? createDiscoveryStream(dependencies.discovery) : undefined;
  const panes = dependencies.panes ?? createPaneOutputStream();
  dependencies.discovery?.onSnapshot((snapshot) => panes.reconcile(snapshot));

  wss.on('connection', (ws, request) => {
    const incomingRequest = request as AuthenticatedWebSocketRequest;
    const authorize = createWebSocketAuthorizationCheck(ws, incomingRequest, dependencies.verifyClient);
    ws.setAuthorizationCheck(authorize);
    if (!authorize()) return;

    let isAlive = true;
    ws.on('pong', () => { isAlive = true; });
    const heartbeat = setInterval(() => {
      if (ws.readyState !== ws.OPEN || !authorize()) {
        return;
      }
      if (!isAlive) {
        ws.terminate();
        return;
      }
      isAlive = false;
      try {
        ws.ping();
      } catch {
        // socket closed concurrently
      }
    }, WS_HEARTBEAT_INTERVAL_MS);

    const stopHeartbeat = () => clearInterval(heartbeat);
    ws.on('close', stopHeartbeat);
    ws.on('error', stopHeartbeat);

    const url = incomingRequest.url ?? '/';
    const pathname = new URL(url, 'http://localhost').pathname;

    if (pathname === '/shell') {
      const principal = incomingRequest.user?.id ?? incomingRequest.user?.userId ?? incomingRequest.user?.username;
      handleShellConnection(ws, { ...dependencies.shell, checkAuthorization: authorize }, principal === undefined ? undefined : String(principal));
      return;
    }

    const startLocalChat = (initialMessage?: RawData): void => {
      if (dependencies.serverInfo && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({
          kind: 'server_hello',
          serverVersion: dependencies.serverInfo.version,
          bootId: dependencies.serverInfo.bootId,
          heartbeatIntervalMs: WS_HEARTBEAT_INTERVAL_MS,
          timestamp: new Date().toISOString(),
        }));
      }
      handleChatConnection(ws, incomingRequest, {
        checkAuthorization: authorize,
        handleDiscovery: (socket, data) => {
          if (discovery?.handle(socket, data)) return true;
          if (data.type === 'pane.subscribe') {
            try {
              panes.validateSubscription(data);
            } catch (error) {
              sendPaneProtocolError(socket, error);
              return true;
            }
            panes.start();
            void panes.subscribe(socket, data).catch((error: unknown) => sendPaneProtocolError(socket, error));
            return true;
          }
          if (data.type === 'pane.unsubscribe' && typeof data.subscriptionId === 'string') {
            panes.unsubscribe(socket, data.subscriptionId);
            return true;
          }
          return false;
        },
      });
      ws.on('close', () => {
        discovery?.close(ws);
        panes.close(ws);
      });
      if (initialMessage !== undefined) ws.emit('message', initialMessage);
    };

    if (pathname === '/ws') {
      startLocalChat();
      return;
    }

    console.log('[WARN] Unknown WebSocket path:', pathname);
    ws.close();
  });

  return wss;
}
