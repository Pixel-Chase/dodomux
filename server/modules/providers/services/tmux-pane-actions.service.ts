import { isAbsolute } from 'node:path';

import { AppError } from '@/shared/utils.js';

import type { TmuxPaneIdentity, TmuxProcessGeneration } from '../../../../shared/tmux.js';

import { assertLocalTmuxSocket, sameLocalTmuxSocket, type LocalTmuxSocketEvidence } from './local-tmux-discovery.service.js';
import { runTmux, type TmuxRunner } from './tmux-runner.service.js';
import { isZombieProcess, processGroupId, processStartMs } from './process-start-time.service.js';
import type { VerifiedTmuxActionTarget } from './tmux-fresh-verifier.service.js';
import { isTmuxViewSessionOf } from './tmux-view-session.js';
import { ALL_PANE_TAG_OPTIONS, PANE_ALIAS_OPTION } from './tmux-pane-tags.js';

const SESSION_ID_RE = /^\$\d+$/;
const WINDOW_ID_RE = /^@\d+$/;
const PANE_ID_RE = /^%\d+$/;
let pasteBufferSequence = 0;
export type TmuxProcessAction = 'interrupt' | 'escape';
export type TmuxSelectionKey =
  | 'Up'
  | 'Down'
  | 'Left'
  | 'Right'
  | 'Enter'
  | 'Space'
  | 'Tab'
  | 'BTab'
  | 'S-Left'
  | 'S-Right'
  | 'Escape';

function tmuxProcessActionKey(
  target: VerifiedTmuxActionTarget,
  action: TmuxProcessAction,
): 'C-c' | 'Escape' {
  if (action === 'escape') return 'Escape';
  // Codex handles Esc as "interrupt the active turn". Ctrl+C is a process
  // signal and can terminate the CLI when its activity status is briefly stale.
  return target.kind === 'codex' ? 'Escape' : 'C-c';
}

export function readTmuxPaneIdentity(value: unknown): TmuxPaneIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('tmux pane identity is required.', {
      code: 'TMUX_PANE_IDENTITY_REQUIRED',
      statusCode: 400,
    });
  }
  const candidate = value as Partial<Record<keyof TmuxPaneIdentity, unknown>>;
  if (
    typeof candidate.socketPath !== 'string'
    || !isAbsolute(candidate.socketPath)
    || candidate.socketPath.includes('\0')
    || candidate.socketPath.length > 4096
    || typeof candidate.sessionId !== 'string'
    || !SESSION_ID_RE.test(candidate.sessionId)
    || typeof candidate.windowId !== 'string'
    || !WINDOW_ID_RE.test(candidate.windowId)
    || typeof candidate.paneId !== 'string'
    || !PANE_ID_RE.test(candidate.paneId)
  ) {
    throw new AppError('invalid tmux pane identity.', {
      code: 'INVALID_TMUX_PANE_IDENTITY',
      statusCode: 400,
    });
  }
  return {
    socketPath: candidate.socketPath,
    sessionId: candidate.sessionId,
    windowId: candidate.windowId,
    paneId: candidate.paneId,
  };
}

export function readTmuxProcessGeneration(value: unknown): TmuxProcessGeneration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('agent process generation is required.', {
      code: 'TMUX_PROCESS_GENERATION_REQUIRED',
      statusCode: 400,
    });
  }
  const candidate = value as { pid?: unknown; startedAtMs?: unknown };
  if (
    typeof candidate.pid !== 'number'
    || !Number.isSafeInteger(candidate.pid)
    || candidate.pid <= 1
    || typeof candidate.startedAtMs !== 'number'
    || !Number.isFinite(candidate.startedAtMs)
    || candidate.startedAtMs <= 0
  ) {
    throw new AppError('invalid agent process generation.', {
      code: 'INVALID_TMUX_PROCESS_GENERATION',
      statusCode: 400,
    });
  }
  return { pid: candidate.pid, startedAtMs: candidate.startedAtMs };
}

export function sameTmuxPaneIdentity(a: TmuxPaneIdentity, b: TmuxPaneIdentity): boolean {
  return a.socketPath === b.socketPath
    && a.sessionId === b.sessionId
    && a.windowId === b.windowId
    && a.paneId === b.paneId;
}

