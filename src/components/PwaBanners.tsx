import React, { useState } from 'react';

import { useI18n } from '../i18n/useI18n';

import { MaterialIcon } from './MaterialIcon';

const INSTALL_DISMISSED_KEY = 'dodomux.pwaInstallDismissed';

function readInstallDismissed(): boolean {
  try {
    return window.localStorage.getItem(INSTALL_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeInstallDismissed(): void {
  try {
    window.localStorage.setItem(INSTALL_DISMISSED_KEY, '1');
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export const SwUpdateBanner: React.FC<{
  applying: boolean;
  onUpdate: () => void;
}> = ({ applying, onUpdate }) => {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-live="polite"
      className="pt-safe sticky top-0 z-50 border-b border-mint/25 bg-surface/95 backdrop-blur-md"
    >
      <div className="mx-auto flex max-w-md items-center justify-between gap-3 px-5 py-2.5 md:max-w-2xl">
        <div className="flex min-w-0 items-center gap-2">
          <MaterialIcon name="refresh" size={17} className={`shrink-0 text-mint ${applying ? 'animate-spin' : ''}`} />
          <p className="truncate text-xs font-medium text-ink">{t('pwa.updateReady')}</p>
        </div>
        <button
          type="button"
          disabled={applying}
          onClick={onUpdate}
          className="shrink-0 rounded-full bg-mint-strong px-3 py-1 text-xs font-semibold text-mint-on transition-all hover:bg-mint active:scale-95 disabled:opacity-60"
        >
          {applying ? t('pwa.updating') : t('pwa.updateNow')}
        </button>
      </div>
    </div>
  );
};

export const PwaInstallBanner: React.FC<{
  isInstallable: boolean;
  isIosSafari: boolean;
  isInstalled: boolean;
  onInstall: () => void;
}> = ({ isInstallable, isIosSafari, isInstalled, onInstall }) => {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(readInstallDismissed);

  if (isInstalled || dismissed || (!isInstallable && !isIosSafari)) {
    return null;
  }

  const dismiss = () => {
    writeInstallDismissed();
    setDismissed(true);
  };

  if (isInstallable) {
    return (
      <section
        aria-label={t('pwa.installTitle')}
        className="flex items-center justify-between gap-2.5 rounded-2xl border border-line/55 bg-surface px-3.5 py-2.5"
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-mint/15 text-mint">
            <MaterialIcon name="download" size={18} />
          </div>
          <p className="truncate text-xs text-body">{t('pwa.installBody')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onInstall}
            className="rounded-lg bg-soft px-2.5 py-1 text-xs font-semibold text-mint transition-all hover:bg-soft/80 active:scale-95"
          >
            {t('pwa.installButton')}
          </button>
          <button
            type="button"
            onClick={dismiss}
            aria-label={t('list.dismiss')}
            className="flex size-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-soft hover:text-ink"
          >
            <MaterialIcon name="close" size={15} />
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={t('pwa.installTitle')}
      className="rounded-2xl border border-mint/25 bg-mint/8 p-3.5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <MaterialIcon name="info" size={18} className="mt-0.5 shrink-0 text-mint" />
          <div className="min-w-0 space-y-0.5">
            <h2 className="font-display text-xs font-semibold text-ink">{t('pwa.installTitle')}</h2>
            <p className="text-xs leading-relaxed text-body">{t('pwa.installIosBody')}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t('list.dismiss')}
          className="-m-1 flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-soft hover:text-ink"
        >
          <MaterialIcon name="close" size={15} />
        </button>
      </div>
    </section>
  );
};
