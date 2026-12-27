import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';


import { getConnection } from '@/modules/database/index.js';
import type { LLMProvider } from '@/shared/types.js';

import type { ExternalCliSession } from './external-cli-sessions.service.js';
import { hasVerifiedTranscriptBinding } from './external-cli-sessions/contracts-and-resume.js';
import { recordHostCommand } from './host-command-metrics.service.js';
import { transcriptChangeVersion } from './transcript-change.service.js';

export type ExternalSessionActivity = 'running' | 'waiting_user' | 'asking_user' | 'unknown';
export type ExternalSessionTerminalOutcome = 'reply_ready' | 'failed' | 'none' | 'unknown';
export type ExternalSessionDisplayActivity = ExternalSessionActivity | 'error';

export type ExternalSessionActivityEvidence = {
  activity: ExternalSessionActivity;
  terminalOutcome: ExternalSessionTerminalOutcome;
  /**
   * Background tasks (shell commands, agents, Monitor watches) started since the
   * latest human prompt that have not ended. Claude Code wakes the agent when
   * each one ends, so an ended turn with pending tasks is not finished work.
   * Absent when there are none.
   */
  backgroundTasks?: number;
  /**
   * Opaque, provider-scoped hashes for monitor cursors and diagnostics. They
   * never contain transcript content, database paths, or provider session IDs.
   */
  evidenceCursor: string;
  evidenceDigest: string;
};

export type ExternalSessionActivityEvidenceReadResult =
  | { status: 'resolved'; evidence: ExternalSessionActivityEvidence }
  | {
    status: 'unavailable';
    activity: 'unknown';
    reasonCode: ExternalSessionActivityUnavailableReasonCode;
  };

export type ExternalSessionParsedActivityEvidence = Pick<
  ExternalSessionActivityEvidence,
  'activity' | 'terminalOutcome' | 'backgroundTasks'
>;

export type ExternalSessionActivityParseOptions = {
  /**
   * Start time of the agent process that writes the transcript. Background
   * tasks started before it ended with the previous process.
   */
  agentStartedAtMs?: number;
};
export type ExternalSessionActivityUnavailableReasonCode =
  | 'unsupported_session_kind'
  | 'provider_session_id_unavailable'
  | 'app_session_lookup_unavailable'
  | 'app_session_unavailable'
  | 'transcript_path_unavailable'
  | 'transcript_read_unavailable';

export type ExternalSessionActivityReadResult =
  | { status: 'resolved'; activity: ExternalSessionActivity }
  | {
    status: 'unavailable';
    activity: 'unknown';
    reasonCode: ExternalSessionActivityUnavailableReasonCode;
  };

export type ExternalTranscriptEndedReadResult =
  | { status: 'resolved'; transcriptEnded: boolean }
  | {
    status: 'unavailable';
    transcriptEnded: false;
    reasonCode: Extract<
      ExternalSessionActivityUnavailableReasonCode,
      'transcript_path_unavailable' | 'transcript_read_unavailable'
    >;
  };

export type ExternalSessionAppSession = {
  session_id: string;
  project_path: string | null;
  custom_name: string | null;
};

export type ExternalSessionActivityAppSession = ExternalSessionAppSession & {
  jsonl_path: string | null;
};

export type ExternalSessionActivityResolutionResult =
  | {
    status: 'resolved';
    activity: ExternalSessionActivity;
    terminalOutcome?: ExternalSessionTerminalOutcome;
    backgroundTasks?: number;
    /** Opaque evidence values; never transcript content, paths, or native IDs. */
    evidenceCursor?: string;
    evidenceDigest?: string;
    appSession: ExternalSessionAppSession | null;
    transcriptEnded: boolean;
  }
  | {
    status: 'unavailable';
    activity: 'unknown';
    reasonCode: ExternalSessionActivityUnavailableReasonCode;
    appSession: ExternalSessionAppSession | null;
    transcriptEnded: false;
  };

export function toExternalSessionDisplayActivity(
  resolution: ExternalSessionActivityResolutionResult,
): ExternalSessionDisplayActivity {
  return resolution.status === 'resolved' && resolution.terminalOutcome === 'failed'
    ? 'error'
    : resolution.activity;
}