async function assertActionSocket(
  identity: TmuxPaneIdentity,
  expected?: LocalTmuxSocketEvidence | null,
): Promise<LocalTmuxSocketEvidence | null> {
  try {
    const current = await assertLocalTmuxSocket(identity);
    if (expected && (!current || !sameLocalTmuxSocket(expected, current))) throw new Error();
    return current;
  } catch {
    throw new AppError('The selected tmux socket is no longer available in the local inventory.', {
      code: 'TMUX_PANE_GENERATION_MISMATCH', statusCode: 409,
    });
  }
}

async function requireTmuxSuccess(
  identity: TmuxPaneIdentity,
  args: string[],
  run: TmuxRunner,
): Promise<void> {
  await assertActionSocket(identity);
  const result = await run(['-S', identity.socketPath, ...args]);
  if (result.code !== 0) {
    throw new AppError('The selected tmux pane changed; reopen it from the session list.', {
      code: 'TMUX_PANE_GENERATION_MISMATCH',
      statusCode: 409,
      details: result.output.slice(0, 500),
    });
  }
}

/**
 * Reads extra format fields of a pane only if the exact session still holds
 * the exact window and pane; null otherwise.
 *
 * A bare `-t %pane` makes tmux pick the most recently active session that
 * contains the pane's window. Once a window is linked into several sessions
 * (grouped sessions, such as the phone's full-terminal view), that guess can
 * name another session. Membership is proven instead: the panes of every
 * window of the exact session are listed and the exact session/window/pane
 * line must be among them.
 */
export async function readTmuxPaneInSession(
  identity: TmuxPaneIdentity,
  fields: readonly string[],
  run: TmuxRunner = runTmux,
): Promise<string[] | null> {
  if (!SESSION_ID_RE.test(identity.sessionId) || !WINDOW_ID_RE.test(identity.windowId) || !PANE_ID_RE.test(identity.paneId)) {
    return null;
  }
  const row = ['#{session_id}', '#{window_id}', '#{pane_id}', ...fields].join('\t');
  const result = await run([
    '-S', identity.socketPath,
    'display-message', '-p', '-t', identity.sessionId,
    `#{W:#{P:${row}\n}}`,
  ]);
  if (result.code !== 0) return null;
  for (const line of result.output.split('\n')) {
    const [sessionId, windowId, paneId, ...rest] = line.split('\t');
    if (sessionId === identity.sessionId && windowId === identity.windowId && paneId === identity.paneId) {
      return rest.length === fields.length ? rest : null;
    }
  }
  return null;
}

export async function assertTmuxPaneIdentity(
  identity: TmuxPaneIdentity,
  run: TmuxRunner = runTmux,
): Promise<void> {
  const socketBefore = await assertActionSocket(identity);
  const found = await readTmuxPaneInSession(identity, [], run);
  await assertActionSocket(identity, socketBefore);
  if (!found) {
    throw new AppError('The selected tmux pane changed; reopen it from the session list.', {
      code: 'TMUX_PANE_GENERATION_MISMATCH',
      statusCode: 409,
    });
  }
}

/**
 * Text pasted into a pane travels inside a bracketed paste (`paste-buffer -p`),
 * which the application reads as literal input only until it sees the end
 * marker ESC [ 201 ~. A message carrying that sequence would end the paste
 * early and turn the remainder into key input. No chat message needs terminal
 * control characters, so every C0 control except tab and newline, DEL, and the
 * C1 range (0x9B is an 8-bit CSI) are removed; CR and CRLF become LF.
 */
export function sanitizeTmuxPasteText(message: string): string {
  return message
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u0080-\u009F]/g, '');
}

export async function pasteToTmuxPane(
  target: VerifiedTmuxActionTarget,
  message: string,
  run: TmuxRunner = runTmux,
): Promise<void> {
  const text = sanitizeTmuxPasteText(message);
  if (!text.trim()) {
    throw new AppError('message is required.', { code: 'EMPTY_MESSAGE', statusCode: 400 });
  }
  const identity = target.tmux;
  const bufferName = `dodomux-pane-${process.pid}-${++pasteBufferSequence}`;
  // Recheck before the first write so a stale pane receives no bytes. tmux cannot
  // make load/paste/Enter atomic, so replacement after this point is accepted TOCTOU.
  await assertTmuxPaneIdentity(identity, run);
  const load = await run(['-S', identity.socketPath, 'load-buffer', '-b', bufferName, '-'], text);
  if (load.code !== 0) {
    throw new AppError('tmux could not stage the message.', {
      code: 'TMUX_PANE_SEND_FAILED',
      statusCode: 409,
      details: load.output.slice(0, 500),
    });
  }
  await requireTmuxSuccess(identity, [
    'paste-buffer', '-d', '-p', '-b', bufferName, '-t', identity.paneId,
  ], run);
}

