import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { defaultDodoUploadRoot, listWorkspaceFiles, persistValidatedImages, validateIncomingImages, type ValidatedUploadImage } from '@/modules/dodo/index.js';
import { AppError } from '@/shared/utils.js';

import {
  isCodexThreadId,
  MAX_TASK_SKILLS,
  type TaskSendRequest,
  type CodexTask,
  type CodexCatalogPage,
  type TaskDetail,
  type TaskPage,
  type TaskPrompt,
  type TaskMessage,
} from '../../../shared/codex-tasks.js';

import { CodexConnection, offline, stale, type Packet } from './connection.js';
import { taskMessage, taskPrompt, taskResponse, taskSummary } from './presentation.js';
import { listSkillEntries, resolveSkills, skillText } from './skills.js';

type MessageInput = { text: string; skillIds: string[]; images: ValidatedUploadImage[] };
type Fields = Record<string, unknown>;
type Entry = { turnId: string; item: Fields; startedAtMs?: number };
type Pending = { id: number | string; prompt: TaskPrompt; finish?: (err?: Error) => void };
const badInput = () => new AppError('Invalid task input.', { statusCode: 400, code: 'INVALID_TASK_INPUT' });

/** Pages the daemon's loaded threads; ids are the daemon's own, in its order. */
async function loadedThreadIds(connection: CodexConnection) {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { data: string[]; nextCursor: string | null } = await connection.call('thread/loaded/list', {
      limit: 12,
      cursor,
    });
    ids.push(...page.data.filter(isCodexThreadId));
    cursor = page.nextCursor;
  } while (cursor);
  return ids;
}

async function readTask(connection: CodexConnection, id: string) {
  const { thread } = await connection.call<{ thread: Fields }>('thread/read', { threadId: id });
  return thread.id === id ? taskSummary(thread) : null;
}

const catalogScope = {
  archived: false,
  currentAccountOnly: true,
  modelProviders: [],
  sourceKinds: ['cli', 'vscode', 'appServer'],
};

type ThreadPage = { data: Fields[]; nextCursor: string | null };

async function storedThread(connection: CodexConnection, id: string) {
  const { data } = await connection.call<ThreadPage>('thread/list', {
    ...catalogScope, includedThreadIds: [id], limit: 1, useStateDbOnly: true,
  });
  const row = data.find(thread => thread.id === id);
  const task = row && taskSummary(row);
  if (!task) throw stale();
  return { task, legacy: row.historyMode === 'legacy' };
}

async function projectNames(connection: CodexConnection) {
  const names: Record<string, string> = Object.create(null);
  let cursor: string | null = null;
  do {
    const page: { data: { id: string; name: string }[]; nextCursor: string | null } =
      await connection.call('project/list', { cursor, limit: 100 });
    for (const project of page.data) names[project.id] = project.name;
    cursor = page.nextCursor;
  } while (cursor);
  return names;
}

