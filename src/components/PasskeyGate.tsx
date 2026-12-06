import React, { useEffect, useState } from 'react';
import {
  startAuthentication,
  startRegistration,
  browserSupportsWebAuthn,
} from '@simplewebauthn/browser';

import { useI18n } from '../i18n/useI18n';
import type { AuthStatusResponse } from '../types/dodo';
import { apiFetch } from '../utils/dodoApi';

import { AppHeader, BrandMark } from './AppHeader';
import { LanguageSwitch } from './LanguageSwitch';
import { MaterialIcon } from './MaterialIcon';

type PasskeyGateProps = {
  status: AuthStatusResponse;
  initialPairCode: string | null;
  onAuthenticated: () => Promise<void>;
};

type Tab = 'login' | 'pair';

function extractPairCode(raw: string): string {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const codeParam = new URL(trimmed).searchParams.get('code');
      if (codeParam) return codeParam.trim();
    } catch {
      // Keep original text when not a valid URL
    }
  }
  return trimmed;
}

const inputClass =
  'h-12 w-full rounded-xl border-0 bg-canvas px-3.5 text-sm text-ink placeholder:text-muted/50 focus:outline-hidden focus:ring-1 focus:ring-mint';

export const PasskeyGate: React.FC<PasskeyGateProps> = ({ status, initialPairCode, onAuthenticated }) => {
  const { t } = useI18n();
  const [pairCode, setPairCode] = useState(initialPairCode ?? '');
  const [deviceName, setDeviceName] = useState(() => {
    const ua = navigator.userAgent;
    if (/iPhone/i.test(ua)) return 'iPhone Passkey';
    if (/Android/i.test(ua)) return 'Android Passkey';
    return 'Mobile Passkey';
  });
  const [pairVerified, setPairVerified] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Nothing paired yet, or a pairing link was opened: go straight to pairing.
  const [tab, setTab] = useState<Tab>(() => (status.hasBoundDevices && !initialPairCode ? 'login' : 'pair'));

  useEffect(() => {
    if (!initialPairCode) return;
    let active = true;
    apiFetch<{ valid: boolean }>(`/api/auth/pair/verify?code=${encodeURIComponent(initialPairCode)}`)
      .then(() => {
        if (active) setPairVerified(true);
      })
      .catch((err: Error) => {
        if (active) {
          setPairVerified(false);
          setErrorMessage(err.message);
        }
      });
    return () => {
      active = false;
    };
  }, [initialPairCode]);

  const switchTab = (next: Tab) => {
    setTab(next);
    setErrorMessage(null);
  };

  const handlePasskeyLogin = async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      if (!browserSupportsWebAuthn()) throw new Error(t('gate.err.noWebauthn'));
      const { options } = await apiFetch<{ options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>(
        '/api/auth/passkey/login/options',
        { method: 'POST', body: JSON.stringify({}) },
      );
      const assertion = await startAuthentication({ optionsJSON: options });
      await apiFetch('/api/auth/passkey/login/verify', {
        method: 'POST',
        body: JSON.stringify({ response: assertion }),
      });
      await onAuthenticated();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t('gate.err.login'));
    } finally {
      setBusy(false);
    }
  };

  const handlePasskeyRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedCode = extractPairCode(pairCode);
    if (!trimmedCode) {
      setErrorMessage(t('gate.err.needCode'));
      return;
    }
    if (!deviceName.trim()) {
      setErrorMessage(t('gate.err.needName'));
      return;
    }

    setBusy(true);
    setErrorMessage(null);
    try {
      if (!browserSupportsWebAuthn()) throw new Error(t('gate.err.noWebauthn'));
      const { options } = await apiFetch<{ options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>(
        '/api/auth/passkey/register/options',
        { method: 'POST', body: JSON.stringify({ code: trimmedCode }) },
      );
      const attestation = await startRegistration({ optionsJSON: options });
      await apiFetch('/api/auth/passkey/register/verify', {
        method: 'POST',
        body: JSON.stringify({ code: trimmedCode, deviceName: deviceName.trim(), response: attestation }),
      });
      if (window.location.pathname.startsWith('/pair')) {
        window.history.replaceState({}, '', '/');
      }
      await onAuthenticated();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : t('gate.err.enroll'));
    } finally {
      setBusy(false);
    }
  };

  const tabs: ReadonlyArray<{ id: Tab; label: string }> = [
    { id: 'login', label: t('gate.tab.login') },
    { id: 'pair', label: t('gate.tab.pair') },
  ];
  const canLogin = status.hasBoundDevices;

  return (
    <div className="flex min-h-dvh flex-col bg-canvas">
      <AppHeader left={<BrandMark />} right={<LanguageSwitch />} />

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-between gap-8 px-5 pt-6 pb-12">
        <div className="space-y-8">
          <section className="space-y-2.5">
            <p className="text-[11px] font-semibold tracking-widest text-mint uppercase">{t('gate.badge')}</p>
            <h1 className="font-display text-3xl leading-tight font-bold tracking-tight text-ink">
              {t('gate.heroLine1')}
              <br />
              {t('gate.heroLine2')}
            </h1>
            <p className="text-sm leading-relaxed text-muted">{t('gate.tagline')}</p>
          </section>

          <section className="flex items-center justify-between gap-3 rounded-2xl bg-surface px-4 py-3.5">
            <div className="flex min-w-0 items-center gap-3">
              <MaterialIcon name="dns" size={19} className="shrink-0 text-mint" />
              <div className="min-w-0">
                <p className="truncate font-mono text-caption text-ink">{status.rpId}</p>
                <p className="mt-0.5 text-[11px] text-muted">{t('gate.relayMeta', { count: status.deviceCount })}</p>
              </div>
            </div>
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-soft px-2.5 py-1 text-[11px] font-semibold text-success">
              <MaterialIcon name="lock" size={13} filled />
              {t('gate.https')}
            </span>
          </section>

          <section className="space-y-6 rounded-2xl bg-surface p-5">
            <div role="tablist" className="grid grid-cols-2 gap-1 rounded-xl bg-canvas p-1">
              {tabs.map(({ id, label }) => {
                const selected = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => switchTab(id)}
                    className={`rounded-lg px-3 py-2 text-caption transition-all ${
                      selected
                        ? 'bg-soft font-semibold text-mint'
                        : 'font-medium text-muted hover:text-ink'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {tab === 'login' ? (
              <div role="tabpanel" className="space-y-5">
                <div className="space-y-1.5">
                  <h2 className="font-display text-[17px] font-semibold text-ink">{t('gate.login.title')}</h2>
                  <p className="text-caption leading-relaxed text-muted">{t('gate.login.body')}</p>
                </div>
                <button
                  type="button"
                  onClick={handlePasskeyLogin}
                  disabled={busy || !canLogin}
                  className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-mint-strong text-[15px] font-semibold text-mint-on transition-all hover:bg-mint active:scale-98 disabled:opacity-50"
                >
                  <MaterialIcon name="fingerprint" size={20} />
                  <span>{busy ? t('gate.login.busy') : t('gate.login.button')}</span>
                </button>
                <div className="flex items-center justify-between pt-1 text-xs">
                  <span className="text-muted">{t('gate.login.notPaired')}</span>
                  <button
                    type="button"
                    onClick={() => switchTab('pair')}
                    className="font-semibold text-mint hover:underline"
                  >
                    {t('gate.login.goPair')} →
                  </button>
                </div>
              </div>
            ) : (
              <form role="tabpanel" onSubmit={handlePasskeyRegister} className="space-y-5">
                <div className="space-y-1.5">
                  <h2 className="font-display text-[17px] font-semibold text-ink">
                    {status.hasBoundDevices ? t('gate.pair.titleMore') : t('gate.pair.titleFirst')}
                  </h2>
                  <p className="text-caption leading-relaxed text-muted">
                    {pairVerified === true ? t('gate.pair.verified') : t('gate.pair.body')}
                  </p>
                </div>

                <div className="space-y-2">
                  <label htmlFor="dodo-pair-code" className="block text-xs font-medium text-muted">
                    {t('gate.pair.code')}
                  </label>
                  <input
                    id="dodo-pair-code"
                    type="text"
                    value={pairCode}
                    onChange={(e) => setPairCode(extractPairCode(e.target.value))}
                    placeholder={t('gate.pair.codePlaceholder')}
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    className={`${inputClass} font-mono`}
                  />
                  <div className="flex items-center justify-between text-[11px] text-muted">
                    <span>{t('gate.pair.validFor')}</span>
                    {pairVerified === true && <span className="font-semibold text-success">✓</span>}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="dodo-device-name" className="block text-xs font-medium text-muted">
                    {t('gate.pair.device')}
                  </label>
                  <input
                    id="dodo-device-name"
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    placeholder={t('gate.pair.devicePlaceholder')}
                    maxLength={80}
                    className={inputClass}
                  />
                </div>

                <div className="space-y-2.5">
                  <button
                    type="submit"
                    disabled={busy}
                    className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-mint-strong text-sm font-semibold text-mint-on transition-all hover:bg-mint active:scale-98 disabled:opacity-50"
                  >
                    <MaterialIcon name="link" size={18} />
                    <span>{busy ? t('gate.pair.busy') : t('gate.pair.button')}</span>
                  </button>
                  {canLogin && (
                    <button
                      type="button"
                      onClick={() => switchTab('login')}
                      className="flex h-11 w-full items-center justify-center rounded-2xl bg-soft text-sm font-medium text-ink transition-all hover:bg-soft/80 active:scale-98"
                    >
                      {t('gate.pair.goLogin')}
                    </button>
                  )}
                </div>
              </form>
            )}
          </section>

          {errorMessage && (
            <div role="alert" className="rounded-2xl border-l-4 border-danger bg-surface p-4 text-sm text-danger">
              {errorMessage}
            </div>
          )}
        </div>

        <p className="pb-safe text-center text-[11px] text-muted">{t('gate.footer')}</p>
      </main>
    </div>
  );
};