export async function sendToTmuxPane(
  target: VerifiedTmuxActionTarget,
  message: string,
  run: TmuxRunner = runTmux,
): Promise<void> {
  await pasteToTmuxPane(target, message, run);
  const identity = target.tmux;
  await requireTmuxSuccess(identity, ['send-keys', '-t', identity.paneId, 'Enter'], run);
}

export type TmuxTurnSubmission = Readonly<{
  readonly message?: string;
  readonly imagePaths?: readonly string[];
}>;

/**
 * Submits a user turn carrying optional local image paths and/or text to a
 * verified Claude Code or Codex tmux pane.
 *
 * Each image path is pasted inside its own bracketed paste (`paste-buffer -p`)
 * before the prompt text so both Claude Code and Codex TUI paste handlers
 * attach the raster file natively (`[Image #1]`) instead of treating a combined
 * string as plain text.
 */
export async function sendTurnToTmuxPane(
  target: VerifiedTmuxActionTarget,
  submission: TmuxTurnSubmission,
  run: TmuxRunner = runTmux,
  delay: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const imagePaths = submission.imagePaths ?? [];
  const text = submission.message === undefined ? '' : sanitizeTmuxPasteText(submission.message);
  const hasText = Boolean(text.trim());

  if (!hasText && imagePaths.length === 0) {
    throw new AppError('A message or at least one image is required.', {
      code: 'EMPTY_MESSAGE',
      statusCode: 400,
    });
  }

  for (const imagePath of imagePaths) {
    if (
      typeof imagePath !== 'string'
      || !isAbsolute(imagePath)
      || /[\r\n\u0000-\u001F\u007F-\u009F]/.test(imagePath)
    ) {
      throw new AppError('Invalid staged image path.', {
        code: 'INVALID_IMAGE_PATH',
        statusCode: 400,
      });
    }
  }

  const identity = target.tmux;
  await assertTmuxPaneIdentity(identity, run);

  for (const imagePath of imagePaths) {
    await pasteToTmuxPane(target, imagePath, run);
    await delay(80);
  }

  if (hasText) {
    await pasteToTmuxPane(target, text, run);
    if (imagePaths.length > 0) {
      await delay(40);
    }
  }

  await requireTmuxSuccess(identity, ['send-keys', '-t', identity.paneId, 'Enter'], run);
}
/**
 * Sends only a typed process action. The caller never supplies a tmux key token.
 * Rechecking the pane coordinate immediately before send-keys rejects replacement
 * panes before any key bytes reach them.
 */
export async function sendTmuxProcessAction(
  target: VerifiedTmuxActionTarget,
  action: TmuxProcessAction,
  run: TmuxRunner = runTmux,
): Promise<void> {
  const identity = target.tmux;
  await assertTmuxPaneIdentity(identity, run);
  await requireTmuxSuccess(identity, [
    'send-keys', '-t', identity.paneId, tmuxProcessActionKey(target, action),
  ], run);
}

/**
 * Sends an internally constructed, allowlisted selector key sequence.
 * User input is converted to these tokens by the ask service and can never
 * become an arbitrary tmux key name.
 */
export async function sendTmuxSelectionKeys(
  target: VerifiedTmuxActionTarget,
  keys: readonly TmuxSelectionKey[],
  run: TmuxRunner = runTmux,
  delay: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  if (keys.length === 0 || keys.length > 160) {
    throw new AppError('invalid selector key sequence.', {
      code: 'INVALID_TMUX_SELECTION',
      statusCode: 400,
    });
  }
  const identity = target.tmux;
  await assertTmuxPaneIdentity(identity, run);
  for (let index = 0; index < keys.length; index += 1) {
    await requireTmuxSuccess(identity, [
      'send-keys', '-t', identity.paneId, keys[index],
    ], run);
    if (index < keys.length - 1) {
      // OMP can drop adjacent cursor events delivered in a single UI frame.
      await delay(60);
    }
  }
}

