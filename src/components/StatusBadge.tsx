import React from 'react';

import { useI18n } from '../i18n/useI18n';
import type { SessionStatus } from '../types/dodo';

const TONE: Record<SessionStatus, string> = {
  WAIT: 'font-semibold text-pending',
  RUN: 'font-medium text-success',
  READY: 'font-medium text-muted',
  ERROR: 'font-semibold text-danger',
};

const DOT: Record<SessionStatus, string | null> = {
  WAIT: 'animate-pulse bg-pending',
  RUN: 'animate-pulse bg-success',
  READY: null,
  ERROR: 'bg-danger',
};

/** Borderless inline session state indicator matching Stitch cards and headers. */
export const StatusBadge: React.FC<{ status: SessionStatus; size?: 'xs' | 'xs11'; className?: string }> = ({
  status,
  size = 'xs',
  className = '',
}) => {
  const { t } = useI18n();
  const dot = DOT[status];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap ${
        size === 'xs11' ? 'text-[11px]' : 'text-xs'
      } ${TONE[status]} ${className}`}
    >
      {dot && <span className={`size-1.5 rounded-full ${dot}`} aria-hidden="true" />}
      <span>{t(`status.${status}`)}</span>
    </span>
  );
};
