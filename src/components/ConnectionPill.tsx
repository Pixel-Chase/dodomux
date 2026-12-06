import React from 'react';

import type { SocketConnectionState } from '../hooks/useDodoSocket';
import { useI18n } from '../i18n/useI18n';

const DOT_TONE: Record<SocketConnectionState, string> = {
  connected: 'bg-success',
  reconnecting: 'animate-pulse bg-pending',
  offline: 'bg-danger',
};

const TEXT_TONE: Record<SocketConnectionState, string> = {
  connected: 'text-success',
  reconnecting: 'text-pending',
  offline: 'text-danger',
};

const LABEL = {
  connected: 'conn.connected',
  reconnecting: 'conn.reconnecting',
  offline: 'conn.offline',
} as const;

/** Borderless live-socket dot + label indicator matching Stitch headers. */
export const ConnectionPill: React.FC<{
  state: SocketConnectionState;
  variant?: 'muted' | 'tinted' | 'sub';
  onRefresh?: () => void;
}> = ({ state, variant = 'muted', onRefresh }) => {
  const { t } = useI18n();
  const textTone =
    state === 'connected' && variant !== 'tinted' ? 'text-muted' : TEXT_TONE[state];
  const sizeClass = variant === 'sub' ? 'text-[11px]' : 'text-xs';

  const content = (
    <>
      <span className={`size-1.5 rounded-full ${DOT_TONE[state]}`} aria-hidden="true" />
      <span>{t(LABEL[state])}</span>
    </>
  );

  if (onRefresh) {
    return (
      <button
        type="button"
        onClick={onRefresh}
        title={t('conn.refreshTitle')}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md font-medium whitespace-nowrap transition-opacity hover:opacity-85 active:scale-95 ${sizeClass} ${textTone}`}
      >
        {content}
      </button>
    );
  }

  return (
    <span
      role="status"
      className={`inline-flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap ${sizeClass} ${textTone}`}
    >
      {content}
    </span>
  );
};
