import { TOOL_IMAGE_MAX_BYTES, toolImageByteLength } from '@/shared/tool-result-images.js';
import type { NormalizedMessage } from '@/shared/types.js';

import { inferRenderableUserImageMediaType } from './image-uploads.js';

/**
 * Turns provider-normalized transcript messages (Claude Code) into a
 * compact, phone-friendly conversation: text bubbles, collapsible thinking,
 * and one card per tool call with a one-line summary and its result.
 *
 * Everything here is read-only presentation. Large payloads are clipped so a
 * phone never downloads a whole diff or log just to render a card.
 */

/** `notice`: an event in the session that nobody typed, such as a background task ending. */
export type MobileTurnKind = 'text' | 'thinking' | 'tool' | 'error' | 'notice';

export type MobileToolResult = {
  content: string;
  isError: boolean;
  truncated: boolean;
};

/**
 * An image a tool returned, by reference: the phone loads the bytes from
 * `GET /api/dodo/sessions/:id/tool-images/:toolId/:index`, never inline.
 */
export type MobileToolImage = {
  index: number;
  mediaType: string;
  bytes: number;
};

export type MobileUserImage = {
  index: number;
  mediaType: string;
};

/**
 * One question of a Claude Code AskUserQuestion call, read from the unclipped
 * tool input so the phone can show each option's description and preview
 * in a structured question card.
 */
export type MobileAskQuestion = {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string; preview?: string; previewTruncated?: boolean }>;
  /** What the user answered: an option label, several joined by ", ", or their own text. */
  answer?: string;
};

export type MobileTurn = {
  id: string;
  kind: MobileTurnKind;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  timestamp: string;
  truncated?: boolean;
  imageCount?: number;
  commandName?: string;
  userImages?: MobileUserImage[];
  toolName?: string;
  toolSummary?: string;
  toolInput?: string;
  toolResult?: MobileToolResult | null;
  /** The tool call id; with `toolImages`, it locates the images to load. */
  toolId?: string;
  toolImages?: MobileToolImage[];
  /** AskUserQuestion only: its questions with every option's description and preview. */
  askQuestions?: MobileAskQuestion[];
  /** `notice` only: how the background task ended (`completed`, `failed`, `killed`, …). */
  noticeStatus?: string;
};

export const TEXT_LIMIT = 24_000;
export const TOOL_LIMIT = 2_000;
const SUMMARY_LIMIT = 160;

function clip(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: `${value.slice(0, limit)}\n…`, truncated: true };
}

function parseMaybeJson(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  const trimmed = input.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return input;
  try {
    return JSON.parse(trimmed);
  } catch {
    return input;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function oneLine(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > SUMMARY_LIMIT ? `${collapsed.slice(0, SUMMARY_LIMIT - 1)}…` : collapsed;
}

/** `["bash", "-lc", "npm test"]` → `npm test`; other argv arrays are joined. */
function commandText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (Array.isArray(value) && value.every((part) => typeof part === 'string')) {
    const parts = value as string[];
    const shellIndex = parts.findIndex((part) => part === '-lc' || part === '-c');
    if (shellIndex >= 0 && parts[shellIndex + 1]) return parts[shellIndex + 1];
    return parts.join(' ');
  }
  return null;
}

const SUMMARY_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'pattern', 'url', 'query', 'description', 'prompt', 'skill'];

/** One human-readable line describing what a tool call does. */
export function summarizeToolInput(_toolName: string, rawInput: unknown): string {
  const input = parseMaybeJson(rawInput);
  const record = asRecord(input);
  if (record) {
    const command = commandText(record.command) ?? commandText(record.cmd);
    if (command) return oneLine(command);
    for (const key of SUMMARY_KEYS) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return oneLine(value);
    }
    if (Array.isArray(record.todos)) return `${record.todos.length} item(s)`;
    if (Array.isArray(record.questions)) return `${record.questions.length} question(s)`;
    return '';
  }
  if (typeof input === 'string') {
    // Free-form tool inputs: show the first meaningful line.
    const firstLine = input.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
    return oneLine(firstLine);
  }
  return '';
}

