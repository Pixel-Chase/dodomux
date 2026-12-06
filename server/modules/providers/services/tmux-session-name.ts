// tmux session names are simple tokens; reject anything that could be an argv
// or shell surprise before it reaches tmux. '.' and ':' are excluded because
// tmux silently rewrites them to '_', which would leave every later lookup
// pointing at a name that does not exist.
const TMUX_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A name for a new tmux session: a simple token, never the reserved `company`. */
export function isValidSpawnName(name: unknown): name is string {
  return typeof name === 'string' && TMUX_NAME_RE.test(name) && name.toLowerCase() !== 'company';
}
