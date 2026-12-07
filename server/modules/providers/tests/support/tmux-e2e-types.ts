import type {
  ExternalCliSession,
  ExternalLocalCliKind,
} from '@/modules/providers/services/external-cli-sessions.service.js';
export type FakeAgentEvent =
  | { readonly type: 'ready'; readonly pid: number } | { readonly type: 'input'; readonly value: string }
  | { readonly type: 'interrupt' } | { readonly type: 'turn_started' } | { readonly type: 'turn_interrupted' }
  | { readonly type: 'turn_completed' } | { readonly type: 'transcript'; readonly path: string; readonly sessionId: string }
  | { readonly type: 'approval_requested' } | { readonly type: 'approval'; readonly decision: string };
export type FakeTmuxAgent = Readonly<{
  sessionName: string; logPath: string; events: () => Promise<FakeAgentEvent[]>; waitUntilReady: () => Promise<void>;
  waitForInput: (value: string) => Promise<void>; waitForInterrupt: (count?: number) => Promise<void>;
  waitForTurnStarted: () => Promise<void>; waitForTurnInterrupted: () => Promise<void>;
  waitForApproval: (decision: string) => Promise<void>;
}>;
export type FakeTranscriptTmuxAgent = FakeTmuxAgent & Readonly<{ sessionId: string; transcriptPath: string; waitForTranscript: (count?: number) => Promise<void> }>;
export type TmuxE2EHarness = Readonly<{
  root: string; workspace: string; discoverFromFreshProcess: () => Promise<ExternalCliSession[]>; dispose: () => Promise<void>;
  getSessionId: (sessionName: string) => Promise<string>; hasSession: (sessionName: string) => Promise<boolean>;
  capturePane: (paneId: string) => Promise<string>; killSession: (sessionName: string) => Promise<void>;
  startFakeExternal: (kind: ExternalLocalCliKind, sessionName: string, cwd?: string) => Promise<FakeTmuxAgent>;
  respawnFakeCodexPane: (sessionName: string, paneId: string, cwd?: string) => Promise<FakeTmuxAgent>;
  startFakeCodex: (sessionName: string, cwd?: string) => Promise<FakeTmuxAgent>;
  startFakeClaudeWithTranscript: (sessionName: string, sessionId: string, cwd?: string) => Promise<FakeTranscriptTmuxAgent>;
  startFakeCodexPane: (sessionName: string, cwd?: string) => Promise<FakeTmuxAgent>;
}>;
