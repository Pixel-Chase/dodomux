import React, { useEffect, useMemo, useState } from 'react';

import {
  compareLevels,
  quotaWindowLevel,
  resourceLevel,
  type DiskStatus,
  type ProviderQuota,
  type QuotaWindow,
  type StatusLevel,
  type SystemStatus,
} from '../../shared/server-status';
import { AppHeader } from '../components/AppHeader';
import { BottomNav, type NavTarget } from '../components/BottomNav';
import { ClaudeQuotaConsentSheet } from '../components/ClaudeQuotaConsentSheet';
import { MaterialIcon } from '../components/MaterialIcon';
import { useServerStatus } from '../hooks/useServerStatus';
import { useI18n } from '../i18n/useI18n';
import { apiFetch } from '../utils/dodoApi';
import { formatRelativeTime } from '../utils/relativeTime';
import {
  formatBytes,
  formatDuration,
  formatRate,
  formatResetAt,
  formatUptime,
  remainingPercentLabel,
  usedPercentLabel,
  windowLabelKey,
} from '../utils/statusFormat';

const POLL_MS = 4_000;

const LEVEL_TEXT: Record<StatusLevel, string> = { ok: 'text-mint', warning: 'text-pending', critical: 'text-danger' };
const LEVEL_BAR: Record<StatusLevel, string> = { ok: 'bg-mint', warning: 'bg-pending', critical: 'bg-danger' };
const LEVEL_CARD: Record<StatusLevel, string> = {
  ok: 'bg-surface',
  warning: 'border border-pending/45 bg-pending/5',
  critical: 'border border-danger/45 bg-danger/5',
};

