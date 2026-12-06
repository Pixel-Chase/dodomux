/**
 * Where the phone loads an image a tool returned to the agent. The server
 * serves it from the pane's verified transcript (see `/tool-images` in
 * server/routes/dodo-takeover.ts); the turn list carries only references.
 */
export function toolImageUrl(sessionId: string, toolId: string, index: number): string {
  return `/api/dodo/sessions/${encodeURIComponent(sessionId)}/tool-images/${encodeURIComponent(toolId)}/${index}`;
}

export function userMessageImageUrl(sessionId: string, messageId: string, index: number): string {
  return `/api/dodo/sessions/${encodeURIComponent(sessionId)}/message-images/${encodeURIComponent(messageId)}/${index}`;
}
