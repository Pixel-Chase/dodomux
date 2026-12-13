import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

import type { IProviderSessions } from '@/shared/interfaces.js';
import { toolImageFromBlock } from '@/shared/tool-result-images.js';
import type { AnyRecord, FetchHistoryOptions, FetchHistoryResult, NormalizedMessage, ToolResultImage } from '@/shared/types.js';
import { createNormalizedMessage, generateMessageId, readObjectRecord, sliceTailPage } from '@/shared/utils.js';
import { sessionsDb } from '@/modules/database/index.js';
import { unwrapClaudePastedContent } from '@/modules/providers/list/claude/claude-transcript-content.js';

const PROVIDER = 'claude';

type ClaudeToolResult = {
  content: unknown;
  isError: boolean;
  subagentTools?: unknown;
  toolUseResult?: unknown;
};

async function parseAgentTools(filePath: string): Promise<AnyRecord[]> {
  const tools: AnyRecord[] = [];

  try {
    const fileStream = fs.createReadStream(filePath);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      if (!line.trim()) {
        continue;
      }

      try {
        const entry = JSON.parse(line) as AnyRecord;
        if (!isClaudeConversationRecord(entry)) continue;

        if (entry.message?.role === 'assistant' && Array.isArray(entry.message?.content)) {
          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type === 'tool_use') {
              tools.push({
                toolId: part.id,
                toolName: part.name,
                toolInput: part.input,
                timestamp: entry.timestamp,
              });
            }
          }
        }

        if (entry.message?.role === 'user' && Array.isArray(entry.message?.content)) {
          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type !== 'tool_result') {
              continue;
            }

            const tool = tools.find((candidate) => candidate.toolId === part.tool_use_id);
            if (!tool) {
              continue;
            }

            tool.toolResult = {
              content: typeof part.content === 'string'
                ? part.content
                : Array.isArray(part.content)
                  ? part.content
                    .map((contentPart: AnyRecord) => contentPart?.text || '')
                    .join('\n')
                  : JSON.stringify(part.content),
              isError: Boolean(part.is_error),
            };
          }
        }
      } catch {
        // Skip malformed lines that can happen during concurrent writes.
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Error parsing agent file ${filePath}:`, message);
  }

  return tools;
}

type ClaudeHistoryNormalizer = (raw: AnyRecord, sessionId: string) => NormalizedMessage[];

/**
 * Normalized history of one Claude transcript, kept so a repeated read only
 * processes the records appended since the previous one.
 */
type ClaudeHistoryCacheEntry = {
  filePath: string;
  providerSessionId: string;
  device: number;
  inode: number;
  changedAtMs: number;
  /** Bytes of the transcript already consumed (complete lines plus `tail`). */
  offset: number;
  /** An unterminated last line, e.g. a record that is still being written. */
  tail: Buffer;
  /** The bytes right before `offset`, to tell an append from a rewrite. */
  boundary: Buffer;
  historyEpoch: string | null;
  messages: NormalizedMessage[];
  /** Messages other than standalone tool results, as the frontend counts them. */
  total: number;
  /** Newest record timestamp folded in; a record older than this needs a re-sort. */
  maxTimestamp: number;
  /** A record had an unparseable timestamp, so its position is only known to a full sort. */
  unordered: boolean;
  toolUses: Map<string, NormalizedMessage[]>;
  toolResults: Map<string, ClaudeToolResult>;
  /** Subagent transcripts folded into the history, with the file state they were read at. */
  agentTools: Map<string, { signature: string; tools: AnyRecord[] }>;
  retainedBytes: number;
};

const CLAUDE_HISTORY_CACHE_MAX_ENTRIES = 4;
const CLAUDE_HISTORY_CACHE_MAX_BYTES = 96 * 1024 * 1024;
const CLAUDE_HISTORY_BOUNDARY_BYTES = 4 * 1024;
const EMPTY_BUFFER = Buffer.alloc(0);
const claudeHistoryCache = new Map<string, ClaudeHistoryCacheEntry>();
const claudeHistoryRefreshes = new Map<string, { key: string; promise: Promise<ClaudeHistoryCacheEntry> }>();

/** Test seam: forget every cached transcript. */
export function clearClaudeHistoryCache(): void {
  claudeHistoryCache.clear();
}

function createClaudeHistoryEntry(
  filePath: string,
  providerSessionId: string,
  metadata: fs.Stats,
): ClaudeHistoryCacheEntry {
  return {
    filePath,
    providerSessionId,
    device: metadata.dev,
    inode: metadata.ino,
    changedAtMs: metadata.ctimeMs,
    offset: 0,
    tail: EMPTY_BUFFER,
    boundary: EMPTY_BUFFER,
    historyEpoch: null,
    messages: [],
    total: 0,
    maxTimestamp: Number.NEGATIVE_INFINITY,
    unordered: false,
    toolUses: new Map(),
    toolResults: new Map(),
    agentTools: new Map(),
    retainedBytes: 0,
  };
}

/** `/clear` starts a new visible history: nothing before it is kept. */
function resetClaudeHistoryContent(entry: ClaudeHistoryCacheEntry, historyEpoch: string | null): void {
  entry.historyEpoch = historyEpoch;
  entry.messages = [];
  entry.total = 0;
  entry.maxTimestamp = Number.NEGATIVE_INFINITY;
  entry.unordered = false;
  entry.toolUses = new Map();
  entry.toolResults = new Map();
  entry.agentTools = new Map();
  entry.retainedBytes = 0;
}

async function readClaudeHistoryBoundary(filePath: string, offset: number): Promise<Buffer> {
  if (offset <= 0) return EMPTY_BUFFER;
  const length = Math.min(offset, CLAUDE_HISTORY_BOUNDARY_BYTES);
  const buffer = Buffer.allocUnsafe(length);
  const handle = await fsp.open(filePath, 'r');
  try {
    const { bytesRead } = await handle.read(buffer, 0, length, offset - length);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

type ClaudeTranscriptRecord = { raw: AnyRecord; bytes: number };

function parseClaudeTranscriptLine(line: Buffer): AnyRecord | null {
  const text = line.toString('utf8').trim();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed as AnyRecord : null;
  } catch {
    // Malformed lines can happen during concurrent writes.
    return null;
  }
}

/**
 * Reads the complete records in `[start, end)` of a transcript, in file order.
 * `carry` is the unterminated line left by the previous read; the returned
 * `tail` is the one left by this read (empty when the last line parsed).
 */
async function readClaudeTranscriptRecords(
  filePath: string,
  start: number,
  end: number,
  carry: Buffer,
): Promise<{ records: ClaudeTranscriptRecord[]; tail: Buffer }> {
  const records: ClaudeTranscriptRecord[] = [];
  let pieces: Buffer[] = carry.length > 0 ? [carry] : [];
  const pushLine = (line: Buffer) => {
    const raw = parseClaudeTranscriptLine(line);
    if (raw) records.push({ raw, bytes: line.length });
  };
  if (end > start) {
    const stream = fs.createReadStream(filePath, { start, end: end - 1 });
    for await (const value of stream) {
      const chunk = value as Buffer;
      let lineStart = 0;
      let newline = chunk.indexOf(0x0a, lineStart);
      while (newline !== -1) {
        pieces.push(chunk.subarray(lineStart, newline));
        pushLine(pieces.length === 1 ? pieces[0] : Buffer.concat(pieces));
        pieces = [];
        lineStart = newline + 1;
        newline = chunk.indexOf(0x0a, lineStart);
      }
      if (lineStart < chunk.length) pieces.push(chunk.subarray(lineStart));
    }
  }
  let tail = pieces.length === 0 ? EMPTY_BUFFER : Buffer.concat(pieces);
  // A complete last record may not have its newline yet.
  const last = tail.length > 0 ? parseClaudeTranscriptLine(tail) : null;
  if (last) {
    records.push({ raw: last, bytes: tail.length });
    tail = EMPTY_BUFFER;
  }
  return { records, tail };
}

function claudeRecordTimestamp(raw: AnyRecord): number {
  return new Date(raw.timestamp || 0).getTime();
}

function collectClaudeToolResults(raw: AnyRecord): Array<[string, ClaudeToolResult]> {
  if (raw.message?.role !== 'user' || !Array.isArray(raw.message?.content)) return [];
  const results: Array<[string, ClaudeToolResult]> = [];
  for (const part of raw.message.content as AnyRecord[]) {
    if (part?.type === 'tool_result' && part.tool_use_id) {
      results.push([part.tool_use_id, {
        content: part.content,
        isError: Boolean(part.is_error),
        subagentTools: raw.subagentTools,
        toolUseResult: raw.toolUseResult,
      }]);
    }
  }
  return results;
}

/**
 * A tool_result's content is a string or an array of blocks. When the array
 * carries images (Read of an image file, MCP screenshots), they are kept as
 * images and the text blocks are joined, instead of serializing the base64
 * into the text. Every other shape keeps its previous JSON form.
 */
export function splitClaudeToolResultContent(content: unknown): { content: string; images?: ToolResultImage[] } {
  if (typeof content === 'string') return { content };
  if (!Array.isArray(content)) return { content: JSON.stringify(content) };
  const images = content
    .map((block) => toolImageFromBlock(block))
    .filter((image): image is ToolResultImage => image !== null);
  if (images.length === 0) return { content: JSON.stringify(content) };
  const texts = content.flatMap((block) =>
    block && typeof block === 'object' && (block as AnyRecord).type === 'text' && typeof (block as AnyRecord).text === 'string'
      ? [(block as AnyRecord).text as string]
      : []);
  return { content: texts.join('\n'), images };
}

function attachClaudeToolResult(message: NormalizedMessage, toolResult: ClaudeToolResult): void {
  const { content, images } = splitClaudeToolResultContent(toolResult.content);
  message.toolResult = {
    content,
    isError: toolResult.isError,
    toolUseResult: toolResult.toolUseResult,
    ...(images ? { images } : {}),
  };
  message.subagentTools = toolResult.subagentTools;
}

async function claudeAgentFileSignature(projectDir: string, agentId: string): Promise<string> {
  const fileName = `agent-${agentId}.jsonl`;
  if (path.basename(fileName) !== fileName) return 'missing';
  try {
    const metadata = await fsp.stat(path.join(projectDir, fileName));
    return metadata.isFile() ? `${metadata.size}:${metadata.mtimeMs}` : 'missing';
  } catch {
    return 'missing';
  }
}

/**
 * Folds one transcript record into the cached history. With `requireOrder`
 * (appending without a re-sort) it returns false, leaving the caller to
 * rebuild, when the record belongs before something already folded in.
 */
async function appendClaudeHistoryRecord(
  entry: ClaudeHistoryCacheEntry,
  record: ClaudeTranscriptRecord,
  sessionId: string,
  normalize: ClaudeHistoryNormalizer,
  requireOrder: boolean,
): Promise<boolean> {
  const { raw } = record;
  const agentId = raw.toolUseResult?.agentId ? String(raw.toolUseResult.agentId) : null;
  if (agentId) {
    let agent = entry.agentTools.get(agentId);
    if (!agent) {
      const projectDir = path.dirname(entry.filePath);
      const signature = await claudeAgentFileSignature(projectDir, agentId);
      agent = {
        signature,
        tools: signature === 'missing' ? [] : await parseAgentTools(path.join(projectDir, `agent-${agentId}.jsonl`)),
      };
      entry.agentTools.set(agentId, agent);
    }
    if (agent.tools.length > 0) raw.subagentTools = agent.tools;
  }

  const normalized = normalize(raw, sessionId);
  const toolResults = collectClaudeToolResults(raw);
  // A record that shows nothing cannot be misplaced, wherever its timestamp puts it.
  if (normalized.length === 0 && toolResults.length === 0) return true;

  const timestamp = claudeRecordTimestamp(raw);
  if (Number.isNaN(timestamp)) {
    if (requireOrder) return false;
    entry.unordered = true;
  } else {
    if (requireOrder && timestamp < entry.maxTimestamp) return false;
    entry.maxTimestamp = Math.max(entry.maxTimestamp, timestamp);
  }

  for (const [toolId, toolResult] of toolResults) {
    entry.toolResults.set(toolId, toolResult);
    for (const toolUse of entry.toolUses.get(toolId) ?? []) attachClaudeToolResult(toolUse, toolResult);
  }
  for (const message of normalized) {
    if (message.kind === 'tool_use' && message.toolId) {
      const toolUses = entry.toolUses.get(message.toolId) ?? [];
      toolUses.push(message);
      entry.toolUses.set(message.toolId, toolUses);
      const toolResult = entry.toolResults.get(message.toolId);
      if (toolResult) attachClaudeToolResult(message, toolResult);
    }
    if (message.kind !== 'tool_result') entry.total += 1;
    entry.messages.push(message);
  }
  entry.retainedBytes += record.bytes + 256;
  return true;
}

/**
 * Only `user` and `assistant` records are the conversation. Claude Code also
 * writes bookkeeping records that carry copies of its messages (for example
 * `api-request-blob`, the request it sent to the API); read as turns, they
 * would show the conversation twice.
 */
function isClaudeConversationRecord(raw: AnyRecord): boolean {
  return raw.message === undefined || raw.type === 'user' || raw.type === 'assistant';
}

/** Applies `/clear` boundaries in file order and keeps this session's records. */
function selectClaudeSessionRecords(
  entry: ClaudeHistoryCacheEntry,
  records: ClaudeTranscriptRecord[],
): ClaudeTranscriptRecord[] {
  let selected: ClaudeTranscriptRecord[] = [];
  for (const record of records) {
    if (record.raw.sessionId !== entry.providerSessionId) continue;
    if (!isClaudeConversationRecord(record.raw)) continue;
    if (isClaudeContextClearEntry(record.raw)) {
      selected = [];
      resetClaudeHistoryContent(entry, getClaudeHistoryEpoch(record.raw));
      continue;
    }
    selected.push(record);
  }
  return selected;
}

async function rebuildClaudeHistory(
  sessionId: string,
  filePath: string,
  providerSessionId: string,
  metadata: fs.Stats,
  normalize: ClaudeHistoryNormalizer,
): Promise<ClaudeHistoryCacheEntry> {
  const entry = createClaudeHistoryEntry(filePath, providerSessionId, metadata);
  const { records, tail } = await readClaudeTranscriptRecords(filePath, 0, metadata.size, EMPTY_BUFFER);
  const selected = selectClaudeSessionRecords(entry, records);
  // Wall-clock order across the whole visible segment; the sort is stable.
  selected.sort((a, b) => claudeRecordTimestamp(a.raw) - claudeRecordTimestamp(b.raw));
  for (const record of selected) {
    await appendClaudeHistoryRecord(entry, record, sessionId, normalize, false);
  }
  entry.tail = tail;
  entry.offset = metadata.size;
  entry.boundary = await readClaudeHistoryBoundary(filePath, entry.offset);
  return entry;
}

async function claudeAgentFilesUnchanged(entry: ClaudeHistoryCacheEntry): Promise<boolean> {
  const projectDir = path.dirname(entry.filePath);
  for (const [agentId, agent] of entry.agentTools) {
    if (await claudeAgentFileSignature(projectDir, agentId) !== agent.signature) return false;
  }
  return true;
}

async function refreshClaudeHistoryCache(
  sessionId: string,
  filePath: string,
  providerSessionId: string,
  normalize: ClaudeHistoryNormalizer,
): Promise<ClaudeHistoryCacheEntry> {
  const metadata = await fsp.stat(filePath);
  const cached = claudeHistoryCache.get(sessionId);
  let entry: ClaudeHistoryCacheEntry | null = null;

  if (
    cached
    && cached.filePath === filePath
    && cached.providerSessionId === providerSessionId
    && cached.device === metadata.dev
    && cached.inode === metadata.ino
    && metadata.size >= cached.offset
    && await claudeAgentFilesUnchanged(cached)
  ) {
    if (metadata.size === cached.offset) {
      // Appends change ctime; an equal size with another ctime is a rewrite.
      if (metadata.ctimeMs === cached.changedAtMs) entry = cached;
    } else if (
      !cached.unordered
      && (await readClaudeHistoryBoundary(filePath, cached.offset)).equals(cached.boundary)
    ) {
      const { records, tail } = await readClaudeTranscriptRecords(filePath, cached.offset, metadata.size, cached.tail);
      let ordered = true;
      for (const record of selectClaudeSessionRecords(cached, records)) {
        if (!(await appendClaudeHistoryRecord(cached, record, sessionId, normalize, true))) {
          ordered = false;
          break;
        }
      }
      if (ordered) {
        cached.tail = tail;
        cached.offset = metadata.size;
        cached.changedAtMs = metadata.ctimeMs;
        cached.boundary = await readClaudeHistoryBoundary(filePath, cached.offset);
        entry = cached;
      }
    }
  }

  // The half-updated entry must not be reused if the rebuild below fails.
  claudeHistoryCache.delete(sessionId);
  entry ??= await rebuildClaudeHistory(sessionId, filePath, providerSessionId, metadata, normalize);

  if (entry.retainedBytes + entry.tail.length + entry.boundary.length <= CLAUDE_HISTORY_CACHE_MAX_BYTES) {
    claudeHistoryCache.set(sessionId, entry);
    const cachedBytes = () => Array.from(claudeHistoryCache.values())
      .reduce((sum, candidate) => sum + candidate.retainedBytes + candidate.tail.length + candidate.boundary.length, 0);
    while (
      claudeHistoryCache.size > CLAUDE_HISTORY_CACHE_MAX_ENTRIES
      || cachedBytes() > CLAUDE_HISTORY_CACHE_MAX_BYTES
    ) {
      claudeHistoryCache.delete(claudeHistoryCache.keys().next().value!);
    }
  }
  return entry;
}

/**
 * The normalized history of one session, or null when it has no transcript.
 * Concurrent readers of a session share one refresh.
 */
function loadClaudeHistory(
  sessionId: string,
  providerSessionId: string,
  normalize: ClaudeHistoryNormalizer,
): Promise<ClaudeHistoryCacheEntry> | null {
  // The DB row is keyed by the app-facing session id, while the JSONL rows
  // on disk carry the provider-native id — both ids are needed here.
  const filePath = sessionsDb.getSessionById(sessionId)?.jsonl_path;
  if (!filePath) return null;

  const key = `${providerSessionId}\u0000${filePath}`;
  const current = claudeHistoryRefreshes.get(sessionId);
  if (current?.key === key) return current.promise;
  // Refreshes of one session mutate one cache entry, so they run one at a time.
  const promise = (current ? current.promise.then(() => undefined, () => undefined) : Promise.resolve())
    .then(() => refreshClaudeHistoryCache(sessionId, filePath, providerSessionId, normalize))
    .finally(() => {
      if (claudeHistoryRefreshes.get(sessionId)?.promise === promise) claudeHistoryRefreshes.delete(sessionId);
    });
  claudeHistoryRefreshes.set(sessionId, { key, promise });
  return promise;
}

/**
 * Claude writes a mix of truly internal transcript rows and "UI-hidden" local
 * command artifacts into the same JSONL stream.
 *
 * Important distinction:
 * - system reminders / caveats / interruption banners should stay hidden
 * - local command payloads (`<command-name>...`) and stdout wrappers
 *   (`<local-command-stdout>...`) should be remapped into normal chat messages
 *   instead of being discarded as internal content
 */
const INTERNAL_CONTENT_PREFIXES = [
  '<system-reminder>',
  'Caveat:',
  '[Request interrupted',
] as const;

function isInternalContent(content: string): boolean {
  return INTERNAL_CONTENT_PREFIXES.some((prefix) => content.startsWith(prefix));
}

const SYSTEM_REMINDER_OPEN = '<system-reminder>';
const SYSTEM_REMINDER_CLOSE = '</system-reminder>';
const CODE_FENCE_RE = /^(`{3,}|~{3,})/;