/** A clock for countdowns and "x minutes ago" that does not make rendering impure. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const Bar: React.FC<{ percent: number; level: StatusLevel; muted?: boolean; label: string }> = ({ percent, level, muted = false, label }) => (
  <div
    role="progressbar"
    aria-label={label}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-valuenow={Math.round(Math.min(100, percent))}
    className="h-2 overflow-hidden rounded-full bg-canvas"
  >
    <div
      className={`h-full rounded-full transition-[width] duration-500 ${muted ? 'bg-muted/50' : LEVEL_BAR[level]}`}
      style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
    />
  </div>
);

const LevelChip: React.FC<{ level: StatusLevel; label: string }> = ({ level, label }) =>
  level === 'ok' ? null : (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
        level === 'critical' ? 'bg-danger/15 text-danger' : 'bg-pending/15 text-pending'
      }`}
    >
      <span className={`size-1.5 rounded-full ${level === 'critical' ? 'bg-danger' : 'bg-pending'}`} aria-hidden="true" />
      {label}
    </span>
  );

const SectionTitle: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <h2 className="flex items-center gap-2 px-1 font-display text-base font-bold text-ink">
    <span className="h-4 w-1 rounded-full bg-mint" aria-hidden="true" />
    {children}
  </h2>
);

function quotaLevel(quota: ProviderQuota): StatusLevel {
  if (quota.state !== 'ok') return 'ok';
  return quota.windows.map(quotaWindowLevel).sort(compareLevels)[0] ?? 'ok';
}

const QuotaWindowRow: React.FC<{ provider: ProviderQuota['provider']; window: QuotaWindow; now: number }> = ({ provider, window, now }) => {
  const { t, locale } = useI18n();
  const level = quotaWindowLevel(window);
  const labelKey = windowLabelKey(window);
  const label = 'count' in labelKey ? t(labelKey.key, { count: labelKey.count }) : t(labelKey.key);
  const used = usedPercentLabel(window.usedPercent);
  const remaining = remainingPercentLabel(window.usedPercent);
  const resetText = window.resetsAt == null
    ? null
    : window.resetsAt > now
      ? t('status.quota.resetsIn', {
          duration: formatDuration(window.resetsAt - now, locale),
          time: formatResetAt(window.resetsAt, locale, now),
        })
      : null;

  return (
    <div className={`rounded-2xl p-4 ${window.expired ? 'bg-canvas/60' : level === 'ok' ? 'bg-canvas/60' : LEVEL_CARD[level]}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex items-center gap-2">
          <span className={`text-[15px] font-semibold whitespace-nowrap ${level === 'ok' || window.expired ? 'text-ink' : LEVEL_TEXT[level]}`}>
            {label}
          </span>
          {!window.expired && (
            <LevelChip level={level} label={level === 'critical' ? `${t('status.quota.exhausted')} ${used}%` : t('status.quota.near')} />
          )}
        </div>
        {!window.expired && level !== 'critical' && (
          <span className={`shrink-0 text-sm font-semibold tabular-nums ${level === 'ok' ? 'text-body' : LEVEL_TEXT[level]}`}>
            {t('status.quota.used', { used, remaining })}
          </span>
        )}
      </div>
      <div className="mt-3">
        <Bar percent={window.usedPercent} level={level} muted={window.expired} label={label} />
      </div>
      {window.expired ? (
        <div className="mt-3 text-xs text-muted">
          <p className="flex items-center gap-1.5 font-medium text-body">
            <MaterialIcon name="event_repeat" size={16} />
            {t('status.quota.expired')}
          </p>
          <p className="mt-1">{t('status.quota.expiredBody')}</p>
        </div>
      ) : (
        <>
          {level === 'critical' && (
            <p className="mt-3 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-sm font-semibold text-danger">
              {t(`status.quota.exhaustedBody.${provider}`)}
            </p>
          )}
          {resetText && (
            <p className={`mt-3 flex items-center gap-1.5 text-xs ${level === 'ok' ? 'text-muted' : LEVEL_TEXT[level]}`}>
              <MaterialIcon name="schedule" size={16} />
              {resetText}
            </p>
          )}
        </>
      )}
    </div>
  );
};

const QuotaCard: React.FC<{
  quota: ProviderQuota;
  now: number;
  onEnableClaude: () => void;
}> = ({ quota, now, onEnableClaude }) => {
  const { t, locale } = useI18n();
  const level = quotaLevel(quota);
  const title = quota.provider === 'claude' ? t('status.quota.claude') : t('status.quota.codex');
  const age = quota.state === 'ok' && quota.capturedAt != null
    ? t('status.quota.dataAge', { time: formatRelativeTime(new Date(quota.capturedAt).toISOString(), locale, now) })
    : null;

  let note: string | null = null;
  if (quota.state === 'waiting') note = t(`status.quota.waiting.${quota.provider}`);
  if (quota.state === 'unsupported') note = t(`status.quota.unsupported.${quota.provider}`);
  if (quota.state === 'unreadable') {
    note = quota.capture === 'unknown' ? t('status.quota.settingsUnreadable') : t(`status.quota.unreadable.${quota.provider}`);
  }

  return (
    <section aria-label={title} className={`rounded-3xl p-4 ${level === 'critical' ? LEVEL_CARD.critical : 'bg-surface'}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className={`flex size-9 shrink-0 items-center justify-center rounded-xl font-display text-base font-bold ${
              level === 'critical' ? 'bg-danger/15 text-danger' : 'bg-soft text-mint'
            }`}
          >
            {quota.provider === 'claude' ? 'C' : 'X'}
          </span>
          <h3 className="truncate font-display text-[17px] font-bold text-ink">{title}</h3>
        </div>
        {age && <span className="shrink-0 rounded-full bg-canvas px-2.5 py-1 text-[11px] text-muted">{age}</span>}
        {quota.state === 'disabled' && (
          <span className="shrink-0 rounded-full bg-soft px-2.5 py-1 text-[11px] font-medium text-body">{t('status.quota.off')}</span>
        )}
      </div>

      {quota.state === 'ok' && (
        <div className="mt-4 space-y-3">
          {quota.windows.map((window) => (
            <QuotaWindowRow key={window.id} provider={quota.provider} window={window} now={now} />
          ))}
        </div>
      )}

      {quota.state === 'disabled' && (
        <div className="mt-3">
          <p className="text-sm leading-relaxed text-body">{t('status.quota.disabledBody')}</p>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              onClick={onEnableClaude}
              className="h-10 rounded-xl bg-mint-strong px-5 text-sm font-semibold text-mint-on transition-colors hover:bg-mint active:scale-95"
            >
              {t('status.quota.enable')}
            </button>
          </div>
        </div>
      )}

      {note && (
        <p className="mt-3 flex items-start gap-2 text-sm leading-relaxed text-muted">
          <MaterialIcon name="info" size={18} className="mt-0.5 shrink-0" />
          <span>{note}</span>
        </p>
      )}
    </section>
  );
};

const AlertResourceCard: React.FC<{
  kind: 'disk' | 'memory';
  title: string;
  usedPercent: number;
  usedText: string;
  freeText: string;
  hint: string;
}> = ({ kind, title, usedPercent, usedText, freeText, hint }) => {
  const { t } = useI18n();
  return (
    <section aria-label={title} className={`rounded-3xl p-4 ${LEVEL_CARD.critical}`}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2.5 font-display text-[17px] font-bold text-ink">
          {kind === 'disk'
            ? <MaterialIcon name="hard_drive" size={20} className="text-danger" />
            : <MaterialIcon name="database" size={20} className="text-danger" />}
          {title}
        </h3>
        <LevelChip level="critical" label={`${Math.round(usedPercent)}% ${t('status.level.critical')}`} />
      </div>
      <div className="mt-4">
        <Bar percent={usedPercent} level="critical" label={title} />
      </div>
      <div className="mt-3 flex items-center justify-between gap-3 text-sm">
        <span className="text-body">{usedText}</span>
        <span className="font-semibold text-danger">{freeText}</span>
      </div>
      <p className="mt-3 flex items-start gap-2 rounded-xl bg-canvas px-3 py-2.5 text-sm text-body">
        <MaterialIcon name="warning" size={18} className="mt-0.5 shrink-0 text-danger" />
        <span>{hint}</span>
      </p>
    </section>
  );
};

const MetricCard: React.FC<{
  icon: React.ReactNode;
  title: string;
  percent: number | null;
  level: StatusLevel;
  lines: React.ReactNode[];
  wide?: boolean;
  extra?: React.ReactNode;
}> = ({ icon, title, percent, level, lines, wide = false, extra }) => (
  <section aria-label={title} className={`rounded-2xl p-4 ${wide ? 'col-span-2' : ''} ${LEVEL_CARD[level]}`}>
    <div className="flex items-center justify-between gap-2">
      <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold text-ink">
        {icon}
        <span className="truncate">{title}</span>
        {extra}
      </h3>
      <span className={`shrink-0 font-display text-lg font-bold tabular-nums ${LEVEL_TEXT[level]}`}>
        {percent == null ? '—' : `${Math.round(percent)}%`}
      </span>
    </div>
    {percent != null && (
      <div className="mt-3">
        <Bar percent={percent} level={level} label={title} />
      </div>
    )}
    <div className="mt-3 space-y-0.5 text-xs text-muted">{lines.map((line, index) => <div key={index}>{line}</div>)}</div>
  </section>
);

function diskTitle(disk: DiskStatus, t: ReturnType<typeof useI18n>['t']): string {
  return disk.id === 'home' ? t('status.disk.home') : t('status.disk.system');
}

const ResourceGrid: React.FC<{ system: SystemStatus; hoisted: Set<string> }> = ({ system, hoisted }) => {
  const { t, locale } = useI18n();
  const memoryLevel = system.memory ? resourceLevel(system.memory.usedPercent) : 'ok';
  const disks = system.disks.filter((disk) => !hoisted.has(`disk:${disk.id}`));
  const showMemory = system.memory != null && !hoisted.has('memory');
  // Network and uptime always show; keep the grid even by widening uptime when needed.
  const halfCards = (showMemory ? 1 : 0) + disks.length + 2;
  return (
    <div className="grid grid-cols-2 gap-3">
      <MetricCard
        wide
        icon={<MaterialIcon name="memory" size={19} className="text-mint" />}
        title={t('status.cpu')}
        extra={
          <span className="rounded-full bg-canvas px-2 py-0.5 text-[11px] font-medium text-muted">
            {t('status.cores', { count: system.cpu.cores })}
          </span>
        }
        percent={system.cpu.usagePercent}
        level="ok"
        lines={[
          <span key="load" className="flex justify-between gap-2">
            <span className="text-body">{t('status.load', { load: system.cpu.loadAverage.map((value) => value.toFixed(2)).join(' / ') })}</span>
            <span>{t('status.loadWindows')}</span>
          </span>,
        ]}
      />
      {system.memory && showMemory && (
        <MetricCard
          icon={<MaterialIcon name="database" size={19} className={LEVEL_TEXT[memoryLevel]} />}
          title={t('status.memory')}
          percent={system.memory.usedPercent}
          level={memoryLevel}
          lines={[
            t('status.memory.used', { used: formatBytes(system.memory.usedBytes), total: formatBytes(system.memory.totalBytes) }),
            t('status.memory.available', { value: formatBytes(system.memory.availableBytes) }),
          ]}
        />
      )}
      {disks.map((disk) => {
        const level = resourceLevel(disk.usedPercent);
        return (
          <MetricCard
            key={disk.id}
            icon={<MaterialIcon name="hard_drive" size={19} className={LEVEL_TEXT[level]} />}
            title={diskTitle(disk, t)}
            percent={disk.usedPercent}
            level={level}
            lines={[
              t('status.disk.used', { used: formatBytes(disk.usedBytes), total: formatBytes(disk.totalBytes) }),
              t('status.disk.free', { value: formatBytes(disk.freeBytes) }),
            ]}
          />
        );
      })}
      <section aria-label={t('status.network')} className="rounded-2xl bg-surface p-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <MaterialIcon name="swap_vert" size={19} className="text-mint" />
          {t('status.network')}
        </h3>
        <dl className="mt-3 space-y-1 text-sm">
          <div className="flex justify-between gap-2">
            <dt className="text-muted">{t('status.network.up')}</dt>
            <dd className="font-medium text-ink tabular-nums">{system.network ? formatRate(system.network.txBytesPerSecond) : '—'}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-muted">{t('status.network.down')}</dt>
            <dd className="font-medium text-mint tabular-nums">{system.network ? formatRate(system.network.rxBytesPerSecond) : '—'}</dd>
          </div>
        </dl>
      </section>
      <section aria-label={t('status.uptime')} className={`rounded-2xl bg-surface p-4 ${halfCards % 2 === 1 ? 'col-span-2' : ''}`}>
        <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
          <MaterialIcon name="timer" size={19} className="text-mint" />
          {t('status.uptime')}
        </h3>
        <p className="mt-3 font-display text-xl font-bold text-ink">{formatUptime(system.uptimeSeconds, locale)}</p>
      </section>
    </div>
  );
};

type StatusScreenProps = {
  onNavigate: (target: NavTarget) => void;
};

export const StatusScreen: React.FC<StatusScreenProps> = ({ onNavigate }) => {
  const { t, locale } = useI18n();
  const { status, error, loading, receivedAt, refresh, replaceClaudeQuota } = useServerStatus(POLL_MS);
  const clock = useNow(15_000);
  const now = Math.max(clock, receivedAt ?? 0);
  const [consentOpen, setConsentOpen] = useState(false);
  const [consentBusy, setConsentBusy] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);

  const enableClaude = async () => {
    setConsentBusy(true);
    setConsentError(null);
    try {
      const res = await apiFetch<{ claude: ProviderQuota }>('/api/dodo/status/claude-quota', {
        method: 'PUT',
        body: JSON.stringify({ enabled: true }),
      });
      replaceClaudeQuota(res.claude);
      setConsentOpen(false);
    } catch (err) {
      setConsentError(err instanceof Error ? err.message : t('status.consent.error'));
    } finally {
      setConsentBusy(false);
    }
  };

  const layout = useMemo(() => {
    if (!status) return null;
    const quotas = [status.quotas.claude, status.quotas.codex];
    const hoistedQuotas = quotas.filter((quota) => quotaLevel(quota) === 'critical');
    const otherQuotas = quotas
      .filter((quota) => quotaLevel(quota) !== 'critical')
      .sort((a, b) => compareLevels(quotaLevel(a), quotaLevel(b)));
    const hoistedDisks = status.system.disks.filter((disk) => resourceLevel(disk.usedPercent) === 'critical');
    const memoryCritical = status.system.memory != null && resourceLevel(status.system.memory.usedPercent) === 'critical';
    const hoisted = new Set<string>([
      ...hoistedDisks.map((disk) => `disk:${disk.id}`),
      ...(memoryCritical ? ['memory'] : []),
    ]);
    return { hoistedQuotas, otherQuotas, hoistedDisks, memoryCritical, hoisted };
  }, [status]);

  const refreshedLabel = receivedAt == null
    ? null
    : now - receivedAt < 10_000
      ? t('status.justNow')
      : formatRelativeTime(new Date(receivedAt).toISOString(), locale, now);

  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <AppHeader
        left={
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-surface text-mint">
              <MaterialIcon name="dns" size={20} />
            </span>
            <div className="min-w-0">
              <h1 className="font-display text-[19px] leading-none font-bold tracking-tight text-ink">{t('status.title')}</h1>
              {refreshedLabel && (
                <p className="mt-1 flex items-center gap-1.5 text-xs text-muted">
                  <span className={`size-1.5 rounded-full ${error ? 'bg-danger' : 'bg-mint'}`} aria-hidden="true" />
                  {t('status.refreshed', { time: refreshedLabel })}
                </p>
              )}
            </div>
          </div>
        }
        right={
          <button
            type="button"
            onClick={() => void refresh()}
            aria-label={t('status.refresh')}
            className="flex size-9 items-center justify-center rounded-xl bg-surface text-body transition-all hover:text-mint active:scale-95"
          >
            <MaterialIcon name="refresh" size={20} className={loading ? 'animate-spin' : ''} />
          </button>
        }
      />

      <main className="mx-auto w-full max-w-md flex-1 space-y-6 px-5 pt-2 pb-28 md:max-w-2xl">
        {error && (
          <div role="alert" className="flex items-center justify-between gap-3 rounded-2xl border-l-4 border-danger bg-surface px-4 py-3 text-sm text-danger">
            <span>{t('status.error')}</span>
            <button type="button" onClick={() => void refresh()} className="shrink-0 text-xs font-semibold text-mint hover:underline">
              {t('status.retry')}
            </button>
          </div>
        )}

        {!status || !layout ? (
          !error && <p className="py-16 text-center text-sm text-muted">{t('status.loading')}</p>
        ) : (
          <>
            {(layout.hoistedQuotas.length > 0 || layout.hoistedDisks.length > 0 || layout.memoryCritical) && (
              <div className="space-y-3">
                {layout.hoistedQuotas.map((quota) => (
                  <QuotaCard key={quota.provider} quota={quota} now={now} onEnableClaude={() => setConsentOpen(true)} />
                ))}
                {layout.hoistedDisks.map((disk) => (
                  <AlertResourceCard
                    key={disk.id}
                    kind="disk"
                    title={diskTitle(disk, t)}
                    usedPercent={disk.usedPercent}
                    usedText={t('status.disk.used', { used: formatBytes(disk.usedBytes), total: formatBytes(disk.totalBytes) })}
                    freeText={t('status.disk.free', { value: formatBytes(disk.freeBytes) })}
                    hint={t('status.disk.alert')}
                  />
                ))}
                {layout.memoryCritical && status.system.memory && (
                  <AlertResourceCard
                    kind="memory"
                    title={t('status.memory')}
                    usedPercent={status.system.memory.usedPercent}
                    usedText={t('status.memory.used', {
                      used: formatBytes(status.system.memory.usedBytes),
                      total: formatBytes(status.system.memory.totalBytes),
                    })}
                    freeText={t('status.memory.available', { value: formatBytes(status.system.memory.availableBytes) })}
                    hint={t('status.memory.alert')}
                  />
                )}
              </div>
            )}

            {layout.otherQuotas.length > 0 && (
              <div className="space-y-3">
                <SectionTitle>{t('status.quotas')}</SectionTitle>
                {layout.otherQuotas.map((quota) => (
                  <QuotaCard key={quota.provider} quota={quota} now={now} onEnableClaude={() => setConsentOpen(true)} />
                ))}
              </div>
            )}

            <div className="space-y-3">
              <SectionTitle>{t('status.resources')}</SectionTitle>
              <ResourceGrid system={status.system} hoisted={layout.hoisted} />
            </div>

            {status.system.environment === 'wsl' && (
              <p className="flex items-start gap-2.5 rounded-2xl border border-mint/25 bg-mint/5 px-4 py-3 text-xs leading-relaxed text-body">
                <MaterialIcon name="info" size={18} className="mt-0.5 shrink-0 text-mint" />
                <span>{t('status.wsl')}</span>
              </p>
            )}
          </>
        )}
      </main>

      <BottomNav active="status" onNavigate={onNavigate} />

      {consentOpen && (
        <ClaudeQuotaConsentSheet
          busy={consentBusy}
          error={consentError}
          onConfirm={() => void enableClaude()}
          onCancel={() => {
            setConsentOpen(false);
            setConsentError(null);
          }}
        />
      )}
    </div>
  );
};