const ASK_QUESTION_LIMIT = 4;
const ASK_OPTION_LIMIT = 8;
const ASK_TEXT_LIMIT = 1_000;
const ASK_PREVIEW_LIMIT = 4_000;

/** The questions of an AskUserQuestion call, or null when the input is not one. */
export function askQuestionsOf(toolName: string, rawInput: unknown, toolUseResult?: unknown): MobileAskQuestion[] | null {
  if (toolName !== 'AskUserQuestion') return null;
  const record = asRecord(parseMaybeJson(rawInput));
  if (!record || !Array.isArray(record.questions)) return null;
  const answers = asRecord(asRecord(toolUseResult)?.answers);
  const questions = record.questions.slice(0, ASK_QUESTION_LIMIT).flatMap((rawQuestion): MobileAskQuestion[] => {
    const question = asRecord(rawQuestion);
    if (!question || typeof question.question !== 'string' || !Array.isArray(question.options)) return [];
    const options = question.options.slice(0, ASK_OPTION_LIMIT).flatMap((rawOption) => {
      const option = asRecord(rawOption);
      // Labels form the submitted answers and must never be clipped.
      if (!option || typeof option.label !== 'string' || option.label.length > ASK_TEXT_LIMIT) return [];
      const description = typeof option.description === 'string' && option.description.trim()
        ? clip(option.description, ASK_TEXT_LIMIT).text
        : null;
      const preview = typeof option.preview === 'string' && option.preview.trim()
        ? clip(option.preview, ASK_PREVIEW_LIMIT)
        : null;
      return [{
        label: option.label,
        ...(description ? { description } : {}),
        ...(preview ? { preview: preview.text, ...(preview.truncated ? { previewTruncated: true } : {}) } : {}),
      }];
    });
    if (options.length === 0) return [];
    const answer = answers && Object.hasOwn(answers, question.question) ? answers[question.question] : null;
    return [{
      question: clip(question.question, ASK_TEXT_LIMIT).text,
      ...(typeof question.header === 'string' && question.header.trim() ? { header: question.header } : {}),
      multiSelect: question.multiSelect === true,
      options,
      ...(typeof answer === 'string' && answer.trim() ? { answer: clip(answer, TOOL_LIMIT).text } : {}),
    }];
  });
  return questions.length > 0 ? questions : null;
}