/**
 * Raw terminal keys a phone may send when the structured views cannot help
 * (an agent UI DodoMux does not recognize yet). The client names a key; only
 * this table turns it into a tmux key token, so no arbitrary key name or tmux
 * command can be injected.
 */
export const TMUX_RAW_KEYS = {
  Escape: 'Escape',
  Tab: 'Tab',
  ShiftTab: 'BTab',
  CtrlA: 'C-a',
  CtrlB: 'C-b',
  CtrlC: 'C-c',
  CtrlD: 'C-d',
  CtrlE: 'C-e',
  CtrlF: 'C-f',
  CtrlG: 'C-g',
  CtrlH: 'C-h',
  CtrlI: 'C-i',
  CtrlJ: 'C-j',
  CtrlK: 'C-k',
  CtrlL: 'C-l',
  CtrlM: 'C-m',
  CtrlN: 'C-n',
  CtrlO: 'C-o',
  CtrlP: 'C-p',
  CtrlQ: 'C-q',
  CtrlR: 'C-r',
  CtrlS: 'C-s',
  CtrlT: 'C-t',
  CtrlU: 'C-u',
  CtrlV: 'C-v',
  CtrlW: 'C-w',
  CtrlX: 'C-x',
  CtrlY: 'C-y',
  CtrlZ: 'C-z',
  Up: 'Up',
  Down: 'Down',
  Left: 'Left',
  Right: 'Right',
  Enter: 'Enter',
  Backspace: 'BSpace',
  Space: 'Space',
  PageUp: 'PPage',
  PageDown: 'NPage',
  Home: 'Home',
  End: 'End',
} as const;

export type TmuxRawKey = keyof typeof TMUX_RAW_KEYS;

export const TMUX_RAW_TEXT_MAX = 4_000;
export const TMUX_RAW_KEYS_MAX = 32;

export function isTmuxRawKey(value: unknown): value is TmuxRawKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TMUX_RAW_KEYS, value);
}

/**
 * Typed text is sent literally (`send-keys -l`). Control characters, including
 * newlines, are removed: Enter and other control keys go through the key table.
 */
export function sanitizeTmuxRawText(text: string): string {
  return text.replace(/[\u0000-\u001F\u007F\u0080-\u009F]/g, '');
}

export async function sendTmuxRawInput(
  target: VerifiedTmuxActionTarget,
  input: Readonly<{ text?: string; keys?: readonly TmuxRawKey[] }>,
  run: TmuxRunner = runTmux,
): Promise<void> {
  const text = input.text === undefined ? '' : sanitizeTmuxRawText(input.text);
  const keys = input.keys ?? [];
  if ((!text && keys.length === 0) || text.length > TMUX_RAW_TEXT_MAX || keys.length > TMUX_RAW_KEYS_MAX
    || !keys.every(isTmuxRawKey)) {
    throw new AppError('Send some text or up to 32 known keys.', { code: 'INVALID_TMUX_RAW_INPUT', statusCode: 400 });
  }
  const identity = target.tmux;
  await assertTmuxPaneIdentity(identity, run);
  if (text) {
    await requireTmuxSuccess(identity, ['send-keys', '-t', identity.paneId, '-l', '--', text], run);
  }
  for (const key of keys) {
    await requireTmuxSuccess(identity, ['send-keys', '-t', identity.paneId, TMUX_RAW_KEYS[key]], run);
  }
}

/** Scrollback lines the terminal's history view reads: tmux's default `history-limit`. */
export const TMUX_PANE_HISTORY_LINES = 2000;

export async function captureTmuxPane(
  target: VerifiedTmuxActionTarget,
  run: TmuxRunner = runTmux,
): Promise<string> {
  return captureVerifiedPane(target, ['-N', '-S', '-80'], run);
}

/**
 * The pane's scrollback and screen for the phone's read-only history view.
 * Wrapped lines are joined (`-J`) so the phone rewraps them at its own width.
 * Only reads: the pane, its copy mode and its clients are left as they are.
 */
export async function captureTmuxPaneHistory(
  target: VerifiedTmuxActionTarget,
  run: TmuxRunner = runTmux,
): Promise<string> {
  return captureVerifiedPane(target, ['-J', '-S', `-${TMUX_PANE_HISTORY_LINES}`], run);
}

