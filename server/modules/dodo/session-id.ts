import { createHash } from 'node:crypto';

import type { TmuxPaneIdentity } from '../../../shared/tmux.js';

/**
 * The id the phone uses for an agent pane, derived only from the pane's tmux
 * coordinates. The session list, `/session/<id>` links and push notifications
 * all build it here, so a notification always opens the pane it is about.
 *
 * It is URL-safe (no percent-encoding layers to get wrong) and keeps panes of
 * different tmux servers apart through a short digest of the socket path,
 * which itself is not revealed.
 */
export function dodoSessionId(tmux: TmuxPaneIdentity): string {
  const socket = createHash('sha256').update(tmux.socketPath).digest('hex').slice(0, 8);
  const number = (value: string) => encodeURIComponent(value.replace(/^[$@%]/, ''));
  return [socket, number(tmux.sessionId), number(tmux.windowId), number(tmux.paneId)].join('-');
}

/** In-app link to a pane's conversation, as used by notification clicks. */
export function dodoSessionHref(tmux: TmuxPaneIdentity): string {
  return `/session/${dodoSessionId(tmux)}`;
}
