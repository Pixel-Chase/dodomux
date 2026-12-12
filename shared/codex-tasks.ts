// A shared Codex task is addressed by the daemon's thread id, independently of tmux.
export const isCodexThreadId = (id: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

export type CodexTask = {
  id: string;
  title: string;
  cwd: string;
  projectId?: string;
  unloaded?: boolean;
  status: 'RUN' | 'READY' | 'ERROR' | 'WAIT';
  updatedAt: number;
  model?: string;
  reasoningEffort?: string;
};

export type CodexCatalogPage = {
  tasks: CodexTask[];
  projects: Record<string, string>;
  nextCursor: string | null;
};

export const MAX_TASK_SKILLS = 8;
export const MAX_TASK_MESSAGE_CHARS = 12_000;
export const MAX_TASK_REQUEST_BYTES = 25 * 1024 * 1024;

export type TaskSkill = {
  id: string;
  name: string;
  description: string;
  scope: 'project' | 'user' | 'builtin';
  trigger: '$';
};

export type TaskSendRequest = {
  attachment: string;
  expectedTurnId: string | null;
  lastStoredTurnId?: string | null;
  text: string;
  skillIds?: string[];
  images?: { mediaType: string; data: string }[];
  model?: string;
  effort?: string;
};

export type TaskModelOption = {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
};

export type CodexBuiltinCommandId = 'clear' | 'compact' | 'review';

export type TaskCommandRequest = {
  attachment: string;
  command: CodexBuiltinCommandId;
  expectedTurnId?: null;
  lastStoredTurnId?: string | null;
  instructions?: string;
  model?: string;
};

export type TaskCommandResponse = {
  ok: true;
  newThreadId?: string;
};

export type TaskMessage = {
  id: string;
  role: 'assistant' | 'user' | 'tool';
  kind: 'text' | 'thinking' | 'tool' | 'error';
  content: string;
  timestamp: string;
  userImages?: { index: number; mediaType: string }[];
  toolName?: string;
  toolSummary?: string;
  toolResult?: { content: string; isError: boolean; truncated: boolean };
  toolId?: string;
  toolImages?: { index: number; mediaType: string; bytes: number; recorded?: boolean }[];
  imageCount?: number;
  truncated?: boolean;
};

export type TaskQuestion = {
  id: string;
  question: string;
  options: { label: string; description: string }[];
  freeText: boolean;
};

export type TaskDecision = 'accept' | 'decline' | 'cancel';
export type TaskPrompt = { token: string } & (
  | { kind: 'command' | 'file'; description: string; choices: TaskDecision[] }
  | { kind: 'permissions'; description: string; permissions: Record<string, unknown>; choices: TaskDecision[] }
  | { kind: 'questions'; questions: TaskQuestion[] }
  | { kind: 'unsupported' }
);
export type TaskPage = { messages: TaskMessage[]; nextCursor: string | null };
export type TaskInterruptRequest = {
  attachment: string;
  expectedTurnId: string;
};

export type TaskDetail = TaskPage & {
  task: CodexTask;
  prompts: TaskPrompt[];
  attachment: string;
  activeTurnId: string | null;
  lastStoredTurnId: string | null;
  /** Status for lastStoredTurnId. Only the daemon's terminal state confirms an interruption. */
  interruption: 'requested' | 'interrupted' | null;
};
