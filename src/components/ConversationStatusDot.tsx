import { useI18n } from '../i18n/useI18n';
import type { SessionStatus } from '../types/dodo';

const SESSION_STATUS_DOT: Record<SessionStatus, string> = {
  RUN: 'animate-pulse bg-success',
  READY: 'bg-muted/65',
  WAIT: 'animate-pulse bg-pending',
  ERROR: 'bg-danger',
};

export function ConversationStatusDot({ status }: { status: SessionStatus }) {
  const { t } = useI18n();
  const label = t(`status.${status}`);
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={`size-2 shrink-0 rounded-full ${SESSION_STATUS_DOT[status]}`}
    />
  );
}