async function captureVerifiedPane(
  target: VerifiedTmuxActionTarget,
  rangeFlags: string[],
  run: TmuxRunner,
): Promise<string> {
  const identity = target.tmux;
  const socketBefore = await assertActionSocket(identity);
  const result = await run([
    '-S', identity.socketPath,
    'capture-pane', '-p', '-e', ...rangeFlags, '-t', identity.paneId,
  ]);
  await assertActionSocket(identity, socketBefore);
  if (result.code !== 0) {
    throw new AppError('The selected tmux pane changed; reopen it from the session list.', {
      code: 'TMUX_PANE_GENERATION_MISMATCH',
      statusCode: 409,
    });
  }
  return result.output;
}

/**
 * Pane ids never repeat within a tmux server, so `%N` cannot name a different
 * pane later; it can only have moved (join-pane, break-pane) out of the
 * verified window or session. Recheck all four coordinates right before the
 * kill, as the send path does, so a moved pane is refused rather than killed.
 */
export async function killTmuxPane(
  target: VerifiedTmuxActionTarget,
  run: TmuxRunner = runTmux,
): Promise<void> {
  const identity = target.tmux;
  await assertTmuxPaneIdentity(identity, run);
  await requireTmuxSuccess(identity, ['kill-pane', '-t', identity.paneId], run);
}

export type KillTmuxSessionOptions = Readonly<{
  /** The caller has shown the user the other panes and they chose to close them too. */
  readonly allowOtherPanes?: boolean;
}>;

/**
 * Ends the whole tmux session that hosts the verified pane. Only that one pane
 * was verified, so when the session holds other panes (other agents, editors,
 * shells) the caller must have confirmed the wider blast radius explicitly.
 */
export async function killTmuxSession(
  target: VerifiedTmuxActionTarget,
  run: TmuxRunner = runTmux,
  options: KillTmuxSessionOptions = {},
): Promise<void> {
  const identity = target.tmux;
  // The verified pane must still live in this session before the session dies.
  await assertTmuxPaneIdentity(identity, run);
  const listed = await run(['-S', identity.socketPath, 'list-panes', '-s', '-t', identity.sessionId, '-F', '#{pane_id}']);
  if (listed.code !== 0) {
    throw new AppError('The selected tmux pane changed; reopen it from the session list.', {
      code: 'TMUX_PANE_GENERATION_MISMATCH',
      statusCode: 409,
      details: listed.output.slice(0, 500),
    });
  }
  const otherPanes = listed.output.split('\n').map((line) => line.trim()).filter((line) => line && line !== identity.paneId);
  if (otherPanes.length > 0 && options.allowOtherPanes !== true) {
    throw new AppError(`The tmux session holds ${otherPanes.length} other pane(s). Confirm closing them too, or terminate only this pane.`, {
      code: 'TMUX_SESSION_HAS_OTHER_PANES',
      statusCode: 409,
      details: { otherPanes: otherPanes.length },
    });
  }
  // A grouped phone view shares this session's windows; left alive it would
  // keep the agent running after the session is "killed". Best effort: a view
  // whose client just detached may already be gone.
  await assertActionSocket(identity);
  const sessions = await run(['-S', identity.socketPath, 'list-sessions', '-F', '#{session_name}']);
  for (const name of sessions.code === 0 ? sessions.output.split('\n').map((line) => line.trim()) : []) {
    if (isTmuxViewSessionOf(name, identity.sessionId)) {
      await run(['-S', identity.socketPath, 'kill-session', '-t', `=${name}`]);
    }
  }
  await requireTmuxSuccess(identity, ['kill-session', '-t', identity.sessionId], run);
}

export type StopAgentProcessDeps = Readonly<{
  /** Sends a signal to a pid, or to a whole group when pid is negative; defaults to process.kill. */
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Reads a pid's start time; defaults to the /proc-backed processStartMs. */
  readonly startedAtMs?: (pid: number) => Promise<number | null>;
  /** Reads a pid's process group; defaults to the /proc-backed processGroupId. */
  readonly processGroupId?: (pid: number) => Promise<number | null>;
  /** True when the pid is a zombie (exited, unreaped); defaults to /proc. */
  readonly isZombie?: (pid: number) => Promise<boolean>;
  readonly sleep?: (ms: number) => Promise<void>;
}>;

const STOP_TERM_GRACE_MS = 3_000;
const STOP_KILL_GRACE_MS = 2_000;
const STOP_POLL_MS = 100;