class Attachment {
  token = randomUUID();
  readonly connection: CodexConnection;
  readonly ready: Promise<void>;
  private pending = new Map<Packet['id'], Pending>();
  private live = new Map<string, TaskMessage>();
  private completed = new Set<string>();
  private legacyHistory = false;
  private stored = false;
  private mutation?: Promise<void>;
  private interruptRequestedFor?: string;
  private interruptRevision = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    socket: string,
    readonly id: string,
    private readonly uploadRoot: string,
    onClose: () => void,
  ) {
    this.connection = new CodexConnection(
      socket,
      (packet) => this.receive(packet),
      () => {
        clearTimeout(this.timer);
        for (const request of this.pending.values()) request.finish?.(offline());
        this.pending.clear();
        onClose();
      },
    );
    this.ready = this.connection.ready
      .then(async () => {
        if ((await loadedThreadIds(this.connection)).includes(id)) {
          const task = await readTask(this.connection, id);
          if (!task || task.unloaded) throw stale();
          await this.subscribe();
        } else {
          const { task, legacy } = await storedThread(this.connection, id);
          if (!task.unloaded) throw stale();
          this.stored = true;
          this.legacyHistory = legacy;
        }
      })
      .catch((error) => {
        this.connection.close();
        throw error;
      });
    this.touch();
  }

  private async subscribe() {
    const { thread } = await this.connection.call<{ thread: Fields }>('thread/resume', {
      threadId: this.id, excludeTurns: true,
    });
    if (thread.id !== this.id) {
      this.connection.close();
      throw stale();
    }
    this.stored = false;
    this.legacyHistory = thread.historyMode === 'legacy';
    this.token = randomUUID();
  }

  private async currentTask() {
    const stored = this.stored;
    const task = stored
      ? (await storedThread(this.connection, this.id)).task
      : await readTask(this.connection, this.id);
    if (stored !== this.stored) throw stale();
    if (!task || !!task.unloaded !== stored) {
      this.connection.close();
      throw stale();
    }
    return task;
  }

  async skills() {
    const token = this.token;
    const task = await this.currentTask();
    const entries = await listSkillEntries(this.connection, task.cwd, this.id, false);
    if (token !== this.token) throw stale();
    return { skills: entries.map(e => e.choice) };
  }

  async files(expectedRoot: unknown, directory: unknown, page: unknown) {
    const token = this.token;
    const task = await this.currentTask();
    const files = await listWorkspaceFiles(task.cwd, expectedRoot, directory, page);
    if (token !== this.token) throw stale();
    return files;
  }

  send(input: MessageInput, expectedTurnId: unknown, expectedLastTurnId: unknown) {
    return this.mutate(() => this.sendMessage(input, expectedTurnId, expectedLastTurnId));
  }

  private mutate(action: () => Promise<void>) {
    if (this.mutation) throw stale();
    this.mutation = action().finally(() => {
      this.mutation = undefined;
    });
    return this.mutation;
  }

  interrupt(expectedTurnId: unknown) {
    return this.mutate(async () => {
      if (typeof expectedTurnId !== 'string' || !expectedTurnId || this.stored ||
          this.pending.size || this.interruptRequestedFor === expectedTurnId) throw stale();
      const revision = this.interruptRevision;
      if ((await this.currentTask()).status !== 'RUN') throw stale();
      const latest = await this.latestTurn();
      // Status, turn or approval notifications received during the reads invalidate that observation.
      if (revision !== this.interruptRevision || this.pending.size ||
          latest?.status !== 'inProgress' || latest.id !== expectedTurnId) throw stale();
      await this.connection.call('turn/interrupt', { threadId: this.id, turnId: expectedTurnId });
      this.interruptRequestedFor = expectedTurnId;
    });
  }

  private async latestTurn() {
    const turns = await this.connection.call<{ data: { id: string; status: string }[] }>('thread/turns/list', {
      threadId: this.id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    });
    return turns.data[0];
  }

  private async checkTarget(task: CodexTask, expectedTurnId: unknown, lastStored: unknown) {
    if (task.status === 'READY' && expectedTurnId === null) {
      if (this.stored && lastStored === undefined) throw stale();
      if (lastStored !== undefined && ((await this.latestTurn())?.id ?? null) !== lastStored) throw stale();
      return;
    }
    if (this.stored || (task.status !== 'RUN' && task.status !== 'WAIT') || typeof expectedTurnId !== 'string') throw stale();
    const turn = await this.latestTurn();
    if (turn?.id !== expectedTurnId || turn.status !== 'inProgress') throw stale();
  }

  private async sendMessage(message: MessageInput, expectedTurnId: unknown, lastStored: unknown) {
    const task = await this.currentTask();
    await this.checkTarget(task, expectedTurnId, lastStored);
    const skills = message.skillIds.length
      ? resolveSkills(await listSkillEntries(this.connection, task.cwd, this.id, true), message.skillIds)
      : [];
    const text = skillText(message.text, skills, typeof expectedTurnId === 'string');
    let paths: string[] = [];
    let dispatched = false;
    try {
      if (message.images.length) {
        try {
          paths = await persistValidatedImages('codex/' + this.id, message.images, this.uploadRoot);
        } catch {
          throw new AppError('Could not stage images.', { statusCode: 500, code: 'IMAGE_UPLOAD_FAILED' });
        }
      }
      if (skills.length || paths.length) {
        const current = await this.currentTask();
        if (current.cwd !== task.cwd) throw stale();
        await this.checkTarget(current, expectedTurnId, lastStored);
      }
      if (this.stored) {
        await this.subscribe();
        const resumed = await this.currentTask();
        if (resumed.cwd !== task.cwd) throw stale();
        await this.checkTarget(resumed, expectedTurnId, lastStored);
      }
      const input = [
        ...(text.trim() ? [{ type: 'text', text }] : []),
        ...paths.map(path => ({ type: 'localImage', path })),
        ...skills,
      ];
      const params = { threadId: this.id, input };
      dispatched = true;
      if (expectedTurnId === null) await this.connection.call('turn/start', params);
      else await this.connection.call('turn/steer', { ...params, expectedTurnId });
    } catch (error) {
      // A disconnect after dispatch may hide a successful submission. Leave those files to TTL cleanup.
      if (!dispatched || (error instanceof AppError && ['CODEX_STALE', 'CODEX_UNSUPPORTED'].includes(error.code))) {
        await Promise.all(paths.map(path => rm(path, { force: true }).catch(() => {})));
      }
      throw error;
    }
  }

  touch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connection.close(), 120_000);
    this.timer.unref();
  }

  private receive(packet: Packet) {
    const p = packet.params;
    if (!p || p.threadId !== this.id) return;
    if (packet.method === 'thread/closed' || packet.method === 'thread/archived') {
      this.connection.close();
    } else if (packet.method === 'thread/status/changed' || packet.method === 'turn/started' ||
               packet.method === 'turn/completed') {
      this.interruptRevision++;
    } else if (packet.method === 'serverRequest/resolved') {
      const id = p.requestId as number | string;
      this.pending.get(id)?.finish?.();
      this.pending.delete(id);
    } else if (packet.id !== undefined && packet.method && !this.pending.has(packet.id)) {
      this.interruptRevision++;
      this.pending.set(packet.id, { id: packet.id, prompt: taskPrompt(randomUUID(), packet.method, p) });
    } else if ((packet.method === 'item/started' || packet.method === 'item/completed') && p.item) {
      const item = p.item as Fields;
      const message = taskMessage(String(p.turnId), item);
      if (message) {
        this.live.set(message.id, message);
        if (packet.method === 'item/completed') this.completed.add(message.id);
      }
    } else if (packet.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      const id = p.turnId + '/' + p.itemId;
      const message = this.live.get(id) ?? { id, content: '', role: 'assistant', kind: 'text', timestamp: '' };
      message.content = (message.content + p.delta).slice(0, 12_000);
      this.live.set(id, message);
    }
    if (this.live.size > 100) {
      const first = this.live.keys().next().value!;
      this.live.delete(first);
      this.completed.delete(first);
    }
  }

  private async history(cursor: string | null) {
    const params = { threadId: this.id, sortDirection: 'desc', cursor };
    if (this.legacyHistory) {
      // A legacy rollout can page by turn. Items within each turn are chronological.
      type Turn = { id: string; startedAt: number | null; items: Fields[] };
      const page = await this.connection.call<{ data: Turn[]; nextCursor: string | null }>('thread/turns/list', {
        ...params,
        limit: 5,
        itemsView: 'full',
      });
      const entries = page.data.reverse().flatMap((turn) =>
        turn.items.map((item) => ({
          turnId: turn.id,
          item,
          startedAtMs: turn.startedAt ? turn.startedAt * 1000 : undefined,
        })),
      );
      return { entries, nextCursor: page.nextCursor };
    }
    const page = await this.connection.call<{ data: Entry[]; nextCursor: string | null }>('thread/items/list', {
      ...params,
      limit: 40,
    });
    return { entries: page.data.reverse(), nextCursor: page.nextCursor };
  }

  async page(cursor: string | null): Promise<TaskPage> {
    const page = await this.history(cursor);
    const messages: TaskMessage[] = [];
    for (const entry of page.entries) {
      const message = taskMessage(entry.turnId, { startedAtMs: entry.startedAtMs, ...entry.item });
      if (message) messages.push(message);
    }
    if (!cursor) {
      const tail = new Map(messages.map((m) => [m.id, m]));
      for (const [id, message] of this.live) {
        // The persisted copy can still be streaming. Only discard an overlay once it caught up.
        const saved = tail.get(id);
        if (saved?.toolResult && !message.toolResult) {
          this.live.delete(id);
          this.completed.delete(id);
        } else if (
          saved &&
          saved.content.length >= message.content.length &&
          saved.imageCount === message.imageCount &&
          saved.toolResult?.isError === message.toolResult?.isError &&
          saved.toolResult?.content === message.toolResult?.content
        ) {
          if (this.completed.delete(id)) this.live.delete(id);
          else this.live.set(id, saved);
        } else tail.set(id, message);
      }
      return { messages: Array.from(tail.values()), nextCursor: page.nextCursor };
    }
    return { messages, nextCursor: page.nextCursor };
  }

  async older(cursor: string) {
    if (this.stored) await this.currentTask();
    return this.page(cursor);
  }

  async detail(): Promise<TaskDetail> {
    await this.mutation?.catch(() => {});
    const token = this.token;
    const task = await this.currentTask();
    const [page, latest] = await Promise.all([
      this.page(null),
      this.latestTurn(),
    ]);
    if (token !== this.token) throw stale();
    return {
      ...page,
      task,
      activeTurnId: latest?.status === 'inProgress' && (task.status === 'RUN' || task.status === 'WAIT') ? latest.id : null,
      lastStoredTurnId: latest?.id ?? null,
      interruption: latest?.status === 'interrupted' ? 'interrupted' :
        latest?.status === 'inProgress' && latest.id === this.interruptRequestedFor ? 'requested' : null,
      attachment: this.token,
      prompts: [...this.pending.values()].map((p) => p.prompt),
    };
  }

  async answer(token: string, answer: unknown) {
    const request = [...this.pending.values()].find((p) => p.prompt.token === token);
    if (!request || request.finish) throw stale();
    const result = taskResponse(request.prompt, answer);
    if (!result) throw badInput();
    // The daemon broadcasts resolution even if another device answers first.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connection.close();
        reject(offline());
      }, 8_000);
      request.finish = (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      try {
        this.connection.send({ id: request.id, result });
      } catch {
        request.finish(offline());
      }
    });
  }
}

