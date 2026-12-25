import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  ClaudeQuotaError, readClaudeSettings, serialized, shQuote, writeFileAtomic, writeSettings,
} from './claude-quota.js';

const events = ['UserPromptSubmit', 'PermissionRequest', 'Stop', 'SessionEnd'] as const;
const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
export type ClaudeHookTarget = {
  pid: number; ticks: string; session: string; pane: string; socket: string; stamp: number;
};
export type ClaudeHookInput = {
  tool: string; questions?: unknown; plan?: string; command?: string; file?: string; change?: string;
};

function parseInput(packet: Record<string, unknown>): ClaudeHookInput | null {
  const { tool, questions, plan, command, file } = packet;
  if (tool === 'AskUserQuestion' && Array.isArray(questions)) return { tool, questions };
  if (tool === 'ExitPlanMode' && typeof plan === 'string' && plan.length <= 64000) return { tool, plan };
  if (tool === 'Bash' && typeof command === 'string' && command.length <= 16000) return { tool, command };
  if ((tool === 'Write' || tool === 'Edit') && typeof file === 'string' && file.length <= 4096) {
    const change = packet.change;
    return { tool, file, ...(typeof change === 'string' && change.length <= 64000 ? { change } : {}) };
  }
  return null;
}

const ownerKey = (target: ClaudeHookTarget) =>
  JSON.stringify([target.pid, target.ticks, target.session, target.socket, target.pane]);
const key = (target: ClaudeHookTarget) => ownerKey(target) + ':' + target.stamp;

export type ClaudeHookDecision = { behavior: 'allow'; answers?: Record<string, string> }
  | { behavior: 'deny'; message?: string };

// A decision goes back to exactly one live invocation. An observation from
// the old, read-only registration can never turn into a writable request.
export class ClaudeHookStore {
  private readonly prompts = new Map<string, { input: ClaudeHookInput; reply?: { id: string; client: Socket }; expires: number; timer: NodeJS.Timeout }>();
  private forget(k: string) {
    const entry = this.prompts.get(k);
    clearTimeout(entry?.timer);
    entry?.reply?.client.destroy();
    this.prompts.delete(k);
  }

  private readonly channels = new Map<string, { id: string; command: string; client: Socket }>();
  private readonly listeners = new Set<(session: string) => void>();

