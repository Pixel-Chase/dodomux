import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexTask } from '../../shared/codex-tasks';
import type { DodoSession } from '../types/dodo';

import { getSessionList } from './sessionList';

const pane: DodoSession = {
  id: 'pane1', provider: 'codex', title: 'Codex CLI', projectPath: '/work', branch: 'main', status: 'WAIT',
  tmux: { socketPath: '/test', sessionId: '$1', paneId: '%1', windowId: '@1', sessionName: 'desk' },
  generation: { pid: 1, startedAtMs: 1 }, activeForegroundProcess: 'codex', lineageVerified: true,
  transcriptAvailable: false, transcript: 'unverified', pendingPrompt: null, attention: null, windowSize: null,
  latestSeq: 0, summary: '', updatedAt: '',
};
const claude: DodoSession = { ...pane, id: 'pane2', provider: 'claude', title: 'Claude', status: 'READY' };
const task: CodexTask = { id: 'thread1', title: 'Review', cwd: '/work', updatedAt: 1, status: 'WAIT' };
const panes = [pane, claude];

test('shared tasks and Claude panes count once each; all Codex terminals remain reachable', () => {
  const extraPane = { ...pane, id: 'pane3', projectPath: '/standalone' };
  const list = getSessionList([...panes, extraPane], [task], false, 'all', 'all', '');
  assert.equal(list.terminalFallback, false);
  assert.deepEqual(list.counts, { all: 2, WAIT: 1, RUN: 0, READY: 1 });
  assert.deepEqual(list.visibleTasks, [task]);
  assert.deepEqual(list.claudePanes, [claude]);
  assert.deepEqual(list.codexPanes, [pane, extraPane]);
});

test('an empty or offline backend falls back to pane counts even with cached tasks', () => {
  for (const [tasks, offline] of [[[], false], [[task], true], [undefined, true]] as const) {
    const list = getSessionList(panes, tasks && [...tasks], offline, 'codex', 'all', '');
    assert.equal(list.terminalFallback, true);
    assert.deepEqual(list.counts, { all: 1, WAIT: 1, RUN: 0, READY: 0 });
    assert.deepEqual(list.visibleTasks, []);
    assert.deepEqual(list.codexPanes, [pane]);
    assert.deepEqual(list.claudePanes, []);
  }
  assert.equal(getSessionList(panes, undefined, false, 'all', 'all', '').terminalFallback, false);
});

test('filters narrow the terminal disclosure without making it the primary source', () => {
  const standalone = { ...pane, alias: 'Older CLI', status: 'READY' as const };
  const list = getSessionList([standalone, claude], [task], false, 'codex', 'READY', '  older  ');
  assert.equal(list.terminalFallback, false);
  assert.deepEqual(list.counts, { all: 1, WAIT: 1, RUN: 0, READY: 0 });
  assert.deepEqual(list.visibleTasks, []);
  assert.deepEqual(list.codexPanes, [standalone]);
  const claudeOnly = getSessionList(panes, [task], false, 'claude', 'all', '');
  assert.deepEqual(claudeOnly.codexPanes, []);
  assert.deepEqual(claudeOnly.visibleTasks, []);
  assert.equal(claudeOnly.counts.all, 1);
});
