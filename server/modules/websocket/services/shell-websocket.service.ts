import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket, type RawData } from 'ws';

import { tmuxViewSessionName, type AttachCapabilityService, type TmuxAttachLease } from '@/modules/providers/index.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';
export const SHELL_PROTOCOL_VERSION = 2;

type ShellInitMode = 'plain-shell' | 'typed-attach';
type TmuxAttachTargetClass = 'local-agent' | 'attach-only';
type TmuxPaneIdentity = { socketPath: string; sessionId: string; windowId: string; paneId: string };
type CurrentTmuxPaneIdentity =
  | { state: 'unavailable' | 'not-hosted' }
  | { state: 'hosted'; tmux: TmuxPaneIdentity };

type ShellIncomingMessage = {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string;
  hasSession?: boolean;
  provider?: string;
  initialCommand?: string;
  isPlainShell?: boolean;
  forceRestart?: boolean;
  lastSeq?: unknown;
  shellProtocolVersion?: number;
  mode?: ShellInitMode;
  targetClass?: TmuxAttachTargetClass;
  tmux?: unknown;
  process?: unknown;
  capability?: unknown;
};

export type AttachSizingMode = 'fit-client' | 'preserve-window';

type PtySessionEntry = {
  pty: IPty;
  ws: WebSocket | null;
  buffer: Array<{ seq: number; data: string }>;
  /** Sequence number of the newest PTY chunk ever produced for this session. */
  lastSeq: number;
  timeoutId: NodeJS.Timeout | null;
  projectPath: string;
  sessionId: string | null;
  lease?: TmuxAttachLease;
  sizing?: AttachSizingMode;
};

const ptySessionsMap = new Map<string, PtySessionEntry>();
const PTY_SESSION_TIMEOUT = 30 * 60 * 1000;
const TYPED_ATTACH_IDLE_TIMEOUT_MS = 5_000;
const SHELL_URL_PARSE_BUFFER_LIMIT = 32768;

export type ShellAttachDiagnostic = Readonly<{
  code: 'attach_refused_identity' | 'attach_refused_protected';
  provider: string;
  count: number;
}>;

export type ShellWebSocketDependencies = {
  checkAuthorization?: () => boolean;
  resolveProviderSessionId: (
    sessionId: string,
    provider: string,
  ) => string | null | undefined;
  stripAnsiSequences: (content: string) => string;
  normalizeDetectedUrl: (url: string) => string | null;
  extractUrlsFromText: (content: string) => string[];
  shouldAutoOpenUrlFromOutput: (content: string) => boolean;
  spawn?: typeof pty.spawn;
  assertFreshExternalTmuxTarget?: (
    tmux: unknown,
    process: unknown,
  ) => Promise<{ tmux: TmuxPaneIdentity; kind: string; tmuxName?: string | null }>;
  assertTmuxPaneIdentity?: (tmux: TmuxPaneIdentity) => Promise<void>;
  getCurrentTmuxPaneIdentity?: () => Promise<TmuxPaneIdentity | null>;
  getCurrentTmuxPaneIdentityState?: () => Promise<CurrentTmuxPaneIdentity>;
  readTmuxPaneIdentity?: (tmux: unknown) => TmuxPaneIdentity;
  runTmux?: (args: string[]) => Promise<{ code: number; output: string }>;
  /** Reads what the full-terminal safety checks need; defaults to runTmux. */
  inspectAttachTarget?: (tmux: { socketPath: string; paneId: string }) => Promise<AttachTargetInspection>;
  attachCapabilities?: Pick<AttachCapabilityService, 'createLease' | 'verifyLease'>;
  principal?: string;
  diagnostic?: (event: ShellAttachDiagnostic) => void;
  now?: () => number;
  readTmuxSessionName?: (tmux: { socketPath: string; sessionId: string; paneId: string }) => Promise<string | null>;
  /** Grace window before an unattached adaptive view PTY is reaped so the desktop window restores its size. */
  typedAttachIdleTimeoutMs?: number;
};

/**
 * Reads a string field from untyped payloads and falls back when absent.
 */
function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Reads a boolean field from untyped payloads and falls back when absent.
 */
function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Reads a finite number field from untyped payloads and falls back when absent.
 */
function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function clampTerminalDimension(value: unknown, fallback: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(readNumber(value, fallback))));
}
function readTerminalDimension(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}
const ATTACH_DIAGNOSTIC_INTERVAL_MS = 60_000;

const attachDiagnosticCounts = new Map<string, number>();
const attachDiagnosticLastReportedAt = new Map<string, number>();
const attachDiagnosticSinkIds = new WeakMap<object, number>();
let nextAttachDiagnosticSinkId = 1;
const defaultAttachDiagnostic = (event: ShellAttachDiagnostic): void => {
  console.warn('Shell attach diagnostic:', event);
};

