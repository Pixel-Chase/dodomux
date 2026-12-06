import React from 'react';

import { collectStatusAlerts, type StatusAlert } from '../../shared/server-status';
import { useServerStatus } from '../hooks/useServerStatus';
import type { Locale } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { formatResetAt } from '../utils/statusFormat';

import { MaterialIcon } from './MaterialIcon';

const POLL_MS = 30_000;

const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex' } as const;

function describe(alert: StatusAlert, t: ReturnType<typeof useI18n>['t'], locale: Locale, now: number): string {
  switch (alert.kind) {
    case 'quota':
      return alert.window.resetsAt != null && alert.window.resetsAt > now
        ? t('list.alert.quota', { provider: PROVIDER_NAMES[alert.provider], time: formatResetAt(alert.window.resetsAt, locale, now) })
        : t('list.alert.quotaNoReset', { provider: PROVIDER_NAMES[alert.provider] });
    case 'disk':
      return t('list.alert.disk', {
        disk: alert.disk.id === 'home' ? t('status.disk.home') : t('status.disk.system'),
        percent: Math.round(alert.disk.usedPercent),
      });
    case 'memory':
      return t('list.alert.memory', { percent: Math.round(alert.usedPercent) });
  }
}

/**
 * On the session list: the most severe critical problem from the Status page
 * (a used-up limit, a full disk, low memory), so the reason an agent stopped
 * is visible where the sessions are. Nothing is shown while all is well.
 */
export const StatusAlertBanner: React.FC<{ onOpen: () => void }> = ({ onOpen }) => {
  const { t, locale } = useI18n();
  const { status, receivedAt } = useServerStatus(POLL_MS);
  if (!status || receivedAt == null) return null;
  const critical = collectStatusAlerts(status).filter((alert) => alert.level === 'critical');
  if (critical.length === 0) return null;
  const [first, ...rest] = critical;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t('list.alert.open')}
      className="group flex w-full items-center gap-3 rounded-2xl border border-danger/40 bg-danger/10 px-4 py-3 text-left transition-all hover:bg-danger/15 active:scale-99"
    >
      <MaterialIcon name="error" size={20} className="shrink-0 text-danger" />
      <span className="min-w-0 flex-1 text-sm font-semibold text-danger">
        {describe(first, t, locale, receivedAt)}
        {rest.length > 0 && <span className="font-normal text-body">{t('list.alert.more', { count: rest.length })}</span>}
      </span>
      <MaterialIcon name="chevron_right" size={18} className="shrink-0 text-danger transition-transform group-hover:translate-x-0.5" />
    </button>
  );
};
