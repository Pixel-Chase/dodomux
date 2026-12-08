/**
 * The Claude models a pane can switch to, as the installed Claude Code lists
 * them in its own `/model` picker. The server reads them from Claude Code and
 * caches them; see `server/modules/providers/services/claude-model-catalog.service.ts`.
 */
export type ClaudeModelEntry = {
  /** What `/model <value>` takes: an alias such as `fable` or a full model id. */
  value: string;
  /** The model id the value resolves to now, such as `claude-fable-5-2`; empty when unknown. */
  resolvedModel: string;
  displayName: string;
  description: string;
  /** Listed among the picker's further models rather than its main list. */
  overflow: boolean;
};

export type ClaudeModelCatalog = {
  /**
   * `claude`: read from the installed Claude Code. `fallback`: that failed, so
   * only the long-standing aliases are offered and `models` is empty.
   */
  source: 'claude' | 'fallback';
  claudeVersion: string | null;
  fetchedAt: string | null;
  models: ClaudeModelEntry[];
};

/** The aliases offered when Claude Code could not be asked for its models. */
export const CLAUDE_FALLBACK_MODEL_ALIASES = ['default', 'sonnet', 'opus', 'haiku', 'opusplan'] as const;

/**
 * True for a value that may be typed after `/model `: an alias or a model id
 * such as `claude-opus-4-6` or `sonnet[1m]`. Spaces, quotes, slashes and
 * control characters are refused, so the value cannot become another command.
 */
export function isClaudeModelValue(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,99}$/.test(value);
}
