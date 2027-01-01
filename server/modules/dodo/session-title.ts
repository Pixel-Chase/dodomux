/**
 * Display title priority: explicit pane `@dodomux_alias` > non-numeric tmux
 * session name > working directory basename > provider + pane id.
 * The session list and push notifications both use it, so a session has one name.
 */
export function sessionTitle(
  tmuxName: string | undefined,
  cwd: string | undefined,
  provider: string,
  paneId: string,
  alias?: string | null,
): string {
  const trimmedAlias = typeof alias === 'string' ? alias.trim() : '';
  if (trimmedAlias) return trimmedAlias;
  const folder = cwd ? cwd.replace(/\/+$/, '').split('/').pop() : '';
  if (tmuxName && !/^\d+$/.test(tmuxName)) return tmuxName;
  if (folder) return folder;
  return tmuxName || `${provider} (${paneId})`;
}