function createAttachDiagnosticEmitter(
  diagnostic: ((event: ShellAttachDiagnostic) => void) | undefined,
  now: () => number,
): (code: ShellAttachDiagnostic['code'], provider: string) => void {
  const sink = diagnostic ?? defaultAttachDiagnostic;
  const sinkId = attachDiagnosticSinkIds.get(sink) ?? nextAttachDiagnosticSinkId++;
  attachDiagnosticSinkIds.set(sink, sinkId);
  return (code, provider) => {
    const key = `${sinkId}\u0000${code}\u0000${provider}`;
    const count = (attachDiagnosticCounts.get(key) ?? 0) + 1;
    attachDiagnosticCounts.set(key, count);
    const reportedAt = now();
    if ((attachDiagnosticLastReportedAt.get(key) ?? -ATTACH_DIAGNOSTIC_INTERVAL_MS) + ATTACH_DIAGNOSTIC_INTERVAL_MS > reportedAt) return;
    attachDiagnosticLastReportedAt.set(key, reportedAt);
    sink({ code, provider, count });
  };
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function shellQuote(value: string): string {
  if (os.platform() === 'win32') return `'${value.replaceAll("'", "''")}'`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export type AttachTargetInspection = Readonly<{
  /** `tmux -V` output, e.g. "tmux 3.2a". */
  tmuxVersion: string | null;
  windowPanes: number;
  paneActive: boolean;
}>;

/** `attach-session -f ignore-size` exists since tmux 3.2. */
export function tmuxSupportsIgnoreSize(versionOutput: string | null): boolean {
  const match = /(\d+)\.(\d+)/.exec(versionOutput ?? '');
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 2);
}

async function inspectAttachTargetWith(
  run: NonNullable<ShellWebSocketDependencies['runTmux']>,
  tmux: { socketPath: string; paneId: string },
): Promise<AttachTargetInspection> {
  const [version, pane] = await Promise.all([
    run(['-V']),
    run(['-S', tmux.socketPath, 'display-message', '-p', '-t', tmux.paneId, '#{window_panes}\t#{pane_active}']),
  ]);
  const [panes, active] = pane.code === 0 ? pane.output.trim().split('\t') : [];
  return {
    tmuxVersion: version.code === 0 ? version.output.trim() : null,
    windowPanes: Number(panes) || 0,
    paneActive: active === '1',
  };
}

const FULL_TERMINAL_FALLBACK_HINT = 'Use the Terminal tab instead.';

/**
 * A phone attaching to a shared tmux session gets its own grouped view session
 * (independent current window, status off, destroyed when unattached):
 * - Single-pane windows (`windowPanes === 1`) size to the active client
 *   (`fit-client`), so the pane adapts to the phone while open and restores the
 *   desktop's window size as soon as the phone detaches.
 * - Split windows (`windowPanes > 1`) attach with `ignore-size`
 *   (`preserve-window`) so neighbouring panes are not squeezed, and are refused
 *   when the agent pane is not the active pane (where keys would land elsewhere).
 */
async function assertSafeFullTerminal(
  tmux: { socketPath: string; paneId: string },
  dependencies: ShellWebSocketDependencies,
): Promise<AttachSizingMode> {
  const inspect = dependencies.inspectAttachTarget
    ?? (dependencies.runTmux ? (target: { socketPath: string; paneId: string }) => inspectAttachTargetWith(dependencies.runTmux!, target) : null);
  if (!inspect) throw new Error('The terminal safety checks are unavailable.');
  const inspection = await inspect(tmux);
  if (!tmuxSupportsIgnoreSize(inspection.tmuxVersion)) {
    throw new Error(`The interactive terminal needs tmux 3.2 or newer for safe grouped view sizing. ${FULL_TERMINAL_FALLBACK_HINT}`);
  }
  if (inspection.windowPanes < 1) {
    throw new Error('The tmux pane could not be inspected.');
  }
  if (inspection.windowPanes > 1 && !inspection.paneActive) {
    throw new Error(`This tmux window is split and the agent pane is not the active one, so keys would reach another pane. ${FULL_TERMINAL_FALLBACK_HINT}`);
  }
  return inspection.windowPanes > 1 ? 'preserve-window' : 'fit-client';
}

export function buildTypedAttachCommand(
  tmux: {
    socketPath: string;
    sessionId: string;
    windowId: string;
    paneId: string;
  },
  options: { sizing?: AttachSizingMode } = {},
): string {
  const socket = shellQuote(tmux.socketPath);
  if (os.platform() === 'win32') {
    const attach = `tmux -S ${socket} select-window -t ${shellQuote(tmux.windowId)} \\; select-pane -t ${shellQuote(tmux.paneId)} \\; attach-session -t ${shellQuote(tmux.sessionId)}`;
    return `tmux -S ${socket} set-option -g allow-passthrough on *> $null; ${attach}`;
  }
  const view = tmuxViewSessionName(tmux);
  const exactView = shellQuote(`=${view}`);
  const preserveWindow = options.sizing === 'preserve-window';
  const attachFlags = preserveWindow ? ' -f ignore-size' : '';
  const targetWindow = shellQuote(`${view}:${tmux.windowId}`);
  const prepareView = preserveWindow
    ? `{ tmux -S ${socket} has-session -t ${exactView} 2>/dev/null || tmux -S ${socket} new-session -d -t ${shellQuote(tmux.sessionId)} -s ${shellQuote(view)}; }`
    : `{ tmux -S ${socket} kill-session -t ${exactView} >/dev/null 2>&1 || true; tmux -S ${socket} new-session -d -t ${shellQuote(tmux.sessionId)} -s ${shellQuote(view)}; }`;
  const sizingTail = preserveWindow ? '' : ` \\; set-window-option -t ${targetWindow} window-size latest`;
  // The window switch and destroy-unattached run in the same tmux command
  // chain *after* attach: set on a still-unattached session, destroy-unattached
  // would delete it at once. The view's status line is turned off (a session
  // option, so the desktop keeps its own). Single-pane views replace any stale
  // view client, enforce `window-size latest` so tall mobile viewports fill all
  // rows without padding dots, and restore the desktop window once destroyed;
  // split-window views pass `ignore-size` so sibling panes keep their layout.
  // `=` (exact match) is only accepted for target-session; the "-v" suffix
  // keeps the plain name from prefix-matching another pane's view session.
  return [
    `tmux -S ${socket} set-option -g allow-passthrough on >/dev/null 2>&1 || true`,
    prepareView,
    `exec tmux -S ${socket} attach-session${attachFlags} -t ${exactView}`
      + ` \\; select-window -t ${targetWindow}`
      + ` \\; set-option -t ${shellQuote(view)} destroy-unattached on`
      + ` \\; set-option -t ${shellQuote(view)} status off`
      + sizingTail,
  ].join('; ');
}
async function readTmuxSessionName(
  tmux: { socketPath: string; sessionId: string; paneId: string },
  runTmux: NonNullable<ShellWebSocketDependencies['runTmux']>,
): Promise<string | null> {
  // The exact session's name: a bare pane target may resolve to a grouped session.
  if (!/^\$\d+$/.test(tmux.sessionId)) return null;
  const result = await runTmux([
    '-S', tmux.socketPath,
    'display-message', '-p', '-t', tmux.sessionId,
    '#{session_name}',
  ]);
  return result.code === 0 && result.output.trim() ? result.output.trim() : null;
}

async function assertNotProtectedAttachTarget(
  tmux: { socketPath: string; sessionId: string; paneId: string },
  provider: string,
  dependencies: ShellWebSocketDependencies,
  emitDiagnostic: (code: ShellAttachDiagnostic['code'], provider: string) => void,
  tmuxName?: string | null,
): Promise<void> {
  const readSessionName = dependencies.readTmuxSessionName
    ?? (dependencies.runTmux ? (target) => readTmuxSessionName(target, dependencies.runTmux!) : undefined);
  const name = tmuxName === undefined ? await readSessionName?.(tmux) : tmuxName;
  const normalizedName = name?.trim();
  if (!normalizedName) {
    emitDiagnostic('attach_refused_protected', provider);
    throw new Error('The tmux target protection status could not be verified.');
  }
  if (normalizedName.toLowerCase().startsWith('company')) {
    emitDiagnostic('attach_refused_protected', provider);
    throw new Error('This tmux target is protected.');
  }
  let current: CurrentTmuxPaneIdentity;
  if (dependencies.getCurrentTmuxPaneIdentityState) {
    current = await dependencies.getCurrentTmuxPaneIdentityState();
  } else if (dependencies.getCurrentTmuxPaneIdentity) {
    const identity = await dependencies.getCurrentTmuxPaneIdentity();
    current = identity ? { state: 'hosted', tmux: identity } : { state: 'unavailable' };
  } else {
    current = { state: 'unavailable' };
  }
  if (current.state === 'unavailable') {
    emitDiagnostic('attach_refused_protected', provider);
    throw new Error('The DodoMux tmux pane protection status could not be verified.');
  }
  if (
    current.state === 'hosted'
    && current.tmux.socketPath === tmux.socketPath
    && current.tmux.paneId === tmux.paneId
  ) {
    emitDiagnostic('attach_refused_protected', provider);
    throw new Error('The tmux target hosting DodoMux is protected.');
  }
}

type TypedAttachTarget = {
  command: string;
  provider: string;
  sizing: AttachSizingMode;
  attachOnlyTmux?: TmuxPaneIdentity;
  /** Repeats the admission checks; rejects once the target changed or cannot be confirmed. */
  revalidate: () => Promise<void>;
};

export const SHELL_TARGET_CHANGED_CODE = 'SHELL_TARGET_CHANGED';

function protocolError(ws: WebSocket, message: string): void {
  ws.send(JSON.stringify({
    type: 'error',
    code: 'SHELL_PROTOCOL_OUTDATED',
    message,
    reloadRequired: true,
  }));
  ws.close();
}

async function assertAttachTarget(
  data: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies,
  emitDiagnostic: (code: ShellAttachDiagnostic['code'], provider: string) => void,
): Promise<TypedAttachTarget> {
  if (data.targetClass !== 'local-agent' && data.targetClass !== 'attach-only') {
    throw new Error('Invalid typed attach target class.');
  }
  const targetClass = data.targetClass;

  // The same checks admit the attach and guard every later write to it.
  const verify = async (): Promise<Omit<TypedAttachTarget, 'revalidate'>> => {
    try {
      if (targetClass === 'local-agent') {
        const assertFresh = dependencies.assertFreshExternalTmuxTarget;
        if (!assertFresh) throw new Error('The tmux target identity verifier is unavailable.');
        const target = await assertFresh(data.tmux, data.process);
        await assertNotProtectedAttachTarget(
          target.tmux,
          target.kind,
          dependencies,
          emitDiagnostic,
          target.tmuxName,
        );
        const sizing = await assertSafeFullTerminal(target.tmux, dependencies);
        return { command: buildTypedAttachCommand(target.tmux, { sizing }), provider: target.kind, sizing };
      }

      const readIdentity = dependencies.readTmuxPaneIdentity;
      const assertIdentity = dependencies.assertTmuxPaneIdentity;
      if (!readIdentity || !assertIdentity) throw new Error('The tmux target identity verifier is unavailable.');
      const tmux = readIdentity(data.tmux);
      await assertIdentity(tmux);
      await assertNotProtectedAttachTarget(tmux, 'attach-only', dependencies, emitDiagnostic);
      const sizing = await assertSafeFullTerminal(tmux, dependencies);
      return { command: buildTypedAttachCommand(tmux, { sizing }), provider: 'attach-only', sizing, attachOnlyTmux: tmux };
    } catch (error) {
      if (error instanceof Error && (error.message.includes('protected') || error.message.includes(FULL_TERMINAL_FALLBACK_HINT))) throw error;
      emitDiagnostic('attach_refused_identity', targetClass);
      throw error;
    }
  };

  const admitted = await verify();
  return {
    ...admitted,
    revalidate: async () => {
      // A different command means the attach would now go somewhere else.
      if ((await verify()).command !== admitted.command) {
        throw new Error('The tmux target changed.');
      }
    },
  };
}

/**
 * Parses incoming websocket shell messages and keeps processing safe when
 * malformed payloads are received.
 */
function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  const payload = parseIncomingJsonObject(rawMessage);
  if (!payload) {
    return null;
  }

  return payload as ShellIncomingMessage;
}