export type ExternalSessionActivityResolverDependencies = {
  getAppSession?: (
    provider: LLMProvider,
    providerSessionId: string,
  ) => ExternalSessionActivityAppSession | null;
  readActivityEvidence?: (input: {
    kind: LLMProvider;
    providerSessionId: string | null | undefined;
    jsonlPath: string | null | undefined;
    agentStartedAtMs?: number;
  }) => Promise<ExternalSessionActivityEvidenceReadResult>;
  readTranscriptEnded?: (input: {
    kind: LLMProvider;
    jsonlPath: string | null | undefined;
  }) => Promise<ExternalTranscriptEndedReadResult>;
};

type JsonRecord = Record<string, unknown>;
type FileTail = {
  size: number;
  mtimeMs: number;
  digest: string;
  text: string;
};

const FILE_TAIL_BYTES = 128 * 1024;
const BACKGROUND_TASK_TAIL_BYTES = 512 * 1024;
const fileActivityCache = new Map<string, {
  size: number;
  mtimeMs: number;
  digest: string;
  activity: ExternalSessionActivity;
}>();

const asRecord = (value: unknown): JsonRecord | null => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : null
);

const readString = (value: unknown): string | null => (
  typeof value === 'string' && value.trim() ? value.trim() : null
);

const parseRecord = (value: unknown): JsonRecord | null => {
  if (typeof value !== 'string') {
    return asRecord(value);
  }
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
};

const parseJsonLines = (tailText: string): JsonRecord[] => {
  const records: JsonRecord[] = [];
  for (const line of tailText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = parseRecord(line);
    if (record) records.push(record);
  }
  return records;
};

const normalizeToolName = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '');

const isAskingToolName = (value: string): boolean => {
  const normalized = normalizeToolName(value);
  return normalized === 'ask'
    || normalized === 'askuserquestion'
    || normalized === 'requestuserinput'
    || normalized === 'requestuserinputasync'
    || normalized === 'question'
    || normalized === 'permissionrequest';
};

