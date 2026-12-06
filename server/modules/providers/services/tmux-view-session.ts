/**
 * DodoMux's private tmux "view" sessions.
 *
 * The phone's full terminal attaches through a session grouped with the
 * agent's session, so picking the agent's window or sizing the phone's screen
 * never moves the desktop. A view session owns no work of its own: it shares
 * the agent session's windows, is destroyed when its client detaches, is
 * hidden from discovery, and is removed with the session it mirrors.
 */

const VIEW_SESSION_RE = /^dodomux-view-(\d+)-(\d+)-v$/;

/** The view session for one pane; the "-v" suffix stops tmux prefix matches. */
export function tmuxViewSessionName(tmux: { sessionId: string; paneId: string }): string {
  return `dodomux-view-${tmux.sessionId.replace(/\D/g, '')}-${tmux.paneId.replace(/\D/g, '')}-v`;
}

export function isTmuxViewSessionName(name: string): boolean {
  return VIEW_SESSION_RE.test(name);
}

/** True when `name` is a view session created for a pane of `sessionId`. */
export function isTmuxViewSessionOf(name: string, sessionId: string): boolean {
  const match = VIEW_SESSION_RE.exec(name);
  return Boolean(match) && `$${match![1]}` === sessionId;
}