// Sequence-acknowledged resume (EternalTerminal-style backed writer): the
// client reports the last output seq it rendered, and reconnects replay only
// the gap. Anything unparseable disables seamless resume (full redraw).
function readClientLastSeq(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

const REDRAW_TERMINAL_QUERY_PATTERN = /\x1b\[(?:(?:[=>?])?[0-9;]*c|\??(?:5|6)n|>[0-9;]*q)/g;

/**
 * A full redraw replays historical PTY output into a new xterm instance.
 * Terminal capability/status queries in that history are stale: replaying them
 * makes xterm answer again and the running CLI can mistake the response for
 * typed input. Live output and seamless gap resumes remain byte-exact.
 */
export function stripTerminalQueriesForRedraw(output: string): string {
  return output.replace(REDRAW_TERMINAL_QUERY_PATTERN, '');
}

const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_.\-:]+$/;

function resolveResumeSessionId(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  const hasSession = readBoolean(message.hasSession);
  const sessionId = readString(message.sessionId);
  const provider = readString(message.provider, 'claude');

  if (!hasSession || !sessionId) {
    return '';
  }

  let resumeSessionId: string | null | undefined;
  try {
    resumeSessionId = dependencies.resolveProviderSessionId(sessionId, provider);
  } catch (error) {
    console.error('Failed to resolve provider session ID:', error);
    resumeSessionId = undefined;
  }

  const resolvedSessionId = resumeSessionId === undefined ? sessionId : resumeSessionId;
  if (!resolvedSessionId || !SAFE_SESSION_ID_PATTERN.test(resolvedSessionId)) {
    return '';
  }

  return resolvedSessionId;
}

/**
 * Resolves provider command line for plain shell and agent-backed shell modes.
 */
function buildShellCommand(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  const hasSession = readBoolean(message.hasSession);
  const initialCommand = readString(message.initialCommand);
  const provider = readString(message.provider, 'claude');
  const resumeSessionId = resolveResumeSessionId(message, dependencies);
  const isPlainShell =
    readBoolean(message.isPlainShell) ||
    (!!initialCommand && !hasSession) ||
    provider === 'plain-shell';

  if (isPlainShell) {
    return initialCommand;
  }

  if (provider === 'codex') {
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return `codex resume "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { codex }`;
      }
      return `codex resume "${resumeSessionId}" || codex`;
    }
    return 'codex';
  }

  const command = initialCommand || 'claude';
  if (resumeSessionId) {
    if (os.platform() === 'win32') {
      return `claude --resume "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { claude }`;
    }
    return `claude --resume "${resumeSessionId}" || claude`;
  }
  return command;
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const resolvedKey = Object.keys(env).find((envKey) => envKey.toLowerCase() === key.toLowerCase());
  return resolvedKey ? env[resolvedKey] : undefined;
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