  subscribe(listener: (session: string) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  receive(packet: unknown, client?: Socket) {
    if (!isRecord(packet) || !Number.isSafeInteger(packet.pid) ||
        typeof packet.session !== 'string' || !/^[\da-f-]{36}$/i.test(packet.session) ||
        typeof packet.pane !== 'string' || !/^%\d+$/.test(packet.pane) ||
        typeof packet.socket !== 'string' || packet.socket.length > 4096 ||
        typeof packet.ticks !== 'string' || !/^\d{1,20}$/.test(packet.ticks) ||
        !Number.isSafeInteger(packet.stamp) || (packet.event !== 'Channel' && !events.some(event => packet.event === event))) return;
    const target = packet as ClaudeHookTarget;
    if (packet.event === 'Channel') {
      if (!client || packet.status !== 'waiting' || typeof packet.command !== 'string' ||
          !packet.command || packet.command.length > 3500) return;
      const k = key(target);
      const previous = this.channels.get(k);
      if (previous) {
        // Concurrent requests cannot be disambiguated by a wait timestamp.
        this.channels.delete(k);
        previous.client.destroy();
        return;
      }
      const entry = { id: 'channel.' + randomUUID(), command: packet.command, client };
      this.channels.set(k, entry);
      client.setTimeout(120_000);
      client.once('close', () => {
        if (this.channels.get(k) === entry) this.channels.delete(k);
      });
      for (const listener of this.listeners) listener(target.session);
      return true;
    }
    if (packet.event === 'PermissionRequest' && packet.status === 'waiting') {
      const input = parseInput(packet);
      const k = key(target);
      const previous = this.prompts.get(k);
      if (previous) {
        // Multiple requests sharing one receipt cannot be distinguished safely.
        this.forget(k);
        this.channels.get(k)?.client.destroy();
      }
      if (input && !previous) {
        if (this.prompts.size >= 128) this.forget(this.prompts.keys().next().value!);
        const reply = client && packet.respond === true ? { id: 'hook.' + randomUUID(), client } : undefined;
        const ttl = reply ? 600_000 : 30 * 60_000;
        this.prompts.set(k, { input, reply, expires: Date.now() + ttl, timer: setTimeout(() => this.forget(k), ttl).unref() });
        if (reply) {
          reply.client.setTimeout(ttl);
          reply.client.once('close', () => {
            if (this.prompts.get(k)?.reply !== reply) return;
            this.forget(k);
            for (const listener of this.listeners) listener(target.session);
          });
          for (const listener of this.listeners) listener(target.session);
          return true;
        }
      }
    } else if (packet.event === 'Stop' || packet.event === 'SessionEnd' || packet.event === 'UserPromptSubmit') {
      const prefix = ownerKey(target) + ':';
      for (const k of this.prompts.keys()) if (k.startsWith(prefix)) this.forget(k);
      for (const [k, channel] of this.channels) if (k.startsWith(prefix)) channel.client.destroy();
    }
    for (const listener of this.listeners) listener(target.session);
  }

  read(target: ClaudeHookTarget) {
    const entry = this.prompts.get(key(target));
    return entry && entry.expires > Date.now() ? entry.input : null;
  }

  request(target: ClaudeHookTarget) {
    const reply = this.prompts.get(key(target))?.reply;
    const input = this.read(target);
    if (!reply || !input || reply.client.destroyed || !reply.client.writable || reply.client.readableEnded) return null;
    return { id: reply.id, input };
  }

  respond(target: ClaudeHookTarget, id: string, decision: ClaudeHookDecision) {
    const k = key(target);
    const entry = this.prompts.get(k);
    if (!entry?.reply || this.request(target)?.id !== id) return false;
    this.prompts.delete(k);
    clearTimeout(entry.timer);
    this.channels.get(k)?.client.destroy();
    entry.reply.client.end(JSON.stringify(decision));
    return true;
  }

  channel(target: ClaudeHookTarget) {
    const channel = this.channels.get(key(target));
    const input = this.read(target);
    // A masked, shortened or whitespace-folded preview is not proof.
    if (this.prompts.get(key(target))?.reply || !channel || channel.client.destroyed || !channel.client.writable ||
        input?.tool !== 'Bash' || input.command !== channel.command) return null;
    return { id: channel.id, command: channel.command };
  }

  decide(target: ClaudeHookTarget, id: string, behavior: 'allow' | 'deny') {
    const channel = this.channels.get(key(target));
    if (!channel || this.channel(target)?.id !== id) return false;
    this.channels.delete(key(target));
    channel.client.end(behavior);
    return true;
  }

  clear() {
    for (const k of this.prompts.keys()) this.forget(k);
    for (const { client } of this.channels.values()) client.destroy();
    this.channels.clear();
  }
}

export function createClaudeHooks(home = homedir(), config = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude')) {
  const dir = join(home, '.dodomux', 'claude-events');
  const settingsFile = join(config, 'settings.json');
  const wrapper = join(dir, 'observe.sh');
  const script = join(dir, 'bridge.mjs');
  const endpoint = join(dir, randomUUID().slice(0, 12) + '.sock');
  const command = shQuote(wrapper);
  const respondCommand = command + ' --respond';
  const store = new ClaudeHookStore();
  const clients = new Set<Socket>();
  let server: Server | undefined;
  let allowReplies = false;

  function accept(client: Socket) {
    clients.add(client);
    client.once('close', () => clients.delete(client));
    client.on('error', () => client.destroy());
    client.setTimeout(1500, () => client.destroy());
    let data = '';
    client.setEncoding('utf8');
    client.on('data', chunk => {
      data += chunk;
      if (data.length > 256 * 1024) return client.destroy();
      if (!data.includes('\n')) return;
      client.removeAllListeners('data');
      try {
        const packet = JSON.parse(data);
        // A still-running CLI can retain an older --respond registration.
        if (packet?.respond === true && !allowReplies) return client.end();
        if (store.receive(packet, client)) return;
      } catch { /* discard malformed local input */ }
      client.end();
    });
  }

  function close() {
    allowReplies = false;
    server?.close();
    server = undefined;
    for (const socket of clients) socket.destroy();
    store.clear();
  }

  async function prepare() {
    if (Buffer.byteLength(endpoint) > 107) throw new Error('Claude events path too long');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await fs.lstat(dir);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error('Unsafe Claude events directory');
    await fs.chmod(dir, 0o700);
    if (!server) {
      const next = createServer(accept);
      next.maxConnections = 64;
      await new Promise<void>((resolve, reject) => {
        next.once('error', reject);
        next.listen(endpoint, () => { next.removeListener('error', reject); resolve(); });
      });
      server = next;
      next.unref();
    }
    await writeFileAtomic(script, await fs.readFile(new URL('./claude-event-bridge.js', import.meta.url), 'utf8'), 0o600);
    await writeFileAtomic(wrapper, [
      '#!/bin/sh', 'test -S ' + shQuote(endpoint) + ' || exit 0',
      'exec ' + [process.execPath, script, endpoint].map(shQuote).join(' ') + ' "$@"', '',
    ].join('\n'), 0o700);
  }

  function own(hook: unknown) {
    return isRecord(hook) && hook.type === 'command' && (hook.command === command || hook.command === respondCommand);
  }
  function groups(hooks: Record<string, unknown>, event: string): unknown[] {
    const list = hooks[event];
    if (list === undefined) return [];
    if (Array.isArray(list)) return list;
    throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Invalid Claude hook list.');
  }
  function hooksOf(settings: Record<string, unknown>): Record<string, unknown> {
    if (settings.hooks === undefined) return {};
    if (isRecord(settings.hooks)) return settings.hooks;
    throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Invalid Claude hooks.');
  }
  async function registration() {
    const hooks = hooksOf((await readClaudeSettings(settingsFile)).value);
    const enabled = events.some(event => groups(hooks, event).some(group =>
      isRecord(group) && Array.isArray(group.hooks) && group.hooks.some(own)));
    const respond = groups(hooks, 'PermissionRequest').some(group => isRecord(group) && Array.isArray(group.hooks) &&
      group.hooks.some(h => isRecord(h) && own(h) && h.command === respondCommand));
    return { enabled, respond };
  }
  return {
    store, close, registration,
    enabled: async () => (await registration()).enabled,
    repair: () => serialized(async () => {
      const { enabled, respond } = await registration();
      if (enabled) await prepare();
      allowReplies = respond;
    }),
    setEnabled: (enabled: boolean, respond = false) => serialized(async () => {
      const settings = await readClaudeSettings(settingsFile);
      const hooks = hooksOf(settings.value);
      let changed = false;
      for (const event of events) {
        const remaining = groups(hooks, event).flatMap(group => {
          if (!isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.some(own)) return [group];
          changed = true;
          const others = group.hooks.filter(h => !own(h));
          return others.length ? [{ ...group, hooks: others }] : [];
        });
        if (enabled) {
          const interactive = respond && event === 'PermissionRequest';
          remaining.push({ hooks: [{ type: 'command', command: interactive ? respondCommand : command, timeout: interactive ? 615 : 2 }] });
        }
        if (remaining.length) hooks[event] = remaining;
        else if (groups(hooks, event).length) delete hooks[event];
      }
      if (enabled || changed) {
        if (Object.keys(hooks).length) settings.value.hooks = hooks;
        else delete settings.value.hooks;
        try {
          if (enabled) await prepare();
          await writeSettings(settingsFile, settings);
          allowReplies = enabled && respond;
          store.clear();
        } catch (error) {
          if (enabled && !changed) close();
          throw error;
        }
      }
      if (!enabled) {
        close();
        if ((await fs.lstat(dir).catch(() => null))?.isDirectory()) {
          for (const file of [wrapper, script]) await fs.rm(file, { force: true });
          await fs.rmdir(dir).catch(error => {
            if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
          });
        }
      }
    }),
  };
}

export const claudeHooks = createClaudeHooks();
