import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../i18n/useI18n';
import type { DodoSession, DodoSkillItem, RawTerminalKey, SendTurnInput, TranscriptTurn } from '../types/dodo';
import { groupTranscriptTurns } from '../utils/groupTranscriptTurns';
import { promptOptionDetails } from '../utils/promptOptionDetails';

import { ConversationComposer } from './ConversationComposer';
import { MaterialIcon } from './MaterialIcon';
import { PromptPanel } from './PromptPanel';
import { ToolGroupView, TranscriptTurnView } from './TranscriptTurnView';

type ConversationPaneProps = {
  session: DodoSession;
  messages: TranscriptTurn[];
  hasMore: boolean;
  loadingOlder: boolean;
  lineageSafe: boolean;
  busyAction: boolean;
  actionError: string | null;
  skills: DodoSkillItem[];
  skillsLoading: boolean;
  onLoadOlder: () => Promise<void>;
  onSendTurn: (input: SendTurnInput) => Promise<boolean>;
  customInputActive: boolean;
  onAnswerPrompt: (choices: number[]) => Promise<void>;
  onSubmitCustomAnswer: (message: string) => Promise<void>;
  onInterruptRun?: (key: Extract<RawTerminalKey, 'Escape' | 'CtrlC'>) => Promise<void>;
  onSwitchToCliTab: () => void;
  onChooseSharedTask: () => void;
};

const NEAR_BOTTOM_PX = 120;