const collectToolNames = (value: unknown, names: string[], depth = 0): void => {
  if (depth > 6 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectToolNames(item, names, depth + 1);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  for (const key of ['name', 'tool', 'toolName']) {
    const name = readString(record[key]);
    if (name) names.push(name);
  }
  for (const nested of Object.values(record)) collectToolNames(nested, names, depth + 1);
};

const containsAskingTool = (value: unknown): boolean => {
  const names: string[] = [];
  collectToolNames(value, names);
  return names.some(isAskingToolName);
};

const containsToolCall = (value: unknown, depth = 0): boolean => {
  if (depth > 6 || value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.some((item) => containsToolCall(item, depth + 1));
  const record = asRecord(value);
  if (!record) return false;
  const type = readString(record.type)?.toLowerCase().replace(/_/g, '-');
  if (type === 'tool-use' || type === 'tool-call' || type === 'function-call' || type === 'custom-tool-call') {
    return true;
  }
  return Object.values(record).some((nested) => containsToolCall(nested, depth + 1));
};

type TurnEvidence = Pick<ExternalSessionParsedActivityEvidence, 'activity' | 'terminalOutcome'>;

const evidence = (
  activity: ExternalSessionActivity,
  terminalOutcome: ExternalSessionTerminalOutcome,
): TurnEvidence => ({ activity, terminalOutcome });

const isErrorRecord = (record: JsonRecord): boolean => (
  record.is_error === true
  || record.isError === true
  || readString(record.subtype)?.toLowerCase().includes('error') === true
  || readString(record.resultSubtype)?.toLowerCase().includes('error') === true
  || (record.error !== null && record.error !== undefined)
);

const isClaudeLocalCommandUserRecord = (record: JsonRecord, message: JsonRecord | null): boolean => {
  if (record.isMeta === true) return true;
  const content = typeof message?.content === 'string' ? message.content.trimStart() : '';
  return content.startsWith('<command-name>')
    || content.startsWith('<local-command-stdout>')
    || content.startsWith('<local-command-caveat>');
};

const contentParts = (message: JsonRecord | null): JsonRecord[] => (
  Array.isArray(message?.content)
    ? message.content.flatMap((part: unknown) => {
      const record = asRecord(part);
      return record ? [record] : [];
    })
    : []
);

const TASK_NOTIFICATION_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
const TASK_STOP_TOOLS = new Set(['taskstop', 'killshell', 'killbash']);
/** User rows that are not a prompt typed by a person. */
const NON_PROMPT_PREFIXES = [
  '<task-notification>',
  '<command-name>',
  '<local-command-stdout>',
  '<local-command-caveat>',
  '<system-reminder>',
  'Caveat:',
  '[Request interrupted',
] as const;

const tagText = (body: string, tag: string): string | null => {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body);
  return match ? readString(match[1]) : null;
};

/**
 * Task ids whose end a record reports. Claude Code writes the end of a
 * background task as a `<task-notification>` with a `<status>`: a user row, or
 * a queued input (`queue-operation`, `queued_command` attachment) when it
 * arrives while the agent is busy. Monitor events carry no status.
 */
const endedTaskIds = (record: JsonRecord, message: JsonRecord | null): string[] => {
  const carriers: unknown[] = [record.content, asRecord(record.attachment)?.prompt];
  if (typeof message?.content === 'string') carriers.push(message.content);
  for (const part of contentParts(message)) carriers.push(part.text);
  const ids: string[] = [];
  for (const carrier of carriers) {
    if (typeof carrier !== 'string' || !carrier.includes('<task-notification>')) continue;
    for (const match of carrier.matchAll(TASK_NOTIFICATION_RE)) {
      const id = tagText(match[1], 'task-id');
      if (id && tagText(match[1], 'status')) ids.push(id);
    }
  }
  return ids;
};

const isHumanPrompt = (record: JsonRecord, message: JsonRecord | null): boolean => {
  const originKind = readString(asRecord(record.origin)?.kind);
  if (originKind) return originKind === 'human';
  if (record.isMeta === true || record.isCompactSummary === true) return false;
  const parts = contentParts(message);
  if (parts.some((part) => readString(part.type) === 'tool_result')) return false;
  const texts = typeof message?.content === 'string'
    ? [message.content]
    : parts.flatMap((part) => (typeof part.text === 'string' ? [part.text] : []));
  return texts.some((text) => {
    const trimmed = text.trimStart();
    return trimmed.length > 0 && !NON_PROMPT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
  });
};

const startedTaskId = (
  record: JsonRecord,
  message: JsonRecord | null,
  toolNames: ReadonlyMap<string, string>,
): string | null => {
  const result = asRecord(record.toolUseResult);
  if (!result) return null;
  const shellTaskId = readString(result.backgroundTaskId);
  if (shellTaskId) return shellTaskId;
  if (result.isAsync === true && result.status === 'async_launched') return readString(result.agentId);
  if (result.success === true) {
    const resumed = readString(result.resumedAgentId) ?? readString(result.revivedAgentId);
    if (resumed) return resumed;
  }
  // Other tools (the task list among them) also return a `taskId`.
  const monitorTaskId = readString(result.taskId);
  if (!monitorTaskId || result.persistent === true) return null;
  const toolUseId = readString(contentParts(message).find((part) => readString(part.type) === 'tool_result')?.tool_use_id);
  return toolUseId && normalizeToolName(toolNames.get(toolUseId) ?? '') === 'monitor' ? monitorTaskId : null;
};

/**
 * Counts the background tasks started since the latest human prompt that
 * have not ended. A new prompt starts a new piece of work, so tasks left from
 * an earlier one (a dev server, a missed notice) do not keep the pane busy.
 */
const countPendingBackgroundTasks = (records: JsonRecord[], agentStartedAtMs?: number): number => {
  const pending = new Set<string>();
  const toolNames = new Map<string, string>();
  for (const record of records) {
    const type = readString(record.type)?.toLowerCase();
    const message = asRecord(record.message);
    if (type === 'assistant') {
      for (const part of contentParts(message)) {
        if (readString(part.type) !== 'tool_use') continue;
        const name = readString(part.name) ?? '';
        const id = readString(part.id);
        if (id) toolNames.set(id, name);
        if (TASK_STOP_TOOLS.has(normalizeToolName(name))) {
          const input = asRecord(part.input);
          const taskId = readString(input?.task_id) ?? readString(input?.shell_id);
          if (taskId) pending.delete(taskId);
        }
      }
      continue;
    }
    for (const id of endedTaskIds(record, message)) pending.delete(id);
    if (type !== 'user') continue;
    if (isHumanPrompt(record, message)) {
      pending.clear();
      continue;
    }
    const taskId = startedTaskId(record, message, toolNames);
    if (!taskId) continue;
    const startedAtMs = Date.parse(readString(record.timestamp) ?? '');
    if (agentStartedAtMs !== undefined && Number.isFinite(startedAtMs) && startedAtMs < agentStartedAtMs) continue;
    pending.add(taskId);
  }
  return pending.size;
};

const parseClaudeTurnEvidence = (records: JsonRecord[]): TurnEvidence => {
  let turnEnded = false;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    const type = readString(record.type)?.toLowerCase();
    const message = asRecord(record.message);
    if (type === 'error' || isErrorRecord(record) || isErrorRecord(message ?? {})) {
      return evidence('waiting_user', 'failed');
    }
    if (type === 'result') {
      const subtype = readString(record.subtype)?.toLowerCase();
      if (subtype === 'success') return evidence('waiting_user', 'reply_ready');
      if (subtype === 'error' || subtype === 'cancelled' || subtype === 'canceled' || subtype === 'interrupted') {
        return evidence('waiting_user', 'failed');
      }
      return evidence('unknown', 'unknown');
    }
    if (type === 'queue-operation' && record.operation === 'enqueue' && endedTaskIds(record, message).length > 0) {
      return evidence('running', 'none');
    }
    if (
      type === 'system'
      && readString(record.subtype)?.toLowerCase() === 'turn_duration'
    ) {
      turnEnded = true;
      continue;
    }
    if (type !== 'assistant' && type !== 'user') continue;
    // Claude persists the completed /compact result as a synthetic user row.
    // It is context for the next turn, not a newly submitted prompt.
    if (type === 'user' && record.isCompactSummary === true) {
      return evidence('waiting_user', 'none');
    }
    const role = readString(message?.role) ?? type;
    if (role === 'user') {
      if (isClaudeLocalCommandUserRecord(record, message)) continue;
      return turnEnded
        ? evidence('waiting_user', 'none')
        : evidence('running', 'none');
    }
    if (role !== 'assistant') continue;
    if (containsAskingTool(message?.content)) return evidence('asking_user', 'none');
    const stopReason = readString(message?.stop_reason) ?? readString(message?.stopReason);
    if (!stopReason || stopReason === 'tool_use') return evidence('running', 'none');
    if (stopReason === 'end_turn') return evidence('waiting_user', 'reply_ready');
    return evidence('unknown', 'unknown');
  }
  return evidence('unknown', 'unknown');
};