function prioritizeUserNpmGlobalBin(env: NodeJS.ProcessEnv): { key: string; value: string | undefined } {
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey];
  if (!currentPath) {
    return { key: pathKey, value: currentPath };
  }

  const delimiter = path.delimiter;
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const npmPrefix = readEnvValue(env, 'npm_config_prefix');
  const appData = readEnvValue(env, 'APPDATA');
  const candidates = [
    npmPrefix || '',
    npmPrefix ? path.join(npmPrefix, 'bin') : '',
    appData ? path.join(appData, 'npm') : '',
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm'),
    path.join(os.homedir(), '.npm-global', 'bin'),
  ].filter(Boolean);

  const normalizedPathEntries = pathEntries.map((entry) => os.platform() === 'win32' ? entry.toLowerCase() : entry);
  const preferredEntries = candidates.filter((candidate, index) => {
    const normalizedCandidate = os.platform() === 'win32' ? candidate.toLowerCase() : candidate;
    return (
      candidates.indexOf(candidate) === index &&
      normalizedPathEntries.includes(normalizedCandidate)
    );
  });

  if (preferredEntries.length === 0) {
    return { key: pathKey, value: currentPath };
  }

  const normalizedPreferredEntries = preferredEntries.map((entry) =>
    os.platform() === 'win32' ? entry.toLowerCase() : entry
  );

  const value = [
    ...preferredEntries,
    ...pathEntries.filter((entry) => {
      const normalizedEntry = os.platform() === 'win32' ? entry.toLowerCase() : entry;
      return !normalizedPreferredEntries.includes(normalizedEntry);
    }),
  ].join(delimiter);

  return { key: pathKey, value };
}

