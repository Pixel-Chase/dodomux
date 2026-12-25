import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import express from 'express';
import type { WebSocketServer } from 'ws';

import {
  backgroundWaitCount,
  defaultDodoUploadRoot,
  discoverSessionSkills,
  dodoSessionId,
  looksLikeInteractivePrompt,
  listWorkspaceFiles,
  mapSessionStatus,
  persistValidatedImages,
  readGitBranch,
  readUserTurnImage,
  summarizeScreenTail,
  toMobileTurns,
  validateIncomingImages,
  type DodoSessionStatusInput,
  type DodoSkillItem,
  type MobileTurn,
} from '@/modules/dodo/index.js';
import {
  allowedClaudeModelValues,
  answerTmuxInteractivePrompt,
  assertFreshExternalTmuxTarget,
  captureTmuxPane,
  claudeModelCatalogService,
  hasVerifiedTranscriptBinding,
  getExternalCliSessionsDetailedFresh,
  getTmuxInteractivePrompt,
  killTmuxPane,
  killTmuxSession,
  onTranscriptChanged,
  resolveExternalSessionActivity,
  runTmux,
  readClaudeStatus,
  resolveClaudeMenu,
  currentClaudeChannel,
  answerClaudeChannel,
  waitId,
  type ClaudeRuntimeStatus,
  isTmuxRawKey,
  sendTmuxRawInput,
  sendToTmuxPane,
  sendTurnToTmuxPane,
  setTmuxPaneAlias,
  sessionsService,
  sliceHistoryPage,
  stopAgentProcessInPane,
  submitTmuxInteractiveCustomResponse,
  type ClaudeModelCatalogService,
  type TmuxRawKey,
} from '@/modules/providers/index.js';
import { claudeHooks } from '@/modules/status/index.js';
import { decodeToolImage } from '@/shared/tool-result-images.js';
import type { NormalizedMessage } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { isClaudeModelValue } from '../../shared/claude-models.js';

import { enrichClaudePrompt, readOnlyPrompt } from './claude-prompt.js';

/**
 * Mobile takeover API for Claude Code and Codex panes running in tmux. A
 * Claude pane has a conversation built from its transcript; a Codex pane is a
 * terminal (Codex conversations are the tasks under `/api/dodo/codex-tasks`).
 *
 * tmux is the only source of truth: sessions are discovered from live panes,
 * and every action revalidates the exact pane identity and process generation
 * (`assertFreshExternalTmuxTarget`) before a key reaches the pane. When tmux is
 * missing the API says so instead of inventing sessions.
 */

const execFileAsync = promisify(execFile);

export type DodoProvider = 'claude' | 'codex';

export type DodoSessionStatus = 'RUN' | 'WAIT' | 'READY' | 'ERROR';

export type DodoTmuxCoordinate = {
  socketPath: string;
  sessionId: string;
  windowId: string;
  paneId: string;
  sessionName: string;
};

export type DodoProcessGeneration = {
  pid: number;
  startedAtMs: number;
};

/**
 * A menu the agent is waiting on in its terminal: a tool approval, a plan
 * confirmation, a question (single/multi choice, optionally free text), or
 * the review of a question form. Choices are 1-based option numbers; 0
 * cancels (usually Esc). The id is derived from
 * the screen, so an answer is refused once the menu on screen changes.
 */
export type DodoPendingPrompt = {
  id: string;
  /** `review`: the summary step of a Claude question form; its body lists the answers. */
  kind: 'approval' | 'plan' | 'question' | 'review';
  title: string;
  question: string;
  body: string | null;
  toolDetail?: string;
  options: Array<{ label: string; description?: string; preview?: string }>;
  multiSelect: boolean;
  checkedChoiceNumbers: number[];
  customOptionNumber: number | null;
};

/**
 * How the pane's conversation is known:
 * - `verified`: the pane is bound to its transcript by the process itself
 *   (runtime receipt, resume id, open file);
 * - `unavailable`: the pane has no transcript to show: none is indexed yet,
 *   the process names none, or it is a Codex pane (always a terminal; Codex
 *   conversations are the tasks under `/api/dodo/codex-tasks`).
 */
export type DodoTranscriptState = 'verified' | 'unavailable';

export type DodoTakeoverSession = {
  id: string;
  provider: DodoProvider;
  title: string;
  alias: string | null;
  projectPath: string;
  branch: string;
  status: DodoSessionStatus;
  /**
   * Background tasks the agent's ended turn waits on (status `RUN`, prompt
   * idle); 0 otherwise. Claude Code resumes the agent when each one ends.
   */
  backgroundTasks: number;
  tmux: DodoTmuxCoordinate;
  generation: DodoProcessGeneration;
  activeForegroundProcess: string;
  lineageVerified: boolean;
  transcriptAvailable: boolean;
  transcript: DodoTranscriptState;
  hookPreview?: string;
  pendingPrompt: DodoPendingPrompt | null;
  /**
   * `unrecognized-prompt`: the screen looks like the agent waits on a menu or
   * yes/no question that no parser recognized. The phone then points the user
   * to the raw terminal instead of leaving them stuck.
   */
  attention: 'unrecognized-prompt' | null;
  /** Size of the tmux window holding the pane, for rendering the full terminal 1:1. */
  windowSize: {
    cols: number;
    rows: number;
    paneCols?: number;
    paneRows?: number;
    windowPanes?: number;
  } | null;
  updatedAt: string;
  latestSeq: number;
  summary: string;
  model?: string | null;
};