/**
 * Stops the verified agent process and confirms that it is gone.
 *
 * An interactive shell with job control runs the agent (and any launcher
 * wrappers around it) in its own process group, distinct from the pane's
 * root. That group is signalled as a whole (SIGTERM, then SIGKILL) and the
 * agent's exit is confirmed against its verified start time, so the user's
 * shell, history, and virtualenv survive. When the agent shares the pane
 * root's group there is no shell to preserve: the pane command is the agent
 * or its wrapper, its exit would close the pane, and the pane is respawned
 * with a shell as before. A pid whose start time no longer matches the
 * verified generation is never signalled.
 */
export async function stopAgentProcessInPane(
  target: VerifiedTmuxActionTarget,
  run: TmuxRunner = runTmux,
  shell = process.env.SHELL && isAbsolute(process.env.SHELL) ? process.env.SHELL : '/bin/sh',
  deps: StopAgentProcessDeps = {},
): Promise<void> {
  const identity = target.tmux;
  const socketBefore = await assertActionSocket(identity);
  const inspected = await readTmuxPaneInSession(identity, ['#{pane_current_path}', '#{pane_pid}'], run);
  const [cwd, panePidText] = inspected ?? [];
  const panePid = Number(panePidText);
  if (
    !inspected
    || !cwd
    || !isAbsolute(cwd)
    || !Number.isSafeInteger(panePid)
    || panePid <= 1
  ) {
    throw new AppError('The selected tmux pane changed; reopen it from the session list.', {
      code: 'TMUX_PANE_GENERATION_MISMATCH',
      statusCode: 409,
    });
  }

  await assertActionSocket(identity, socketBefore);

  if (panePid === target.process.pid) {
    // The agent is the pane's root process: nothing else lives in the pane.
    await respawnPaneShell(identity, cwd, shell, run);
  } else {
    const readGroup = deps.processGroupId ?? processGroupId;
    const [paneGroup, agentGroup] = await Promise.all([readGroup(panePid), readGroup(target.process.pid)]);
    if (agentGroup === null) {
      throw new AppError('The tmux pane now belongs to a different agent process. Reopen it from the session list.', {
        code: 'TMUX_PROCESS_GENERATION_MISMATCH',
        statusCode: 409,
      });
    }
    if (paneGroup === agentGroup) await respawnPaneShell(identity, cwd, shell, run);
    else await signalVerifiedProcessGroup(target.process, agentGroup, deps, () => assertActionSocket(identity));
  }

  for (const option of ALL_PANE_TAG_OPTIONS) {
    await requireTmuxSuccess(identity, [
      'set-option', '-p', '-t', identity.paneId, option, '',
    ], run);
  }
}

async function respawnPaneShell(identity: TmuxPaneIdentity, cwd: string, shell: string, run: TmuxRunner): Promise<void> {
  await requireTmuxSuccess(identity, [
    'respawn-pane', '-k', '-t', identity.paneId, '-c', cwd, shell,
  ], run);
}

