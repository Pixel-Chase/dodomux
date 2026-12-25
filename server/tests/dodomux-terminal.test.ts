import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-terminal-')), 'db.sqlite');
const { sanitizeTmuxRawText, sendTmuxRawInput } = await import('../modules/providers/services/tmux-pane-actions.service.js');
const { parseRawInput } = await import('../routes/dodo-takeover.js');
const { parseHostDiscoveryPanes } = await import('../modules/providers/services/host-discovery-snapshot.service.js');
const { isTmuxViewSessionName, isTmuxViewSessionOf, tmuxViewSessionName } = await import('../modules/providers/services/tmux-view-session.js');

test('raw input bodies accept literal text and allowlisted key names only', () => {
  assert.deepEqual(parseRawInput({ text: '1' }), { text: '1', keys: [] });
  assert.deepEqual(parseRawInput({ keys: ['ShiftTab', 'Enter'] }), { keys: ['ShiftTab', 'Enter'] });
  assert.equal(parseRawInput({}), null);
  assert.equal(parseRawInput({ keys: ['C-c'] }), null, 'raw tmux key names are not accepted');
  assert.equal(parseRawInput({ keys: ['Enter; kill-server'] }), null);
  assert.equal(parseRawInput({ text: 'x'.repeat(4001) }), null);
  assert.equal(parseRawInput({ keys: 'Enter' }), null);
});

test('raw text is sent literally without control characters, then keys through the table', async () => {
  assert.equal(sanitizeTmuxRawText('ls -la\n\u001b[31mx\u0007'), 'ls -la[31mx');
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args.includes('display-message')) return { code: 0, output: '$1\t@2\t%3\n' };
    return { code: 0, output: '' };
  };
  const target = {
    tmux: { socketPath: '/tmp/dodomux-raw-test.sock', sessionId: '$1', windowId: '@2', paneId: '%3' },
    process: { pid: 1, startedAtMs: 1 },
    kind: 'claude',
  };
  await sendTmuxRawInput(target as never, { text: 'yes; rm -rf /', keys: ['CtrlC', 'Enter'] }, run as never);
  const sends = calls.filter((args) => args.includes('send-keys')).map((args) => args.slice(args.indexOf('send-keys')));
  assert.deepEqual(sends, [
    ['send-keys', '-t', '%3', '-l', '--', 'yes; rm -rf /'],
    ['send-keys', '-t', '%3', 'C-c'],
    ['send-keys', '-t', '%3', 'Enter'],
  ]);
  await assert.rejects(sendTmuxRawInput(target as never, { keys: ['Nope' as never] }, run as never), /known keys/);
});

test('the phone view session is named per pane and never listed as an agent session', () => {
  const view = tmuxViewSessionName({ sessionId: '$13', paneId: '%22' });
  assert.equal(view, 'dodomux-view-13-22-v');
  assert.equal(isTmuxViewSessionName(view), true);
  assert.equal(isTmuxViewSessionOf(view, '$13'), true);
  assert.equal(isTmuxViewSessionOf(view, '$1'), false);
  assert.equal(isTmuxViewSessionName('dodomux-view-13-22'), false, 'no prefix match');

  // `list-panes -a` repeats a grouped window's panes under every session.
  const row = (sessionId: string, name: string) =>
    ['/tmp/tmux-1000/default', sessionId, '@22', '%22', name, '4242', 'claude', '/work', '', '', ''].join('\t');
  const panes = parseHostDiscoveryPanes(`${row('$13', 'agent')}\n${row('$14', view)}\n`);
  assert.deepEqual(panes.map((pane) => pane.tmux.sessionId), ['$13']);
});