export function parseExternalJsonlActivityEvidence(
  _kind: LLMProvider,
  tailText: string,
  options: ExternalSessionActivityParseOptions = {},
): ExternalSessionParsedActivityEvidence {
  return activityFromRecords(parseJsonLines(tailText), options);
}

function activityFromRecords(records: JsonRecord[], options: ExternalSessionActivityParseOptions): ExternalSessionParsedActivityEvidence {
  const backgroundTasks = countPendingBackgroundTasks(records, options.agentStartedAtMs);
  return {
    ...parseClaudeTurnEvidence(records),
    ...(backgroundTasks > 0 ? { backgroundTasks } : {}),
  };
}

export function parseExternalJsonlActivity(
  kind: LLMProvider,
  tailText: string,
): ExternalSessionActivity {
  return parseExternalJsonlActivityEvidence(kind, tailText).activity;
}

async function readFileTail(filePath: string, maxBytes = FILE_TAIL_BYTES): Promise<FileTail> {
  recordHostCommand('read', ['transcript']);
  const fileStat = await stat(filePath);
  const size = fileStat.size;
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  if (length === 0) {
    return {
      size,
      mtimeMs: fileStat.mtimeMs,
      digest: createHash('sha256').digest('hex'),
      text: '',
    };
  }

  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    const tail = buffer.subarray(0, bytesRead);
    const rawText = tail.toString('utf8');
    const lastNewline = rawText.lastIndexOf('\n');
    return {
      size,
      mtimeMs: fileStat.mtimeMs,
      digest: createHash('sha256').update(tail).digest('hex'),
      text: lastNewline >= 0 ? rawText.slice(0, lastNewline + 1) : '',
    };
  } finally {
    await handle.close();
  }
}