function extractLatestClaudeModel(
  messages: readonly {
    timestamp?: string;
    model?: string;
    isLocalCommand?: boolean;
    commandName?: string;
    commandArgs?: string;
  }[],
): { model: string; timestampMs: number } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    const parsedTime = Date.parse(msg.timestamp ?? '');
    const timestampMs = Number.isFinite(parsedTime) ? parsedTime : 0;
    if (msg.isLocalCommand && msg.commandName === '/model' && typeof msg.commandArgs === 'string') {
      const arg = msg.commandArgs.trim();
      if (arg) return { model: arg, timestampMs };
    }
    if (typeof msg.model === 'string' && msg.model.trim() && !msg.model.trim().startsWith('<')) {
      return { model: msg.model.trim(), timestampMs };
    }
  }
  return null;
}

type HttpError = Error & { statusCode?: number; code?: string };

let cachedTmuxBinaryAvailable: boolean | null = null;

async function isHostTmuxAvailable(): Promise<boolean> {
  if (cachedTmuxBinaryAvailable !== null) return cachedTmuxBinaryAvailable;
  try {
    await execFileAsync('tmux', ['-V'], { timeout: 1_500 });
    cachedTmuxBinaryAvailable = true;
  } catch {
    cachedTmuxBinaryAvailable = false;
  }
  return cachedTmuxBinaryAvailable;
}

function tmuxUnavailableError(): HttpError {
  const error: HttpError = new Error('tmux is not installed on this host, so there are no agent sessions to take over.');
  error.statusCode = 503;
  error.code = 'TMUX_UNAVAILABLE';
  return error;
}

const DEFAULT_PAGE_SIZE = 100;

export type TranscriptPage = {
  messages: MobileTurn[];
  hasMore: boolean;
  total: number;
  /** The `before` message no longer exists (e.g. the transcript was compacted). */
  cursorLost: boolean;
};

/**
 * Cursor paging over the normalized transcript: the newest `limit` messages,
 * or the `limit` messages strictly older than `before`. Unlike an offset from
 * the end, a message id stays put while new messages are appended.
 */
export function sliceTranscriptPage(
  normalized: readonly NormalizedMessage[],
  options: { limit: number; before: string | null },
): TranscriptPage {
  const page = sliceHistoryPage(normalized, options);
  return { ...page, messages: toMobileTurns(page.messages) };
}
const MAX_PAGE_SIZE = 300;

async function readWindowSize(tmux: { socketPath: string; paneId: string }): Promise<DodoTakeoverSession['windowSize']> {
  const result = await runTmux([
    '-S',
    tmux.socketPath,
    'display-message',
    '-p',
    '-t',
    tmux.paneId,
    '#{window_width}\t#{window_height}\t#{pane_width}\t#{pane_height}\t#{window_panes}',
  ]);
  const [cols, rows, paneCols, paneRows, windowPanes] = result.code === 0
    ? result.output.trim().split('\t').map(Number)
    : [];
  if (!cols || !rows || cols <= 0 || rows <= 0) return null;
  return {
    cols,
    rows,
    ...(paneCols && paneCols > 0 ? { paneCols } : {}),
    ...(paneRows && paneRows > 0 ? { paneRows } : {}),
    ...(windowPanes && windowPanes > 0 ? { windowPanes } : {}),
  };
}

/** Validates a raw-input request body: optional literal text and allowlisted key names. */
export function parseRawInput(body: unknown): { text?: string; keys: TmuxRawKey[] } | null {
  if (!body || typeof body !== 'object') return null;
  const { text, keys } = body as { text?: unknown; keys?: unknown };
  if (text !== undefined && (typeof text !== 'string' || text.length > 4_000)) return null;
  if (keys !== undefined && (!Array.isArray(keys) || keys.length > 32 || !keys.every(isTmuxRawKey))) return null;
  const keyList = (keys ?? []) as TmuxRawKey[];
  if (!text && keyList.length === 0) return null;
  return { ...(text ? { text } : {}), keys: keyList };
}

/** Option numbers chosen on the phone: 1-based, 0 alone means cancel. */
export function parseChoices(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) return null;
  if (!value.every((choice) => Number.isSafeInteger(choice) && choice >= 0 && choice <= 64)) return null;
  const choices = value as number[];
  if (choices.includes(0) && choices.length > 1) return null;
  return [...new Set(choices)];
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** Transcript writes are bursty; coalesce them into one push per window. */
export const TRANSCRIPT_PUSH_DEBOUNCE_MS = 400;

/**
 * Pushes a content-free `transcript_changed` event whenever a Claude or Codex
 * transcript changes, so open phones refetch the active conversation.
 * Returns a stop function.
 */