/**
 * The model sometimes repeats a `<system-reminder>` it was shown, such as
 * "Waiting for background task …", at the end of its reply, and Claude Code
 * prints it as is. A reply bubble leaves out such blocks when they stand on
 * their own lines outside a code fence, so a reply that quotes the tag inline
 * or in a code sample keeps it.
 */
export function stripSystemReminderBlocks(text: string): string {
  if (!text.includes(SYSTEM_REMINDER_OPEN)) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let fence: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (fence !== null) {
      if (trimmed.startsWith(fence) && new Set(trimmed).size === 1) fence = null;
      kept.push(line);
      continue;
    }
    const fenceMatch = CODE_FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      fence = fenceMatch[1];
      kept.push(line);
      continue;
    }
    if (trimmed.startsWith(SYSTEM_REMINDER_OPEN)) {
      let end = index;
      while (end < lines.length && !lines[end].trimEnd().endsWith(SYSTEM_REMINDER_CLOSE)) end += 1;
      if (end < lines.length) {
        index = end;
        continue;
      }
    }
    kept.push(line);
  }
  while (kept.length > 0 && !kept[0].trim()) kept.shift();
  while (kept.length > 0 && !kept[kept.length - 1].trim()) kept.pop();
  return kept.join('\n');
}

/**
 * Claude wraps local slash-command metadata in lightweight XML-like tags inside
 * a plain string payload. We intentionally parse only the small tag surface we
 * care about instead of introducing a generic XML parser for untrusted history.
 */