const sameTailIdentity = (
  cached: Pick<FileTail, 'size' | 'mtimeMs' | 'digest'>,
  tail: Pick<FileTail, 'size' | 'mtimeMs' | 'digest'>,
): boolean => (
  cached.size === tail.size
  && cached.mtimeMs === tail.mtimeMs
  && cached.digest === tail.digest
);

const transcriptEndedCache = new Map<string, {
  size: number;
  mtimeMs: number;
  digest: string;
  ended: boolean;
}>();

/**
 * Detects a transcript whose final record marks the session stream as closed
 * while the CLI process may still be alive in tmux (recorder died mid-run).
 * Claude Code writes no such record today.
 */
export async function readExternalTranscriptEndedDetailed(_input: {
  kind: LLMProvider;
  jsonlPath: string | null | undefined;
}): Promise<ExternalTranscriptEndedReadResult> {
  // Claude transcripts carry no explicit end-of-session record;
  // their exit is observed through the tmux process lineage instead.
  return { status: 'resolved', transcriptEnded: false };
}

export async function readExternalTranscriptEnded(input: {
  kind: LLMProvider;
  jsonlPath: string | null | undefined;
}): Promise<boolean> {
  return (await readExternalTranscriptEndedDetailed(input)).transcriptEnded;
}

async function readJsonlActivity(
  kind: LLMProvider,
  filePath: string,
): Promise<ExternalSessionActivityReadResult> {
  try {
    const tail = await readFileTail(filePath);
    const cached = fileActivityCache.get(filePath);
    if (cached && sameTailIdentity(cached, tail)) {
      return { status: 'resolved', activity: cached.activity };
    }

    const activity = parseExternalJsonlActivity(kind, tail.text);
    fileActivityCache.set(filePath, {
      size: tail.size,
      mtimeMs: tail.mtimeMs,
      digest: tail.digest,
      activity,
    });
    return { status: 'resolved', activity };
  } catch {
    return {
      status: 'unavailable',
      activity: 'unknown',
      reasonCode: 'transcript_read_unavailable',
    };
  }
}

const opaqueEvidence = (
  kind: LLMProvider,
  providerSessionId: string,
  sourceDigest: string,
  parsed: ExternalSessionParsedActivityEvidence,
): ExternalSessionActivityEvidence => {
  const evidenceDigest = createHash('sha256')
    .update('external-session-activity:evidence-digest:v1\0')
    .update(kind)
    .update('\0')
    .update(sourceDigest)
    .digest('hex');
  const evidenceCursor = createHash('sha256')
    .update('external-session-activity:evidence-cursor:v1\0')
    .update(kind)
    .update('\0')
    .update(providerSessionId)
    .update('\0')
    .update(evidenceDigest)
    .digest('hex');
  return { ...parsed, evidenceCursor, evidenceDigest };
};

const fileTailEvidenceDigest = (tail: Pick<FileTail, 'size' | 'digest'>): string => (
  createHash('sha256')
    .update('external-session-activity:file-tail:v1\0')
    .update(String(tail.size))
    .update('\0')
    .update(tail.digest)
    .digest('hex')
);

async function readJsonlActivityEvidence(
  kind: LLMProvider,
  providerSessionId: string,
  filePath: string,
  options: ExternalSessionActivityParseOptions,
): Promise<ExternalSessionActivityEvidenceReadResult> {
  try {
    const tail = await readFileTail(filePath);
    const records = parseJsonLines(tail.text);
    const parsed = activityFromRecords(records, options);
    if (tail.size > FILE_TAIL_BYTES && parsed.terminalOutcome === 'reply_ready' &&
        !records.some(record => record.type === 'user' && isHumanPrompt(record, asRecord(record.message)))) {
      const expanded = await readFileTail(filePath, BACKGROUND_TASK_TAIL_BYTES);
      if (expanded.size !== tail.size || expanded.mtimeMs !== tail.mtimeMs) {
        return { status: 'unavailable', activity: 'unknown', reasonCode: 'transcript_read_unavailable' };
      }
      const pending = countPendingBackgroundTasks(parseJsonLines(expanded.text), options.agentStartedAtMs);
      if (pending > 0) parsed.backgroundTasks = pending;
    }
    return {
      status: 'resolved',
      evidence: opaqueEvidence(
        kind,
        providerSessionId,
        fileTailEvidenceDigest(tail),
        parsed,
      ),
    };
  } catch {
    return {
      status: 'unavailable',
      activity: 'unknown',
      reasonCode: 'transcript_read_unavailable',
    };
  }
}
export async function readExternalSessionActivityEvidenceDetailed(input: {
  kind: LLMProvider;
  providerSessionId: string | null | undefined;
  jsonlPath: string | null | undefined;
  agentStartedAtMs?: number;
}): Promise<ExternalSessionActivityEvidenceReadResult> {
  if (!input.providerSessionId) {
    return {
      status: 'unavailable',
      activity: 'unknown',
      reasonCode: 'provider_session_id_unavailable',
    };
  }
  if (!input.jsonlPath) {
    return {
      status: 'unavailable',
      activity: 'unknown',
      reasonCode: 'transcript_path_unavailable',
    };
  }
  return readJsonlActivityEvidence(input.kind, input.providerSessionId, input.jsonlPath, {
    agentStartedAtMs: input.agentStartedAtMs,
  });
}