/**
 * Handles websocket connections used by the standalone shell terminal UI.
 */
export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies,
  principal?: string,
): void {
  console.log('[INFO] Shell websocket connected');
  const connectionDependencies = principal === undefined ? dependencies : { ...dependencies, principal };

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();
  const emitAttachDiagnostic = createAttachDiagnosticEmitter(connectionDependencies.diagnostic, connectionDependencies.now ?? Date.now);

  // Input to a typed attach is written only after its target was verified
  // again: the desktop may have made another pane active, or the agent may
  // have exited or been replaced, since the attach was admitted.
  let attachGuard: (() => Promise<void>) | null = null;
  let guardedInput: string[] = [];
  let guardedInputDraining = false;

  const revokeAttach = (pty: IPty): void => {
    guardedInput = [];
    if (shellProcess === pty) {
      shellProcess = null;
      attachGuard = null;
    }
    // Ends only the phone's attach client; the tmux session and its agent keep running.
    if (ptySessionKey) {
      const session = ptySessionsMap.get(ptySessionKey);
      if (session?.pty === pty) {
        if (session.timeoutId) clearTimeout(session.timeoutId);
        ptySessionsMap.delete(ptySessionKey);
      }
    }
    pty.kill();
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'error',
        code: SHELL_TARGET_CHANGED_CODE,
        message: 'The tmux target changed or could not be confirmed, so this terminal stopped accepting input. Choose the session again; the work in tmux keeps running.',
      }));
    }
    ws.close();
  };

  const guardFor = (target: TypedAttachTarget | null, lease: TmuxAttachLease | undefined) => {
    if (!target) return null;
    return async (): Promise<void> => {
      await target.revalidate();
      if (!target.attachOnlyTmux) return;
      // An attach-only target has no agent process to check; its lease pins the pane generation.
      const verified = lease && await connectionDependencies.attachCapabilities?.verifyLease(
        lease,
        connectionDependencies.principal ?? '',
        target.attachOnlyTmux,
      );
      if (!verified) throw new Error('The typed attach lease is no longer valid.');
    };
  };

  const drainGuardedInput = async (): Promise<void> => {
    if (guardedInputDraining) return;
    guardedInputDraining = true;
    try {
      while (guardedInput.length > 0) {
        const guard = attachGuard;
        const pty = shellProcess;
        const batch = guardedInput;
        guardedInput = [];
        if (!guard || !pty) return;
        try {
          await guard();
        } catch {
          revokeAttach(pty);
          return;
        }
        // The check was for `pty`; a PTY bound meanwhile needs its own.
        if (shellProcess !== pty || attachGuard !== guard) continue;
        pty.write(batch.join(''));
      }
    } finally {
      guardedInputDraining = false;
    }
  };

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        if (data.shellProtocolVersion !== SHELL_PROTOCOL_VERSION) {
          protocolError(ws, 'Shell protocol is outdated. Reload DodoMux and try again.');
          return;
        }
        if (data.mode !== 'plain-shell' && data.mode !== 'typed-attach') {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid shell init mode.' }));
          ws.close();
          return;
        }
        if (data.mode === 'typed-attach' && hasOwn(data, 'initialCommand')) {
          ws.send(JSON.stringify({ type: 'error', message: 'typed-attach init must not include initialCommand.' }));
          ws.close();
          return;
        }
        if (
          data.mode === 'plain-shell'
          && (hasOwn(data, 'targetClass') || hasOwn(data, 'tmux') || hasOwn(data, 'process') || hasOwn(data, 'capability'))
        ) {
          ws.send(JSON.stringify({ type: 'error', message: 'plain-shell init must not include typed attach fields.' }));
          ws.close();
          return;
        }
        const typedAttach = data.mode === 'typed-attach'
          ? await assertAttachTarget(data, connectionDependencies, emitAttachDiagnostic)
          : null;
        if (connectionDependencies.checkAuthorization?.() === false) return;

        const projectPath = readString(data.projectPath, process.cwd());
        const sessionId = readString(data.sessionId) || null;
        const hasSession = readBoolean(data.hasSession);
        const provider = readString(data.provider, 'claude');
        const initialCommand = readString(data.initialCommand);
        const forceRestart = readBoolean(data.forceRestart);
        const clientLastSeq = readClientLastSeq(data.lastSeq);
        // Plain-shell commands are for a terminal only; never use this mode to attach tmux.
        const isPlainShell = data.mode === 'plain-shell';

        urlDetectionBuffer = '';
        announcedAuthUrls.clear();

        const isLoginCommand =
          !!initialCommand &&
          (initialCommand.includes('setup-token') ||
            initialCommand.includes('auth login'));

        // Key by a hash of the complete server-selected command so reconnects
        // cannot cross a capability or plain-shell command boundary.
        const commandSuffix =
          typedAttach || (isPlainShell && initialCommand)
            ? `_cmd_${createHash('sha256').update(typedAttach?.command ?? initialCommand).digest('hex').slice(0, 16)}`
            : '';
        ptySessionKey = `${projectPath}_${sessionId ?? 'default'}${commandSuffix}`;

        const currentSession = ptySessionsMap.get(ptySessionKey);
        if (typedAttach?.attachOnlyTmux && currentSession) {
          const lease = currentSession.lease;
          const principal = connectionDependencies.principal ?? '';
          const target = typedAttach.attachOnlyTmux;
          if (
            !lease
            || lease.principal !== principal
            || lease.tmux.socketPath !== target.socketPath
            || lease.tmux.sessionId !== target.sessionId
            || lease.tmux.windowId !== target.windowId
            || lease.tmux.paneId !== target.paneId
          ) {
            throw new Error('The existing typed attach session is not leased to this target.');
          }
          if (!isLoginCommand && !forceRestart) {
            const verified = await connectionDependencies.attachCapabilities?.verifyLease(lease, principal, target);
            // Inspection can await I/O while another init replaces this PTY.
            if (!verified || ptySessionsMap.get(ptySessionKey) !== currentSession) {
              emitAttachDiagnostic('attach_refused_identity', 'attach-only');
              throw new Error('The existing typed attach lease is no longer valid.');
            }
          }
        }
        let attachLease: TmuxAttachLease | undefined;
        if (typedAttach?.attachOnlyTmux && (!currentSession || isLoginCommand || forceRestart)) {
          const lease = await connectionDependencies.attachCapabilities?.createLease(
            data.capability,
            connectionDependencies.principal ?? '',
            typedAttach.attachOnlyTmux,
          );
          if (!lease) throw new Error('The typed attach capability is invalid or expired.');
          attachLease = lease;
        }
        const existingSession =
          isLoginCommand || forceRestart ? null : currentSession;
        if (connectionDependencies.checkAuthorization?.() === false) return;
        if (existingSession) {
          shellProcess = existingSession.pty;
          attachGuard = guardFor(typedAttach, existingSession.lease);
          if (existingSession.timeoutId) {
            clearTimeout(existingSession.timeoutId);
            existingSession.timeoutId = null;
          }
          if (existingSession.sizing === 'fit-client' && data.cols !== undefined && data.rows !== undefined) {
            const nextCols = readTerminalDimension(data.cols, 80);
            const nextRows = readTerminalDimension(data.rows, 24);
            if (nextCols !== null && nextRows !== null) {
              existingSession.pty.resize(
                clampTerminalDimension(nextCols, 80, 20, 500),
                clampTerminalDimension(nextRows, 24, 4, 200),
              );
            }
          }

          // Seamless resume replays only the chunks the client has not seen.
          // Any doubt (legacy client, trimmed buffer, restarted PTY) falls
          // back to a full redraw so the terminal is never corrupted.
          const oldestBufferedSeq = existingSession.buffer[0]?.seq ?? existingSession.lastSeq + 1;
          const resume = clientLastSeq !== null
            && clientLastSeq <= existingSession.lastSeq
            && clientLastSeq >= oldestBufferedSeq - 1;
          ws.send(JSON.stringify({
            type: 'replay_start',
            mode: resume ? 'resume' : 'redraw',
            ...(existingSession.sizing ? { sizing: existingSession.sizing } : {}),
          }));
          if (!resume) {
            ws.send(
              JSON.stringify({
                type: 'output',
                data: '\x1b[36m[Reconnected to existing session]\x1b[0m\r\n',
              })
            );
          }
          for (const entry of existingSession.buffer) {
            if (resume && entry.seq <= (clientLastSeq as number)) {
              continue;
            }
            const replayData = resume ? entry.data : stripTerminalQueriesForRedraw(entry.data);
            ws.send(JSON.stringify({ type: 'output', data: replayData, seq: entry.seq }));
          }

          existingSession.ws = ws;
          return;
        }

        const resolvedProjectPath = path.resolve(projectPath);
        try {
          const stats = fs.statSync(resolvedProjectPath);
          if (!stats.isDirectory()) {
            throw new Error('Not a directory');
          }
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
          return;
        }

        const safeSessionIdPattern = /^[a-zA-Z0-9_.\-:]+$/;
        if (sessionId && !safeSessionIdPattern.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }

        const shellCommand = typedAttach?.command ?? buildShellCommand(data, connectionDependencies);
        const resumeSessionId = isPlainShell ? '' : resolveResumeSessionId(data, connectionDependencies);
        const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
        const shellArgs =
          os.platform() === 'win32' ? ['-Command', shellCommand] : ['-c', shellCommand];
        const termCols = readTerminalDimension(data.cols, 80);
        const termRows = readTerminalDimension(data.rows, 24);
        if (termCols === null || termRows === null) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid terminal dimensions' }));
          return;
        }
        const prioritizedPath = prioritizeUserNpmGlobalBin(process.env);
        const environment: NodeJS.ProcessEnv = {
          ...process.env, [prioritizedPath.key]: prioritizedPath.value,
          TERM: 'xterm-256color', COLORTERM: 'truecolor', FORCE_COLOR: '3',
        };
        if (typedAttach) {
          delete environment.TMUX;
          delete environment.TMUX_PANE;
        }

        shellProcess = (connectionDependencies.spawn ?? pty.spawn)(shell, shellArgs, {
          name: 'xterm-256color',
          cols: termCols,
          rows: termRows,
          cwd: resolvedProjectPath,
          env: environment,
        });
        attachGuard = guardFor(typedAttach, attachLease);

        const replacement = ptySessionsMap.get(ptySessionKey);
        const newSession: PtySessionEntry = {
          pty: shellProcess,
          ws,
          buffer: [],
          lastSeq: 0,
          timeoutId: null,
          projectPath,
          sessionId,
          lease: attachLease,
          sizing: typedAttach?.sizing,
        };
        ptySessionsMap.set(ptySessionKey, newSession);
        if (replacement && replacement !== newSession) {
          if (replacement.timeoutId) {
            clearTimeout(replacement.timeoutId);
          }
          replacement.pty.kill();
        }

        shellProcess.onData((chunk) => {
          if (!ptySessionKey) {
            return;
          }

          const session = ptySessionsMap.get(ptySessionKey);
          if (!session) {
            return;
          }

          session.lastSeq += 1;
          const seq = session.lastSeq;
          if (session.buffer.length >= 5000) {
            session.buffer.shift();
          }
          session.buffer.push({ seq, data: chunk });

          if (session.ws && session.ws.readyState === WebSocket.OPEN) {
            let outputData = chunk;
            const cleanChunk = dependencies.stripAnsiSequences(chunk);
            urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);

            outputData = outputData.replace(
              /OPEN_URL:\s*(https?:\/\/[^\s\x1b\x07]+)/g,
              '[INFO] Opening in browser: $1'
            );

            const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
              const normalizedUrl = dependencies.normalizeDetectedUrl(detectedUrl);
              if (!normalizedUrl) {
                return;
              }

              const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
              if (isNewUrl) {
                announcedAuthUrls.add(normalizedUrl);
                session.ws?.send(
                  JSON.stringify({
                    type: 'auth_url',
                    url: normalizedUrl,
                    autoOpen,
                  })
                );
              }
            };

            const normalizedDetectedUrls = dependencies.extractUrlsFromText(urlDetectionBuffer)
              .map((url) => dependencies.normalizeDetectedUrl(url))
              .filter((url): url is string => Boolean(url));

            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
              (url, _, urls) =>
                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url))
            );

            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

            if (
              dependencies.shouldAutoOpenUrlFromOutput(cleanChunk) &&
              dedupedDetectedUrls.length > 0
            ) {
              const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                current.length > longest.length ? current : longest
              );
              emitAuthUrl(bestUrl, true);
            }

            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: outputData,
                seq,
              })
            );
          }
        });

        shellProcess.onExit((exitCode) => {
          if (!ptySessionKey) {
            return;
          }

          const session = ptySessionsMap.get(ptySessionKey);
          if (session && session.pty !== shellProcess) {
            return;
          }

          if (session && session.ws && session.ws.readyState === WebSocket.OPEN) {
            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: `\r\n\x1b[33mProcess exited with code ${exitCode.exitCode}${
                  exitCode.signal != null ? ` (${exitCode.signal})` : ''
                }\x1b[0m\r\n`,
              })
            );
          }

          if (session?.timeoutId) {
            clearTimeout(session.timeoutId);
          }

          ptySessionsMap.delete(ptySessionKey);
          shellProcess = null;
        });

        ws.send(JSON.stringify({
          type: 'replay_start',
          mode: 'redraw',
          ...(typedAttach ? { sizing: typedAttach.sizing } : {}),
        }));
        if (!typedAttach) {
          let welcomeMsg = `\x1b[36mStarting terminal in: ${projectPath}\x1b[0m\r\n`;
          if (!isPlainShell) {
            const providerName = provider === 'codex' ? 'Codex' : 'Claude';
            welcomeMsg = hasSession && resumeSessionId
              ? `\x1b[36mResuming ${providerName} session ${resumeSessionId} in: ${projectPath}\x1b[0m\r\n`
              : `\x1b[36mStarting new ${providerName} session in: ${projectPath}\x1b[0m\r\n`;
          }
          ws.send(
            JSON.stringify({
              type: 'output',
              data: welcomeMsg,
            })
          );
        }
        return;
      }

      if (data.type === 'input') {
        if (!shellProcess) return;
        if (!attachGuard) {
          shellProcess.write(readString(data.data));
          return;
        }
        guardedInput.push(readString(data.data));
        void drainGuardedInput();
        return;
      }

      if (data.type === 'resize') {
        if (shellProcess) {
          const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
          if (activeSession?.sizing === 'preserve-window') return;
          shellProcess.resize(
            clampTerminalDimension(data.cols, 80, 20, 500),
            clampTerminalDimension(data.rows, 24, 4, 200),
          );
        }
        return;
      }

      if (data.type === 'detach') {
        if (ptySessionKey) {
          const session = ptySessionsMap.get(ptySessionKey);
          if (session && session.ws === ws) {
            if (session.timeoutId) {
              clearTimeout(session.timeoutId);
              session.timeoutId = null;
            }
            ptySessionsMap.delete(ptySessionKey);
            session.pty.kill();
          }
        }
        shellProcess = null;
        attachGuard = null;
        ws.close();
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Shell WebSocket error:', message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `\r\n\x1b[31mError: ${message}\x1b[0m\r\n`,
          })
        );
      }
    }
  });

  ws.on('close', () => {
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    if (!session || session.ws !== ws) {
      return;
    }

    session.ws = null;
    const idleTimeoutMs = session.sizing === 'fit-client'
      ? (connectionDependencies.typedAttachIdleTimeoutMs ?? TYPED_ATTACH_IDLE_TIMEOUT_MS)
      : PTY_SESSION_TIMEOUT;
    const timeoutId = setTimeout(() => {
      if (ptySessionsMap.get(ptySessionKey as string) !== session) {
        return;
      }

      session.pty.kill();
      ptySessionsMap.delete(ptySessionKey as string);
    }, idleTimeoutMs);
    timeoutId.unref?.();
    session.timeoutId = timeoutId;
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}
