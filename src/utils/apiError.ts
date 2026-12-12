import type { MessageKey } from '../i18n/messages/en';

export type ApiErrorLike = {
  code?: unknown;
  status?: unknown;
  message?: unknown;
};

const API_ERROR_CODE_KEYS: Record<string, MessageKey> = {
  PUSH_TEST_RATE_LIMITED: 'apiErr.pushTestRateLimited',
  NO_PUSH_SUBSCRIPTIONS: 'apiErr.noPushSubscriptions',
  endpoint_owned_by_another_user: 'apiErr.pushEndpointOwned',
  INVALID_PUSH_SUBSCRIPTION: 'apiErr.invalidPushSubscription',
  SESSION_NOT_FOUND: 'apiErr.sessionNotFound',
  SESSION_TARGET_MISMATCH: 'apiErr.paneChanged',
  TMUX_PANE_GENERATION_MISMATCH: 'apiErr.paneChanged',
  TMUX_PROCESS_GENERATION_MISMATCH: 'apiErr.paneChanged',
  PANE_IS_TERMINAL_ONLY: 'apiErr.paneTerminalOnly',
  EMPTY_MESSAGE: 'apiErr.emptyMessage',
  TMUX_INTERACTIVE_PROMPT_STALE: 'apiErr.promptStale',
  TMUX_INTERACTIVE_CHOICE_INVALID: 'apiErr.promptChoiceInvalid',
  TMUX_INTERACTIVE_CHOICE_UNSUPPORTED: 'apiErr.promptChoiceInvalid',
  INVALID_MODEL: 'apiErr.invalidModel',
  MODEL_SWITCH_BUSY: 'apiErr.modelSwitchBusy',
  INVALID_TMUX_RAW_INPUT: 'apiErr.invalidRawInput',
  INVALID_SESSION_ALIAS: 'apiErr.invalidAlias',
  AGENT_PROCESS_STILL_RUNNING: 'apiErr.agentStillRunning',
  TMUX_SESSION_HAS_OTHER_PANES: 'apiErr.sessionHasOtherPanes',
  STATUS_UNAVAILABLE: 'apiErr.statusUnavailable',
  CLAUDE_QUOTA_FAILED: 'apiErr.claudeQuotaFailed',
  CLAUDE_SETTINGS_UNREADABLE: 'apiErr.claudeSettingsUnreadable',
  CODEX_OFFLINE: 'apiErr.codexOffline',
  CODEX_STALE: 'apiErr.codexStale',
  CODEX_ACTIVE_WRITER: 'apiErr.codexActiveWriter',
  CODEX_UNSUPPORTED: 'apiErr.codexUnsupported',
  CODEX_FAILED: 'apiErr.codexFailed',
  TASK_NOT_FOUND: 'apiErr.taskNotFound',
  INVALID_TASK_INPUT: 'apiErr.invalidTaskInput',
  IMAGE_UPLOAD_FAILED: 'apiErr.imageUploadFailed',
  SKILL_DIRECTORY_UNAVAILABLE: 'apiErr.skillDirUnavailable',
  UNKNOWN_SKILL: 'apiErr.unknownSkill',
  REGISTRATION_DISABLED: 'apiErr.registrationDisabled',
  PASSKEY_NOT_FOUND: 'apiErr.passkeyNotFound',
};

export function mapApiErrorKey(code: unknown): MessageKey | null {
  if (typeof code !== 'string' || !code) return null;
  return API_ERROR_CODE_KEYS[code] ?? null;
}

/**
 * Translates a server error by its stable `code`, falling back to a localized
 * context message instead of leaking raw English server strings into non-English UIs.
 */
export function resolveApiError(
  err: unknown,
  t: (key: MessageKey) => string,
  fallbackKey: MessageKey,
): string {
  const code = err && typeof err === 'object' ? (err as ApiErrorLike).code : undefined;
  const mappedKey = mapApiErrorKey(code);
  return t(mappedKey ?? fallbackKey);
}
