import { isCodexThreadId } from '../../shared/codex-tasks';
import type { DodoSession } from '../types/dodo';

import { sessionIdFromPath, sessionPath } from './sessionLink';

export type SessionView = 'conversation' | 'terminal';

/**
 * A Codex pane is a terminal only: Codex conversations are the tasks of the
 * Codex tab. A Claude pane opens on its conversation unless the terminal was
 * asked for.
 */
export function paneView(
  session: Pick<DodoSession, 'provider'> | null,
  requested?: SessionView,
): { view: SessionView; hasConversation: boolean } {
  const hasConversation = session?.provider !== 'codex';
  const terminal = !hasConversation || requested === 'terminal';
  return { view: terminal ? 'terminal' : 'conversation', hasConversation };
}

/** Pane links use paths for notifications. Other screens use the hash. */
export type AppRoute =
  | { name: 'list' }
  | { name: 'codex' }
  | { name: 'session'; id: string; view?: SessionView }
  | { name: 'codex-task'; id: string }
  | { name: 'new' }
  | { name: 'status' }
  | { name: 'settings' };

export function parseRoute(pathname: string, hash: string, search = ''): AppRoute {
  const id = sessionIdFromPath(pathname);
  if (id) {
    const tab = new URLSearchParams(search).get('tab');
    return tab === 'terminal' || tab === 'conversation' ? { name: 'session', id, view: tab } : { name: 'session', id };
  }
  if (hash === '#/codex') return { name: 'codex' };
  if (hash.startsWith('#/codex/')) {
    const threadId = hash.slice(8);
    return isCodexThreadId(threadId) ? { name: 'codex-task', id: threadId } : { name: 'codex' };
  }
  if (hash === '#/new') return { name: 'new' };
  if (hash === '#/status') return { name: 'status' };
  if (hash === '#/settings') return { name: 'settings' };
  return { name: 'list' };
}

export function routeUrl(route: AppRoute): string {
  switch (route.name) {
    case 'session':
      return sessionPath(route.id) + (route.view ? '?tab=' + route.view : '');
    case 'codex':
      return '/#/codex';
    case 'codex-task':
      return '/#/codex/' + route.id;
    case 'new':
      return '/#/new';
    case 'status':
      return '/#/status';
    case 'settings':
      return '/#/settings';
    default:
      return '/';
  }
}

/** The pairing code a pairing link (`/pair?code=…`) carries, if any. */
export function pairCodeFromSearch(search: string): string | null {
  return new URLSearchParams(search).get('code');
}

/**
 * The address to show once a pairing link has been used: the code removed,
 * and `/pair` replaced by the list. Null when there is nothing to remove.
 */
export function urlWithoutPairCode(pathname: string, search: string, hash: string): string | null {
  const params = new URLSearchParams(search);
  const onPairPath = pathname === '/pair' || pathname.startsWith('/pair/');
  if (!params.has('code') && !onPairPath) return null;
  params.delete('code');
  const query = params.toString();
  return `${onPairPath ? '/' : pathname}${query ? `?${query}` : ''}${hash}`;
}