export function startDodoTranscriptPush(
  wss: WebSocketServer,
  subscribe: typeof onTranscriptChanged = onTranscriptChanged,
  debounceMs = TRANSCRIPT_PUSH_DEBOUNCE_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = subscribe(() => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      broadcastDodoEvent(wss, { event: 'transcript_changed' });
    }, debounceMs);
    timer.unref?.();
  });
  return () => {
    if (timer) clearTimeout(timer);
    timer = null;
    unsubscribe();
  };
}

function broadcastDodoEvent(wss: WebSocketServer | undefined, payload: Record<string, unknown>): void {
  if (!wss) return;
  const serialized = JSON.stringify({
    kind: 'dodo_event',
    timestamp: new Date().toISOString(),
    ...payload,
  });
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      try {
        client.send(serialized);
      } catch {
        // Ignore transient send error on closing socket
      }
    }
  }
}

function sendError(res: express.Response, error: unknown, fallbackCode: string, fallbackMessage: string): void {
  const status = Number((error as HttpError)?.statusCode) || 400;
  res.status(status).json({
    error: error instanceof Error ? error.message : fallbackMessage,
    code: (error as HttpError)?.code ?? fallbackCode,
  });
}

/**
 * Display title priority: explicit pane `@dodomux_alias` > non-numeric tmux
 * session name > working directory basename > provider + pane id.
 */
export function sessionTitle(
  tmuxName: string | undefined,
  cwd: string | undefined,
  provider: DodoProvider,
  paneId: string,
  alias?: string | null,
): string {
  const trimmedAlias = typeof alias === 'string' ? alias.trim() : '';
  if (trimmedAlias) return trimmedAlias;
  const folder = cwd ? cwd.replace(/\/+$/, '').split('/').pop() : '';
  if (tmuxName && !/^\d+$/.test(tmuxName)) return tmuxName;
  if (folder) return folder;
  return tmuxName || `${provider} (${paneId})`;
}

type HostSessionEntry = {
  summary: DodoTakeoverSession;
  rawScreen: string;
  /** App-facing session id of the verified transcript, never sent to clients. */
  appSessionId: string | null;
};

/**
 * Everything the phone API reads from the host. Tests replace these; the
 * defaults are the real tmux-backed services.
 */
export type DodoTakeoverDeps = {
  isHostTmuxAvailable: () => Promise<boolean>;
  discover: typeof getExternalCliSessionsDetailedFresh;
  assertFreshTarget: typeof assertFreshExternalTmuxTarget;
  capturePane: typeof captureTmuxPane;
  readWindowSize: typeof readWindowSize;
  readGitBranch: typeof readGitBranch;
  readPrompt: typeof getTmuxInteractivePrompt;
  readClaudeStatus: typeof readClaudeStatus;
  resolveActivity: typeof resolveExternalSessionActivity;
  fetchHistoryPage: typeof sessionsService.fetchHistoryPage;
  fetchToolResult: typeof sessionsService.fetchToolResult;
  fetchMessageImages: typeof sessionsService.fetchMessageImages;
  discoverSkills: typeof discoverSessionSkills;
  sendText: typeof sendToTmuxPane;
  sendTurn: typeof sendTurnToTmuxPane;
  sendRawInput: typeof sendTmuxRawInput;
  setAlias: typeof setTmuxPaneAlias;
  stopAgentProcess: typeof stopAgentProcessInPane;
  killPane: typeof killTmuxPane;
  killSession: typeof killTmuxSession;
  answerPrompt: typeof answerTmuxInteractivePrompt;
  submitCustomResponse: typeof submitTmuxInteractiveCustomResponse;
  claudeModels: ClaudeModelCatalogService;
  uploadRootDir: string;
};

const defaultDeps: DodoTakeoverDeps = {
  isHostTmuxAvailable,
  discover: getExternalCliSessionsDetailedFresh,
  assertFreshTarget: assertFreshExternalTmuxTarget,
  capturePane: captureTmuxPane,
  readWindowSize,
  readGitBranch,
  readPrompt: getTmuxInteractivePrompt,
  readClaudeStatus,
  resolveActivity: resolveExternalSessionActivity,
  fetchHistoryPage: (sessionId, options) => sessionsService.fetchHistoryPage(sessionId, options),
  fetchToolResult: (sessionId, toolId) => sessionsService.fetchToolResult(sessionId, toolId),
  fetchMessageImages: (sessionId, messageId) => sessionsService.fetchMessageImages(sessionId, messageId),
  discoverSkills: (options) => discoverSessionSkills(options),
  sendText: sendToTmuxPane,
  sendTurn: sendTurnToTmuxPane,
  sendRawInput: sendTmuxRawInput,
  setAlias: setTmuxPaneAlias,
  stopAgentProcess: stopAgentProcessInPane,
  killPane: killTmuxPane,
  killSession: killTmuxSession,
  answerPrompt: answerTmuxInteractivePrompt,
  submitCustomResponse: submitTmuxInteractiveCustomResponse,
  claudeModels: claudeModelCatalogService,
  uploadRootDir: defaultDodoUploadRoot(),
};

