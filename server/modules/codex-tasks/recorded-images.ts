import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

import type { TaskMessage } from '../../../shared/codex-tasks.js';

import { decodeCodexItemImage } from './images.js';
import { taskMessage } from './presentation.js';

type Row = {
  type?: string;
  payload?: {
    type?: string; id?: string; name?: string; call_id?: string; output?: unknown;
    thread_id?: string; turn_id?: string; item?: { type?: string; id?: string };
    internal_chat_message_metadata_passthrough?: { turn_id?: string };
  };
};
type Recorded = { message: TaskMessage; anchor: string; offset: number; length: number };
const maxLine = 64 * 1024 * 1024;

function parse(line: Buffer): Row | undefined {
  try { return JSON.parse(line.toString('utf8')) ?? undefined; } catch { return undefined; }
}

// Keep only offsets and public image descriptors in memory. A partially appended
// last line is revisited once its newline arrives.
async function* lines(file: FileHandle, start: number, size: number) {
  if (start >= size) return;
  const stream = file.createReadStream({ start, end: size - 1, autoClose: false });
  let pieces: Buffer[] = [];
  let length = 0;
  let offset = start;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    while (from < chunk.length) {
      const end = chunk.indexOf(10, from);
      const piece = chunk.subarray(from, end < 0 ? chunk.length : end);
      length += piece.length;
      if (length <= maxLine) pieces.push(piece);
      else pieces = [];
      if (end < 0) break;
      yield { offset, length, row: pieces.length ? parse(Buffer.concat(pieces, length)) : undefined };
      offset += length + 1;
      length = 0;
      pieces = [];
      from = end + 1;
    }
  }
}

export class RecordedToolImages {
  private records = new Map<string, Recorded>();
  private calls = new Map<string, string>();
  private anchors = new Map<string, string>();
  private fileKey = '';
  private size = 0;
  private mtime = 0;
  private offset = 0;
  private verified = false;
  private pending?: Promise<void>;

  constructor(private readonly thread: string, private readonly path: string) {}

  private accept(row: Row | undefined, offset: number, length: number) {
    const p = row?.payload;
    if (!p) return;
    if (row.type === 'session_meta') {
      this.verified = p.id === this.thread;
      this.calls.clear();
      this.anchors.clear();
      if (!this.verified) this.records.clear();
      return;
    }
    if (!this.verified) return;
    if (row.type === 'event_msg' && p.type === 'item_completed' && p.thread_id === this.thread && p.turn_id) {
      if (p.item?.type === 'ImageView' && p.item.id) this.anchors.set(p.turn_id, p.item.id);
      else this.anchors.delete(p.turn_id);
      return;
    }
    const turn = p.internal_chat_message_metadata_passthrough?.turn_id;
    if (row.type !== 'response_item' || !turn || !p.call_id) return;
    const id = turn + '/' + p.call_id;
    if (p.type === 'custom_tool_call' || p.type === 'function_call') {
      if (p.name) this.calls.set(id, p.name);
      this.anchors.delete(turn);
      return;
    }
    if (p.type !== 'custom_tool_call_output' && p.type !== 'function_call_output') return;
    const name = this.calls.get(id);
    this.calls.delete(id);
    const anchor = this.anchors.get(turn);
    this.anchors.delete(turn);
    if (!name || !Array.isArray(p.output)) return;
    const message = taskMessage(turn, { type: 'functionCallOutput', id: p.call_id, name, output: p.output });
    // A direct call can use its own ID. For a batch, the last visible view
    // only positions the parent card on the page; no image is assigned to a path.
    if (message && (anchor || name === 'view_image')) {
      this.records.set(id, { message, anchor: turn + '/' + (anchor ?? p.call_id), offset, length });
    }
  }

  private async scan() {
    if (!isAbsolute(this.path) || !basename(this.path).endsWith('-' + this.thread + '.jsonl')) return;
    const file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await file.stat();
      if (!st.isFile()) throw new Error('Unavailable recording');
      const key = st.dev + '/' + st.ino;
      if (key !== this.fileKey || st.size < this.size || (st.size === this.size && st.mtimeMs !== this.mtime)) {
        this.records.clear();
        this.calls.clear();
        this.anchors.clear();
        this.offset = 0;
        this.verified = false;
      }
      this.fileKey = key;
      this.size = st.size;
      this.mtime = st.mtimeMs;
      for await (const { row, offset, length } of lines(file, this.offset, st.size)) {
        this.accept(row, offset, length);
        this.offset = offset + length + 1;
      }
    } finally {
      await file.close();
    }
  }

  async refresh() {
    this.pending ??= this.scan().catch(() => {
      this.records.clear();
      this.fileKey = '';
    }).finally(() => { this.pending = undefined; });
    await this.pending;
  }

  onPage(messages: TaskMessage[]) {
    const ids = new Set(messages.map(m => m.id));
    const after = new Map<string, TaskMessage[]>();
    for (const { message, anchor } of this.records.values()) {
      if (!ids.has(anchor) || (ids.has(message.id) && message.id !== anchor)) continue;
      const group = after.get(anchor) ?? [];
      group.push(message);
      after.set(anchor, group);
    }
    return messages.flatMap(m => {
      const outputs = after.get(m.id) ?? [];
      // Preserve the displayed path on a direct view whose call ID matches.
      const direct = outputs.find(o => o.id === m.id);
      return [direct ? { ...m, toolImages: direct.toolImages, imageCount: direct.imageCount } : m,
        ...outputs.filter(o => o.id !== m.id)];
    });
  }

  anchorFor(id: string) {
    return this.records.get(id)?.anchor;
  }

  async image(id: string, index: number) {
    const hit = this.records.get(id);
    if (!hit) return null;
    const file = await open(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!file) return null;
    try {
      const st = await file.stat();
      if (!st.isFile() || st.dev + '/' + st.ino !== this.fileKey) return null;
      const buffer = Buffer.alloc(hit.length);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await file.read(buffer, read, buffer.length - read, hit.offset + read);
        if (!bytesRead) return null;
        read += bytesRead;
      }
      const row = parse(buffer);
      const p = row?.payload;
      if (row?.type !== 'response_item' || !p || !['function_call_output', 'custom_tool_call_output'].includes(p.type ?? '')
        || p.internal_chat_message_metadata_passthrough?.turn_id + '/' + p.call_id !== id) return null;
      return decodeCodexItemImage({ type: 'functionCallOutput', output: p.output }, 'tool', index, { cwd: '', uploadRoot: '' });
    } finally { await file.close(); }
  }
}
