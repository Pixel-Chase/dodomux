import { createConnection } from 'node:net';

import WebSocket from 'ws';

import { AppError } from '@/shared/utils.js';

export function offline() {
  return new AppError('Codex shared server is unavailable.', { statusCode: 503, code: 'CODEX_OFFLINE' });
}
export function stale() {
  return new AppError('The Codex task or request changed. Refresh the task.', {
    statusCode: 409,
    code: 'CODEX_STALE',
  });
}

export type Packet = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
};

const rpcErrors = new WeakMap<Error, { code?: number; message?: string }>();

function withRpcError(error: AppError, rpc: { code?: number; message?: string }): AppError {
  rpcErrors.set(error, rpc);
  return error;
}

/**
 * True when Codex app-server rejects a read/resume because a newly started
 * thread has not materialized its rollout file on disk yet (before its first turn).
 */
export function isMissingRolloutError(error: unknown): boolean {
  const rpc = error instanceof Error ? rpcErrors.get(error) : undefined;
  const message = typeof rpc?.message === 'string' ? rpc.message.toLowerCase() : '';
  return message.includes('no rollout found for thread') || message.includes('not materialized yet');
}

/**
 * True when `thread/turns/list` or `thread/items/list` hits the daemon's
 * unmaterialized rollout stub before or while the first turn flushes to disk.
 */
export function isUnmaterializedHistoryError(error: unknown): boolean {
  if (isMissingRolloutError(error)) return true;
  const rpc = error instanceof Error ? rpcErrors.get(error) : undefined;
  const message = typeof rpc?.message === 'string' ? rpc.message.toLowerCase() : '';
  return (
    rpc?.code === -32601 &&
    (message.includes('list_turns is not supported yet') ||
      message.includes('thread/items/list is not supported yet'))
  );
}

export class CodexConnection {
  private readonly ws: WebSocket;
  private sequence = 0;
  private calls = new Map<number, { finish: (value: unknown) => void; fail: (error: Error) => void }>();
  private onReceive: (packet: Packet) => void;
  private onClosed: () => void;
  private closed = false;
  readonly ready: Promise<void>;

  constructor(socket: string, receive: (packet: Packet) => void, onClose: () => void) {
    this.onReceive = receive;
    this.onClosed = onClose;
    this.ws = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection({ path: socket }),
      handshakeTimeout: 3000,
      perMessageDeflate: false,
    });
    this.ws.on('message', (raw) => {
      try {
        const packet: Packet = JSON.parse(raw.toString());
        if (packet.method) this.onReceive(packet);
        else if (typeof packet.id === 'number') {
          const call = this.calls.get(packet.id);
          if (packet.error?.code === -32601) {
            call?.fail(
              withRpcError(
                new AppError('This Codex server does not support the task protocol.', {
                  statusCode: 502,
                  code: 'CODEX_UNSUPPORTED',
                }),
                packet.error,
              ),
            );
          } else if (packet.error?.code === -32603) {
            // The daemon failed on its own: refreshing the task would not help.
            call?.fail(
              withRpcError(
                new AppError('The Codex server failed to handle the request.', {
                  statusCode: 502,
                  code: 'CODEX_FAILED',
                }),
                packet.error,
              ),
            );
          } else if (packet.error) call?.fail(withRpcError(stale(), packet.error));
          else call?.finish(packet.result);
        }
      } catch {
        this.close();
      }
    });
    this.ws.on('close', () => {
      this.closed = true;
      for (const call of this.calls.values()) call.fail(offline());
      this.onClosed();
    });
    this.ws.on('error', () => this.close());
    this.ready = new Promise<void>((resolve, reject) => {
      this.ws.once('close', () => reject(offline()));
      this.ws.once('open', resolve);
    })
      .then(async () => {
        await this.call('initialize', {
          clientInfo: { name: 'dodomux', version: '1' },
          capabilities: { experimentalApi: true },
        });
        this.send({ method: 'initialized' });
      })
      .catch((error) => {
        this.close();
        throw error;
      });
  }

  send(packet: Packet) {
    if (this.ws.readyState !== WebSocket.OPEN) throw offline();
    this.ws.send(JSON.stringify(packet));
  }

  call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(offline());
        this.close();
      }, 12_000);
      const clean = () => {
        clearTimeout(timer);
        this.calls.delete(id);
      };
      this.calls.set(id, {
        finish: (value) => {
          clean();
          resolve(value as T);
        },
        fail: (err) => {
          clean();
          // A standalone CLI can own a thread that the shared daemon lists as notLoaded.
          const rpc = rpcErrors.get(err);
          if (method === 'thread/resume' && rpc?.code === -32600 &&
              rpc.message === 'thread ' + params.threadId + ' already has an active writer') {
            reject(new AppError('Another Codex client owns this thread.', {
              statusCode: 409, code: 'CODEX_ACTIVE_WRITER',
            }));
            return;
          }
          reject(err);
        },
      });
      try {
        this.send({ id, method, params });
      } catch {
        clean();
        reject(offline());
      }
    });
  }

  setHandlers(receive: (packet: Packet) => void, onClose: () => void) {
    this.onReceive = receive;
    this.onClosed = onClose;
    if (this.closed) onClose();
  }

  close() {
    this.ws.terminate();
  }
}