type HostSessionScan = {
  /** False when tmux/ps could not be read: the sessions are unknown, not gone. */
  ok: boolean;
  sessions: DodoTakeoverSession[];
  byId: Map<string, HostSessionEntry>;
};

/**
 * Discovers the agent panes and reads each one's screen, prompt and transcript
 * state. With `onlyId`, only that pane is verified and captured: refreshing
 * one session never touches the others.
 */
async function scanHostSessions(deps: DodoTakeoverDeps, onlyId?: string): Promise<HostSessionScan> {
  const detailed = await deps.discover();

  const byId = new Map<string, HostSessionEntry>();
  if (!detailed.ok) {
    return { ok: false, sessions: [], byId };
  }

  for (const ext of detailed.sessions) {
    if (ext.kind !== 'claude' && ext.kind !== 'codex') continue;
    if (ext.connectionIssue || !ext.agentPid || !ext.startedAtMs) continue;
    const provider: DodoProvider = ext.kind;

    const id = dodoSessionId(ext.tmux);
    if (onlyId !== undefined && id !== onlyId) continue;

    let rawScreen = '';
    let pendingPrompt: DodoPendingPrompt | null = null;
    let screenHasPrompt = false;
    let live: ClaudeRuntimeStatus | null = null;
    let hookPreview: string | undefined;
    let windowSize: DodoTakeoverSession['windowSize'] = null;
    try {
      const verified = await deps.assertFreshTarget(ext.tmux, {
        pid: ext.agentPid,
        startedAtMs: ext.startedAtMs,
      });
      rawScreen = await deps.capturePane(verified);
      windowSize = await deps.readWindowSize(verified.tmux);
      // The prompt is parsed from the screen captured above, not a second capture.
      const prompt = await deps.readPrompt(verified, undefined, rawScreen);
      if (provider === 'claude' && verified.providerSessionId === ext.providerSessionId) {
        live = await deps.readClaudeStatus(verified);
      }
      screenHasPrompt = Boolean(prompt);
      if (prompt) {
        pendingPrompt = {
          id: prompt.id,
          kind: prompt.kind,
          title: prompt.title,
          question: prompt.question,
          body: prompt.body,
          options: prompt.options,
          multiSelect: prompt.multiSelect,
          checkedChoiceNumbers: prompt.checkedChoiceNumbers ?? [],
          customOptionNumber: prompt.customOptionNumber,
        };
      }
    } catch {
      // Fall back cleanly if pane changed mid-scan
    }

    if (live?.status === 'waiting') {
      const input = claudeHooks.store.read(live.identity);
      const channel = currentClaudeChannel(live);
      if (channel && (!pendingPrompt || pendingPrompt.kind === 'approval')) {
        pendingPrompt = {
          id: channel.id, kind: 'approval', title: 'Bash', question: 'Bash', toolDetail: channel.command,
          body: null, options: [{ label: 'Allow once' }, { label: 'Deny' }],
          multiSelect: false, checkedChoiceNumbers: [], customOptionNumber: null,
        };
        screenHasPrompt = true;
      } else if (input && pendingPrompt) {
        pendingPrompt = enrichClaudePrompt(pendingPrompt, input);
        pendingPrompt.id = waitId(live.identity, pendingPrompt.id);
      } else if (input && onlyId) {
        hookPreview = readOnlyPrompt(input);
      }
    }
    const attention: DodoTakeoverSession['attention'] =
      !screenHasPrompt && (live?.status === 'waiting' || (rawScreen && looksLikeInteractivePrompt(rawScreen))) ? 'unrecognized-prompt' : null;

    // Activity and the app session come from the transcript the pane's own
    // process names. A pane without one stays `unavailable`.
    let transcript: DodoTranscriptState = 'unavailable';
    let appSessionId: string | null = null;
    let activity: DodoSessionStatusInput['activity'];
    let terminalOutcome: DodoSessionStatusInput['terminalOutcome'];
    let backgroundTasks: number | undefined;
    if (provider === 'claude' && hasVerifiedTranscriptBinding(ext)) {
      try {
        const resolution = await deps.resolveActivity(ext);
        appSessionId = resolution.appSession?.session_id ?? null;
        if (resolution.status === 'resolved') {
          activity = resolution.activity;
          terminalOutcome = resolution.terminalOutcome;
          backgroundTasks = resolution.backgroundTasks;
        }
      } catch {
        appSessionId = null;
      }
      transcript = appSessionId ? 'verified' : 'unavailable';
    }

    const paneAlias = typeof ext.alias === 'string' && ext.alias.trim() ? ext.alias.trim() : null;
    const branch = await deps.readGitBranch(ext.cwd).catch(() => '');
    const statusInput: DodoSessionStatusInput = {
      pendingPrompt: screenHasPrompt || attention !== null,
      activity: live?.status === 'busy' && terminalOutcome !== 'failed' ? 'running' : activity,
      terminalOutcome,
      backgroundTasks,
    };
    const summary: DodoTakeoverSession = {
      id,
      provider,
      title: sessionTitle(ext.tmuxName, ext.cwd, provider, ext.tmux.paneId, paneAlias),
      alias: paneAlias,
      projectPath: ext.cwd || '~',
      branch,
      status: mapSessionStatus(statusInput),
      backgroundTasks: backgroundWaitCount(statusInput),
      tmux: {
        socketPath: ext.tmux.socketPath,
        sessionId: ext.tmux.sessionId,
        windowId: ext.tmux.windowId,
        paneId: ext.tmux.paneId,
        sessionName: ext.tmuxName || ext.tmux.paneId,
      },
      generation: {
        pid: ext.agentPid,
        startedAtMs: ext.startedAtMs,
      },
      activeForegroundProcess: ext.kind,
      lineageVerified: true,
      transcriptAvailable: transcript === 'verified',
      transcript,
      pendingPrompt,
      ...(hookPreview ? { hookPreview } : {}),
      attention,
      windowSize,
      updatedAt: new Date().toISOString(),
      latestSeq: 0,
      summary: pendingPrompt ? pendingPrompt.title : summarizeScreenTail(rawScreen),
    };

    byId.set(id, { summary, rawScreen, appSessionId });
  }

  return {
    ok: true,
    sessions: [...byId.values()].map((entry) => entry.summary),
    byId,
  };
}

