import React, { useCallback, useEffect, useState } from 'react';

import type { CompletionNotificationDevice } from '../../shared/completion-notifications';
import type { ProviderQuota } from '../../shared/server-status';
import { AppHeader } from '../components/AppHeader';
import type { NavTarget } from '../components/BottomNav';
import { ClaudeQuotaConsentSheet } from '../components/ClaudeQuotaConsentSheet';
import { ConnectionPill } from '../components/ConnectionPill';
import { ConsentSheet } from '../components/ConsentSheet';
import { setReporting, useReportingSetting } from '../components/DiagnosticReporting';
import { MaterialIcon } from '../components/MaterialIcon';
import { TabScreen } from '../components/TabScreen';
import type { SocketConnectionState } from '../hooks/useDodoSocket';
import { LOCALES, LOCALE_NATIVE_NAMES } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { THEME_PREFERENCES } from '../theme/theme';
import { useTheme } from '../theme/useTheme';
import type { PasskeyDeviceItem } from '../types/dodo';
import { resolveApiError } from '../utils/apiError';
import { apiFetch } from '../utils/dodoApi';
import { formatRelativeTime } from '../utils/relativeTime';

type SettingsScreenProps = {
  connectionState: SocketConnectionState;
  serverVersion?: string | null;
  pushEnabled: boolean;
  /** `unsupported`: this browser/context cannot do Web Push at all. */
  pushPermission: NotificationPermission | 'unsupported';
  pushError: string | null;
  pushDevice?: CompletionNotificationDevice | null;
  onTogglePush: () => void;
  onResyncPush?: () => Promise<boolean>;
  onNotificationPrefsChanged?: () => void;
  isInstallable: boolean;
  isIosSafari?: boolean;
  isInstalled?: boolean;
  onInstallPwa: () => void;
  onLogout: () => void;
  /** The device removed was this browser's own: the session is gone. */
  onSessionRevoked: () => Promise<void>;
  onNavigate: (target: NavTarget) => void;
};

type NotificationEventPrefs = {
  actionRequired: boolean;
  stop: boolean;
  statusAlerts: boolean;
};

