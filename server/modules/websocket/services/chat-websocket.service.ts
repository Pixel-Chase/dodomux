import type { WebSocket } from 'ws';

import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type { AnyRecord, AuthenticatedWebSocketRequest } from '@/shared/types.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';

/**
 * Authenticated `/ws` gateway used by the mobile client.
 *
 * DodoMux never starts or wraps agent processes (first rule: tmux is the only
 * source of truth), so this socket carries no `chat.*` run protocol. It only:
 * - registers the socket for server push (`connectedClients`, DodoMux events),
 * - routes the discovery and pane-output subscriptions (`handleDiscovery`).
 *
 * Input to an agent always goes through the verified tmux routes under
 * `/api/dodo`, which revalidate pane identity and process lineage first.
 */

type GatewayDependencies = {
  /** Rechecked before serving a subscription. */
  checkAuthorization?: () => boolean;
  /** Discovery / pane protocol mounted on the authenticated /ws gateway. */
  handleDiscovery?: (ws: WebSocket, data: AnyRecord) => boolean;
};

const RETIRED_CHAT_MESSAGES = new Set(['chat.send', 'chat.abort', 'chat.subscribe', 'chat.permission-response']);

function sendProtocolError(ws: WebSocket, code: string, error: string): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify({
      kind: 'protocol_error',
      code,
      error,
      sessionId: null,
      timestamp: new Date().toISOString(),
    }));
  }
}

export function handleChatConnection(
  ws: WebSocket,
  _request: AuthenticatedWebSocketRequest,
  dependencies: GatewayDependencies,
): void {
  connectedClients.add(ws);

  ws.on('message', (rawMessage) => {
    try {
      const data = parseIncomingJsonObject(rawMessage) as AnyRecord | null;
      if (!data) {
        throw new Error('Invalid websocket payload');
      }
      if (dependencies.checkAuthorization && !dependencies.checkAuthorization()) {
        return;
      }
      const messageType = typeof data.type === 'string' ? data.type : '';
      if (RETIRED_CHAT_MESSAGES.has(messageType)) {
        sendProtocolError(
          ws,
          'UNSUPPORTED',
          'DodoMux does not start agent runs. Send input to the tmux session through /api/dodo instead.',
        );
        return;
      }
      if (dependencies.handleDiscovery?.(ws, data)) {
        return;
      }
      sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
    } catch (error) {
      sendProtocolError(ws, 'INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }
  });

  ws.on('close', () => {
    connectedClients.delete(ws);
  });
}
