import React, { useState } from 'react';

import { AppHeader, BackButton } from '../components/AppHeader';
import { ConversationPane } from '../components/ConversationPane';
import { MaterialIcon } from '../components/MaterialIcon';
import { ProviderIcon } from '../components/ProviderIcon';
import { StatusBadge } from '../components/StatusBadge';
import { TerminalPane, type RawTerminalInput, type TerminalHeaderMeta } from '../components/TerminalPane';
import type { SessionWatchEntry } from '../hooks/useSessionNotificationWatch';
import { useVisualViewportHeight } from '../hooks/useVisualViewportHeight';
import { useI18n } from '../i18n/useI18n';
import type { DodoSession, DodoSkillItem, RawTerminalKey, SendTurnInput, TranscriptTurn } from '../types/dodo';

export type SessionView = 'conversation' | 'terminal';

type SessionScreenProps = {
  /** The session being shown; null when it is not in the list (ended, or a stale link). */
  session: DodoSession | null;
  /** The first session list has arrived; before that a missing session is not yet "gone". */
  sessionsLoaded: boolean;
  discoveryUnknown: boolean;
  /** `replaced`: the pane now runs another agent process than the one the user opened. */
  selection: 'none' | 'current' | 'replaced';
  lineageSafe: boolean;
  view: SessionView;
  onViewChange: (view: SessionView) => void;
  onBack: () => void;
  onChooseAgainProcess: () => void;
  onEditAlias?: () => void;
  onRequestClose?: () => void;
  notificationWatch?: SessionWatchEntry | null;
  globalNotificationsPaused?: boolean;
  onToggleNotificationWatch?: () => void;
  nextWaitingSession?: DodoSession | null;
  otherWaitingCount?: number;
  onOpenNextWaiting?: () => void;
  foregroundNotice?: string | null;
  onInterruptRun?: (key: Extract<RawTerminalKey, 'Escape' | 'CtrlC'>) => Promise<void>;
  messages: TranscriptTurn[];
  hasMore: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => Promise<void>;
  busyAction: boolean;
  actionError: string | null;
  skills: DodoSkillItem[];
  skillsLoading: boolean;
  onSendTurn: (input: SendTurnInput) => Promise<boolean>;
  customInputActive: boolean;
  onAnswerPrompt: (choices: number[]) => Promise<void>;
  onSubmitCustomAnswer: (message: string) => Promise<void>;
  cliOutput: string;
  onRawInput: (input: RawTerminalInput) => Promise<void>;
};

const TONE_STYLES: Record<TerminalHeaderMeta['tone'], { dot: string; text: string }> = {
  live: { dot: 'bg-success', text: 'text-success' },
  info: { dot: 'bg-cyan-signal', text: 'text-cyan-signal' },
  pending: { dot: 'bg-pending', text: 'text-pending' },
  danger: { dot: 'bg-danger', text: 'text-danger' },
};

const BellSvg: React.FC<{ muted: boolean }> = ({ muted }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M15 17H5.5a1 1 0 0 1-.8-1.6l1.3-1.73V10a6 6 0 1 1 12 0v3.67l1.3 1.73a1 1 0 0 1-.8 1.6H15Zm0 0v1a3 3 0 1 1-6 0v-1"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    {muted && (
      <path d="M4 4l16 16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    )}
  </svg>
);

const EditPencilSvg: React.FC = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M4 20h4.2l9.9-9.9a1.8 1.8 0 0 0 0-2.55l-1.65-1.65a1.8 1.8 0 0 0-2.55 0L4 15.8V20Z"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
    />
  </svg>
);

const PowerOffSvg: React.FC = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M12 3v8.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    <path
      d="M7.05 6.35a8 8 0 1 0 9.9 0"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    />
  </svg>
);

