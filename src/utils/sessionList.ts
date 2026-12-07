import type { CodexTask } from '../../shared/codex-tasks';
import type { DodoSession, ProviderKind, SessionStatus } from '../types/dodo';

export type SessionListFilter = 'all' | Exclude<SessionStatus, 'ERROR'>;

export function getSessionList(
  sessions: DodoSession[],
  tasks: CodexTask[] | undefined,
  tasksOffline: boolean,
  provider: ProviderKind | 'all',
  filter: SessionListFilter,
  query: string,
) {
  // Decide fallback from the whole daemon result, before search and status filters.
  const terminalFallback = tasksOffline || tasks?.length === 0;
  const availableTasks = tasksOffline || provider === 'claude' ? [] : tasks ?? [];
  const panes = sessions.filter(p => provider === 'all' || p.provider === provider);
  const claude = panes.filter(p => p.provider === 'claude');
  const codex = panes.filter(p => p.provider === 'codex');

  const counts = { all: 0, WAIT: 0, RUN: 0, READY: 0 };
  for (const row of [...availableTasks, ...(terminalFallback ? panes : claude)]) {
    counts.all++;
    if (row.status !== 'ERROR') counts[row.status]++;
  }

  const needle = query.trim().toLowerCase();
  const matches = (status: SessionStatus, fields: (string | null | undefined)[]) =>
    (filter === 'all' || status === filter) && (!needle || fields.some(field => field?.toLowerCase().includes(needle)));
  const matchesPane = (p: DodoSession) =>
    matches(p.status, [p.title, p.alias, p.tmux.sessionName, p.projectPath, p.summary, p.branch]);

  return {
    terminalFallback,
    counts,
    claudePanes: claude.filter(matchesPane),
    codexPanes: codex.filter(matchesPane),
    visibleTasks: availableTasks.filter(t => matches(t.status, [t.title, t.cwd])),
  };
}
