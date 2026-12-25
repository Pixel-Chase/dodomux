export type SessionStatus = 'RUN' | 'WAIT' | 'READY' | 'ERROR';

export type ProviderKind = 'claude' | 'codex';

export type TmuxCoordinate = {
  socketPath: string;
  sessionId: string;
  windowId: string;
  paneId: string;
  sessionName: string;
};

export type ProcessGeneration = {
  pid: number;
  startedAtMs: number;
};

/** A menu the agent is waiting on: approval, plan confirmation, question, or a question form's review. */
export type PendingPrompt = {
  id: string;
  /** `review`: the last step of a question form; `body` lists the answers given. */
  kind: 'approval' | 'plan' | 'question' | 'review';
  title: string;
  question: string;
  body: string | null;
  toolDetail?: string;
  options: Array<{ label: string; description?: string; preview?: string }>;
  multiSelect: boolean;
  checkedChoiceNumbers: number[];
  customOptionNumber: number | null;
};

export type TranscriptState = 'verified' | 'unavailable';

export type TranscriptToolResult = {
  content: string;
  isError: boolean;
  truncated: boolean;
};

/** One phone-friendly conversation turn derived from the agent transcript. */
export type TranscriptTurn = {
  id: string;
  /** `notice`: an event nobody typed, such as a background task ending. */
  kind: 'text' | 'thinking' | 'tool' | 'error' | 'notice';
  role: 'user' | 'assistant' | 'tool';
  content: string;
  timestamp: string;
  truncated?: boolean;
  imageCount?: number;
  commandName?: string;
  /** Verified user-submitted images addressable via `/sessions/:id/message-images/:messageId/:index`. */
  userImages?: Array<{ index: number; mediaType: string }>;
  toolName?: string;
  toolSummary?: string;
  toolInput?: string;
  toolResult?: TranscriptToolResult | null;
  /** The tool call id; with `toolImages`, it locates the images to load (see utils/toolImage). */
  toolId?: string;
  /** Images the tool returned (a Read of an image file, view_image, a screenshot). */
  toolImages?: Array<{ index: number; mediaType: string; bytes: number; recorded?: boolean }>;
  /** AskUserQuestion only: its questions with every option's description and preview. */
  askQuestions?: TranscriptAskQuestion[];
  /** `notice` only: how the background task ended (`completed`, `failed`, `killed`, …). */
  noticeStatus?: string;
};

export type TranscriptAskQuestion = {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: Array<{ label: string; description?: string; preview?: string; previewTruncated?: boolean }>;
};

export type SkillScope = 'project' | 'user' | 'builtin';

export type SkillTrigger = '/' | '$';

export type DodoSkillItem = {
  id?: string;
  name: string;
  description: string;
  scope: SkillScope;
  trigger: SkillTrigger;
};

export type DodoCommandItem = {
  id: string;
  name: string;
  description: string;
  /** Extra search terms (e.g. "new" for Codex `/clear`). */
  keywords?: readonly string[];
  /** True when the command may carry trailing free-form instructions (e.g. `/review`, `/compact`). */
  acceptsArgs?: boolean;
};

export type ComposerReasoningEffortOption = {
  value: string;
  label: string;
  description?: string;
};

export type ComposerModelOption = {
  id: string;
  label: string;
  shortLabel?: string;
  description?: string;
  isDefault?: boolean;
  defaultEffort?: string;
  efforts?: readonly ComposerReasoningEffortOption[];
  /** Full model ids this option runs, e.g. `claude-fable-5-2` for `fable`. */
  matchIds?: readonly string[];
  /** Listed under "more models", folded away unless it is the active one. */
  secondary?: boolean;
};

export type SendImagePayload = {
  mediaType: string;
  data: string;
};

export type SendTurnInput = {
  message: string;
  images?: SendImagePayload[];
  skillIds?: string[];
  model?: string;
  effort?: string;
};

export type SessionDetailResponse = {
  session: DodoSession;
  messages: TranscriptTurn[];
  hasMore: boolean;
  total: number;
  cursorLost: boolean;
  cliOutput?: string;
};

export type DodoSession = {
  id: string;
  provider: ProviderKind;
  title: string;
  alias?: string | null;
  projectPath: string;
  branch: string;
  status: SessionStatus;
  /**
   * Background tasks the agent's ended turn waits on: the status is `RUN` but
   * the prompt is idle, and the agent resumes when each task ends. 0 or absent otherwise.
   */
  backgroundTasks?: number;
  tmux: TmuxCoordinate;
  generation: ProcessGeneration;
  activeForegroundProcess: string;
  lineageVerified: boolean;
  transcriptAvailable: boolean;
  transcript: TranscriptState;
  hookPreview?: string;
  pendingPrompt: PendingPrompt | null;
  /** The screen looks like a menu or question DodoMux did not recognize. */
  attention: 'unrecognized-prompt' | null;
  windowSize: {
    cols: number;
    rows: number;
    paneCols?: number;
    paneRows?: number;
    windowPanes?: number;
  } | null;
  updatedAt: string;
  latestSeq: number;
  summary: string;
  model?: string | null;
};

export type AuthStatusResponse = {
  authMode: 'passkey';
  rpId: string;
  publicOrigin: string;
  envConfigured: boolean;
  hasBoundDevices: boolean;
  deviceCount: number;
  isAuthenticated: boolean;
  user: { id: number; username: string } | null;
  locale?: 'en' | 'zh' | null;
  localeConfigured?: boolean;
};

export type PasskeyDeviceItem = {
  id: string;
  deviceName: string;
  counter: number;
  transports: string[];
  createdAt: number;
  lastUsedAt: number;
};

export type CtrlLetterKey =
  | 'CtrlA' | 'CtrlB' | 'CtrlC' | 'CtrlD' | 'CtrlE' | 'CtrlF' | 'CtrlG'
  | 'CtrlH' | 'CtrlI' | 'CtrlJ' | 'CtrlK' | 'CtrlL' | 'CtrlM' | 'CtrlN'
  | 'CtrlO' | 'CtrlP' | 'CtrlQ' | 'CtrlR' | 'CtrlS' | 'CtrlT' | 'CtrlU'
  | 'CtrlV' | 'CtrlW' | 'CtrlX' | 'CtrlY' | 'CtrlZ';

/** Keys the raw terminal may send; the server maps them to tmux key names. */
export type RawTerminalKey =
  | 'Escape' | 'Tab' | 'ShiftTab' | CtrlLetterKey
  | 'Up' | 'Down' | 'Left' | 'Right' | 'Enter' | 'Backspace' | 'Space'
  | 'PageUp' | 'PageDown' | 'Home' | 'End';