export const SessionScreen: React.FC<SessionScreenProps> = (props) => {
  const { t } = useI18n();
  const { session, view, onViewChange, onBack } = props;
  const inTerminal = view === 'terminal';
  const [terminalMeta, setTerminalMeta] = useState<TerminalHeaderMeta | null>(null);
  const visualViewportHeight = useVisualViewportHeight();
  const rootHeightStyle = visualViewportHeight ? { height: `${visualViewportHeight}px` } : undefined;

  const metaCols = terminalMeta?.cols ?? session?.windowSize?.paneCols ?? session?.windowSize?.cols;
  const metaRows = terminalMeta?.rows ?? session?.windowSize?.paneRows ?? session?.windowSize?.rows;
  const sizeSuffix = metaCols && metaRows ? ` · ${metaCols}×${metaRows}` : '';
  const toneStyle = terminalMeta ? TONE_STYLES[terminalMeta.tone] : null;

  const header = (
    <AppHeader
      wide={inTerminal}
      compact={inTerminal}
      left={
        <div className="flex min-w-0 items-center gap-2.5">
          <BackButton
            onClick={inTerminal ? () => onViewChange('conversation') : onBack}
            label={inTerminal ? t('session.backToChat') : t('session.back')}
          />
          {session && (
            <div className="flex min-w-0 items-center gap-2.5">
              <ProviderIcon
                provider={session.provider}
                variant="badge"
                size={inTerminal ? 14 : 16}
                label={t(`agent.${session.provider}`)}
                className={inTerminal ? 'size-7 rounded-lg' : 'size-8'}
              />
              <div className="min-w-0">
                <div className="flex min-w-0 items-center gap-1">
                  <h1 className="truncate font-display text-body-md leading-tight font-bold text-ink">
                    {session.title}
                  </h1>
                  {props.lineageSafe && props.onEditAlias && !inTerminal && (
                    <button
                      type="button"
                      onClick={props.onEditAlias}
                      aria-label={t('alias.title')}
                      title={t('alias.title')}
                      className="flex size-6 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-soft hover:text-mint"
                    >
                      <EditPencilSvg />
                    </button>
                  )}
                </div>
                {inTerminal ? (
                  <p className="flex min-w-0 items-center gap-1.5 truncate font-mono text-[11px] text-muted">
                    {terminalMeta && toneStyle && (
                      <span className={`inline-flex shrink-0 items-center gap-1 font-sans font-medium ${toneStyle.text}`}>
                        <span className={`size-1.5 rounded-full ${toneStyle.dot}`} aria-hidden="true" />
                        <span>{terminalMeta.label}</span>
                        <span className="text-muted" aria-hidden="true">·</span>
                      </span>
                    )}
                    <span className="truncate">
                      {session.tmux.paneId}
                      {sizeSuffix}
                    </span>
                  </p>
                ) : (
                  <StatusBadge status={session.status} size="xs11" className="mt-0.5" />
                )}
              </div>
            </div>
          )}
        </div>
      }
      right={
        session && (
          inTerminal ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {terminalMeta?.canToggleCopy && (
                <button
                  type="button"
                  aria-pressed={terminalMeta.copyMode}
                  aria-label={terminalMeta.copyMode ? t('terminal.backToLive') : t('terminal.copyView')}
                  title={terminalMeta.copyMode ? t('terminal.backToLive') : t('terminal.copyView')}
                  onClick={terminalMeta.onToggleCopy}
                  className={`inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-semibold transition-all active:scale-95 ${
                    terminalMeta.copyMode
                      ? 'bg-mint-strong text-mint-on hover:bg-mint'
                      : 'bg-surface text-body hover:bg-soft hover:text-mint'
                  }`}
                >
                  <MaterialIcon name={terminalMeta.copyMode ? 'terminal' : 'content_copy'} size={14} />
                  {terminalMeta.copyMode && <span>{t('terminal.backToLive')}</span>}
                </button>
              )}
              <button
                type="button"
                onClick={() => onViewChange('conversation')}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-surface px-3 text-xs font-semibold whitespace-nowrap text-ink transition-all hover:bg-soft hover:text-mint active:scale-95"
              >
                <MaterialIcon name="chat" size={15} className="text-mint" />
                <span>{t('session.tab.conversation')}</span>
              </button>
            </div>
          ) : (
            <div className="flex shrink-0 items-center gap-1.5">
              {props.notificationWatch?.eligible && props.onToggleNotificationWatch && (
                <button
                  type="button"
                  disabled={props.notificationWatch.busy}
                  aria-pressed={props.notificationWatch.watched && !props.globalNotificationsPaused}
                  aria-label={
                    props.globalNotificationsPaused
                      ? t('session.bell.globalPaused')
                      : props.notificationWatch.watched
                        ? t('session.bell.on')
                        : t('session.bell.off')
                  }
                  title={
                    props.globalNotificationsPaused
                      ? t('session.bell.globalPaused')
                      : props.notificationWatch.watched
                        ? t('session.bell.on')
                        : t('session.bell.off')
                  }
                  onClick={props.onToggleNotificationWatch}
                  className={`flex size-8 shrink-0 items-center justify-center rounded-full transition-all active:scale-95 disabled:opacity-50 ${
                    props.globalNotificationsPaused
                      ? 'bg-surface text-muted/60'
                      : props.notificationWatch.watched
                        ? 'bg-soft text-mint hover:bg-soft/80'
                        : 'bg-surface text-muted hover:bg-soft hover:text-ink'
                  }`}
                >
                  <BellSvg muted={Boolean(props.globalNotificationsPaused) || !props.notificationWatch.watched} />
                </button>
              )}
              {props.lineageSafe && props.onRequestClose && (
                <button
                  type="button"
                  onClick={props.onRequestClose}
                  aria-label={t('close.title')}
                  title={t('close.title')}
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface text-muted transition-all hover:bg-danger/15 hover:text-danger active:scale-95"
                >
                  <PowerOffSvg />
                </button>
              )}
              <button
                type="button"
                onClick={() => onViewChange('terminal')}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-surface px-3 py-1.5 text-xs font-semibold whitespace-nowrap text-ink transition-all hover:bg-soft hover:text-mint active:scale-95"
              >
                <MaterialIcon name="terminal" size={16} className="text-mint" />
                <span>{t('session.rawTerminal')}</span>
              </button>
            </div>
          )
        )
      }
    />
  );

  if (!session) {
    const message = !props.sessionsLoaded
      ? t('common.loading')
      : props.discoveryUnknown
        ? t('list.unknown')
        : t('session.gone');
    return (
      <div className="flex h-dvh flex-col bg-canvas">
        {header}
        <main className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-4 p-6 text-center text-sm text-muted">
          <p>{message}</p>
          {props.sessionsLoaded && !props.discoveryUnknown && (
            <button
              type="button"
              onClick={onBack}
              className="h-11 rounded-2xl bg-surface px-5 text-sm font-semibold text-ink transition-colors hover:bg-soft"
            >
              {t('session.chooseAnother')}
            </button>
          )}
        </main>
      </div>
    );
  }

  return (
    <div style={rootHeightStyle} className="flex h-dvh flex-col bg-canvas">
      {header}

      {props.foregroundNotice && !inTerminal && (
        <div role="status" className="mx-auto w-full max-w-md shrink-0 px-5 pb-2 md:max-w-2xl">
          <div className="flex items-center gap-2 rounded-xl border border-mint/30 bg-surface px-3.5 py-2 text-xs text-ink">
            <span className="size-1.5 shrink-0 rounded-full bg-mint" aria-hidden="true" />
            <span className="truncate">{props.foregroundNotice}</span>
          </div>
        </div>
      )}

      {props.nextWaitingSession && (props.otherWaitingCount ?? 0) > 0 && props.onOpenNextWaiting && !inTerminal && (
        <div className="mx-auto w-full max-w-md shrink-0 px-5 pb-2 md:max-w-2xl">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-pending/25 bg-pending/10 px-3 py-1.5 text-xs">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-pending">
              <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-pending" aria-hidden="true" />
              <span className="truncate">
                {t('session.nextWaiting', { count: props.otherWaitingCount ?? 1 })} · {props.nextWaitingSession.title}
              </span>
            </span>
            <button
              type="button"
              onClick={props.onOpenNextWaiting}
              className="shrink-0 font-semibold text-mint transition-all hover:text-ink active:scale-95"
            >
              {t('session.nextWaitingAction')}
            </button>
          </div>
        </div>
      )}

      {props.discoveryUnknown && (
        <div
          role="status"
          className={`mx-auto w-full shrink-0 pb-2 ${inTerminal ? 'px-safe pt-2' : 'max-w-md px-5 md:max-w-2xl'}`}
        >
          <div className="rounded-xl border-l-4 border-pending bg-surface px-3.5 py-2 text-xs text-pending">
            {t('list.unknown')}
          </div>
        </div>
      )}
      {props.selection === 'replaced' && (
        <div
          role="alert"
          className={`mx-auto w-full shrink-0 pb-2 ${inTerminal ? 'px-safe pt-2' : 'max-w-md px-5 md:max-w-2xl'}`}
        >
          <div className="flex items-center justify-between gap-3 rounded-xl border-l-4 border-danger bg-surface px-3.5 py-2.5 text-xs text-danger">
            <p className="min-w-0">{t('session.replaced')}</p>
            <button
              type="button"
              onClick={props.onChooseAgainProcess}
              className="h-9 shrink-0 rounded-xl bg-danger-strong px-3 text-xs font-semibold whitespace-nowrap text-white hover:bg-danger-strong/80"
            >
              {t('session.useProcess')}
            </button>
          </div>
        </div>
      )}

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {inTerminal ? (
          <TerminalPane
            session={session}
            snapshot={props.cliOutput}
            lineageSafe={props.lineageSafe}
            busy={props.busyAction}
            actionError={props.actionError}
            onSendInput={props.onRawInput}
            onChooseAgainProcess={props.onChooseAgainProcess}
            onMetaChange={setTerminalMeta}
          />
        ) : (
          <ConversationPane
            session={session}
            messages={props.messages}
            hasMore={props.hasMore}
            loadingOlder={props.loadingOlder}
            onLoadOlder={props.onLoadOlder}
            lineageSafe={props.lineageSafe}
            busyAction={props.busyAction}
            actionError={props.actionError}
            skills={props.skills}
            skillsLoading={props.skillsLoading}
            onSendTurn={props.onSendTurn}
            customInputActive={props.customInputActive}
            onAnswerPrompt={props.onAnswerPrompt}
            onSubmitCustomAnswer={props.onSubmitCustomAnswer}
            onInterruptRun={props.onInterruptRun}
            onSwitchToCliTab={() => onViewChange('terminal')}
          />
        )}
      </main>
    </div>
  );
};