function formatToolInput(rawInput: unknown): string {
  const input = parseMaybeJson(rawInput);
  if (input === undefined || input === null || input === '') return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function toolImagesOf(message: NormalizedMessage): MobileToolImage[] {
  const images = message.toolResult?.images ?? [];
  return images.flatMap((image, index) => {
    const bytes = toolImageByteLength(image);
    return bytes > 0 && bytes <= TOOL_IMAGE_MAX_BYTES ? [{ index, mediaType: image.mediaType, bytes }] : [];
  });
}

function imageCountOf(message: NormalizedMessage): number {
  return Array.isArray(message.images) ? message.images.length : 0;
}

function userImagesOf(message: NormalizedMessage): MobileUserImage[] {
  if (message.role !== 'user' || !Array.isArray(message.images)) return [];
  return message.images.flatMap((rawAttachment, index) => {
    if (!rawAttachment || typeof rawAttachment !== 'object') return [];
    const { data } = rawAttachment as { data?: unknown };
    const mediaType = typeof data === 'string' ? inferRenderableUserImageMediaType({ data }) : null;
    return mediaType ? [{ index, mediaType }] : [];
  });
}

export function toMobileTurns(messages: readonly NormalizedMessage[]): MobileTurn[] {
  const turns: MobileTurn[] = [];
  for (const message of messages) {
    const id = String(message.id);
    const timestamp = message.timestamp || new Date(0).toISOString();
    switch (message.kind) {
      case 'text': {
        const raw = (message.displayText ?? message.content ?? '').toString();
        const images = imageCountOf(message);
        if (!raw.trim() && images === 0) break;
        const { text, truncated } = clip(raw, TEXT_LIMIT);
        const userImages = userImagesOf(message);
        const commandName =
          typeof message.commandName === 'string' && message.commandName.trim()
            ? message.commandName.trim()
            : undefined;
        turns.push({
          id,
          kind: 'text',
          role: message.role === 'user' ? 'user' : 'assistant',
          content: text,
          timestamp,
          ...(truncated ? { truncated } : {}),
          ...(images > 0 ? { imageCount: images } : {}),
          ...(commandName ? { commandName } : {}),
          ...(userImages.length > 0 ? { userImages } : {}),
        });
        break;
      }
      case 'thinking': {
        const raw = (message.content ?? '').toString();
        if (!raw.trim()) break;
        const { text, truncated } = clip(raw, TEXT_LIMIT);
        turns.push({ id, kind: 'thinking', role: 'assistant', content: text, timestamp, ...(truncated ? { truncated } : {}) });
        break;
      }
      case 'tool_use': {
        const toolName = message.toolName || 'Tool';
        const input = clip(formatToolInput(message.toolInput), TOOL_LIMIT);
        const result = message.toolResult;
        const resultContent = result ? clip(typeof result.content === 'string' ? result.content : '', TOOL_LIMIT) : null;
        const toolImages = message.toolId ? toolImagesOf(message) : [];
        const askQuestions = askQuestionsOf(toolName, message.toolInput, result?.toolUseResult);
        turns.push({
          id,
          kind: 'tool',
          role: 'tool',
          content: '',
          timestamp,
          toolName,
          toolSummary: summarizeToolInput(toolName, message.toolInput),
          toolInput: input.text,
          ...(input.truncated ? { truncated: true } : {}),
          toolResult: result && resultContent
            ? { content: resultContent.text, isError: Boolean(result.isError), truncated: resultContent.truncated }
            : null,
          ...(toolImages.length > 0 ? { toolId: message.toolId, toolImages } : {}),
          ...(askQuestions ? { askQuestions } : {}),
        });
        break;
      }
      case 'error': {
        const raw = (message.content ?? 'The agent reported an error.').toString();
        turns.push({ id, kind: 'error', role: 'assistant', content: clip(raw, TOOL_LIMIT).text, timestamp });
        break;
      }
      case 'task_notification': {
        const summary = typeof message.summary === 'string' ? message.summary : '';
        const status = typeof message.status === 'string' ? message.status : '';
        turns.push({
          id,
          kind: 'notice',
          role: 'assistant',
          content: clip(summary, TOOL_LIMIT).text,
          timestamp,
          ...(status ? { noticeStatus: status } : {}),
        });
        break;
      }
      default:
        // tool_result rows are merged into their tool_use card by the providers;
        // status, stream and gateway events have no place in a reading view.
        break;
    }
  }
  return turns;
}

export type DodoSessionStatus = 'RUN' | 'WAIT' | 'READY' | 'ERROR';

export type DodoSessionStatusInput = {
  waiting: boolean;
  activity?: 'running' | 'waiting_user' | 'asking_user' | 'unknown';
  terminalOutcome?: 'reply_ready' | 'failed' | 'none' | 'unknown';
  /** Background tasks the transcript shows still running (see `backgroundTasks` of the activity evidence). */
  backgroundTasks?: number;
};

/**
 * Background tasks an ended turn still waits on. Claude Code's prompt is idle
 * meanwhile, and it wakes the agent when each task ends, so the work goes on.
 */
export function backgroundWaitCount(input: DodoSessionStatusInput): number {
  if (input.waiting || input.activity !== 'waiting_user' || input.terminalOutcome === 'failed') return 0;
  const count = input.backgroundTasks ?? 0;
  return Number.isInteger(count) && count > 0 ? count : 0;
}

/** Maps transcript activity (and a verified Claude wait) to the mobile status chip. */
export function mapSessionStatus(input: DodoSessionStatusInput): DodoSessionStatus {
  if (input.waiting) return 'WAIT';
  if (backgroundWaitCount(input) > 0) return 'RUN';
  switch (input.activity) {
    case 'running':
      return 'RUN';
    case 'asking_user':
      return 'WAIT';
    case 'waiting_user':
      return input.terminalOutcome === 'failed' ? 'ERROR' : 'READY';
    default:
      return 'READY';
  }
}
