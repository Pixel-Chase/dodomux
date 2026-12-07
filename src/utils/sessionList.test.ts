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

test('each tab counts and lists its own identities even in the same directory', () => {
  const sibling = { ...task, id: 'thread2', status: 'RUN' as const };
  const tasks = [task, sibling];
  const terminal = getSessionList('list', panes, tasks, 'all', 'all', '');
  assert.deepEqual(terminal.visiblePanes, panes);
  assert.deepEqual(terminal.visibleTasks, []);
  assert.deepEqual(terminal.counts, { all: 2, WAIT: 1, RUN: 0, READY: 1 });

  const codex = getSessionList('codex', panes, tasks, 'all', 'all', '');
  assert.deepEqual(codex.visiblePanes, []);
  assert.deepEqual(codex.visibleTasks, tasks);
  assert.deepEqual(codex.counts, { all: 2, WAIT: 1, RUN: 1, READY: 0 });
});

test('an offline or empty Codex list never substitutes a terminal', () => {
  for (const tasks of [undefined, []]) {
    const codex = getSessionList('codex', panes, tasks, 'all', 'all', '');
    assert.deepEqual(codex, { counts: { all: 0, WAIT: 0, RUN: 0, READY: 0 }, visiblePanes: [], visibleTasks: [] });
    assert.deepEqual(getSessionList('list', panes, tasks, 'all', 'all', '').visiblePanes, panes);
  }
});

test('search, provider and status filters apply to the selected tab', () => {
  const standalone = { ...pane, alias: 'Older CLI', status: 'READY' as const };
  const terminal = getSessionList('list', [standalone, claude], [task], 'codex', 'READY', '  older  ');
  assert.deepEqual(terminal.visiblePanes, [standalone]);
  assert.deepEqual(terminal.counts, { all: 1, WAIT: 0, RUN: 0, READY: 1 });
  const codex = getSessionList('codex', panes, [task], 'all', 'WAIT', '  /WORK  ');
  assert.deepEqual(codex.visibleTasks, [task]);
  assert.deepEqual(getSessionList('codex', panes, [task], 'all', 'READY', 'review').visibleTasks, []);
  assert.deepEqual(getSessionList('codex', panes, [task], 'all', 'all', 'desk').visibleTasks, []);
});
