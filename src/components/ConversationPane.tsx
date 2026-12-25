import React, { useMemo } from 'react';

import type { ClaudeModelCatalog } from '../../shared/claude-models';
import { useI18n } from '../i18n/useI18n';
import type { DodoCommandItem, DodoSession, DodoSkillItem, RawTerminalKey, SendTurnInput, TranscriptTurn } from '../types/dodo';
import { buildClaudeModelOptions, claudeSessionModelId } from '../utils/modelCatalog';
import { promptOptionDetails } from '../utils/promptOptionDetails';

import { ConversationComposer } from './ConversationComposer';
import { MaterialIcon } from './MaterialIcon';
import { PromptPanel } from './PromptPanel';
import { ConversationView } from './ConversationView';
import { RunningBar } from './RunningBar';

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
  /** Claude Code's model list from the server; null until loaded or when it could not be read. */
  claudeModelCatalog: ClaudeModelCatalog | null;
  claudeModelsLoading: boolean;
  onLoadOlder: () => Promise<void>;
  onSendTurn: (input: SendTurnInput) => Promise<boolean>;
  onSwitchModel?: (modelId: string, label: string) => Promise<void>;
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
  claudeModelCatalog,
  claudeModelsLoading,
  onLoadOlder,
  onSendTurn,
  onSwitchModel,
  customInputActive,
  onAnswerPrompt,
  onSubmitCustomAnswer,
  onInterruptRun,
  onSwitchToCliTab,
}) => {
  const { t } = useI18n();

  const optionDetails = useMemo(
    () => (session.pendingPrompt ? promptOptionDetails(session.pendingPrompt, messages) : null),
    [session.pendingPrompt, messages],
  );

  const customSkills = useMemo(
    () => skills.filter((item) => item.scope !== 'builtin'),
    [skills],
  );
  const builtinCommands = useMemo<DodoCommandItem[]>(
    () =>
      skills
        .filter((item) => item.scope === 'builtin')
        .map((item) => ({
          id: item.name,
          name: item.name,
          description: item.description,
          acceptsArgs: item.name !== 'clear',
        })),
    [skills],
  );
  // Until the list arrives the picker says it is loading; if it cannot be read, the fallback aliases apply.
  const claudeModelOptions = useMemo(
    () => (!claudeModelCatalog && claudeModelsLoading ? [] : buildClaudeModelOptions(claudeModelCatalog, t)),
    [claudeModelCatalog, claudeModelsLoading, t],
  );
  // Waiting on background tasks, the agent's prompt is idle.
  const backgroundTasks = session.backgroundTasks ?? 0;
  const modelDisabled =
    (session.status !== 'READY' && backgroundTasks === 0)
    || Boolean(session.pendingPrompt)
    || Boolean(session.attention);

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
            {session.hookPreview && (
              <pre className="mt-2 max-h-64 overflow-auto text-xs wrap-break-word whitespace-pre-wrap text-body">
                {session.hookPreview}
              </pre>
            )}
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
            // Keyed by session: a confirmation opened on one pane never stops another.
            <RunningBar
              key={session.id}
              busy={busyAction}
              messages={messages}
              backgroundTasks={backgroundTasks}
              // Esc and Ctrl-C at an idle prompt do not stop background tasks;
              // the terminal lists them for that.
              stopOptions={
                onInterruptRun && backgroundTasks === 0
                  ? [
                      { id: 'Escape', label: t('convo.stopEsc'), onSelect: () => void onInterruptRun('Escape') },
                      { id: 'CtrlC', label: t('convo.stopCtrlC'), mono: true, onSelect: () => void onInterruptRun('CtrlC') },
                    ]
                  : undefined
              }
            />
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
              fileSource={{
                url: '/api/dodo/sessions/' + encodeURIComponent(session.id) + '/files',
                context: { tmux: session.tmux, generation: session.generation, expectedRoot: session.projectPath },
              }}
              agentLabel={agentLabel}
              inputLabel={t('convo.inputLabel', { agent: agentLabel, pane: session.tmux.paneId })}
              busy={busyAction}
              skills={customSkills}
              commands={builtinCommands}
              skillsLoading={skillsLoading}
              onSend={onSendTurn}
              modelOptions={claudeModelOptions}
              modelsLoading={!claudeModelCatalog && claudeModelsLoading}
              selectedModel={claudeSessionModelId(session.model, claudeModelCatalog)}
              modelDisabled={modelDisabled}
              onSelectModel={
                onSwitchModel
                  ? (modelId) => onSwitchModel(modelId, claudeModelOptions.find((option) => option.id === modelId)?.label ?? modelId)
                  : undefined
              }
            />
          )}
        </>
      }
    >
      {session.pendingPrompt && lineageSafe && (
        <PromptPanel
          key={session.pendingPrompt.id + ':' + session.pendingPrompt.checkedChoiceNumbers.join(',')}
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
