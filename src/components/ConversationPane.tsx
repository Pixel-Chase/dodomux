import React, { useEffect, useMemo, useState } from 'react';

import { useI18n } from '../i18n/useI18n';
import type { DodoSession, DodoSkillItem, RawTerminalKey, SendTurnInput, TranscriptTurn } from '../types/dodo';
import { promptOptionDetails } from '../utils/promptOptionDetails';

import { ConversationComposer } from './ConversationComposer';
import { MaterialIcon } from './MaterialIcon';
import { PromptPanel } from './PromptPanel';
import { ConversationView } from './ConversationView';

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
};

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
}) => {
  const { t } = useI18n();
  const [confirmingStop, setConfirmingStop] = useState(false);

  const optionDetails = useMemo(
    () => (session.pendingPrompt ? promptOptionDetails(session.pendingPrompt, messages) : null),
    [session.pendingPrompt, messages],
  );

  useEffect(() => {
    setConfirmingStop(false);
  }, [session.id, session.status]);

  const agentLabel = t(`agent.${session.provider}`);
  return (
    <ConversationView
      key={session.id}
      provider={session.provider}
      sessionId={session.id}
      messages={messages}
      hasMore={hasMore}
      loadingOlder={loadingOlder}
      pendingKey={session.pendingPrompt?.id}
      onLoadOlder={onLoadOlder}
      onSwitchToCliTab={onSwitchToCliTab}
      notice={
        session.attention === 'unrecognized-prompt' &&
        !session.pendingPrompt && (
          <div
            role="alert"
            className="rounded-2xl border-l-4 border-pending bg-surface p-4 text-sm text-pending"
          >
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
        )
      }
      footer={
        <>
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
          {!lineageSafe ? (
            <div
              role="status"
              className="flex items-center justify-between gap-3 rounded-2xl border-l-4 border-danger bg-surface px-4 py-3"
            >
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
              draftKey={session.id}
              agentLabel={agentLabel}
              inputLabel={t('convo.inputLabel', { agent: agentLabel, pane: session.tmux.paneId })}
              busy={busyAction}
              skills={skills}
              skillsLoading={skillsLoading}
              onSend={onSendTurn}
            />
          )}
        </>
      }
    >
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
    </ConversationView>
  );
};
