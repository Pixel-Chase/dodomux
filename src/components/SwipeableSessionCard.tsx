import React, { useRef, useState } from 'react';

import { useI18n } from '../i18n/useI18n';

import { MaterialIcon } from './MaterialIcon';

const OPEN_THRESHOLD_PX = 52;
const EDGE_GUARD_PX = 20;

const EditSvg: React.FC = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M4 20h4.2l9.9-9.9a1.8 1.8 0 0 0 0-2.55l-1.65-1.65a1.8 1.8 0 0 0-2.55 0L4 15.8V20Z"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinejoin="round"
    />
    <path d="M12.8 7.2l4 4" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
  </svg>
);

const BellActionSvg: React.FC<{ muted: boolean }> = ({ muted }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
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

type SwipeableSessionCardProps = {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onEditAlias: () => void;
  onRequestClose: () => void;
  watched?: boolean;
  watchBusy?: boolean;
  onToggleWatch?: () => void;
  children: React.ReactNode;
};

/**
 * Mobile swipe-to-reveal action row (`Mute/Notify` + `Alias` + `Close`).
 * Never triggers destructive actions on swipe alone: the user must explicitly
 * tap the revealed button and confirm inside the dialog.
 */
export const SwipeableSessionCard: React.FC<SwipeableSessionCardProps> = ({
  isOpen,
  onOpenChange,
  onEditAlias,
  onRequestClose,
  watched = true,
  watchBusy = false,
  onToggleWatch,
  children,
}) => {
  const { t } = useI18n();
  const actionWidthPx = onToggleWatch ? 192 : 128;
  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const gestureRef = useRef<{
    startX: number;
    startY: number;
    baseOffset: number;
    locked: 'none' | 'horizontal' | 'vertical';
  } | null>(null);

  const offset = dragOffset ?? (isOpen ? -actionWidthPx : 0);
  const actionsVisible = isOpen || dragOffset !== null;

  const onTouchStart = (event: React.TouchEvent) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    // Avoid hijacking iOS/Android edge back-navigation swipes.
    if (touch.clientX < EDGE_GUARD_PX || touch.clientX > window.innerWidth - EDGE_GUARD_PX) {
      gestureRef.current = null;
      return;
    }
    gestureRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      baseOffset: isOpen ? -actionWidthPx : 0,
      locked: 'none',
    };
  };

  const onTouchMove = (event: React.TouchEvent) => {
    const g = gestureRef.current;
    if (!g || event.touches.length !== 1) return;
    const dx = event.touches[0].clientX - g.startX;
    const dy = event.touches[0].clientY - g.startY;
    if (g.locked === 'none') {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      g.locked = Math.abs(dx) > Math.abs(dy) * 1.25 ? 'horizontal' : 'vertical';
    }
    if (g.locked !== 'horizontal') return;
    const next = Math.max(-actionWidthPx, Math.min(0, g.baseOffset + dx));
    setDragOffset(next);
  };

  const finishSwipe = () => {
    const g = gestureRef.current;
    gestureRef.current = null;
    if (!g || g.locked !== 'horizontal') {
      setDragOffset(null);
      return;
    }
    const finalOffset = dragOffset ?? (isOpen ? -actionWidthPx : 0);
    setDragOffset(null);
    onOpenChange(finalOffset <= -OPEN_THRESHOLD_PX);
  };

  return (
    <div className="relative overflow-hidden rounded-2xl">
      <div
        className={`absolute inset-y-0 right-0 z-0 flex items-stretch transition-opacity duration-150 ${
          actionsVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        aria-hidden={!isOpen}
      >
        {onToggleWatch && (
          <button
            type="button"
            tabIndex={isOpen ? 0 : -1}
            disabled={watchBusy}
            onClick={() => {
              onOpenChange(false);
              onToggleWatch();
            }}
            className="flex w-16 flex-col items-center justify-center gap-1 border-r border-line/35 bg-surface text-ink transition-colors hover:bg-soft active:scale-95 disabled:opacity-50"
          >
            <span className={watched ? 'text-muted' : 'text-mint'}>
              <BellActionSvg muted={watched} />
            </span>
            <span className="text-[11px] font-medium">
              {watched ? t('session.action.mute') : t('session.action.unmute')}
            </span>
          </button>
        )}
        <button
          type="button"
          tabIndex={isOpen ? 0 : -1}
          onClick={() => {
            onOpenChange(false);
            onEditAlias();
          }}
          className="flex w-16 flex-col items-center justify-center gap-1 bg-soft text-ink transition-colors hover:bg-soft/80 active:scale-95"
        >
          <span className="text-mint">
            <EditSvg />
          </span>
          <span className="text-[11px] font-medium">{t('session.action.alias')}</span>
        </button>
        <button
          type="button"
          tabIndex={isOpen ? 0 : -1}
          onClick={() => {
            onOpenChange(false);
            onRequestClose();
          }}
          className="flex w-16 flex-col items-center justify-center gap-1 bg-danger-strong text-white transition-colors hover:bg-danger-strong/85 active:scale-95"
        >
          <MaterialIcon name="close" size={18} />
          <span className="text-[11px] font-medium">{t('session.action.close')}</span>
        </button>
      </div>

      <div
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={finishSwipe}
        onTouchCancel={finishSwipe}
        style={{
          transform: `translate3d(${offset}px, 0, 0)`,
          transition: dragOffset === null ? 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none',
        }}
        className="relative z-10 rounded-2xl bg-canvas"
      >
        {children}
      </div>
    </div>
  );
};
