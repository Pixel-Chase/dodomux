import type { CodexCatalogPage, CodexTask } from '../../shared/codex-tasks';
import type { DodoSession, SessionStatus } from '../types/dodo';

export type SessionListFilter = 'all' | Exclude<SessionStatus, 'ERROR'>;

export type ListSection = 'list' | 'codex';

export function getSessionList(
  section: ListSection,
  sessions: DodoSession[],
  tasks: CodexTask[] | undefined,
  filter: SessionListFilter,
  query: string,
  projects: Record<string, string> = {},
) {
  const availableTasks = section === 'codex' ? tasks ?? [] : [];
  const panes = section === 'list' ? sessions : [];

  const counts = { all: 0, WAIT: 0, RUN: 0, READY: 0 };
  for (const row of [...availableTasks, ...panes]) {
    counts.all++;
    if (row.status !== 'ERROR') counts[row.status]++;
  }

  const needle = query.trim().toLowerCase();
  const matches = (status: SessionStatus, fields: (string | null | undefined)[]) =>
    (filter === 'all' || status === filter) && (!needle || fields.some(field => field?.toLowerCase().includes(needle)));
  const matchesPane = (p: DodoSession) =>
    matches(p.status, [p.title, p.alias, p.tmux.sessionName, p.projectPath, p.summary, p.branch]);

  return {
    counts,
    visiblePanes: panes.filter(matchesPane),
    visibleTasks: availableTasks.filter(t => matches(t.status, [t.title, t.cwd, t.projectId && projects[t.projectId]])),
  };
}

export function mergeCodexTasks(live: CodexTask[], catalog: CodexCatalogPage | null) {
  const byId = new Map<string, CodexTask>();
  for (const task of catalog?.tasks ?? []) {
    byId.set(task.id, { ...task, unloaded: true, status: 'READY' });
  }
  for (const task of live) byId.set(task.id, task);
  const priority = (task: CodexTask) => task.status === 'WAIT' ? 0 : task.status === 'RUN' ? 1 : 2;
  return [...byId.values()].sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
}

export function groupCodexTasks(tasks: CodexTask[], projects: Record<string, string>) {
  const groups = new Map<string, { key: string; title: string; tasks: CodexTask[] }>();
  for (const task of tasks) {
    const key = task.projectId ? 'project:' + task.projectId : 'cwd:' + task.cwd;
    let group = groups.get(key);
    if (!group) {
      const title = task.projectId ? projects[task.projectId] || task.projectId : task.cwd;
      group = { key, title, tasks: [] };
      groups.set(key, group);
    }
    group.tasks.push(task);
  }
  return [...groups.values()];
}
