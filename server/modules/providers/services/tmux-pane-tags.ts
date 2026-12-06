/**
 * tmux user options DodoMux keeps on a pane it knows about. Panes tagged
 * before the rename carry the upstream ChatMux names, so reads fall back to
 * those and clearing removes both.
 */
const TAG_PREFIX = '@dodomux_';
const LEGACY_TAG_PREFIX = '@chatmux_';

const TAG_NAMES = ['cli_kind', 'full_access', 'provider_session_id', 'codex_thread_id'] as const;
type TagName = (typeof TAG_NAMES)[number];

/** User-defined display alias kept on a pane (survives stopping/restarting the agent in the pane). */
export const PANE_ALIAS_OPTION = `${TAG_PREFIX}alias`;

/** A `list-panes -F` field for the pane's user-defined display alias. */
export const PANE_ALIAS_FORMAT = `#{${PANE_ALIAS_OPTION}}`;

export const PANE_TAGS: Readonly<Record<TagName, string>> = Object.freeze(
  Object.fromEntries(TAG_NAMES.map((name) => [name, `${TAG_PREFIX}${name}`])) as Record<TagName, string>,
);

/** A `list-panes -F` field for the tag: the current option, else the legacy one. */
export function paneTagFormat(name: TagName): string {
  return `#{?${TAG_PREFIX}${name},#{${TAG_PREFIX}${name}},#{${LEGACY_TAG_PREFIX}${name}}}`;
}

/** Every option to unset when a pane stops being an agent pane. */
export const ALL_PANE_TAG_OPTIONS: readonly string[] = Object.freeze(
  TAG_NAMES.flatMap((name) => [`${TAG_PREFIX}${name}`, `${LEGACY_TAG_PREFIX}${name}`]),
);