const Switch: React.FC<{
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
  label: string;
}> = ({ checked, disabled = false, onChange, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={onChange}
    className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-150 focus:outline-hidden disabled:opacity-60 ${
      checked ? 'bg-mint-strong' : 'bg-soft'
    }`}
  >
    <span
      aria-hidden="true"
      className={`pointer-events-none inline-block size-5 transform rounded-full transition duration-150 ${
        checked ? 'translate-x-5 bg-mint-on' : 'translate-x-0 bg-muted'
      }`}
    />
  </button>
);

type CaptureState = NonNullable<ProviderQuota['capture']>;

/**
 * A Claude Code integration that is off until the user turns it on. Turning
 * it on is confirmed first, because it changes the user's Claude Code
 * settings; turning it off restores them and needs no confirmation.
 */
const ClaudeCaptureSetting: React.FC<{
  title: string;
  body: string;
  errorKey: 'settings.quota.errChange' | 'settings.ask.errChange';
  /** Reads the state, or changes it when `enabled` is given. Must be stable. */
  request: (enabled?: boolean) => Promise<CaptureState>;
  consent: (props: { busy: boolean; error: string | null; onConfirm: () => void; onCancel: () => void }) => React.ReactNode;
}> = ({ title, body, errorKey, request, consent }) => {
  const { t } = useI18n();
  const [capture, setCapture] = useState<CaptureState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    let active = true;
    request()
      .then((res) => {
        if (active) setCapture(res);
      })
      .catch(() => {
        if (active) setCapture('unknown');
      });
    return () => {
      active = false;
    };
  }, [request]);

  const change = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setCapture(await request(enabled));
      setConfirming(false);
    } catch (err) {
      setError(resolveApiError(err, t, errorKey));
    } finally {
      setBusy(false);
    }
  };

  const on = capture === 'on';
  return (
    <>
      <div className="overflow-hidden rounded-2xl bg-surface">
        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <p className="text-[15px] font-medium text-ink">{title}</p>
            <p className="mt-0.5 text-xs text-muted">
              {capture === 'unknown' ? t('settings.quota.unreadable') : body}
            </p>
          </div>
          <Switch
            checked={on}
            disabled={busy || capture === null || capture === 'unknown'}
            onChange={() => (on ? void change(false) : setConfirming(true))}
            label={title}
          />
        </div>
      </div>
      {error && !confirming && (
        <p role="alert" className="rounded-2xl border-l-4 border-danger bg-surface px-4 py-3 text-xs text-danger">{error}</p>
      )}
      {confirming && consent({
        busy,
        error,
        onConfirm: () => void change(true),
        onCancel: () => {
          setConfirming(false);
          setError(null);
        },
      })}
    </>
  );
};

const captureOptions = (enabled?: boolean) =>
  enabled === undefined ? undefined : { method: 'PUT', body: JSON.stringify({ enabled }) };

const requestQuotaCapture = async (enabled?: boolean): Promise<CaptureState> =>
  (await apiFetch<{ claude: ProviderQuota }>('/api/dodo/status/claude-quota', captureOptions(enabled))).claude.capture ?? 'unknown';

const requestQuestionCapture = async (enabled?: boolean): Promise<CaptureState> =>
  (await apiFetch<{ capture: CaptureState }>('/api/dodo/status/claude-questions', captureOptions(enabled))).capture;

/** The Claude usage capture (see the Status page). */
const ClaudeQuotaSetting: React.FC = () => {
  const { t } = useI18n();
  return (
    <ClaudeCaptureSetting
      title={t('settings.quota.claudeTitle')}
      body={t('settings.quota.claudeBody')}
      errorKey="settings.quota.errChange"
      request={requestQuotaCapture}
      consent={(props) => <ClaudeQuotaConsentSheet {...props} />}
    />
  );
};

/** Shows the question Claude is waiting on in the conversation. */
const ClaudeQuestionsSetting: React.FC = () => {
  const { t } = useI18n();
  return (
    <ClaudeCaptureSetting
      title={t('settings.ask.title')}
      body={t('settings.ask.body')}
      errorKey="settings.ask.errChange"
      request={requestQuestionCapture}
      consent={(props) => (
        <ConsentSheet
          {...props}
          title={t('settings.ask.consentTitle')}
          points={[
            t('settings.ask.point1'),
            t('settings.ask.point2'),
            t('settings.ask.point3'),
            t('settings.ask.point4'),
          ]}
        />
      )}
    />
  );
};

const DeviceList: React.FC<{
  onSessionRevoked: () => Promise<void>;
  onCountChange: (count: number) => void;
}> = ({ onSessionRevoked, onCountChange }) => {
  const { t, locale } = useI18n();
  const [devices, setDevices] = useState<PasskeyDeviceItem[] | null>(null);
  const [currentCredentialId, setCurrentCredentialId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<PasskeyDeviceItem | null>(null);

  const load = useCallback(async () => {
    try {
      const [devicesRes, userRes] = await Promise.all([
        apiFetch<{ devices: PasskeyDeviceItem[] }>('/api/auth/devices'),
        apiFetch<{ credentialId?: string | null }>('/api/auth/user').catch(() => ({ credentialId: null })),
      ]);
      setDevices(devicesRes.devices);
      setCurrentCredentialId(userRes.credentialId ?? null);
      onCountChange(devicesRes.devices.length);
      setError(null);
    } catch (err) {
      setError(resolveApiError(err, t, 'settings.devices.error'));
    }
  }, [onCountChange, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (device: PasskeyDeviceItem) => {
    setError(null);
    try {
      const res = await apiFetch<{ sessionRevoked?: boolean }>(`/api/auth/devices/${encodeURIComponent(device.id)}`, {
        method: 'DELETE',
      });
      setConfirming(null);
      if (res.sessionRevoked) {
        await onSessionRevoked();
        return;
      }
      await load();
    } catch (err) {
      setError(resolveApiError(err, t, 'settings.devices.errRemove'));
    }
  };

  return (
    <div className="space-y-3">
      <div className="divide-y divide-line/30 overflow-hidden rounded-2xl bg-surface">
        {devices === null ? (
          <p className="px-4 py-5 text-center text-sm text-muted">{error ?? t('settings.devices.loading')}</p>
        ) : devices.length === 0 ? (
          <p className="px-4 py-5 text-center text-sm text-muted">{t('settings.devices.empty')}</p>
        ) : (
          devices.map((device) => {
            const isCurrent = currentCredentialId !== null && device.id === currentCredentialId;
            return (
              <div key={device.id} className="flex items-center justify-between gap-3 px-4 py-3.5">
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className={`flex size-9 shrink-0 items-center justify-center rounded-xl ${
                      isCurrent ? 'bg-soft text-mint' : 'bg-canvas text-muted'
                    }`}
                  >
                    <MaterialIcon name={isCurrent ? 'smartphone' : 'phone_android'} size={19} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="truncate text-[15px] font-medium text-ink">{device.deviceName}</p>
                      {isCurrent && (
                        <span className="shrink-0 rounded-full bg-mint-strong/15 px-2 py-0.5 text-[11px] font-semibold text-mint">
                          {t('settings.devices.thisDevice')}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted">
                      {t('settings.devices.lastUsed', {
                        time: formatRelativeTime(new Date(device.lastUsedAt).toISOString(), locale),
                      })}
                    </p>
                  </div>
                </div>
                {!isCurrent && (
                  <button
                    type="button"
                    onClick={() => setConfirming(device)}
                    aria-label={t('settings.devices.removeAria', { name: device.deviceName })}
                    className="shrink-0 rounded-full bg-soft px-3 py-1.5 text-xs font-semibold text-danger transition-all hover:bg-danger/20 active:scale-95"
                  >
                    {t('settings.devices.remove')}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {confirming && (
        <div
          role="alertdialog"
          aria-label={t('settings.devices.confirmTitle', { name: confirming.deviceName })}
          className="rounded-2xl border-l-4 border-danger bg-surface p-4"
        >
          <div className="flex items-start gap-3">
            <MaterialIcon name="warning" className="mt-0.5 shrink-0 text-danger" />
            <div>
              <p className="font-display text-base font-bold text-ink">
                {t('settings.devices.confirmTitle', { name: confirming.deviceName })}
              </p>
              <p className="mt-1 text-sm text-muted">{t('settings.devices.confirmBody')}</p>
            </div>
          </div>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setConfirming(null)}
              className="h-11 rounded-xl bg-soft text-sm font-semibold text-ink hover:bg-soft/80"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void remove(confirming)}
              className="h-11 rounded-xl bg-danger-strong text-sm font-semibold text-white hover:bg-danger-strong/80"
            >
              {t('settings.devices.confirm')}
            </button>
          </div>
        </div>
      )}

      {error && devices !== null && (
        <p role="alert" className="rounded-2xl border-l-4 border-danger bg-surface p-3 text-xs text-danger">{error}</p>
      )}
    </div>
  );
};

export const SettingsScreen: React.FC<SettingsScreenProps> = ({
  connectionState,
  serverVersion = null,
  pushEnabled,
  pushPermission,
  pushError,
  pushDevice = null,
  onTogglePush,
  onResyncPush,
  onNotificationPrefsChanged,
  isInstallable,
  isIosSafari = false,
  isInstalled = false,
  onInstallPwa,
  onLogout,
  onSessionRevoked,
  onNavigate,
}) => {
  const { t, locale, setLocale } = useI18n();
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const reporting = useReportingSetting();
  const [deviceCount, setDeviceCount] = useState<number | null>(null);
  const [eventPrefs, setEventPrefs] = useState<NotificationEventPrefs>({
    actionRequired: true,
    stop: true,
    statusAlerts: true,
  });
  const [previews, setPreviews] = useState(false);
  const [dndPaused, setDndPaused] = useState(false);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [testPushBusy, setTestPushBusy] = useState(false);
  const [resyncBusy, setResyncBusy] = useState(false);
  const [testPushNotice, setTestPushNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const handleResync = async () => {
    if (!onResyncPush || resyncBusy) return;
    setResyncBusy(true);
    setTestPushNotice(null);
    try {
      const ok = await onResyncPush();
      if (ok) {
        setTestPushNotice({ tone: 'ok', text: t('settings.push.resynced') });
      }
    } finally {
      setResyncBusy(false);
    }
  };

  const sendTestPush = async () => {
    if (testPushBusy) return;
    setTestPushBusy(true);
    setTestPushNotice(null);
    try {
      const res = await apiFetch<{ success?: boolean; sent?: number }>('/api/settings/push/test', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (res.success || (res.sent ?? 0) > 0) {
        setTestPushNotice({ tone: 'ok', text: t('settings.push.testSent') });
      } else {
        setTestPushNotice({ tone: 'err', text: t('settings.push.testFailed') });
      }
    } catch (err) {
      setTestPushNotice({
        tone: 'err',
        text: resolveApiError(err, t, 'settings.push.testFailed'),
      });
    } finally {
      setTestPushBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    apiFetch<{
      preferences?: {
        channels?: { webPush?: boolean };
        events?: Partial<NotificationEventPrefs>;
        previews?: boolean;
      };
    }>('/api/settings/notification-preferences')
      .then((res) => {
        if (!active || !res.preferences) return;
        if (res.preferences.events) {
          setEventPrefs({
            actionRequired: res.preferences.events.actionRequired !== false,
            stop: res.preferences.events.stop !== false,
            statusAlerts: res.preferences.events.statusAlerts !== false,
          });
        }
        setPreviews(res.preferences.previews === true);
        if (typeof res.preferences.channels?.webPush === 'boolean') {
          setDndPaused(res.preferences.channels.webPush === false);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [pushEnabled]);

  const toggleDnd = async () => {
    if (prefsBusy) return;
    if (!pushEnabled || pushDevice?.setupRequired) {
      onTogglePush();
      return;
    }
    const previous = dndPaused;
    const nextPaused = !dndPaused;
    setDndPaused(nextPaused);
    setPrefsBusy(true);
    try {
      await apiFetch('/api/settings/notification-preferences', {
        method: 'PUT',
        body: JSON.stringify({ channels: { webPush: !nextPaused } }),
      });
      onNotificationPrefsChanged?.();
    } catch {
      setDndPaused(previous);
    } finally {
      setPrefsBusy(false);
    }
  };

  const toggleEventPref = async (key: keyof NotificationEventPrefs) => {
    if (prefsBusy) return;
    const previous = eventPrefs;
    const next: NotificationEventPrefs = { ...eventPrefs, [key]: !eventPrefs[key] };
    setEventPrefs(next);
    setPrefsBusy(true);
    try {
      await apiFetch('/api/settings/notification-preferences', {
        method: 'PUT',
        body: JSON.stringify({ events: next }),
      });
    } catch {
      setEventPrefs(previous);
    } finally {
      setPrefsBusy(false);
    }
  };

  const togglePreviews = async () => {
    if (prefsBusy) return;
    const next = !previews;
    setPreviews(next);
    setPrefsBusy(true);
    try {
      await apiFetch('/api/settings/notification-preferences', {
        method: 'PUT',
        body: JSON.stringify({ previews: next }),
      });
    } catch {
      setPreviews(!next);
    } finally {
      setPrefsBusy(false);
    }
  };

  return (
    <TabScreen active="settings" onNavigate={onNavigate}>
      <AppHeader
        left={<h1 className="font-display text-title-lg font-bold tracking-tight text-ink">{t('settings.title')}</h1>}
        right={<ConnectionPill state={connectionState} variant="muted" />}
      />

      <main className="mx-auto w-full max-w-md flex-1 space-y-7 px-5 pt-2 pb-8 md:max-w-2xl">
        <section className="space-y-2.5">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-xs font-semibold tracking-wide text-muted uppercase">{t('settings.notifications')}</h2>
            {pushPermission !== 'unsupported' && pushPermission !== 'denied' && (
              <button
                type="button"
                onClick={onTogglePush}
                className="text-xs font-medium text-mint hover:underline"
              >
                {pushEnabled ? t('settings.push.disable') : t('settings.perm.default.button')}
              </button>
            )}
          </div>
          <div className="divide-y divide-line/30 overflow-hidden rounded-2xl bg-surface">
            {pushEnabled && (
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0">
                  <p className="text-[15px] font-medium text-ink">{t('settings.push.dndTitle')}</p>
                  <p className="mt-0.5 text-xs text-muted">{t('settings.push.dndBody')}</p>
                </div>
                <Switch
                  checked={dndPaused}
                  disabled={prefsBusy}
                  onChange={() => void toggleDnd()}
                  label={t('settings.push.dndTitle')}
                />
              </div>
            )}
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-[15px] font-medium text-ink">{t('settings.push.waitTitle')}</p>
                <p className="mt-0.5 text-xs text-muted">{t('settings.push.waitBody')}</p>
              </div>
              <Switch
                checked={eventPrefs.actionRequired}
                disabled={prefsBusy}
                onChange={() => void toggleEventPref('actionRequired')}
                label={t('settings.push.waitTitle')}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-[15px] font-medium text-ink">{t('settings.push.turnTitle')}</p>
                <p className="mt-0.5 text-xs text-muted">{t('settings.push.turnBody')}</p>
              </div>
              <Switch
                checked={eventPrefs.stop}
                disabled={prefsBusy}
                onChange={() => void toggleEventPref('stop')}
                label={t('settings.push.turnTitle')}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-[15px] font-medium text-ink">{t('settings.push.statusTitle')}</p>
                <p className="mt-0.5 text-xs text-muted">{t('settings.push.statusBody')}</p>
              </div>
              <Switch
                checked={eventPrefs.statusAlerts}
                disabled={prefsBusy}
                onChange={() => void toggleEventPref('statusAlerts')}
                label={t('settings.push.statusTitle')}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-[15px] font-medium text-ink">{t('settings.push.previewTitle')}</p>
                <p className="mt-0.5 text-xs text-muted">{t('settings.push.previewBody')}</p>
              </div>
              <Switch
                checked={previews}
                disabled={prefsBusy}
                onChange={() => void togglePreviews()}
                label={t('settings.push.previewTitle')}
              />
            </div>

            {pushEnabled && pushDevice?.registered && (
              <div className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="size-2 shrink-0 rounded-full bg-success" aria-hidden="true" />
                  <span className="truncate text-xs text-muted">{t('settings.push.registered')}</span>
                </div>
                <button
                  type="button"
                  disabled={testPushBusy}
                  onClick={() => void sendTestPush()}
                  className="shrink-0 rounded-full bg-soft px-3 py-1.5 text-xs font-semibold text-mint transition-all hover:bg-soft/80 active:scale-95 disabled:opacity-50"
                >
                  {testPushBusy ? t('common.loading') : t('settings.push.testButton')}
                </button>
              </div>
            )}
          </div>

          {pushEnabled && pushDevice?.reason === 'endpoint_not_registered' && (
            <div className="space-y-3 rounded-2xl border border-pending/30 bg-surface p-4">
              <div className="flex items-start gap-3">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-pending/15 text-pending">
                  <MaterialIcon name="warning" size={19} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-pending">{t('settings.push.unregistered')}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">
                    {t('settings.push.unregisteredBody')}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2.5 pt-0.5">
                {onResyncPush && (
                  <button
                    type="button"
                    disabled={resyncBusy}
                    onClick={() => void handleResync()}
                    className="flex h-9 items-center justify-center gap-1.5 rounded-xl bg-mint-strong px-3 text-xs font-semibold text-mint-on transition-all hover:bg-mint active:scale-95 disabled:opacity-50"
                  >
                    <MaterialIcon name="refresh" size={15} className={resyncBusy ? 'animate-spin' : ''} />
                    <span>{resyncBusy ? t('common.loading') : t('settings.push.resyncButton')}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={testPushBusy}
                  onClick={() => void sendTestPush()}
                  className="flex h-9 items-center justify-center gap-1.5 rounded-xl bg-soft px-3 text-xs font-medium text-ink transition-all hover:bg-soft/80 active:scale-95 disabled:opacity-50"
                >
                  <span>{testPushBusy ? t('common.loading') : t('settings.push.testButton')}</span>
                </button>
              </div>
            </div>
          )}

          {testPushNotice && (
            <p
              role="status"
              className={`rounded-2xl border-l-4 bg-surface px-4 py-3 text-xs ${
                testPushNotice.tone === 'ok'
                  ? 'border-success text-success'
                  : 'border-danger text-danger'
              }`}
            >
              {testPushNotice.text}
            </p>
          )}

          {pushPermission === 'denied' && (
            <div className="rounded-2xl border-l-4 border-danger bg-surface px-4 py-3 text-xs text-muted">
              <p className="font-semibold text-danger">{t('settings.perm.denied.title')}</p>
              <p className="mt-0.5">{t('settings.perm.denied.body')}</p>
            </div>
          )}
          {pushPermission === 'unsupported' && (
            isIosSafari ? (
              <div className="rounded-2xl border-l-4 border-mint bg-surface px-4 py-3 text-xs text-muted">
                <p className="font-semibold text-ink">{t('settings.perm.iosTitle')}</p>
                <p className="mt-1 leading-relaxed">{t('settings.perm.iosBody')}</p>
              </div>
            ) : (
              <p className="rounded-2xl bg-surface px-4 py-3 text-xs text-muted">{t('settings.perm.unsupported')}</p>
            )
          )}
          {pushError && (
            <p role="alert" className="rounded-2xl border-l-4 border-danger bg-surface px-4 py-3 text-xs text-danger">
              {pushError}
            </p>
          )}
        </section>

        <section className="space-y-2.5">
          <h2 className="px-1 text-xs font-semibold tracking-wide text-muted uppercase">{t('settings.quota')}</h2>
          <ClaudeQuotaSetting />
        </section>

        <section className="space-y-2.5">
          <h2 className="px-1 text-xs font-semibold tracking-wide text-muted uppercase">{t('settings.ask')}</h2>
          <ClaudeQuestionsSetting />
        </section>

        <section className="space-y-2.5">
          <h2 className="px-1 text-xs font-semibold tracking-wide text-muted uppercase">{t('settings.appearance')}</h2>
          <div className="flex items-center justify-between gap-4 rounded-2xl bg-surface px-4 py-3">
            <span className="text-[15px] font-medium text-ink">{t('settings.appearance.title')}</span>
            <div
              role="radiogroup"
              aria-label={t('settings.appearance.title')}
              className="inline-flex rounded-xl bg-canvas p-1"
            >
              {THEME_PREFERENCES.map((candidate) => {
                const selected = candidate === themePreference;
                return (
                  <button
                    key={candidate}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setThemePreference(candidate)}
                    className={`rounded-lg px-3 py-1 text-xs transition-all ${
                      selected
                        ? 'bg-soft font-semibold text-mint'
                        : 'font-medium text-muted hover:text-ink'
                    }`}
                  >
                    {t(`settings.appearance.${candidate}`)}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className="space-y-2.5">
          <h2 className="px-1 text-xs font-semibold tracking-wide text-muted uppercase">{t('settings.language')}</h2>
          <div className="flex items-center justify-between gap-4 rounded-2xl bg-surface px-4 py-3">
            <span className="text-[15px] font-medium text-ink">{t('settings.language.title')}</span>
            <div
              role="radiogroup"
              aria-label={t('settings.language.title')}
              className="inline-flex rounded-xl bg-canvas p-1"
            >
              {LOCALES.map((candidate) => {
                const selected = candidate === locale;
                return (
                  <button
                    key={candidate}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setLocale(candidate)}
                    className={`rounded-lg px-3 py-1 text-xs transition-all ${
                      selected
                        ? 'bg-soft font-semibold text-mint'
                        : 'font-medium text-muted hover:text-ink'
                    }`}
                  >
                    {LOCALE_NATIVE_NAMES[candidate]}
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        <section className="space-y-2.5">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-xs font-semibold tracking-wide text-muted uppercase">{t('settings.devices')}</h2>
            {deviceCount !== null && (
              <span className="text-xs text-muted">{t('settings.devices.count', { count: deviceCount })}</span>
            )}
          </div>
          <DeviceList onSessionRevoked={onSessionRevoked} onCountChange={setDeviceCount} />
        </section>

        <section className="space-y-2.5">
          <h2 className="px-1 text-xs font-semibold tracking-wide text-muted uppercase">{t('settings.about')}</h2>
          <div className="divide-y divide-line/30 overflow-hidden rounded-2xl bg-surface">
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <span className="shrink-0 text-sm text-muted">{t('settings.server')}</span>
              <span className="min-w-0 truncate font-mono text-caption text-mint">{window.location.origin}</span>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <span className="shrink-0 text-sm text-muted">{t('settings.version')}</span>
              <span className="font-mono text-caption text-ink">{serverVersion ?? '—'}</span>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-sm text-ink">{t('diagnostics.title')}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">{t('diagnostics.body')}</p>
                {(reporting.enabled || reporting.state === 'unavailable') && (
                  <p role="status" className="mt-1 text-xs text-mint">{t(`diagnostics.${reporting.state}`)}</p>
                )}
              </div>
              <Switch
                checked={reporting.enabled}
                onChange={() => setReporting(!reporting.enabled)}
                label={t('diagnostics.title')}
              />
            </div>
          </div>
          {isInstallable && (
            <button
              type="button"
              onClick={onInstallPwa}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-surface text-sm font-semibold text-ink transition-all hover:bg-soft active:scale-98"
            >
              <MaterialIcon name="download" size={18} className="text-mint" />
              <span>{t('settings.install')}</span>
            </button>
          )}
          {!isInstallable && !isInstalled && isIosSafari && (
            <p className="rounded-2xl bg-surface px-4 py-3 text-xs leading-relaxed text-muted">
              {t('settings.installIosHint')}
            </p>
          )}
        </section>

        <section className="pt-1">
          <button
            type="button"
            onClick={onLogout}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-surface text-sm font-semibold text-danger transition-all hover:bg-danger/15 active:scale-98"
          >
            <MaterialIcon name="logout" size={18} />
            <span>{t('settings.signOut')}</span>
          </button>
        </section>
      </main>
    </TabScreen>
  );
};
