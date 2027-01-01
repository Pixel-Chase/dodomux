import { randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { defaultDodoUploadRoot, listWorkspaceFiles, persistValidatedImages, validateIncomingImages, type ValidatedUploadImage } from '@/modules/dodo/index.js';
import { AppError, WORKSPACES_ROOT } from '@/shared/utils.js';

import {
  isCodexThreadId,
  MAX_TASK_MESSAGE_CHARS,
  MAX_TASK_SKILLS,
  type CodexBuiltinCommandId,
  type TaskCommandRequest,
  type TaskCommandResponse,
  type TaskModelOption,
  type TaskSendRequest,
  type CodexTask,
  type CodexCatalogPage,
  type TaskDetail,
  type TaskPage,
  type TaskPrompt,
  type TaskMessage,
} from '../../../shared/codex-tasks.js';

import {
  CodexConnection,
  isMissingRolloutError,
  isUnmaterializedHistoryError,
  offline,
  stale,
  type Packet,
} from './connection.js';
import { decodeCodexItemImage, type ImageKind } from './images.js';
import { taskMessage, taskPrompt, taskResponse, taskSummary } from './presentation.js';
import { RecordedToolImages } from './recorded-images.js';
import { listSkillEntries, resolveSkills, skillText } from './skills.js';

type MessageInput = {
  text: string;
  skillIds: string[];
  images: ValidatedUploadImage[];
  model?: string;
  effort?: string;
};
type CommandInput = {
  command: CodexBuiltinCommandId;
  lastStoredTurnId?: unknown;
  instructions?: string;
  model?: string;
};
type Fields = Record<string, unknown>;
type Entry = { turnId: string; item: Fields; startedAtMs?: number };
type Pending = { id: number | string; prompt: TaskPrompt; finish?: (err?: Error) => void };
const badInput = () => new AppError('Invalid task input.', { statusCode: 400, code: 'INVALID_TASK_INPUT' });

function parseOptionalModelToken(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') throw badInput();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || !/^[a-zA-Z0-9_.:/-]+$/.test(trimmed)) {
    throw badInput();
  }
  return trimmed;
}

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

async function readTask(connection: CodexConnection, id: string, onPath?: (path: unknown) => void) {
  const { thread } = await connection.call<{ thread: Fields }>('thread/read', { threadId: id });
  if (thread.id !== id) return null;
  onPath?.(thread.path);
  return taskSummary(thread);
}

const catalogScope = {
  archived: false,
  currentAccountOnly: true,
  modelProviders: [],
  sourceKinds: ['cli', 'vscode', 'appServer'],
};

type ThreadPage = { data: Fields[]; nextCursor: string | null };