export const ConversationPane: React.FC<ConversationPaneProps> = ({
  session,
  messages,
  hasMore,
  loadingOlder,
  lineageSafe,
  busyAction,
  actionError,
  skills,
  skillsLoading,
  onLoadOlder,
  onSendTurn,
  customInputActive,
  onAnswerPrompt,
  onSubmitCustomAnswer,
  onInterruptRun,
  onSwitchToCliTab,
  onChooseSharedTask,
}) => {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  const lastSessionRef = useRef<string | null>(null);
  const prependAnchorRef = useRef<{ height: number; top: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [confirmingStop, setConfirmingStop] = useState(false);

  const displayEntries = useMemo(() => groupTranscriptTurns(messages), [messages]);
  const optionDetails = useMemo(
    () => (session.pendingPrompt ? promptOptionDetails(session.pendingPrompt, messages) : null),
    [session.pendingPrompt, messages],
  );

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    followRef.current = near;
    setAtBottom(near);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    followRef.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  useEffect(() => {
    setConfirmingStop(false);
  }, [session.id, session.status]);

  // Keep the reader's position when older history is prepended; otherwise
  // follow the live tail only while the reader is already at the bottom.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (prependAnchorRef.current) {
      const { height, top } = prependAnchorRef.current;
      el.scrollTop = el.scrollHeight - height + top;
      prependAnchorRef.current = null;
      return;
    }
    if (lastSessionRef.current !== session.id) {
      lastSessionRef.current = session.id;
      followRef.current = true;
      setAtBottom(true);
    }
    if (followRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, session.id, session.pendingPrompt?.id]);

  useEffect(() => {
    if (!loadingOlder) return;
    const el = scrollRef.current;
    if (el) prependAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop };
  }, [loadingOlder]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Scrollable structured transcript */}
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-5 pt-3 pb-6">
        <div className="mx-auto max-w-md space-y-6 md:max-w-2xl">
          {session.attention === 'unrecognized-prompt' && !session.pendingPrompt && (
            <div role="alert" className="rounded-2xl border-l-4 border-pending bg-surface p-4 text-sm text-pending">
              <p className="font-semibold">{t('convo.unrecognized.title')}</p>
              <p className="mt-1 text-body">{t('convo.unrecognized.body')}</p>
              <button
                type="button"
                onClick={onSwitchToCliTab}
                className="mt-3 h-10 rounded-xl bg-pending px-3.5 text-xs font-bold text-canvas hover:opacity-90"
              >
                {t('convo.openTerminal')}
              </button>
            </div>
          )}

          {session.transcript === 'unverified' && (
            <div role="note" className="rounded-2xl border-l-4 border-pending bg-surface p-4 text-sm text-body">
              {t('convo.unverified')}{' '}
              {session.provider === 'codex' && <button type="button" onClick={onChooseSharedTask}
                className="mr-2 font-semibold text-mint underline">{t('task.group')}</button>}
              <button type="button" onClick={onSwitchToCliTab} className="font-semibold text-mint underline">
                {t('convo.useTerminal')}
              </button>
            </div>
          )}

          {hasMore && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingOlder}
                onClick={() => void onLoadOlder()}
                className="rounded-full bg-surface px-4 py-2 text-xs font-medium text-body transition-colors hover:bg-soft hover:text-ink disabled:opacity-60"
              >
                {loadingOlder ? t('common.loading') : t('convo.loadEarlier')}
              </button>
            </div>
          )}

          {messages.length === 0 ? (
            session.transcript === 'unverified' ? null : (
              <div className="py-16 text-center">
                <p className="text-sm font-semibold text-ink">{t('convo.emptyTitle')}</p>
                <p className="mt-1 mb-4 text-caption text-muted">{t('convo.emptyBody')}</p>
                <button
                  type="button"
                  onClick={onSwitchToCliTab}
                  className="h-11 rounded-2xl bg-surface px-4 text-sm font-semibold whitespace-nowrap text-ink transition-colors hover:bg-soft hover:text-mint"
                >
                  {t('convo.openTerminal')}
                </button>
              </div>
            )
          ) : (
            displayEntries.map((entry) =>
              entry.type === 'tool-group' ? (
                <ToolGroupView
                  key={entry.id}
                  turns={entry.turns}
                  provider={session.provider}
                  sessionId={session.id}
                />
              ) : (
                <TranscriptTurnView
                  key={entry.turn.id}
                  turn={entry.turn}
                  provider={session.provider}
                  sessionId={session.id}
                />
              ),
            )
          )}

          {session.pendingPrompt && lineageSafe && (
            <PromptPanel
              prompt={session.pendingPrompt}
              optionDetails={optionDetails}
              busy={busyAction}
              customInputActive={customInputActive}
              onAnswer={onAnswerPrompt}
              onSubmitCustom={onSubmitCustomAnswer}
            />
          )}

          {actionError && (
            <div role="alert" className="rounded-2xl border-l-4 border-danger bg-surface p-4 text-sm text-danger">
              {actionError}
            </div>
          )}
        </div>
      </div>

      {/* Bottom thumb zone */}
      <footer className="pb-safe relative shrink-0 bg-canvas px-3.5 pt-1.5 pb-2.5">
        {!atBottom && (
          <div className="pointer-events-none absolute inset-x-0 -top-11 z-20 mx-auto flex max-w-md justify-end px-5 md:max-w-2xl">
            <button
              type="button"
              onClick={scrollToBottom}
              className={`pointer-events-auto inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold shadow-lg backdrop-blur-md transition-all active:scale-95 ${
                session.pendingPrompt
                  ? 'border border-pending/40 bg-soft/95 text-pending hover:bg-soft'
                  : 'border border-line/60 bg-surface/95 text-ink hover:bg-soft hover:text-mint'
              }`}
            >
              {session.pendingPrompt && (
                <span className="size-2 animate-pulse rounded-full bg-pending" aria-hidden="true" />
              )}
              <span>{session.pendingPrompt ? t('convo.scrollToPrompt') : t('convo.scrollToBottom')}</span>
              <MaterialIcon name="expand_more" size={16} />
            </button>
          </div>
        )}
        <div className="mx-auto max-w-md space-y-2 md:max-w-2xl">
          {session.status === 'RUN' && lineageSafe && !session.pendingPrompt && (
            <div className="space-y-1.5 px-1.5">
              <div className="flex items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-xs font-medium text-success">
                  <span className="size-1.5 animate-pulse rounded-full bg-success" aria-hidden="true" />
                  {t('convo.running')}
                </p>
                {onInterruptRun && !confirmingStop && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => setConfirmingStop(true)}
                    className="rounded-full border border-danger/40 bg-danger/10 px-2.5 py-0.5 text-[11px] font-semibold text-danger transition-colors hover:bg-danger/20 disabled:opacity-50"
                  >
                    {t('convo.stopRun')}
                  </button>
                )}
              </div>
              {onInterruptRun && confirmingStop && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface px-3 py-2 text-xs ring-1 ring-danger/35">
                  <span className="text-body">{t('convo.stopConfirm')}</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => {
                        setConfirmingStop(false);
                        void onInterruptRun('Escape');
                      }}
                      className="rounded-lg bg-danger-strong px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-danger-strong/85 disabled:opacity-50"
                    >
                      {t('convo.stopEsc')}
                    </button>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={() => {
                        setConfirmingStop(false);
                        void onInterruptRun('CtrlC');
                      }}
                      className="rounded-lg bg-soft px-2.5 py-1 font-mono text-[11px] font-semibold text-danger hover:bg-danger/20 disabled:opacity-50"
                    >
                      {t('convo.stopCtrlC')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingStop(false)}
                      className="rounded-lg px-2 py-1 text-[11px] text-muted hover:text-ink"
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {session.provider === 'codex' && !session.conversationKey ? null : !lineageSafe ? (
            <div role="status" className="flex items-center justify-between gap-3 rounded-2xl border-l-4 border-danger bg-surface px-4 py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <MaterialIcon name="lock" size={16} className="shrink-0 text-danger" />
                <p className="text-xs text-danger">{t('convo.blocked')}</p>
              </div>
              <button
                type="button"
                onClick={onSwitchToCliTab}
                className="h-9 shrink-0 rounded-xl bg-danger-strong px-3 text-xs font-semibold whitespace-nowrap text-white hover:bg-danger-strong/80"
              >
                {t('convo.inspect')}
              </button>
            </div>
          ) : (
            <ConversationComposer
              sessionId={session.id}
              provider={session.provider}
              paneId={session.tmux.paneId}
              busy={busyAction}
              skills={skills}
              skillsLoading={skillsLoading}
              onSend={onSendTurn}
            />
          )}
        </div>
      </footer>
    </div>
  );
};