export class CodexTasks {
  private attachments = new Map<string, Attachment>();
  private listing?: Promise<CodexTask[]>;

  constructor(
    private readonly socket = join(
      process.env.CODEX_HOME || join(homedir(), '.codex'),
      'app-server-control',
      'app-server-control.sock',
    ),
    private readonly uploadRoot = defaultDodoUploadRoot(),
  ) {}

  list() {
    this.listing ??= this.fetchList().finally(() => {
      this.listing = undefined;
    });
    return this.listing;
  }

  async catalog(cursor: string | null): Promise<CodexCatalogPage> {
    const connection = new CodexConnection(this.socket, () => {}, () => {});
    try {
      await connection.ready;
      const [page, projects] = await Promise.all([
        connection.call<ThreadPage>('thread/list', { ...catalogScope, sortKey: 'updated_at', limit: 40, cursor }),
        cursor ? {} : projectNames(connection),
      ]);
      const tasks = page.data.filter(row => isCodexThreadId(String(row.id))).map(taskSummary)
        .filter((task): task is CodexTask => task !== null);
      return { tasks, projects, nextCursor: page.nextCursor };
    } finally {
      connection.close();
    }
  }

  private async fetchList() {
    const connection = new CodexConnection(
      this.socket,
      () => {},
      () => {},
    );
    try {
      await connection.ready;
      const tasks: CodexTask[] = [];
      const ids = await loadedThreadIds(connection);
      // Bounded fan-out: one page of reads at a time, as the daemon paged them.
      for (let start = 0; start < ids.length; start += 12) {
        const rows = await Promise.all(
          ids.slice(start, start + 12).map((id) =>
            readTask(connection, id).catch((error) => {
              if (error instanceof AppError && error.code === 'CODEX_STALE') return null;
              throw error;
            }),
          ),
        );
        for (const row of rows) if (row && !row.unloaded) tasks.push(row);
      }
      return tasks.sort((a, b) => b.updatedAt - a.updatedAt);
    } finally {
      connection.close();
    }
  }