function extractTaggedContent(content: string, tagName: string): string | null {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
}

type ClaudeLocalCommandPayload = {
  commandName: string;
  commandMessage: string;
  commandArgs: string;
};

/**
 * Converts Claude's hidden local command wrapper into structured metadata.
 *
 * The three tags often coexist in one string payload. Returning `null` lets the
 * normal text path continue untouched for unrelated messages.
 */
function parseLocalCommandPayload(content: string): ClaudeLocalCommandPayload | null {
  const commandName = extractTaggedContent(content, 'command-name');
  const commandMessage = extractTaggedContent(content, 'command-message');
  const commandArgs = extractTaggedContent(content, 'command-args');

  if (commandName === null && commandMessage === null && commandArgs === null) {
    return null;
  }

  return {
    commandName: commandName ?? '',
    commandMessage: commandMessage ?? '',
    commandArgs: commandArgs ?? '',
  };
}

type ClaudeTaskNotification = {
  status: string;
  summary: string;
};

/**
 * Claude Code reports a finished background task (a backgrounded shell command,
 * an agent) as a synthetic user row: `<task-notification>` holding `<status>`,
 * `<summary>` and bookkeeping tags (task id, tool call id, output file). Only the
 * status and the summary are kept; the output file is a local path.
 */
function parseTaskNotification(raw: AnyRecord, content: string): ClaudeTaskNotification | null {
  const tagged = content.trimStart().startsWith('<task-notification>');
  if (!tagged && raw.origin?.kind !== 'task-notification') return null;
  const body = extractTaggedContent(content, 'task-notification') ?? content;
  const summary = extractTaggedContent(body, 'summary') ?? (tagged ? '' : content);
  return {
    status: (extractTaggedContent(body, 'status') ?? '').trim().toLowerCase(),
    summary: summary.trim(),
  };
}

