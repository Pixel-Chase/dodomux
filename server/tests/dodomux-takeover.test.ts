import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-push-')), 'db.sqlite');
const { parseChoices, sessionTitle, sliceTranscriptPage, startDodoTranscriptPush } = await import('../routes/dodo-takeover.js');

type Listener = () => void;

function fakeWss() {
  const sent: string[] = [];
  return {
    sent,
    wss: { clients: new Set([{ readyState: 1, send: (data: string) => sent.push(data) }, { readyState: 3, send: () => assert.fail('closed socket') }]) },
  };
}

test('a burst of transcript changes becomes one content-free transcript_changed push', async () => {
  const listeners = new Set<Listener>();
  const subscribe = ((listener: Listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }) as never;
  const { sent, wss } = fakeWss();
  const stop = startDodoTranscriptPush(wss as never, subscribe, 10);

  for (let i = 0; i < 5; i += 1) for (const listener of listeners) listener();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sent.length, 1);
  const payload = JSON.parse(sent[0]!);
  assert.equal(payload.kind, 'dodo_event');
  assert.equal(payload.event, 'transcript_changed');
  assert.deepEqual(Object.keys(payload).sort(), ['event', 'kind', 'timestamp']);

  for (const listener of listeners) listener();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sent.length, 2);

  stop();
  assert.equal(listeners.size, 0);
});

const textMessage = (index: number) => ({
  id: `m${index}`,
  sessionId: 's',
  timestamp: '2026-12-05T10:00:00.000Z',
  provider: 'claude' as const,
  kind: 'text' as const,
  role: 'assistant' as const,
  content: `message ${index}`,
});
const transcript = (count: number) => Array.from({ length: count }, (_, index) => textMessage(index));

test('the newest page is the transcript tail and reports older history', () => {
  const page = sliceTranscriptPage(transcript(250), { limit: 100, before: null });
  assert.equal(page.messages.length, 100);
  assert.equal(page.messages[0]!.id, 'm150');
  assert.equal(page.messages.at(-1)!.id, 'm249');
  assert.equal(page.hasMore, true);
  assert.equal(page.total, 250);
});

test('cursor paging stays gap-free while new messages are appended between page loads', () => {
  const tail = sliceTranscriptPage(transcript(250), { limit: 100, before: null });
  const oldestLoaded = tail.messages[0]!.id;
  // Five new messages arrive before the phone asks for older history.
  const older = sliceTranscriptPage(transcript(255), { limit: 100, before: oldestLoaded });
  assert.equal(older.messages.at(-1)!.id, 'm149');
  assert.equal(older.messages[0]!.id, 'm50');
  assert.equal(older.hasMore, true);
  const oldest = sliceTranscriptPage(transcript(255), { limit: 100, before: older.messages[0]!.id });
  assert.deepEqual([oldest.messages[0]!.id, oldest.messages.at(-1)!.id, oldest.hasMore], ['m0', 'm49', false]);
});

test('an unknown cursor reports cursorLost instead of guessing a position', () => {
  const page = sliceTranscriptPage(transcript(10), { limit: 5, before: 'gone' });
  assert.deepEqual(page, { messages: [], hasMore: false, total: 10, cursorLost: true });
});

test('numeric default tmux names fall back to the project folder', () => {
  assert.equal(sessionTitle('3', '/home/me/work/dodomux/', 'claude', '%8'), 'dodomux');
  assert.equal(sessionTitle('api-fix', '/home/me/work/dodomux', 'claude', '%8'), 'api-fix');
  assert.equal(sessionTitle('0', undefined, 'codex', '%1'), '0');
  assert.equal(sessionTitle(undefined, undefined, 'codex', '%1'), 'codex (%1)');
});

test('prompt answers accept 1-based option numbers or a lone 0 to cancel', () => {
  assert.deepEqual(parseChoices([2]), [2]);
  assert.deepEqual(parseChoices([1, 3, 3]), [1, 3]);
  assert.deepEqual(parseChoices([0]), [0]);
  assert.equal(parseChoices([0, 1]), null);
  assert.equal(parseChoices([]), null);
  assert.equal(parseChoices(['1']), null);
  assert.equal(parseChoices([1.5]), null);
  assert.equal(parseChoices([-1]), null);
  assert.equal(parseChoices('1'), null);
});
