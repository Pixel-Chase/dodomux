import { isCodexThreadId } from '../../shared/codex-tasks';

import { sessionIdFromPath, sessionPath } from './sessionLink';

/**
 * Where the app is, derived from the address bar. Sessions keep their
 * `/session/<id>` path (notification clicks open it); the status, settings
 * and new-session pages live in the hash so no server route is needed for them.
 */
export type AppRoute =
  | { name: 'list' }
  | { name: 'session'; id: string }
  | { name: 'codex-task'; id: string }
  | { name: 'new' }
  | { name: 'status' }
  | { name: 'settings' };

export function parseRoute(pathname: string, hash: string): AppRoute {
  const id = sessionIdFromPath(pathname);
  if (id) return { name: 'session', id };
  if (hash.startsWith('#/codex/') && isCodexThreadId(hash.slice(8))) return { name: 'codex-task', id: hash.slice(8) };
  if (hash === '#/new') return { name: 'new' };
  if (hash === '#/status') return { name: 'status' };
  if (hash === '#/settings') return { name: 'settings' };
  return { name: 'list' };
}

export function routeUrl(route: AppRoute): string {
  switch (route.name) {
    case 'session':
      return sessionPath(route.id);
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
