import type { CodexTask } from '../../shared/codex-tasks';
import type { DodoSession, ProviderKind, SessionStatus } from '../types/dodo';

export type SessionListFilter = 'all' | Exclude<SessionStatus, 'ERROR'>;

export type ListSection = 'list' | 'codex';

export function getSessionList(
  section: ListSection,
  sessions: DodoSession[],
  tasks: CodexTask[] | undefined,
  provider: ProviderKind | 'all',
  filter: SessionListFilter,
  query: string,
) {
  const availableTasks = section === 'codex' ? tasks ?? [] : [];
  const panes = section === 'list' ? sessions.filter(p => provider === 'all' || p.provider === provider) : [];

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
    visibleTasks: availableTasks.filter(t => matches(t.status, [t.title, t.cwd])),
  };
}
