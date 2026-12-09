import type { ProviderKind } from '../types/dodo';

/**
 * Where the phone loads an image a tool returned or the user attached.
 * Claude pane sessions serve from the pane's verified transcript; Codex shared
 * tasks serve from the task thread's item store or workspace-contained files.
 */
export function toolImageUrl(
  sessionId: string,
  toolId: string,
  index: number,
  provider: ProviderKind = 'claude',
  recorded = false,
): string {
  if (provider === 'codex') {
    const query = new URLSearchParams({ kind: recorded ? 'recorded' : 'tool', item: toolId, index: String(index) });
    return `/api/dodo/codex-tasks/${encodeURIComponent(sessionId)}/item-image?${query.toString()}`;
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
    const query = new URLSearchParams({ kind: 'user', item: messageId, index: String(index) });
    return `/api/dodo/codex-tasks/${encodeURIComponent(sessionId)}/item-image?${query.toString()}`;
  }
  return `/api/dodo/sessions/${encodeURIComponent(sessionId)}/message-images/${encodeURIComponent(messageId)}/${index}`;
}