async function storedThread(connection: CodexConnection, id: string, onPath?: (path: unknown) => void) {
  const { data } = await connection.call<ThreadPage>('thread/list', {
    ...catalogScope, includedThreadIds: [id], limit: 1, useStateDbOnly: true,
  });
  const row = data.find(thread => thread.id === id);
  const task = row && taskSummary(row);
  if (!task) throw stale();
  onPath?.(row.path);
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

type StartThreadFn = (cwd: string, model?: string) => Promise<string>;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class Attachment {
  token = randomUUID();
  readonly connection: CodexConnection;
  readonly ready: Promise<void>;
  private pending = new Map<Packet['id'], Pending>();
  private live = new Map<string, TaskMessage>();
  private liveItems = new Map<string, Fields>();
  private completed = new Set<string>();
  private turnStartedListeners = new Set<() => void>();
  private legacyHistory = false;
  private stored = false;
  private unmaterialized = false;
  private sawUnmaterialized = false;
  private unsubscribed = false;
  private mutation?: Promise<unknown>;
  private interruptRequestedFor?: string;
  private interruptRevision = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    socketOrConnection: string | CodexConnection,
    readonly id: string,
    private readonly uploadRoot: string,
    private readonly startThread: StartThreadFn,
    onClose: () => void,
    startedOptions?: { legacyHistory: boolean },
  ) {
    const handleClose = () => {
      clearTimeout(this.timer);
      for (const notify of this.turnStartedListeners) notify();
      this.turnStartedListeners.clear();
      for (const request of this.pending.values()) request.finish?.(offline());
      this.pending.clear();
      onClose();
    };
    if (typeof socketOrConnection === 'string') {
      this.connection = new CodexConnection(
        socketOrConnection,
        (packet) => this.receive(packet),
        handleClose,
      );
      this.ready = this.connection.ready
        .then(async () => {
          if ((await loadedThreadIds(this.connection)).includes(id)) {
            const task = await readTask(this.connection, id);
            if (!task || task.unloaded) throw stale();
            await this.subscribeLoaded();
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
    } else {
      this.connection = socketOrConnection;
      this.legacyHistory = Boolean(startedOptions?.legacyHistory);
      this.unmaterialized = true;
      this.sawUnmaterialized = true;
      this.connection.setHandlers((packet) => this.receive(packet), handleClose);
      this.ready = Promise.resolve();
    }
    this.touch();
  }

  static fromStarted(
    connection: CodexConnection,
    id: string,
    uploadRoot: string,
    legacyHistory: boolean,
    startThread: StartThreadFn,
    onClose: () => void,
  ): Attachment {
    return new Attachment(connection, id, uploadRoot, startThread, onClose, { legacyHistory });
  }

  private async subscribe(rotateToken = true) {
    const { thread } = await this.connection.call<{ thread: Fields }>('thread/resume', {
      threadId: this.id, excludeTurns: true,
    });
    if (thread.id !== this.id) {
      this.connection.close();
      throw stale();
    }
    this.stored = false;
    this.unsubscribed = false;
    this.unmaterialized = false;
    this.legacyHistory = thread.historyMode === 'legacy';
    if (rotateToken) this.token = randomUUID();
  }

  private async subscribeLoaded() {
    try {
      await this.subscribe(true);
    } catch (error) {
      if (!isMissingRolloutError(error)) throw error;
      // Newly created threads have no rollout on disk until their first turn.
      const stillLoaded = (await loadedThreadIds(this.connection)).includes(this.id)
        ? await readTask(this.connection, this.id)
        : null;
      if (!stillLoaded || stillLoaded.unloaded) throw stale();
      this.stored = false;
      this.unmaterialized = true;
      this.sawUnmaterialized = true;
      this.unsubscribed = true;
    }
  }

  private waitForTurnStarted(timeoutMs: number) {
    let cleanup = () => {};
    const promise = new Promise<void>((resolve) => {
      const done = () => {
        cleanup();
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref();
      this.turnStartedListeners.add(done);
      cleanup = () => {
        clearTimeout(timer);
        this.turnStartedListeners.delete(done);
      };
    });
    return { promise, cancel: () => cleanup() };
  }

  private async subscribeAfterFirstTurn() {
    for (const waitMs of [0, 15, 30, 60, 120]) {
      if (waitMs > 0) await delay(waitMs);
      try {
        await this.subscribe(false);
        return;
      } catch (error) {
        if (isMissingRolloutError(error) || isUnmaterializedHistoryError(error)) continue;
        throw error;
      }
    }
  }

  private recordingPath?: string;
  private recording?: RecordedToolImages;

  private async currentTask() {
    const onPath = (value: unknown) => {
      const path = typeof value === 'string' ? value : undefined;
      if (path !== this.recordingPath) {
        this.recordingPath = path;
        this.recording = path ? new RecordedToolImages(this.id, path) : undefined;
      }
    };
    const stored = this.stored;
    const task = stored
      ? (await storedThread(this.connection, this.id, onPath)).task
      : await readTask(this.connection, this.id, onPath);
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

  async models(): Promise<{ models: TaskModelOption[] }> {
    const token = this.token;
    await this.currentTask();
    const models: TaskModelOption[] = [];
    let cursor: string | null = null;
    do {
      const page: { data?: Fields[]; nextCursor?: string | null } = await this.connection.call('model/list', {
        includeHidden: false,
        cursor,
      });
      for (const raw of Array.isArray(page?.data) ? page.data : []) {
        if (!raw || typeof raw !== 'object' || raw.hidden === true) continue;
        const id = typeof raw.id === 'string' && raw.id.trim()
          ? raw.id.trim()
          : typeof raw.model === 'string'
            ? raw.model.trim()
            : '';
        const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : id;
        if (!id || !model) continue;
        const supportedReasoningEfforts = Array.isArray(raw.supportedReasoningEfforts)
          ? raw.supportedReasoningEfforts.flatMap((entry) => {
              if (!entry || typeof entry !== 'object') return [];
              const record = entry as Fields;
              const reasoningEffort = typeof record.reasoningEffort === 'string' ? record.reasoningEffort.trim() : '';
              if (!reasoningEffort) return [];
              return [{
                reasoningEffort,
                description: typeof record.description === 'string' ? record.description : '',
              }];
            })
          : [];
        models.push({
          id,
          model,
          displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : model,
          description: typeof raw.description === 'string' ? raw.description : '',
          isDefault: raw.isDefault === true,
          defaultReasoningEffort: typeof raw.defaultReasoningEffort === 'string' ? raw.defaultReasoningEffort : '',
          supportedReasoningEfforts,
        });
      }
      cursor = typeof page?.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null;
    } while (cursor && models.length < 100);
    if (token !== this.token) throw stale();
    return { models };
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

  command(input: CommandInput): Promise<TaskCommandResponse> {
    return this.mutate(() => this.runCommand(input));
  }

  private mutate<T>(action: () => Promise<T>): Promise<T> {
    if (this.mutation) throw stale();
    const running = action().finally(() => {
      this.mutation = undefined;
    });
    this.mutation = running;
    return running;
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
    try {
      const turns = await this.connection.call<{ data: { id: string; status: string }[] }>('thread/turns/list', {
        threadId: this.id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
      });
      this.unmaterialized = false;
      return turns.data[0];
    } catch (error) {
      if (isMissingRolloutError(error) || (this.unmaterialized && isUnmaterializedHistoryError(error))) {
        this.unmaterialized = true;
        this.sawUnmaterialized = true;
        return undefined;
      }
      throw error;
    }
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
      const wasUnmaterialized = this.unmaterialized;
      const turnStarted = wasUnmaterialized && !this.unsubscribed ? this.waitForTurnStarted(150) : null;
      dispatched = true;
      try {
        if (expectedTurnId === null) {
          await this.connection.call('turn/start', {
            ...params,
            ...(message.model ? { model: message.model } : {}),
            ...(message.effort ? { effort: message.effort } : {}),
          });
          if (this.unsubscribed) {
            await this.subscribeAfterFirstTurn();
          } else if (turnStarted && (await this.latestTurn()) === undefined) {
            await turnStarted.promise;
          }
        } else {
          await this.connection.call('turn/steer', { ...params, expectedTurnId });
        }
      } finally {
        turnStarted?.cancel();
      }
    } catch (error) {
      // A disconnect after dispatch may hide a successful submission. Leave those files to TTL cleanup.
      if (!dispatched || (error instanceof AppError && ['CODEX_STALE', 'CODEX_UNSUPPORTED'].includes(error.code))) {
        await Promise.all(paths.map(path => rm(path, { force: true }).catch(() => {})));
      }
      throw error;
    }
  }

  private async runCommand(input: CommandInput): Promise<TaskCommandResponse> {
    const task = await this.currentTask();
    if (input.command === 'clear') {
      if (!isAbsolute(task.cwd) || !(await stat(task.cwd).catch(() => null))?.isDirectory()) {
        throw new AppError('The task directory is unavailable.', { statusCode: 422, code: 'SKILL_DIRECTORY_UNAVAILABLE' });
      }
      const newThreadId = await this.startThread(task.cwd, input.model);
      return { ok: true, newThreadId };
    }

    await this.checkTarget(task, null, input.lastStoredTurnId);
    if (this.stored) {
      await this.subscribe();
      const resumed = await this.currentTask();
      if (resumed.cwd !== task.cwd) throw stale();
      await this.checkTarget(resumed, null, input.lastStoredTurnId);
    }

    if (input.command === 'compact') {
      await this.connection.call('thread/compact/start', { threadId: this.id });
      return { ok: true };
    }

    const instructions = input.instructions?.trim() ?? '';
    const target = instructions
      ? { type: 'custom', instructions }
      : { type: 'uncommittedChanges' };
    const wasUnmaterialized = this.unmaterialized;
    const turnStarted = wasUnmaterialized && !this.unsubscribed ? this.waitForTurnStarted(150) : null;
    try {
      await this.connection.call('review/start', { threadId: this.id, target });
      if (this.unsubscribed) {
        await this.subscribeAfterFirstTurn();
      } else if (turnStarted && (await this.latestTurn()) === undefined) {
        await turnStarted.promise;
      }
    } finally {
      turnStarted?.cancel();
    }
    return { ok: true };
  }

  touch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connection.close(), 120_000);
    this.timer.unref();
  }

  private receive(packet: Packet) {
    const p = packet.params;
    if (!p || p.threadId !== this.id) return;
    // Dynamic tools run in the owning client. They need no human decision and
    // may finish without a serverRequest/resolved notification to this client.
    if (packet.method === 'item/tool/call') return;
    if (packet.method === 'thread/closed' || packet.method === 'thread/archived') {
      this.connection.close();
    } else if (packet.method === 'thread/status/changed' || packet.method === 'turn/started' ||
               packet.method === 'turn/completed') {
      this.interruptRevision++;
      if (packet.method === 'turn/started') {
        for (const notify of this.turnStartedListeners) notify();
        this.turnStartedListeners.clear();
      }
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
        if (message.imageCount || message.userImages?.length || message.toolImages?.length) {
          this.liveItems.set(message.id, item);
          if (this.liveItems.size > 40) {
            const oldest = this.liveItems.keys().next().value!;
            this.liveItems.delete(oldest);
          }
        }
        if (packet.method === 'item/completed') this.completed.add(message.id);
      }
    } else if (packet.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      const id = p.turnId + '/' + p.itemId;
      const message = this.live.get(id) ?? { id, content: '', role: 'assistant', kind: 'text', timestamp: '' };
      message.content = (message.content + p.delta).slice(0, MAX_TASK_MESSAGE_CHARS);
      this.live.set(id, message);
    }
    if (this.live.size > 100) {
      const first = this.live.keys().next().value!;
      this.live.delete(first);
      this.liveItems.delete(first);
      this.completed.delete(first);
    }
  }

  private async history(cursor: string | null) {
    if (!cursor && this.unmaterialized) {
      return { entries: [], nextCursor: null };
    }
    const params = { threadId: this.id, sortDirection: 'desc', cursor };
    try {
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
      this.sawUnmaterialized = false;
      return { entries: page.data.reverse(), nextCursor: page.nextCursor };
    } catch (error) {
      if (
        !cursor &&
        isUnmaterializedHistoryError(error) &&
        (this.sawUnmaterialized || ((await this.latestTurn()) === undefined && this.unmaterialized))
      ) {
        return { entries: [], nextCursor: null };
      }
      throw error;
    }
  }

  private async page(cursor: string | null): Promise<TaskPage> {
    const page = await this.history(cursor);
    let messages: TaskMessage[] = [];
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
          this.liveItems.delete(id);
          this.completed.delete(id);
        } else if (
          saved &&
          saved.content.length >= message.content.length &&
          saved.imageCount === message.imageCount &&
          saved.toolResult?.isError === message.toolResult?.isError &&
          saved.toolResult?.content === message.toolResult?.content
        ) {
          if (this.completed.delete(id)) {
            this.live.delete(id);
            this.liveItems.delete(id);
          } else this.live.set(id, saved);
        } else tail.set(id, message);
      }
      messages = Array.from(tail.values());
    }
    if (this.recording && messages.some(m => m.toolName === 'view_image')) {
      const recording = this.recording;
      await recording.refresh();
      messages = recording.onPage(messages);
    }
    return { messages, nextCursor: page.nextCursor };
  }

  async older(cursor: string) {
    await this.currentTask();
    return this.page(cursor);
  }

  private async readRawItem(itemRef: string): Promise<Fields | null> {
    const slash = itemRef.indexOf('/');
    if (slash <= 0 || slash >= itemRef.length - 1) return null;
    const cached = this.liveItems.get(itemRef);
    if (cached) return cached;

    const turnId = itemRef.slice(0, slash);
    const itemId = itemRef.slice(slash + 1);

    if (!this.legacyHistory) {
      try {
        const res = await this.connection.call<{ data: Entry[] }>('thread/items/read', {
          threadId: this.id,
          turnId,
          itemIds: [itemId],
        });
        const matched = res.data.find((entry) => entry.turnId === turnId && String(entry.item?.id) === itemId);
        if (matched?.item) return matched.item;
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'CODEX_UNSUPPORTED')) throw err;
      }
    }

    let cursor: string | null = null;
    for (let pageIdx = 0; pageIdx < 8; pageIdx += 1) {
      const page = await this.history(cursor);
      const found = page.entries.find((entry) => entry.turnId === turnId && String(entry.item?.id) === itemId);
      if (found) return found.item;
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return null;
  }

  async itemImage(kind: ImageKind, itemRef: string, index: number) {
    const task = await this.currentTask();
    const recording = this.recording;
    if (kind === 'recorded' && recording) {
      await recording.refresh();
      const anchor = recording.anchorFor(itemRef);
      if (anchor && (await this.readRawItem(anchor))?.type === 'imageView') {
        return recording.image(itemRef, index);
      }
    }
    // Deltas can reach the phone before the item is readable in history.
    const live = kind === 'markdown' && this.live.get(itemRef);
    const item = live && live.role === 'assistant' && live.kind === 'text'
      ? { type: 'agentMessage', text: live.content }
      : await this.readRawItem(itemRef);
    if (!item || (kind === 'recorded' && item.type !== 'functionCallOutput')) return null;
    return decodeCodexItemImage(item, kind === 'recorded' ? 'tool' : kind, index, {
      cwd: task.cwd, uploadRoot: this.uploadRoot, externalRoots: [WORKSPACES_ROOT, tmpdir()],
    });
  }

  async detail(): Promise<TaskDetail> {
    await this.mutation?.catch(() => {});
    const token = this.token;
    const task = await this.currentTask();
    let page: TaskPage;
    let latest: { id: string; status: string } | undefined;
    if (this.unmaterialized) {
      latest = await this.latestTurn();
      if (this.unsubscribed && !this.unmaterialized) {
        await this.subscribeAfterFirstTurn();
      }
      page = await this.page(null);
    } else {
      [page, latest] = await Promise.all([
        this.page(null),
        this.latestTurn(),
      ]);
    }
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

  /**
   * What the agent said last in its current turn, for a notification. It reads
   * on a short-lived connection and never subscribes, like the task list.
   */
  async latestReply(id: string): Promise<string | null> {
    const connection = new CodexConnection(this.socket, () => {}, () => {});
    try {
      await connection.ready;
      const { thread } = await connection.call<{ thread: Fields }>('thread/read', { threadId: id });
      if (thread.id !== id) return null;
      const params = { threadId: id, sortDirection: 'desc', cursor: null };
      // Newest first. A legacy rollout lists the items of a turn in order.
      const items = thread.historyMode === 'legacy'
        ? (await connection.call<{ data: { items: Fields[] }[] }>('thread/turns/list', { ...params, limit: 1, itemsView: 'full' }))
          .data.flatMap(turn => turn.items.slice().reverse())
        : (await connection.call<{ data: Entry[] }>('thread/items/list', { ...params, limit: 40 })).data.map(entry => entry.item);
      for (const item of items) {
        if (item.type === 'userMessage') return null;
        const message = item.type === 'agentMessage' ? taskMessage('', item) : null;
        if (message?.content.trim()) return message.content;
      }
      return null;
    } finally {
      connection.close();
    }
  }

  private startFreshThread: StartThreadFn = async (cwd, model) => {
    const connection = new CodexConnection(this.socket, () => {}, () => {});
    try {
      await connection.ready;
      const created = await connection.call<{ thread?: Fields }>('thread/start', {
        cwd,
        ...(model ? { model } : {}),
      });
      const newThreadId = typeof created?.thread?.id === 'string' ? created.thread.id : '';
      if (!isCodexThreadId(newThreadId)) throw stale();
      const previous = this.attachments.get(newThreadId);
      const view = Attachment.fromStarted(
        connection,
        newThreadId,
        this.uploadRoot,
        created?.thread?.historyMode === 'legacy',
        this.startFreshThread,
        () => {
          if (this.attachments.get(newThreadId) === view) this.attachments.delete(newThreadId);
        },
      );
      this.attachments.set(newThreadId, view);
      previous?.connection.close();
      return newThreadId;
    } catch (error) {
      connection.close();
      throw error;
    }
  };

  private async open(id: string) {
    let view = this.attachments.get(id);
    if (!view) {
      view = new Attachment(this.socket, id, this.uploadRoot, this.startFreshThread, () => {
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

  async itemImage(id: string, kind: ImageKind, itemRef: string, index: number) {
    return (await this.open(id)).itemImage(kind, itemRef, index);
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

  models(id: string, token: unknown) {
    return this.selected(id, token).models();
  }

  files(id: string, token: unknown, expectedRoot: unknown, directory: unknown, page: unknown) {
    return this.selected(id, token).files(expectedRoot, directory, page);
  }

  async command(id: string, body: TaskCommandRequest): Promise<TaskCommandResponse> {
    const { attachment, command, expectedTurnId, lastStoredTurnId, instructions, model } = body ?? {};
    if (command !== 'clear' && command !== 'compact' && command !== 'review') throw badInput();
    if (expectedTurnId !== undefined && expectedTurnId !== null) throw badInput();
    if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 16000)) throw badInput();
    const cleanModel = model === undefined ? undefined : parseOptionalModelToken(model, 128);
    return this.selected(id, attachment).command({
      command,
      lastStoredTurnId,
      ...(instructions ? { instructions } : {}),
      ...(cleanModel ? { model: cleanModel } : {}),
    });
  }

  async send(id: string, body: TaskSendRequest) {
    const { attachment, expectedTurnId, lastStoredTurnId, text = '', skillIds = [], model, effort } = body ?? {};
    if (typeof text !== 'string' || text.length > 16000 || !Array.isArray(skillIds) ||
        skillIds.length > MAX_TASK_SKILLS || skillIds.some(id => typeof id !== 'string' || !id || id.length > 128)) throw badInput();
    const cleanModel = model === undefined ? undefined : parseOptionalModelToken(model, 128);
    const cleanEffort = effort === undefined ? undefined : parseOptionalModelToken(effort, 32);
    const images = validateIncomingImages(body?.images);
    if (!text.trim() && !images.length && !skillIds.length) throw badInput();
    const message: MessageInput = {
      text,
      images,
      skillIds: [...new Set(skillIds)],
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { effort: cleanEffort } : {}),
    };
    await this.selected(id, attachment).send(message, expectedTurnId, lastStoredTurnId);
  }

  close() {
    for (const view of this.attachments.values()) view.connection.close();
  }
}
