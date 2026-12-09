import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useI18n } from '../i18n/useI18n';
import type { ProviderKind, TranscriptTurn } from '../types/dodo';
import { groupTranscriptTurns } from '../utils/groupTranscriptTurns';

import { MaterialIcon } from './MaterialIcon';
import { ToolGroupView, TranscriptTurnView } from './TranscriptTurnView';

type ConversationViewProps = {
  provider: ProviderKind;
  sessionId?: string;
  messages: TranscriptTurn[];
  hasMore: boolean;
  loadingOlder: boolean;
  disabled?: boolean;
  showEmpty?: boolean;
  pendingKey?: string;
  onLoadOlder: () => Promise<void>;
  onSwitchToCliTab?: () => void;
  notice?: ReactNode;
  children?: ReactNode;
  footer: ReactNode;
};

export function ConversationView({
  provider,
  sessionId,
  messages,
  hasMore,
  loadingOlder,
  disabled,
  showEmpty = true,
  pendingKey,
  onLoadOlder,
  onSwitchToCliTab,
  notice,
  children,
  footer,
}: ConversationViewProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const prependAnchorRef = useRef<{ firstId?: string; height: number; top: number } | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const displayEntries = useMemo(() => groupTranscriptTurns(messages), [messages]);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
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

  const loadEarlier = () => {
    const el = scrollRef.current;
    if (!el) return;
    prependAnchorRef.current = { firstId: messages[0]?.id, height: el.scrollHeight, top: el.scrollTop };
    void onLoadOlder();
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const anchor = prependAnchorRef.current;
    if (anchor && anchor.firstId !== messages[0]?.id) {
      el.scrollTop = anchor.top + el.scrollHeight - anchor.height;
      prependAnchorRef.current = null;
      return;
    }
    if (!loadingOlder) prependAnchorRef.current = null;
    if (!anchor && followRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, pendingKey, loadingOlder]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Scrollable structured transcript */}
      <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto overscroll-y-contain px-5 pt-3 pb-6">
        <div className="mx-auto max-w-md space-y-6 md:max-w-2xl">
          {notice}
          {hasMore && (
            <div className="flex justify-center">
              <button
                type="button"
                disabled={loadingOlder || disabled}
                onClick={loadEarlier}
                className="rounded-full bg-surface px-4 py-2 text-xs font-medium text-body transition-colors hover:bg-soft hover:text-ink disabled:opacity-60"
              >
                {loadingOlder ? t('common.loading') : t('convo.loadEarlier')}
              </button>
            </div>
          )}

          {messages.length === 0 && showEmpty ? (
            <div className="py-16 text-center">
              <p className="text-sm font-semibold text-ink">
                {t(onSwitchToCliTab ? 'convo.emptyTitle' : 'task.emptyHistory')}
              </p>
              {onSwitchToCliTab && (
                <>
                  <p className="mt-1 mb-4 text-caption text-muted">{t('convo.emptyBody')}</p>
                  <button
                    type="button"
                    onClick={onSwitchToCliTab}
                    className="h-11 rounded-2xl bg-surface px-4 text-sm font-semibold whitespace-nowrap text-ink transition-colors hover:bg-soft hover:text-mint"
                  >
                    {t('convo.openTerminal')}
                  </button>
                </>
              )}
            </div>
          ) : (
            displayEntries.map((entry) =>
              entry.type === 'tool-group' ? (
                <ToolGroupView key={entry.id} turns={entry.turns} provider={provider} sessionId={sessionId} />
              ) : (
                <TranscriptTurnView
                  key={entry.turn.id}
                  turn={entry.turn}
                  provider={provider}
                  sessionId={sessionId}
                />
              ),
            )
          )}

          {children}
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
                pendingKey
                  ? 'border border-pending/40 bg-soft/95 text-pending hover:bg-soft'
                  : 'border border-line/60 bg-surface/95 text-ink hover:bg-soft hover:text-mint'
              }`}
            >
              {pendingKey && (
                <span className="size-2 animate-pulse rounded-full bg-pending" aria-hidden="true" />
              )}
              <span>{pendingKey ? t('convo.scrollToPrompt') : t('convo.scrollToBottom')}</span>
              <MaterialIcon name="expand_more" size={16} />
            </button>
          </div>
        )}
        <div className="mx-auto max-w-md space-y-2 md:max-w-2xl">{footer}</div>
      </footer>
    </div>
  );
}