  private async open(id: string) {
    let view = this.attachments.get(id);
    if (!view) {
      view = new Attachment(this.socket, id, this.uploadRoot, () => {
        if (this.attachments.get(id) === view) this.attachments.delete(id);
      });
      this.attachments.set(id, view);
    }
    view.touch();
    await view.ready;
    return view;
  }

  async detail(id: string) {
    return (await this.open(id)).detail();
  }
  private selected(id: string, token: unknown) {
    const view = this.attachments.get(id);
    if (!view || view.token !== token) throw stale();
    view.touch();
    return view;
  }

  page(id: string, token: unknown, cursor: string) {
    return this.selected(id, token).older(cursor);
  }
  answer(id: string, attachment: unknown, prompt: string, answer: unknown) {
    return this.selected(id, attachment).answer(prompt, answer);
  }
  interrupt(id: string, attachment: unknown, expectedTurnId: unknown) {
    return this.selected(id, attachment).interrupt(expectedTurnId);
  }

  skills(id: string, token: unknown) {
    return this.selected(id, token).skills();
  }

  files(id: string, token: unknown, expectedRoot: unknown, directory: unknown, page: unknown) {
    return this.selected(id, token).files(expectedRoot, directory, page);
  }

  async send(id: string, body: TaskSendRequest) {
    const { attachment, expectedTurnId, lastStoredTurnId, text = '', skillIds = [] } = body ?? {};
    if (typeof text !== 'string' || text.length > 16000 || !Array.isArray(skillIds) ||
        skillIds.length > MAX_TASK_SKILLS || skillIds.some(id => typeof id !== 'string' || !id || id.length > 128)) throw badInput();
    const images = validateIncomingImages(body?.images);
    if (!text.trim() && !images.length && !skillIds.length) throw badInput();
    const message = { text, images, skillIds: [...new Set(skillIds)] };
    await this.selected(id, attachment).send(message, expectedTurnId, lastStoredTurnId);
  }

  close() {
    for (const view of this.attachments.values()) view.connection.close();
  }
}