async function signalVerifiedProcessGroup(
  generation: Readonly<TmuxProcessGeneration>,
  group: number,
  deps: StopAgentProcessDeps,
  assertSocket: () => Promise<LocalTmuxSocketEvidence | null>,
): Promise<void> {
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const startedAtMs = deps.startedAtMs ?? processStartMs;
  const isZombie = deps.isZombie ?? isZombieProcess;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // A zombie keeps its /proc entry (and start tick) until its parent reaps it,
  // but it runs nothing any more, so it counts as exited.
  const stillVerified = async (): Promise<boolean> => (await startedAtMs(generation.pid)) === generation.startedAtMs && !await isZombie(generation.pid);
  const waitForExit = async (graceMs: number): Promise<boolean> => {
    for (let waited = 0; waited < graceMs; waited += STOP_POLL_MS) {
      await sleep(STOP_POLL_MS);
      if (!await stillVerified()) return true;
    }
    return !await stillVerified();
  };

  if (!await stillVerified()) {
    throw new AppError('The tmux pane now belongs to a different agent process. Reopen it from the session list.', {
      code: 'TMUX_PROCESS_GENERATION_MISMATCH',
      statusCode: 409,
    });
  }
  const signal = (name: NodeJS.Signals): void => {
    // Negative pid: the whole group, so launcher wrappers go with the binary.
    try { kill(-group, name); } catch (error) {
      // ESRCH means it exited between the check and the signal; anything else is a real refusal.
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  };
  await assertSocket();
  signal('SIGTERM');
  if (await waitForExit(STOP_TERM_GRACE_MS)) return;
  await assertSocket();
  signal('SIGKILL');
  if (await waitForExit(STOP_KILL_GRACE_MS)) return;
  throw new AppError('The agent process ignored SIGTERM and SIGKILL; terminate the pane instead.', {
    code: 'AGENT_PROCESS_STILL_RUNNING',
    statusCode: 409,
  });
}

const MAX_SESSION_ALIAS_LENGTH = 60;
const ALIAS_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TMUX_INVALID_SESSION_NAME_RE = /[:.]/;

export type SetTmuxPaneAliasOptions = Readonly<{
  /** When true and this pane is the only pane in its session, also attempt `tmux rename-session`. */
  readonly syncTmuxSessionName?: boolean;
}>;

export type TmuxSessionRenameSkipReason =
  | 'multi_pane'
  | 'invalid_tmux_name'
  | 'duplicate_session_name'
  | 'rename_failed';

export type SetTmuxPaneAliasResult = Readonly<{
  alias: string | null;
  tmuxSessionRenamed: boolean;
  syncSkippedReason: TmuxSessionRenameSkipReason | null;
}>;

/**
 * Validates a user-chosen pane alias. `null` or whitespace-only clears the alias.
 * Control characters (including tabs/newlines that would break tmux `list-panes -F`)
 * and overly long strings are rejected with HTTP 400.
 */
export function normalizeSessionAlias(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new AppError('Alias must be a string or null.', {
      code: 'INVALID_SESSION_ALIAS',
      statusCode: 400,
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_SESSION_ALIAS_LENGTH || ALIAS_CONTROL_CHAR_RE.test(trimmed)) {
    throw new AppError(`Alias must be 1–${MAX_SESSION_ALIAS_LENGTH} printable characters without line breaks.`, {
      code: 'INVALID_SESSION_ALIAS',
      statusCode: 400,
    });
  }
  return trimmed;
}

/**
 * Persists or clears the pane-scoped `@dodomux_alias` user option on a freshly
 * verified tmux pane. Optionally mirrors the name to `tmux rename-session` only
 * when this pane is the sole pane in its session and the name is tmux-safe;
 * failures on the optional rename never roll back `@dodomux_alias`.
 */
export async function setTmuxPaneAlias(
  target: VerifiedTmuxActionTarget,
  rawAlias: unknown,
  options: SetTmuxPaneAliasOptions = {},
  run: TmuxRunner = runTmux,
): Promise<SetTmuxPaneAliasResult> {
  const alias = normalizeSessionAlias(rawAlias);
  const identity = target.tmux;
  await assertTmuxPaneIdentity(identity, run);

  if (alias === null) {
    await requireTmuxSuccess(identity, ['set-option', '-p', '-u', '-t', identity.paneId, PANE_ALIAS_OPTION], run);
    return { alias: null, tmuxSessionRenamed: false, syncSkippedReason: null };
  }

  await requireTmuxSuccess(identity, ['set-option', '-p', '-t', identity.paneId, PANE_ALIAS_OPTION, alias], run);

  if (!options.syncTmuxSessionName) {
    return { alias, tmuxSessionRenamed: false, syncSkippedReason: null };
  }

  if (TMUX_INVALID_SESSION_NAME_RE.test(alias)) {
    return { alias, tmuxSessionRenamed: false, syncSkippedReason: 'invalid_tmux_name' };
  }

  const listed = await run(['-S', identity.socketPath, 'list-panes', '-s', '-t', identity.sessionId, '-F', '#{pane_id}']);
  if (listed.code !== 0) {
    return { alias, tmuxSessionRenamed: false, syncSkippedReason: 'rename_failed' };
  }
  const otherPanes = listed.output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== identity.paneId);
  if (otherPanes.length > 0) {
    return { alias, tmuxSessionRenamed: false, syncSkippedReason: 'multi_pane' };
  }

  const renamed = await run(['-S', identity.socketPath, 'rename-session', '-t', identity.sessionId, alias]);
  if (renamed.code === 0) {
    return { alias, tmuxSessionRenamed: true, syncSkippedReason: null };
  }
  const duplicate = /duplicate session/i.test(renamed.output);
  return {
    alias,
    tmuxSessionRenamed: false,
    syncSkippedReason: duplicate ? 'duplicate_session_name' : 'rename_failed',
  };
}
