import { watch, type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  ClaudeQuotaError, readClaudeSettings, serialized, shQuote, writeFileAtomic, writeSettings,
} from './claude-quota.js';

/**
 * The question Claude Code is waiting on, for display only.
 *
 * Claude Code writes an AskUserQuestion call to its transcript only after it
 * is answered. Its documented PreToolUse hook gets the call before the
 * question is shown. Turning this on (only ever on the user's request) adds
 * one hook, for that tool alone, which saves the question to a private file.
 * The hook returns no decision and always succeeds, so Claude Code behaves the
 * same with DodoMux stopped, broken or gone. Answers are given in the
 * terminal. When anything here fails, the phone shows the terminal button.
 */

const EVENT = 'PreToolUse';
const TOOL = 'AskUserQuestion';
/** The question appears right after the hook; a wait that starts later is about something else. */
const WAIT_STARTS_WITHIN_MS = 10_000;
const CLOCK_TOLERANCE_MS = 1_000;
const MAX_FILE_BYTES = 512 * 1024;

export type ClaudeQuestionsCapture = 'on' | 'off' | 'unknown';

/** The live, verified Claude process and the moment its current wait began. */
export type ClaudeQuestionTarget = { pid: number; procStart: string; sessionId: string; waitingSince: number };

export type ClaudePendingQuestion = { toolUseId: string; questions: unknown[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The recorded question, or null unless it belongs to this process, session and wait. */
export function matchClaudeQuestion(raw: unknown, target: ClaudeQuestionTarget): ClaudePendingQuestion | null {
  if (!isRecord(raw) || raw.version !== 1 || raw.pid !== target.pid || raw.procStart !== target.procStart ||
      raw.sessionId !== target.sessionId || typeof raw.toolUseId !== 'string' || !raw.toolUseId ||
      typeof raw.askedAt !== 'number' || !Array.isArray(raw.questions)) return null;
  const delay = target.waitingSince - raw.askedAt;
  if (!(delay >= -CLOCK_TOLERANCE_MS && delay <= WAIT_STARTS_WITHIN_MS)) return null;
  return { toolUseId: raw.toolUseId, questions: raw.questions };
}

export function createClaudeQuestions(options: { homeDir?: string; configDir?: string; nodePath?: string } = {}) {
  const homeDir = options.homeDir ?? homedir();
  const configDir = options.configDir ?? (process.env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude'));
  const settingsFile = join(configDir, 'settings.json');
  const dir = join(homeDir, '.dodomux', 'claude-questions');
  const wrapper = join(dir, 'observe.sh');
  const script = join(dir, 'hook.mjs');
  const pending = join(dir, 'pending');
  const command = shQuote(wrapper);

  const listeners = new Set<() => void>();
  let watcher: FSWatcher | null = null;

  function stopWatching() {
    watcher?.close();
    watcher = null;
  }

  function startWatching() {
    stopWatching();
    try {
      const next = watch(pending, (_event, name) => {
        if (name && /^\d+\.json$/.test(name)) for (const listener of listeners) listener();
      });
      next.on('error', () => next.close());
      next.unref();
      watcher = next;
    } catch { /* The phone still refreshes periodically. */ }
  }

  const isOwn = (hook: unknown) => isRecord(hook) && hook.type === 'command' && hook.command === command;

  const groupsOf = (settings: Record<string, unknown>): unknown[] => {
    if (settings.hooks === undefined) return [];
    if (!isRecord(settings.hooks)) throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Invalid Claude hooks.');
    const groups = settings.hooks[EVENT];
    if (groups === undefined) return [];
    if (!Array.isArray(groups)) throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Invalid Claude hook list.');
    return groups;
  };

  const isRegistered = (groups: unknown[]) =>
    groups.some((group) => isRecord(group) && Array.isArray(group.hooks) && group.hooks.some(isOwn));

  const writeScripts = async () => {
    await fs.mkdir(pending, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
    await writeFileAtomic(script, await fs.readFile(new URL('./claude-question-hook.js', import.meta.url), 'utf8'), 0o600);
    await writeFileAtomic(wrapper, [
      '#!/bin/sh',
      '# Written by DodoMux to show Claude\'s questions on the phone. It never decides anything.',
      '# Turn "Claude questions" off in DodoMux settings (or run `dodo uninstall`) to remove it.',
      `node=${shQuote(options.nodePath ?? process.execPath)}`,
      `script=${shQuote(script)}`,
      'if [ -x "$node" ] && [ -f "$script" ]; then',
      `  "$node" "$script" ${shQuote(pending)} >/dev/null 2>&1`,
      'fi',
      'exit 0',
      '',
    ].join('\n'), 0o700);
  };

  return {
    dir,

    async capture(): Promise<ClaudeQuestionsCapture> {
      try {
        return isRegistered(groupsOf((await readClaudeSettings(settingsFile)).value)) ? 'on' : 'off';
      } catch {
        return 'unknown';
      }
    },

    enable: () => serialized(async () => {
      const settings = await readClaudeSettings(settingsFile);
      const groups = groupsOf(settings.value);
      await writeScripts();
      startWatching();
      if (isRegistered(groups)) return;
      settings.value.hooks = {
        ...(settings.value.hooks as Record<string, unknown> | undefined),
        [EVENT]: [...groups, { matcher: TOOL, hooks: [{ type: 'command', command, timeout: 3 }] }],
      };
      await writeSettings(settingsFile, settings);
    }),

    disable: () => serialized(async () => {
      const settings = await readClaudeSettings(settingsFile);
      const groups = groupsOf(settings.value);
      if (isRegistered(groups)) {
        const remaining = groups.flatMap((group) => {
          if (!isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOwn)) return [group];
          const others = group.hooks.filter((hook) => !isOwn(hook));
          return others.length ? [{ ...group, hooks: others }] : [];
        });
        const hooks = settings.value.hooks as Record<string, unknown>;
        if (remaining.length) hooks[EVENT] = remaining;
        else delete hooks[EVENT];
        if (!Object.keys(hooks).length) delete settings.value.hooks;
        await writeSettings(settingsFile, settings);
      }
      // Only after the settings no longer point at the script.
      stopWatching();
      await fs.rm(dir, { recursive: true, force: true });
    }),

    /** Rewrites the scripts when the hook is on, e.g. after an upgrade moved the Node.js runtime. */
    repair: () => serialized(async () => {
      if (!isRegistered(groupsOf((await readClaudeSettings(settingsFile)).value))) return false;
      await writeScripts();
      startWatching();
      return true;
    }),

    async read(target: ClaudeQuestionTarget): Promise<ClaudePendingQuestion | null> {
      const file = join(pending, target.pid + '.json');
      try {
        const info = await fs.lstat(file);
        if (!info.isFile() || info.uid !== process.getuid?.() || info.size > MAX_FILE_BYTES) return null;
        return matchClaudeQuestion(JSON.parse(await fs.readFile(file, 'utf8')), target);
      } catch {
        return null;
      }
    },

    /** Calls back when a question is recorded; the phone's periodic refresh covers a watcher that fails. */
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    close: stopWatching,
  };
}

export type ClaudeQuestions = ReturnType<typeof createClaudeQuestions>;

export const claudeQuestions = createClaudeQuestions();
