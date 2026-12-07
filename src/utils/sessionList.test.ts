import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexTask } from '../../shared/codex-tasks';
import type { DodoSession } from '../types/dodo';

import { getSessionList, groupCodexTasks, mergeCodexTasks } from './sessionList';

const pane: DodoSession = {
  id: 'pane1', provider: 'codex', title: 'Codex CLI', projectPath: '/work', branch: 'main', status: 'WAIT',
  tmux: { socketPath: '/test', sessionId: '$1', paneId: '%1', windowId: '@1', sessionName: 'desk' },
  generation: { pid: 1, startedAtMs: 1 }, activeForegroundProcess: 'codex', lineageVerified: true,
  transcriptAvailable: false, transcript: 'unavailable', pendingPrompt: null, attention: null, windowSize: null,
  latestSeq: 0, summary: '', updatedAt: '',
};
const claude: DodoSession = { ...pane, id: 'pane2', provider: 'claude', title: 'Claude', status: 'READY' };
const task: CodexTask = { id: 'thread1', title: 'Review', cwd: '/work', updatedAt: 1, status: 'WAIT' };
const panes = [pane, claude];

test('each tab counts and lists its own identities even in the same directory', () => {
  const sibling = { ...task, id: 'thread2', status: 'RUN' as const };
  const tasks = [task, sibling];
  const terminal = getSessionList('list', panes, tasks, 'all', '');
  assert.deepEqual(terminal.visiblePanes, panes);
  assert.deepEqual(terminal.visibleTasks, []);
  assert.deepEqual(terminal.counts, { all: 2, WAIT: 1, RUN: 0, READY: 1 });

  const codex = getSessionList('codex', panes, tasks, 'all', '');
  assert.deepEqual(codex.visiblePanes, []);
  assert.deepEqual(codex.visibleTasks, tasks);
  assert.deepEqual(codex.counts, { all: 2, WAIT: 1, RUN: 1, READY: 0 });
});

test('an offline or empty Codex list never substitutes a terminal', () => {
  for (const tasks of [undefined, []]) {
    const codex = getSessionList('codex', panes, tasks, 'all', '');
    assert.deepEqual(codex, { counts: { all: 0, WAIT: 0, RUN: 0, READY: 0 }, visiblePanes: [], visibleTasks: [] });
    assert.deepEqual(getSessionList('list', panes, tasks, 'all', '').visiblePanes, panes);
  }
});

test('search and status filters apply to the selected tab', () => {
  const standalone = { ...pane, alias: 'Older CLI', status: 'READY' as const };
  const terminal = getSessionList('list', [standalone, claude], [task], 'READY', '  older  ');
  assert.deepEqual(terminal.visiblePanes, [standalone]);
  assert.deepEqual(terminal.counts, { all: 2, WAIT: 0, RUN: 0, READY: 2 });
  const codex = getSessionList('codex', panes, [task], 'WAIT', '  /WORK  ');
  assert.deepEqual(codex.visibleTasks, [task]);
  assert.deepEqual(getSessionList('codex', panes, [task], 'READY', 'review').visibleTasks, []);
  assert.deepEqual(getSessionList('codex', panes, [task], 'all', 'desk').visibleTasks, []);
});

test('project assignment groups worktrees and preserves distinct fallback directories', () => {
  const rows = [
    { ...task, id: 'a', projectId: 'p', cwd: '/one/app' },
    { ...task, id: 'b', projectId: 'p', cwd: '/trees/worktree' },
    { ...task, id: 'c', cwd: '/two/app' },
    { ...task, id: 'd', cwd: '/three/app' },
  ];
  const projects = { p: 'App' };
  const tasks = mergeCodexTasks([rows[1]], { tasks: rows, projects, nextCursor: null });
  assert.deepEqual(tasks.map(row => row.id), ['b', 'a', 'c', 'd']);
  assert.deepEqual(groupCodexTasks(tasks, projects).map(g => [g.title, g.tasks.length]), [
    ['App', 2], ['/two/app', 1], ['/three/app', 1],
  ]);
  assert.equal(getSessionList('codex', [], tasks, 'all', 'app', projects).visibleTasks.length, 4);
});
