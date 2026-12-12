import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

import { useI18n } from '../i18n/useI18n';
import type { ProviderKind, TranscriptTurn } from '../types/dodo';
import { toolImageUrl, userMessageImageUrl } from '../utils/toolImage';

import { MaterialIcon } from './MaterialIcon';

/**
 * The images a tool returned to the agent (a Read of an image file,
 * view_image, a screenshot), shown on the tool card itself so the reader sees
 * what the agent looked at without opening the card. A tap opens one full size.
 */

type ToolImage = NonNullable<TranscriptTurn['toolImages']>[number];
type UserImage = NonNullable<TranscriptTurn['userImages']>[number];

const Lightbox: React.FC<{ src: string; alt: string; onClose: () => void }> = ({ src, alt, onClose }) => {
  const { t } = useI18n();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/95 p-4 backdrop-blur-sm"
    >
      <img src={src} alt={alt} className="max-h-full max-w-full rounded-xl object-contain" />
      <button
        type="button"
        onClick={onClose}
        aria-label={t('turn.closeImage')}
        style={{ top: 'calc(env(safe-area-inset-top, 0px) + 12px)' }}
        className="absolute right-3 flex size-11 items-center justify-center rounded-full bg-surface text-ink hover:bg-soft"
      >
        <MaterialIcon name="close" size={22} />
      </button>
    </div>
  );
};

const Thumbnail: React.FC<{ src: string; alt: string; single: boolean; onOpen: () => void }> = ({
  src,
  alt,
  single,
  onOpen,
}) => {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  if (failed || !src) {
    return (
      <span className="flex min-h-16 items-center justify-center gap-1.5 rounded-xl bg-canvas px-3 text-xs text-muted">
        <MaterialIcon name="image" size={15} />
        {t('turn.imageUnavailable')}
        {src && <button type="button" className="px-2 py-3 text-mint" onClick={() => setFailed(false)}>{t('files.retry')}</button>}
      </span>
    );
  }
  return (
    <button type="button" onClick={onOpen} className="block overflow-hidden rounded-xl bg-canvas">
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        className={single ? 'max-h-64 w-full object-contain' : 'aspect-square w-full object-cover'}
      />
    </button>
  );
};

export const ReplyImage: React.FC<{ src: string; alt?: string }> = ({ src, alt }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const label = alt || t('turn.replyImage');
  return (
    <span className="not-prose my-3 block" onClick={event => event.preventDefault()}>
      <Thumbnail src={src} alt={label} single onOpen={() => setOpen(true)} />
      {open && createPortal(<Lightbox src={src} alt={label} onClose={() => setOpen(false)} />, document.body)}
    </span>
  );
};

export const ToolImages: React.FC<{
  sessionId: string;
  toolId: string;
  images: ToolImage[];
  provider?: ProviderKind;
}> = ({
  sessionId,
  toolId,
  images,
  provider = 'claude',
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState<number | null>(null);
  const single = images.length === 1;
  const opened = open === null ? null : images.find((image) => image.index === open) ?? null;

  return (
    <div className={`px-4 pb-3 ${single ? '' : 'grid grid-cols-2 gap-2'}`}>
      {images.map((image, position) => {
        const src = toolImageUrl(sessionId, toolId, image.index, provider, image.recorded);
        return (
          <Thumbnail
            key={src}
            src={src}
            alt={t('turn.toolImage', { index: position + 1 })}
            single={single}
            onOpen={() => setOpen(image.index)}
          />
        );
      })}
      {opened && (
        <Lightbox
          src={toolImageUrl(sessionId, toolId, opened.index, provider, opened.recorded)}
          alt={t('turn.toolImage', { index: images.indexOf(opened) + 1 })}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
};

export const UserMessageImages: React.FC<{
  sessionId: string;
  messageId: string;
  images: UserImage[];
  provider?: ProviderKind;
}> = ({
  sessionId,
  messageId,
  images,
  provider = 'claude',
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState<number | null>(null);
  const single = images.length === 1;
  const opened = open === null ? null : images.find((image) => image.index === open) ?? null;

  return (
    <div className={single ? 'pt-1' : 'grid grid-cols-2 gap-2 pt-1'}>
      {images.map((image, position) => (
        <Thumbnail
          key={image.index}
          src={userMessageImageUrl(sessionId, messageId, image.index, provider)}
          alt={t('turn.userImage', { index: position + 1 })}
          single={single}
          onOpen={() => setOpen(image.index)}
        />
      ))}
      {opened && (
        <Lightbox
          src={userMessageImageUrl(sessionId, messageId, opened.index, provider)}
          alt={t('turn.userImage', { index: images.indexOf(opened) + 1 })}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
};