/**
 * Claude Code keeps the same provider session id after `/clear`. The durable
 * transcript marks the action with its tagged local-command record, which is
 * the authoritative boundary between the discarded and current contexts.
 */
function isClaudeContextClearEntry(entry: AnyRecord): boolean {
  if (entry.message?.role !== 'user' || typeof entry.message.content !== 'string') {
    return false;
  }
  const payload = parseLocalCommandPayload(entry.message.content);
  return payload?.commandName.trim().toLowerCase() === '/clear';
}

function getClaudeHistoryEpoch(entry: AnyRecord): string {
  const boundaryId = typeof entry.uuid === 'string' && entry.uuid
    ? entry.uuid
    : (typeof entry.timestamp === 'string' && entry.timestamp
      ? entry.timestamp
      : 'context-clear');
  return `claude:${boundaryId}`;
}

/**
 * Produces the short user-visible command string that should appear in chat.
 *
 * We prefer the slash-prefixed command name because that most closely matches
 * what the user actually typed, and only fall back to the message body when the
 * command name is unavailable in older transcript variants.
 */
function buildLocalCommandDisplayText(payload: ClaudeLocalCommandPayload): string {
  const commandName = payload.commandName.trim();
  const commandMessage = payload.commandMessage.trim();
  const commandArgs = payload.commandArgs.trim();
  const baseCommand = commandName || commandMessage;

  if (!baseCommand) {
    return '';
  }

  return commandArgs ? `${baseCommand} ${commandArgs}` : baseCommand;
}