export async function readExternalSessionActivityDetailed(input: {
  kind: LLMProvider;
  providerSessionId: string | null | undefined;
  jsonlPath: string | null | undefined;
}): Promise<ExternalSessionActivityReadResult> {
  if (!input.providerSessionId) {
    return {
      status: 'unavailable',
      activity: 'unknown',
      reasonCode: 'provider_session_id_unavailable',
    };
  }
  if (!input.jsonlPath) {
    return {
      status: 'unavailable',
      activity: 'unknown',
      reasonCode: 'transcript_path_unavailable',
    };
  }
  return readJsonlActivity(input.kind, input.jsonlPath);
}

export async function readExternalSessionActivity(input: {
  kind: LLMProvider;
  providerSessionId: string | null | undefined;
  jsonlPath: string | null | undefined;
}): Promise<ExternalSessionActivity> {
  return (await readExternalSessionActivityDetailed(input)).activity;
}

const unavailableResolution = (
  reasonCode: ExternalSessionActivityUnavailableReasonCode,
  appSession: ExternalSessionAppSession | null,
): ExternalSessionActivityResolutionResult => ({
  status: 'unavailable',
  activity: 'unknown',
  reasonCode,
  appSession,
  transcriptEnded: false,
});
const appSessionMetadata = (
  appSession: ExternalSessionActivityAppSession | null,
): ExternalSessionAppSession | null => (
  appSession
    ? {
      session_id: appSession.session_id,
      project_path: appSession.project_path,
      custom_name: appSession.custom_name,
    }
    : null
);

/**
 * Resolves app-owned transcript metadata and external CLI activity once so the
 * route and completion monitor make the same availability decision.
 */