function discoveryUnavailableError(): HttpError {
  const error: HttpError = new Error('The tmux sessions could not be read just now; their state is unknown.');
  error.statusCode = 503;
  error.code = 'DISCOVERY_UNAVAILABLE';
  return error;
}

export function createDodoTakeoverRouter(overrides: Partial<DodoTakeoverDeps> = {}): express.Router {
  const deps: DodoTakeoverDeps = { ...defaultDeps, ...overrides };
  const router = express.Router();
  const switchedModels = new Map<string, { model: string; atMs: number }>();

  const generationModelKey = (id: string, generation: DodoProcessGeneration): string =>
    `${id}:${generation.pid}:${generation.startedAtMs}`;

  const requireHostTmux = async (): Promise<void> => {
    if (!(await deps.isHostTmuxAvailable())) throw tmuxUnavailableError();
  };

  /**
   * The freshly verified pane an action is for. The session in the URL, the
   * pane in the body and the agent's process generation must all name the
   * same target, or nothing is sent.
   */
  const verifyActionTarget = async (req: express.Request) => {
    await requireHostTmux();
    const verified = await deps.assertFreshTarget(req.body?.tmux, req.body?.generation);
    if (dodoSessionId(verified.tmux) !== req.params.id) {
      throw new AppError('The request names a different tmux pane than the session it was sent to.', {
        code: 'SESSION_TARGET_MISMATCH',
        statusCode: 409,
      });
    }
    return verified;
  };

  const verifyConversation = async (req: express.Request) => {
    const target = await verifyActionTarget(req);
    // Messages and prompt answers are typed for the agent whose screens
    // DodoMux reads. A Codex pane takes raw terminal input only.
    if (target.kind !== 'claude') {
      throw new AppError('This pane is a terminal. Use the terminal, or the Codex tab for Codex tasks.', {
        code: 'PANE_IS_TERMINAL_ONLY', statusCode: 409,
      });
    }
    return target;
  };

  router.get('/sessions', async (_req, res) => {
    try {
      if (!(await deps.isHostTmuxAvailable())) {
        return res.json({
          tmuxRuntime: 'unavailable',
          discovery: 'ok',
          sessions: [],
          serverTime: new Date().toISOString(),
        });
      }
      const hostResult = await scanHostSessions(deps);
      res.json({
        tmuxRuntime: 'host',
        // 'unavailable': the scan failed, so an empty list does not mean "no sessions".
        discovery: hostResult.ok ? 'ok' : 'unavailable',
        sessions: hostResult.sessions,
        serverTime: new Date().toISOString(),
      });
    } catch (error) {
      console.error('Failed to list DodoMux sessions:', error);
      res.status(500).json({ error: 'Failed to read tmux sessions.', code: 'TMUX_READ_FAILED' });
    }
  });

  router.get('/sessions/:id/detail', async (req, res) => {
    try {
      await requireHostTmux();
      const limit = clampInteger(req.query.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
      const before = typeof req.query.before === 'string' && req.query.before ? req.query.before : null;
      const hostResult = await scanHostSessions(deps, req.params.id);
      if (!hostResult.ok) throw discoveryUnavailableError();
      const item = hostResult.byId.get(req.params.id);
      if (!item) {
        return res.status(404).json({ error: 'tmux pane session not found.', code: 'SESSION_NOT_FOUND' });
      }

      let page: TranscriptPage = { messages: [], hasMore: false, total: 0, cursorLost: false };
      let detectedModel: { model: string; timestampMs: number } | null = null;
      if (item.summary.transcript === 'verified' && item.appSessionId) {
        try {
          const history = await deps.fetchHistoryPage(item.appSessionId, { limit, before });
          if (!before) {
            detectedModel = extractLatestClaudeModel(history.messages);
            if (detectedModel) deps.claudeModels.noteObservedModel(detectedModel.model);
          }
          page = { ...history, messages: toMobileTurns(history.messages) };
        } catch {
          // Unreadable transcript -> the UI falls back to CLI output.
        }
      }

      const cachedSwitch = switchedModels.get(generationModelKey(req.params.id, item.summary.generation));
      const detected = detectedModel;
      let activeModel = detected?.model ?? null;
      if (cachedSwitch) {
        // The phone's last switch stands until the transcript shows a later
        // model other than the one that switch runs (`opus` and `default` can
        // run the same id; keep the one chosen).
        const switchStands = !detected
          || cachedSwitch.atMs >= detected.timestampMs
          || (await deps.claudeModels.get()).models.some(
            (entry) => entry.value === cachedSwitch.model && entry.resolvedModel === detected.model,
          );
        if (switchStands) activeModel = cachedSwitch.model;
      }
      const sessionWithModel: DodoTakeoverSession =
        activeModel !== null ? { ...item.summary, model: activeModel } : item.summary;

      res.json({
        session: sessionWithModel,
        ...page,
        // The live screen only belongs to the newest page.
        cliOutput: before ? undefined : item.rawScreen,
      });
    } catch (error) {
      sendError(res, error, 'DETAIL_UNAVAILABLE', 'Failed to load session detail.');
    }
  });

  // An image a tool returned to the agent (Claude's Read of an image, MCP
  // screenshots, Codex's view_image). Served only from the pane's verified
  // transcript, and only as the embedded raster bytes: never a file on disk.
  router.get('/sessions/:id/tool-images/:toolId/:index', async (req, res) => {
    try {
      const { toolId } = req.params;
      if (!/^[\w.:-]{1,200}$/.test(toolId) || !/^\d{1,3}$/.test(req.params.index)) {
        return res.status(400).json({ error: 'Invalid image reference.', code: 'INVALID_TOOL_IMAGE' });
      }
      await requireHostTmux();
      const hostResult = await scanHostSessions(deps, req.params.id);
      if (!hostResult.ok) throw discoveryUnavailableError();
      const item = hostResult.byId.get(req.params.id);
      if (!item || item.summary.transcript !== 'verified' || !item.appSessionId) {
        return res.status(404).json({ error: 'No verified transcript for this pane.', code: 'TOOL_IMAGE_UNAVAILABLE' });
      }
      const { toolResult } = await deps.fetchToolResult(item.appSessionId, toolId);
      const image = toolResult.images?.[Number.parseInt(req.params.index, 10)];
      const decoded = image ? decodeToolImage(image) : null;
      if (!decoded) {
        return res.status(404).json({ error: 'Image not found.', code: 'TOOL_IMAGE_UNAVAILABLE' });
      }
      res.set({
        'Content-Type': decoded.mediaType,
        'Content-Disposition': 'inline',
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
      });
      res.send(decoded.bytes);
    } catch (error) {
      sendError(res, error, 'TOOL_IMAGE_UNAVAILABLE', 'Could not load the image.');
    }
  });

  router.post('/sessions/:id/files', async (req, res) => {
    try {
      const target = await verifyConversation(req);
      const { expectedRoot, directory, page } = req.body;
      res.json(await listWorkspaceFiles(target.cwd, expectedRoot, directory, page));
    } catch (error) {
      sendError(res, error, 'DIRECTORY_UNAVAILABLE', 'Directory unavailable.');
    }
  });

  // Read-only skill and built-in command catalog for the active session's agent
  // and workspace. Host filesystem paths are never returned.
  router.get('/sessions/:id/skills', async (req, res) => {
    try {
      await requireHostTmux();
      const hostResult = await scanHostSessions(deps, req.params.id);
      if (!hostResult.ok) throw discoveryUnavailableError();
      const item = hostResult.byId.get(req.params.id);
      if (!item) {
        return res.status(404).json({ error: 'tmux pane session not found.', code: 'SESSION_NOT_FOUND' });
      }
      // The catalog feeds the conversation composer, which only Claude panes have.
      const skills: DodoSkillItem[] = item.summary.provider === 'claude'
        ? await deps.discoverSkills({
          provider: 'claude',
          projectPath: item.summary.projectPath === '~' ? null : item.summary.projectPath,
        })
        : [];
      res.json({ skills });
    } catch (error) {
      sendError(res, error, 'SKILLS_UNAVAILABLE', 'Failed to discover skills.');
    }
  });

  // An image the user attached to a prompt. Served only from a verified
  // transcript (inline base64 or a controlled DodoMux upload path), checked as
  // raster bytes.
  router.get('/sessions/:id/message-images/:messageId/:index', async (req, res) => {
    try {
      const { messageId } = req.params;
      if (!/^[\w.:-]{1,200}$/.test(messageId) || !/^\d{1,3}$/.test(req.params.index)) {
        return res.status(400).json({ error: 'Invalid image reference.', code: 'INVALID_MESSAGE_IMAGE' });
      }
      await requireHostTmux();
      const hostResult = await scanHostSessions(deps, req.params.id);
      if (!hostResult.ok) throw discoveryUnavailableError();
      const item = hostResult.byId.get(req.params.id);
      if (!item || item.summary.transcript !== 'verified' || !item.appSessionId) {
        return res.status(404).json({ error: 'No verified transcript for this pane.', code: 'MESSAGE_IMAGE_UNAVAILABLE' });
      }
      const attachments = await deps.fetchMessageImages(item.appSessionId, messageId);
      const attachment = attachments[Number.parseInt(req.params.index, 10)];
      const decoded = readUserTurnImage(attachment);
      if (!decoded) {
        return res.status(404).json({ error: 'Image not found.', code: 'MESSAGE_IMAGE_UNAVAILABLE' });
      }
      res.set({
        'Content-Type': decoded.mediaType,
        'Content-Disposition': 'inline',
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
      });
      res.send(decoded.bytes);
    } catch (error) {
      sendError(res, error, 'MESSAGE_IMAGE_UNAVAILABLE', 'Could not load the image.');
    }
  });

  // Inject user instruction and/or verified raster images into verified tmux pane
  router.post('/sessions/:id/send', async (req, res) => {
    try {
      const text = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      const validatedImages = validateIncomingImages(req.body?.images);
      if (!text && validatedImages.length === 0) {
        return res.status(400).json({ error: 'Instruction message cannot be empty.', code: 'EMPTY_MESSAGE' });
      }
      const verifiedTarget = await verifyConversation(req);
      if (validatedImages.length > 0) {
        const imagePaths = await persistValidatedImages(req.params.id, validatedImages, deps.uploadRootDir);
        await deps.sendTurn(await verifyConversation(req), { message: text, imagePaths });
      } else {
        await deps.sendText(verifiedTarget, text);
      }
      const freshScreen = await deps.capturePane(verifiedTarget);
      broadcastDodoEvent(req.app.locals.wss, {
        event: 'session_updated',
        sessionId: req.params.id,
      });
      res.json({ ok: true, cliOutput: freshScreen });
    } catch (error) {
      sendError(res, error, 'SEND_REJECTED', 'Failed to send to tmux pane.');
    }
  });

  // The models Claude Code offers in its `/model` picker, read from the
  // installed Claude Code and cached; the long-standing aliases when it cannot be asked.
  router.get('/claude/models', async (_req, res) => {
    try {
      res.json(await deps.claudeModels.get());
    } catch (error) {
      sendError(res, error, 'MODELS_UNAVAILABLE', 'Failed to list Claude models.');
    }
  });

  // Switch the active Claude Code session's model with `/model <value>` when
  // the verified pane is idle. Only a value from the model list is typed.
  router.post('/sessions/:id/model', async (req, res) => {
    try {
      const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
      if (!isClaudeModelValue(rawModel) || !allowedClaudeModelValues(await deps.claudeModels.get()).has(rawModel)) {
        return res.status(400).json({ error: 'Unsupported Claude model.', code: 'INVALID_MODEL' });
      }
      const verifiedTarget = await verifyConversation(req);
      const hostResult = await scanHostSessions(deps, req.params.id);
      if (!hostResult.ok) throw discoveryUnavailableError();
      const item = hostResult.byId.get(req.params.id);
      if (!item) {
        return res.status(404).json({ error: 'tmux pane session not found.', code: 'SESSION_NOT_FOUND' });
      }
      // While the agent only waits on background tasks its prompt is idle.
      const idle = item.summary.status === 'READY' || item.summary.backgroundTasks > 0;
      if (!idle || item.summary.pendingPrompt || item.summary.attention) {
        return res.status(409).json({
          error: 'Model can only be changed while the session is idle.',
          code: 'MODEL_SWITCH_BUSY',
        });
      }
      await deps.sendText(verifiedTarget, `/model ${rawModel}`);
      const key = generationModelKey(req.params.id, verifiedTarget.process);
      switchedModels.set(key, { model: rawModel, atMs: Date.now() });
      if (switchedModels.size > 64) {
        const oldestKey = switchedModels.keys().next().value;
        if (oldestKey) switchedModels.delete(oldestKey);
      }
      const freshScreen = await deps.capturePane(verifiedTarget);
      broadcastDodoEvent(req.app.locals.wss, {
        event: 'session_updated',
        sessionId: req.params.id,
      });
      res.json({ ok: true, model: rawModel, cliOutput: freshScreen });
    } catch (error) {
      sendError(res, error, 'MODEL_SWITCH_REJECTED', 'Could not switch Claude model.');
    }
  });

  // Answer the menu currently on screen: approvals, plan confirmations and questions.
  router.post('/sessions/:id/prompt', async (req, res) => {
    try {
      const promptId = typeof req.body?.promptId === 'string' ? req.body.promptId : '';
      const choices = parseChoices(req.body?.choices);
      if (!promptId || !choices) {
        return res.status(400).json({
          error: 'promptId and choices (option numbers, 0 = cancel) are required.',
          code: 'INVALID_PROMPT_INPUT',
        });
      }
      const verifiedTarget = await verifyConversation(req);
      if (promptId.startsWith('channel.')) {
        const result = await answerClaudeChannel(verifiedTarget, promptId, choices);
        broadcastDodoEvent(req.app.locals.wss, { event: 'session_updated', sessionId: req.params.id });
        return res.json({ ok: true, action: result.action });
      }
      const result = await deps.answerPrompt(verifiedTarget, await resolveClaudeMenu(verifiedTarget, promptId), choices);
      const freshScreen = await deps.capturePane(verifiedTarget);
      broadcastDodoEvent(req.app.locals.wss, { event: 'session_updated', sessionId: req.params.id });
      res.json({ ok: true, action: result.action, cliOutput: freshScreen });
    } catch (error) {
      sendError(res, error, 'PROMPT_REJECTED', 'Could not answer the prompt.');
    }
  });

  // Free-text answer after choosing the prompt's "type your own" option.
  router.post('/sessions/:id/prompt/custom', async (req, res) => {
    try {
      const promptId = typeof req.body?.promptId === 'string' ? req.body.promptId : '';
      const message = typeof req.body?.message === 'string' ? req.body.message : '';
      if (!promptId || !message.trim()) {
        return res.status(400).json({ error: 'promptId and message are required.', code: 'INVALID_PROMPT_INPUT' });
      }
      const verifiedTarget = await verifyConversation(req);
      await deps.submitCustomResponse(verifiedTarget, await resolveClaudeMenu(verifiedTarget, promptId), message);
      const freshScreen = await deps.capturePane(verifiedTarget);
      broadcastDodoEvent(req.app.locals.wss, { event: 'session_updated', sessionId: req.params.id });
      res.json({ ok: true, cliOutput: freshScreen });
    } catch (error) {
      sendError(res, error, 'PROMPT_REJECTED', 'Could not send the answer.');
    }
  });

  // Raw terminal input: literal text and allowlisted keys for the exact,
  // freshly verified agent pane. This path never depends on parsing.
  router.post('/sessions/:id/input', async (req, res) => {
    try {
      const parsed = parseRawInput(req.body);
      if (!parsed) {
        return res.status(400).json({ error: 'Send text and/or up to 32 known keys.', code: 'INVALID_TMUX_RAW_INPUT' });
      }
      const verifiedTarget = await verifyActionTarget(req);
      await deps.sendRawInput(verifiedTarget, parsed);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error, 'INPUT_REJECTED', 'Could not send input to the terminal.');
    }
  });

  // Persist or clear the pane-scoped `@dodomux_alias` (with optional single-pane session rename).
  router.put('/sessions/:id/alias', async (req, res) => {
    try {
      const verifiedTarget = await verifyActionTarget(req);
      const syncTmuxSessionName = req.body?.syncTmuxSessionName === true;
      const result = await deps.setAlias(verifiedTarget, req.body?.alias ?? null, { syncTmuxSessionName });
      req.app.locals.discoveryCollector?.forceRefresh?.();
      broadcastDodoEvent(req.app.locals.wss, { event: 'session_updated', sessionId: req.params.id });
      res.json({ ok: true, ...result });
    } catch (error) {
      sendError(res, error, 'ALIAS_REJECTED', 'Could not update session alias.');
    }
  });

  // Controlled session termination: stop agent process only, kill this pane, or
  // kill the whole tmux session (explicitly confirmed if other panes exist).
  router.post('/sessions/:id/close', async (req, res) => {
    try {
      const mode = req.body?.mode;
      if (mode !== 'stop-agent' && mode !== 'kill-pane' && mode !== 'kill-session') {
        return res.status(400).json({
          error: 'mode must be one of stop-agent, kill-pane, or kill-session.',
          code: 'INVALID_CLOSE_MODE',
        });
      }
      const verifiedTarget = await verifyActionTarget(req);
      if (mode === 'stop-agent') {
        await deps.stopAgentProcess(verifiedTarget);
      } else if (mode === 'kill-pane') {
        await deps.killPane(verifiedTarget);
      } else {
        await deps.killSession(verifiedTarget, undefined, {
          allowOtherPanes: req.body?.allowOtherPanes === true,
        });
      }
      req.app.locals.discoveryCollector?.forceRefresh?.();
      broadcastDodoEvent(req.app.locals.wss, { event: 'session_updated', sessionId: req.params.id });
      res.json({ ok: true, mode });
    } catch (error) {
      const errWithDetails = error as HttpError & { details?: { otherPanes?: unknown } };
      if (errWithDetails?.code === 'TMUX_SESSION_HAS_OTHER_PANES') {
        const otherPanes = typeof errWithDetails.details?.otherPanes === 'number'
          ? errWithDetails.details.otherPanes
          : undefined;
        return res.status(409).json({
          error: errWithDetails.message,
          code: 'TMUX_SESSION_HAS_OTHER_PANES',
          ...(otherPanes !== undefined ? { otherPanes } : {}),
        });
      }
      sendError(res, error, 'CLOSE_REJECTED', 'Could not close the tmux session.');
    }
  });

  return router;
}