/**
 * Claude local-command stdout may contain ANSI styling codes because it was
 * captured from the terminal. The web chat should receive readable plain text.
 */
function stripAnsiFormatting(text: string): string {
  return text.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export class ClaudeSessionsProvider implements IProviderSessions {
  /**
   * Normalizes one Claude JSONL entry or live SDK stream event into the shared
   * message shape consumed by REST and WebSocket clients.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    if (raw.type === 'content_block_delta' && raw.delta?.text) {
      return [createNormalizedMessage({ kind: 'stream_delta', content: raw.delta.text, sessionId, provider: PROVIDER })];
    }
    if (raw.type === 'content_block_stop') {
      return [createNormalizedMessage({ kind: 'stream_end', sessionId, provider: PROVIDER })];
    }

    const messages: NormalizedMessage[] = [];
    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('claude');

    if (raw.message?.role === 'user' && raw.message?.content && raw.isMeta !== true) {
      if (Array.isArray(raw.message.content)) {
        // Image attachments sent through the SDK are persisted as base64
        // `image` blocks next to the prompt text. Collect them so the UI can
        // render them on the user bubble.
        const imageAttachments: Array<{ data: string }> = [];
        for (const part of raw.message.content) {
          if (part?.type === 'image' && part.source?.type === 'base64' && typeof part.source.data === 'string') {
            const mediaType = typeof part.source.media_type === 'string' ? part.source.media_type : 'image/png';
            imageAttachments.push({ data: `data:${mediaType};base64,${part.source.data}` });
          }
        }
        let imagesAttached = false;

        for (let partIndex = 0; partIndex < raw.message.content.length; partIndex++) {
          const part = raw.message.content[partIndex];
          if (part.type === 'tool_result') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_tr_${part.tool_use_id}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_result',
              toolId: part.tool_use_id,
              content: typeof part.content === 'string' ? part.content : JSON.stringify(part.content),
              isError: Boolean(part.is_error),
              subagentTools: raw.subagentTools,
              toolUseResult: raw.toolUseResult,
            }));
          } else if (part.type === 'text') {
            const text = unwrapClaudePastedContent(part.text || '');
            if (text && !isInternalContent(text)) {
              messages.push(createNormalizedMessage({
                id: `${baseId}_text_${partIndex}`,
                sessionId,
                timestamp: ts,
                provider: PROVIDER,
                kind: 'text',
                role: 'user',
                content: text,
                images: !imagesAttached && imageAttachments.length > 0 ? imageAttachments : undefined,
              }));
              imagesAttached = true;
            }
          }
        }

        if (messages.length === 0) {
          const textParts = raw.message.content
            .filter((part: AnyRecord) => part.type === 'text')
            .map((part: AnyRecord) => unwrapClaudePastedContent(part.text || ''))
            .filter(Boolean)
            .join('\n');
          if (textParts && !isInternalContent(textParts)) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_text`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: textParts,
              images: imageAttachments.length > 0 ? imageAttachments : undefined,
            }));
            imagesAttached = true;
          }
        }

        // Image-only turns still deserve a user bubble even without text.
        if (!imagesAttached && imageAttachments.length > 0) {
          messages.push(createNormalizedMessage({
            id: `${baseId}_images`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'user',
            content: '',
            images: imageAttachments,
          }));
        }
      } else if (typeof raw.message.content === 'string') {
        const text = raw.message.content;

        /**
         * Claude stores compact summaries as synthetic "user" rows so the CLI
         * can resume the next session turn with the summary in-context.
         *
         * For the web UI this is much more useful as assistant-authored summary
         * text; otherwise it is both filtered by the generic internal-prefix
         * check and visually mislabeled as a user message.
         */
        if (raw.isCompactSummary === true && text.trim()) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
            isCompactSummary: true,
          }));
          return messages;
        }

        const taskNotification = parseTaskNotification(raw, text);
        if (taskNotification) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'task_notification',
            status: taskNotification.status,
            summary: taskNotification.summary,
          }));
          return messages;
        }

        /**
         * Local slash commands are serialized as tagged text even though they
         * are semantically a user action. Expose the parsed fields to the
         * frontend and emit a plain user-visible command string so the command
         * no longer disappears from history.
         */
        const localCommandPayload = parseLocalCommandPayload(text);
        if (localCommandPayload) {
          const displayText = buildLocalCommandDisplayText(localCommandPayload);
          if (displayText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: displayText,
              commandName: localCommandPayload.commandName,
              commandMessage: localCommandPayload.commandMessage,
              commandArgs: localCommandPayload.commandArgs,
              isLocalCommand: true,
            }));
          }
          return messages;
        }

        /**
         * Local command stdout is also written as a "user" row in Claude's
         * transcript, but it is terminal output produced in response to the
         * command. Re-label it as assistant text so the chat transcript matches
         * the actual conversational flow seen by the user.
         */
        const localCommandStdout = extractTaggedContent(text, 'local-command-stdout');
        if (localCommandStdout !== null) {
          const stdoutText = stripAnsiFormatting(localCommandStdout).trim();
          if (stdoutText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: stdoutText,
              isLocalCommandStdout: true,
            }));
          }
          return messages;
        }

        const visibleText = unwrapClaudePastedContent(text);
        if (visibleText && !isInternalContent(visibleText)) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'user',
            content: visibleText,
          }));
        }
      }
      return messages;
    }

    if (raw.type === 'thinking' && raw.message?.content) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'thinking',
        content: raw.message.content,
      }));
      return messages;
    }

    if (raw.type === 'tool_use' && raw.toolName) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: raw.toolName,
        toolInput: raw.toolInput,
        toolId: raw.toolCallId || baseId,
      }));
      return messages;
    }

    if (raw.type === 'tool_result') {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: raw.toolCallId || '',
        content: raw.output || '',
        isError: false,
      }));
      return messages;
    }

    if (raw.message?.role === 'assistant' && raw.message?.content) {
      const assistantModel =
        typeof raw.message.model === 'string' && raw.message.model.trim() && !raw.message.model.trim().startsWith('<')
          ? raw.message.model.trim()
          : undefined;
      if (Array.isArray(raw.message.content)) {
        let partIndex = 0;
        for (const part of raw.message.content) {
          const text = part.type === 'text' && typeof part.text === 'string' ? stripSystemReminderBlocks(part.text) : '';
          if (text) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: text,
              ...(assistantModel ? { model: assistantModel } : {}),
            }));
          } else if (part.type === 'tool_use') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: part.name,
              toolInput: part.input,
              toolId: part.id,
              ...(assistantModel ? { model: assistantModel } : {}),
            }));
          } else if (part.type === 'thinking' && part.thinking) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'thinking',
              content: part.thinking,
              ...(assistantModel ? { model: assistantModel } : {}),
            }));
          }
          partIndex++;
        }
      } else if (typeof raw.message.content === 'string') {
        const text = stripSystemReminderBlocks(raw.message.content);
        if (text) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
            ...(assistantModel ? { model: assistantModel } : {}),
          }));
        }
      }
      return messages;
    }

    return messages;
  }

  /**
   * Loads Claude JSONL history for a project/session and returns normalized
   * messages, preserving the existing pagination behavior from projects.js.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    let history: ClaudeHistoryCacheEntry | null;
    try {
      // The whole visible history is kept normalized so `total` counts
      // frontend messages, not raw JSONL records; a repeated read only
      // normalizes the records appended since the last one.
      history = await loadClaudeHistory(
        sessionId,
        providerSessionId,
        (raw, id) => this.normalizeMessage(raw, id),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[ClaudeProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    const normalized = history?.messages ?? [];
    const total = history?.total ?? 0;
    const historyEpoch = history?.historyEpoch ?? null;
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(normalized, normalizedLimit, normalizedOffset);

    return {
      messages: page,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      historyEpoch,
    };
  }
}
