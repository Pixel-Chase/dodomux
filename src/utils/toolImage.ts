import type { ProviderKind } from '../types/dodo';

/**
 * Where the phone loads an image a tool returned or the user attached.
 * Claude pane sessions serve from the pane's verified transcript; Codex shared
 * tasks serve only images referenced by an exact thread item.
 */
export function codexImageUrl(
  sessionId: string, item: string, kind: 'user' | 'tool' | 'recorded' | 'markdown', index: number,
): string {
  const query = new URLSearchParams({ kind, item, index: String(index) });
  return `/api/dodo/codex-tasks/${encodeURIComponent(sessionId)}/item-image?${query.toString()}`;
}

export function toolImageUrl(
  sessionId: string,
  toolId: string,
  index: number,
  provider: ProviderKind = 'claude',
  recorded = false,
): string {
  if (provider === 'codex') {
    return codexImageUrl(sessionId, toolId, recorded ? 'recorded' : 'tool', index);
  }
  return `/api/dodo/sessions/${encodeURIComponent(sessionId)}/tool-images/${encodeURIComponent(toolId)}/${index}`;
}

export function userMessageImageUrl(
  sessionId: string,
  messageId: string,
  index: number,
  provider: ProviderKind = 'claude',
): string {
  if (provider === 'codex') {
    return codexImageUrl(sessionId, messageId, 'user', index);
  }
  return `/api/dodo/sessions/${encodeURIComponent(sessionId)}/message-images/${encodeURIComponent(messageId)}/${index}`;
}
