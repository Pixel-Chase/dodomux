/** A live PermissionRequest. Nothing here encodes a terminal key or menu position. */
export type ClaudeQuestion = {
  question: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string; preview?: string }>;
};

export type ClaudePrompt = { id: string } & (
  | { kind: 'question'; questions: ClaudeQuestion[] }
  | { kind: 'approval' | 'plan'; title: string; toolDetail: string }
);

export type ClaudeAnswer =
  | { behavior: 'allow'; answers?: (number[] | string)[] }
  | { behavior: 'deny'; message?: string };