async function resolveExternalSessionActivityUncached(
  session: Pick<ExternalCliSession, 'kind' | 'providerSessionId' | 'binding' | 'startedAtMs'>,
  dependencies: ExternalSessionActivityResolverDependencies = {},
): Promise<ExternalSessionActivityResolutionResult> {
  // Only Claude Code has a transcript bound to its pane. A Codex pane is a
  // terminal; its work is followed through the Codex app-server.
  if (session.kind !== 'claude') {
    return unavailableResolution('unsupported_session_kind', null);
  }
  if (!session.providerSessionId) {
    return unavailableResolution('provider_session_id_unavailable', null);
  }
  const kind: LLMProvider = session.kind;
  const providerSessionId = session.providerSessionId;
  const getAppSession: NonNullable<ExternalSessionActivityResolverDependencies['getAppSession']> = dependencies.getAppSession
    ?? ((provider: LLMProvider, nativeSessionId: string) => getConnection().prepare(`
      SELECT session.session_id AS session_id,
             session.project_path AS project_path,
             session.custom_name AS custom_name,
             session.jsonl_path AS jsonl_path
      FROM sessions session
      JOIN projects project ON project.project_path = session.project_path
      WHERE session.provider = ?
        AND session.provider_session_id = ?
      LIMIT 1
    `).get(provider, nativeSessionId) as ExternalSessionActivityAppSession | null);
  const readActivityEvidence: NonNullable<ExternalSessionActivityResolverDependencies['readActivityEvidence']> = dependencies.readActivityEvidence
    ?? readExternalSessionActivityEvidenceDetailed;
  const readTranscriptEnded: NonNullable<ExternalSessionActivityResolverDependencies['readTranscriptEnded']> = dependencies.readTranscriptEnded
    ?? readExternalTranscriptEndedDetailed;

  let appSession: ExternalSessionActivityAppSession | null = null;
  try {
    appSession = getAppSession(session.kind, session.providerSessionId);
  } catch {
    return unavailableResolution('app_session_lookup_unavailable', null);
  }

  if (!appSession) {
    return unavailableResolution('app_session_unavailable', null);
  }

  let activityResult: ExternalSessionActivityEvidenceReadResult;
  let transcriptEndedResult: ExternalTranscriptEndedReadResult;
  try {
    [activityResult, transcriptEndedResult] = await Promise.all([
      readActivityEvidence({
        kind,
        providerSessionId: session.providerSessionId,
        jsonlPath: appSession?.jsonl_path ?? null,
        ...(session.startedAtMs === undefined ? {} : { agentStartedAtMs: session.startedAtMs }),
      }),
      readTranscriptEnded({
        kind: session.kind,
        jsonlPath: appSession?.jsonl_path ?? null,
      }),
    ]);
  } catch {
    return unavailableResolution('transcript_read_unavailable', appSessionMetadata(appSession));
  }

  if (activityResult.status === 'unavailable') {
    return unavailableResolution(activityResult.reasonCode, appSessionMetadata(appSession));
  }
  if (transcriptEndedResult.status === 'unavailable') {
    return unavailableResolution(transcriptEndedResult.reasonCode, appSessionMetadata(appSession));
  }
  return {
    status: 'resolved',
    activity: activityResult.evidence.activity,
    terminalOutcome: activityResult.evidence.terminalOutcome,
    ...(activityResult.evidence.backgroundTasks ? { backgroundTasks: activityResult.evidence.backgroundTasks } : {}),
    evidenceCursor: activityResult.evidence.evidenceCursor,
    evidenceDigest: activityResult.evidence.evidenceDigest,
    appSession: appSessionMetadata(appSession),
    transcriptEnded: transcriptEndedResult.transcriptEnded,
  };
}

const ACTIVITY_RESOLUTION_CACHE_MS = 30_000;
const ACTIVITY_RESOLUTION_CACHE_MAX_ENTRIES = 512;
const activityResolutionCache = new Map<string, {
  version: string;
  expiresAtMs: number;
  result: ExternalSessionActivityResolutionResult;
}>();

/**
 * Watcher events invalidate the exact provider/session resolution immediately.
 * The bounded TTL remains a correctness fallback for missed filesystem events.
 */
export async function resolveExternalSessionActivity(
  session: Pick<ExternalCliSession, 'kind' | 'providerSessionId' | 'binding' | 'startedAtMs'>,
  dependencies: ExternalSessionActivityResolverDependencies = {},
): Promise<ExternalSessionActivityResolutionResult> {
  if (session.kind === 'claude' && !hasVerifiedTranscriptBinding(session)) {
    return unavailableResolution('provider_session_id_unavailable', null);
  }
  if (
    Object.keys(dependencies).length > 0
    || session.kind !== 'claude'
    || !session.providerSessionId
  ) {
    return resolveExternalSessionActivityUncached(session, dependencies);
  }

  // A resumed session keeps its id under a new process, whose start bounds
  // which background tasks still run.
  const key = `${session.kind}\0${session.providerSessionId}\0${session.startedAtMs ?? ''}`;
  const version = transcriptChangeVersion(session.kind, session.providerSessionId);
  const now = Date.now();
  const cached = activityResolutionCache.get(key);
  if (cached && cached.version === version && cached.expiresAtMs > now) {
    activityResolutionCache.delete(key);
    activityResolutionCache.set(key, cached);
    return cached.result;
  }

  const result = await resolveExternalSessionActivityUncached(session);
  activityResolutionCache.delete(key);
  activityResolutionCache.set(key, {
    version,
    expiresAtMs: now + ACTIVITY_RESOLUTION_CACHE_MS,
    result,
  });
  if (activityResolutionCache.size > ACTIVITY_RESOLUTION_CACHE_MAX_ENTRIES) {
    activityResolutionCache.delete(activityResolutionCache.keys().next().value!);
  }
  return result;
}
