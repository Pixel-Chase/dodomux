/**
 * The session a `/session/<id>` path points at. Session ids come from the
 * server (URL-safe pane ids), and the same links are opened by notification
 * clicks, so anything else is ignored rather than guessed.
 */
export function sessionIdFromPath(path: string): string | null {
  const match = path.match(/^\/session\/([^/?#]+)\/?(?:[?#].*)?$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!) || null;
  } catch {
    return null;
  }
}

/** The path of a session link, as used in the address bar. */
export function sessionPath(id: string): string {
  return `/session/${encodeURIComponent(id)}`;
}
