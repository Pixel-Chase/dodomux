import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { MAX_TASK_SKILLS } from '../../shared/codex-tasks';
import { useI18n } from '../i18n/useI18n';
import type { DodoSkillItem, SendTurnInput, SkillScope } from '../types/dodo';
import {
  clearComposerDraft,
  loadComposerDraft,
  loadStagedImages,
  saveComposerDraft,
  saveStagedImages,
} from '../utils/composerDraftStore';
import {
  COMPOSER_MIN_HEIGHT_PX,
  composePromptMessage,
  computeTextareaMetrics,
  detectSkillQuery,
  filterSkills,
  shouldSubmitOnEnter,
  skillToken,
  stripSkillQueryRange,
} from '../utils/composerInput';
import { insertFileReference } from '../utils/fileReference';
import {
  ImagePrepareError,
  MAX_UPLOAD_IMAGES,
  prepareDraftImages,
  type DraftImageAttachment,
} from '../utils/imageUpload';

import { MaterialIcon } from './MaterialIcon';
import { WorkspaceFileButton, type WorkspaceFileSource } from './WorkspaceFileSheet';

type ConversationComposerProps = {
  draftKey: string;
  fileSource?: WorkspaceFileSource;
  agentLabel: string;
  inputLabel: string;
  maxLength?: number;
  skillMode?: 'text' | 'structured';
  skillsEnabled?: boolean;
  imagesEnabled?: boolean;
  sendDisabled?: boolean;
  onDraftPresenceChange?: (present: boolean) => void;
  busy: boolean;
  skills: DodoSkillItem[];
  skillsLoading: boolean;
  onSend: (input: SendTurnInput) => Promise<boolean>;
};

const SCOPE_STYLES: Record<SkillScope, string> = {
  project: 'bg-mint/15 text-mint',
  user: 'bg-soft text-body',
  builtin: 'bg-canvas text-muted',
};

function hasFinePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(pointer: fine)').matches;
}

export const ConversationComposer: React.FC<ConversationComposerProps> = ({
  draftKey,
  fileSource,
  agentLabel,
  inputLabel,
  skillMode = 'text',
  skillsEnabled = true,
  imagesEnabled = true,
  maxLength,
  sendDisabled,
  onDraftPresenceChange,
  busy,
  skills,
  skillsLoading,
  onSend,
}) => {
  const { t } = useI18n();
  const trigger = skillMode === 'text' ? '/' : '$';
  const skillKey = (skill: DodoSkillItem) => skillMode === 'structured' ? skill.id : skillToken(skill);

  const [draft, setDraft] = useState(() => loadComposerDraft(draftKey).draft);
  const [cursorIndex, setCursorIndex] = useState(() => loadComposerDraft(draftKey).draft.length);
  const [expanded, setExpanded] = useState(false);
  const [canToggleExpand, setCanToggleExpand] = useState(false);

  const [selectedSkills, setSelectedSkills] = useState<DodoSkillItem[]>(
    () => skillsEnabled ? loadComposerDraft(draftKey).selectedSkills : [],
  );
  const [manualSkillSheetOpen, setManualSkillSheetOpen] = useState(false);
  const [manualSkillSearch, setManualSkillSearch] = useState('');
  const [dismissedQueryKey, setDismissedQueryKey] = useState<string | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const [images, setImages] = useState<DraftImageAttachment[]>(() => imagesEnabled ? loadStagedImages(draftKey) : []);
  const readingImages = useRef(false);
  const [processingImages, setProcessingImages] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const measureRef = useRef<HTMLTextAreaElement | null>(null);
  const fileAnchor = useRef({ start: 0, end: 0 });
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    saveComposerDraft(draftKey, { draft, selectedSkills });
  }, [draftKey, draft, selectedSkills]);

  useEffect(() => {
    saveStagedImages(draftKey, images);
  }, [draftKey, images]);

  // Auto-grow / auto-shrink textarea to fit content up to collapsed or expanded ceiling.
  // Measure a hidden twin rather than collapsing the focused textarea to 0px on each
  // keystroke, which on iOS Safari left only the caret visible until the field lost focus.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    const measure = measureRef.current;
    if (!el || !measure) return;
    const expandedMax = typeof window !== 'undefined' ? Math.round(window.innerHeight * 0.48) : 340;
    const metrics = computeTextareaMetrics(measure.scrollHeight, expanded, expandedMax);
    const height = `${metrics.heightPx}px`;
    if (el.style.height !== height) el.style.height = height;
    if (el.style.overflowY !== metrics.overflowY) el.style.overflowY = metrics.overflowY;
    setCanToggleExpand(metrics.canToggleExpand);
  }, [draft, expanded, canToggleExpand]);

  const inlineQuery = useMemo(() => skillsEnabled ? detectSkillQuery(draft, cursorIndex, trigger) : null, [skillsEnabled, draft, cursorIndex, trigger]);
  const inlineQueryKey = inlineQuery ? `${inlineQuery.replaceStart}:${inlineQuery.trigger}${inlineQuery.query}` : null;
  const inlineAutocompleteOpen = Boolean(
    inlineQuery && inlineQueryKey !== dismissedQueryKey && (skills.length > 0 || skillsLoading),
  );

  const pickerOpen = manualSkillSheetOpen || inlineAutocompleteOpen;
  const filteredSkills = useMemo(() => {
    if (manualSkillSheetOpen) {
      return filterSkills(skills, manualSkillSearch);
    }
    if (inlineQuery) {
      return filterSkills(skills, inlineQuery.query);
    }
    return skills;
  }, [inlineQuery, manualSkillSearch, manualSkillSheetOpen, skills]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [manualSkillSearch, inlineQueryKey, manualSkillSheetOpen]);

  const hasDraft = Boolean(draft || selectedSkills.length || images.length || processingImages);
  const presence = useRef(hasDraft);
  const notifyPresence = (present: boolean) => {
    if (presence.current !== present) {
      presence.current = present;
      onDraftPresenceChange?.(present);
    }
  };

  // A failed image read may finish after the user has started typing.
  useEffect(() => {
    if (!hasDraft && presence.current) {
      presence.current = false;
      onDraftPresenceChange?.(false);
    }
  }, [hasDraft, onDraftPresenceChange]);

  const skillLabel = (skill: DodoSkillItem) => {
    const token = skillToken(skill);
    if (skill.id && skills.some(other => other.name === skill.name && other.id !== skill.id)) {
      return `${token} · ${skill.id.slice(0, 8)}`;
    }
    return token;
  };

  const handleSelectSkill = (skill: DodoSkillItem) => {
    const key = skillKey(skill);
    if (!key) return;
    if (skillMode === 'structured' && selectedSkills.length >= MAX_TASK_SKILLS &&
        !selectedSkills.some(item => skillKey(item) === key)) {
      setLocalError(t('task.skillLimit', { max: MAX_TASK_SKILLS }));
      return;
    }
    notifyPresence(true);
    setSelectedSkills((prev) => (prev.some((item) => skillKey(item) === key) ? prev : [...prev, skill]));

    if (inlineAutocompleteOpen && inlineQuery && !manualSkillSheetOpen) {
      const cleaned = stripSkillQueryRange(draft, inlineQuery);
      setDraft(cleaned);
      const nextCaret = Math.min(inlineQuery.replaceStart, cleaned.length);
      setCursorIndex(nextCaret);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus({ preventScroll: true });
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    } else {
      setManualSkillSheetOpen(false);
      setManualSkillSearch('');
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true });
      });
    }
    setDismissedQueryKey(null);
  };

  const handleRemoveSkill = (target: DodoSkillItem) => {
    const key = skillKey(target);
    const remaining = selectedSkills.filter(item => skillKey(item) !== key);
    notifyPresence(Boolean(draft || remaining.length || images.length || processingImages));
    setSelectedSkills(remaining);
  };

  const addImageFiles = async (fileList: readonly File[]) => {
    if (fileList.length === 0 || readingImages.current) return;
    readingImages.current = true;
    setLocalError(null);
    notifyPresence(true);
    setProcessingImages(true);
    try {
      const prepared = await prepareDraftImages(fileList, images.length);
      setImages((prev) => [...prev, ...prepared]);
    } catch (err) {
      if (err instanceof ImagePrepareError) {
        switch (err.code) {
          case 'type':
            setLocalError(t('convo.err.imageType'));
            break;
          case 'size':
            setLocalError(t('convo.err.imageSize'));
            break;
          case 'limit':
            setLocalError(t('convo.err.imageLimit', { max: MAX_UPLOAD_IMAGES }));
            break;
          default:
            setLocalError(t('convo.err.imageRead'));
            break;
        }
      } else {
        setLocalError(t('convo.err.imageRead'));
      }
    } finally {
      readingImages.current = false;
      setProcessingImages(false);
    }
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    void addImageFiles(selected);
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items ? Array.from(event.clipboardData.items) : [];
    const imageFiles = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (imageFiles.length > 0) {
      event.preventDefault();
      void addImageFiles(imageFiles);
    }
  };

  const composedMessage = useMemo(
    () => skillMode === 'text' ? composePromptMessage({ selectedSkills, draft }) : draft,
    [skillMode, selectedSkills, draft],
  );
  const canSend = !busy && !sendDisabled && !processingImages && (composedMessage.trim().length > 0 || selectedSkills.length > 0 || images.length > 0);
  const hasAttachments = selectedSkills.length > 0 || images.length > 0;

  const submitTurn = async () => {
    if (!canSend) return;
    setLocalError(null);
    setManualSkillSheetOpen(false);
    const ok = await onSend({
      message: composedMessage,
      ...(skillMode === 'structured' && selectedSkills.length ? { skillIds: selectedSkills.flatMap(s => s.id ? [s.id] : []) } : {}),
      ...(images.length > 0
        ? { images: images.map(({ mediaType, data }) => ({ mediaType, data })) }
        : {}),
    });
    if (ok) {
      notifyPresence(false);
      clearComposerDraft(draftKey);
      setDraft('');
      setCursorIndex(0);
      setExpanded(false);
      setSelectedSkills([]);
      setImages([]);
      setDismissedQueryKey(null);
    }
  };

  const handleFormSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void submitTurn();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const isComposing = event.nativeEvent.isComposing;

    if (inlineAutocompleteOpen && filteredSkills.length > 0 && !isComposing) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setHighlightedIndex((prev) => (prev + 1) % filteredSkills.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setHighlightedIndex((prev) => (prev - 1 + filteredSkills.length) % filteredSkills.length);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        const picked = filteredSkills[highlightedIndex] ?? filteredSkills[0];
        if (picked) handleSelectSkill(picked);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedQueryKey(inlineQueryKey);
        return;
      }
    }

    if (
      shouldSubmitOnEnter({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        isComposing,
        finePointer: hasFinePointer(),
      })
    ) {
      event.preventDefault();
      void submitTurn();
    }
  };

  // Shared by the textarea and its measuring twin so both wrap text the same way.
  // 16px: iOS Safari zooms the page into any focused field set smaller than that.
  const textareaBoxClass = `w-full resize-none border-0 pl-4 text-base leading-relaxed ${
    hasAttachments ? 'pt-2 pb-1' : 'pt-3 pb-1'
  } ${canToggleExpand ? 'pr-10' : 'pr-4'}`;

  return (
    <div className="space-y-2">
      {localError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-2xl border-l-4 border-danger bg-surface px-3.5 py-2 text-xs text-danger"
        >
          <span>{localError}</span>
          <button
            type="button"
            onClick={() => setLocalError(null)}
            aria-label={t('list.dismiss')}
            className="shrink-0 text-muted hover:text-ink"
          >
            <MaterialIcon name="close" size={15} />
          </button>
        </div>
      )}

      {/* Skill picker popover / sheet */}
      {pickerOpen && (
        <section
          aria-label={t('convo.skillsTitle')}
          className="overflow-hidden rounded-2xl bg-surface shadow-lg ring-1 ring-line/60"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line/40 px-3.5 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="font-mono text-xs font-bold text-mint" aria-hidden="true">{trigger}</span>
              <span className="truncate text-xs font-semibold text-ink">{t('convo.skillsTitle')}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setManualSkillSheetOpen(false);
                if (inlineQueryKey) setDismissedQueryKey(inlineQueryKey);
              }}
              aria-label={t('common.cancel')}
              className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-soft hover:text-ink"
            >
              <MaterialIcon name="close" size={16} />
            </button>
          </div>

          {manualSkillSheetOpen && (
            <div className="border-b border-line/30 px-3 py-2">
              <div className="relative flex items-center">
                <MaterialIcon name="search" size={15} className="pointer-events-none absolute left-3 text-muted" />
                <input
                  type="search"
                  value={manualSkillSearch}
                  onChange={(e) => setManualSkillSearch(e.target.value)}
                  placeholder={t('convo.skillsSearch')}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="h-8 w-full rounded-xl border-0 bg-canvas pr-3 pl-8 text-xs text-ink placeholder:text-muted focus:ring-1 focus:ring-mint/60 focus:outline-hidden"
                />
              </div>
            </div>
          )}

          <div className="max-h-52 overflow-y-auto p-1.5">
            {skillsLoading && skills.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-muted">{t('convo.skillsLoading')}</p>
            ) : filteredSkills.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-muted">{t('convo.skillsEmpty')}</p>
            ) : (
              filteredSkills.map((skill, idx) => {
                const token = skillLabel(skill);
                const active = idx === highlightedIndex && inlineAutocompleteOpen && !manualSkillSheetOpen;
                return (
                  <button
                    key={skillKey(skill)}
                    type="button"
                    onClick={() => handleSelectSkill(skill)}
                    className={`flex w-full flex-col gap-0.5 rounded-xl px-3 py-2 text-left transition-colors ${
                      active ? 'bg-soft' : 'hover:bg-soft/70 active:bg-soft'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs font-semibold text-mint">{token}</span>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${SCOPE_STYLES[skill.scope]}`}
                      >
                        {t(`convo.skillScope.${skill.scope}`)}
                      </span>
                    </div>
                    {skill.description && (
                      <p className="line-clamp-2 text-[11px] leading-snug text-body">{skill.description}</p>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </section>
      )}

      {/* Moshi-style unified two-row rounded composer card */}
      <form
        onSubmit={handleFormSubmit}
        className="rounded-3xl bg-surface/95 shadow-sm ring-1 ring-line/55 transition-shadow focus-within:ring-mint/55"
      >
        {imagesEnabled && <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          onChange={handleFileChange}
          className="sr-only"
          tabIndex={-1}
        />}

        {/* Inline selected skill chips + image thumbnails inside the top of the card */}
        {hasAttachments && (
          <div className="space-y-2 px-3.5 pt-3">
            {images.length > 0 && (
              <div className="flex items-center gap-2 overflow-x-auto pt-0.5">
                {images.map((image, index) => (
                  <div
                    key={image.id}
                    className="relative size-14 shrink-0 overflow-hidden rounded-xl bg-canvas ring-1 ring-line/50"
                  >
                    <img src={image.previewUrl} alt={image.name} className="size-full object-cover" />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const remaining = images.filter(item => item.id !== image.id);
                        notifyPresence(Boolean(draft || selectedSkills.length || remaining.length || processingImages));
                        setImages(remaining);
                      }}
                      aria-label={t('convo.removeImage', { index: index + 1 })}
                      className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-canvas/90 text-ink shadow-xs hover:bg-danger-strong hover:text-white"
                    >
                      <MaterialIcon name="close" size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {selectedSkills.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {selectedSkills.map((skill) => {
                  const token = skillLabel(skill);
                  return (
                    <span
                      key={skillKey(skill)}
                      className="inline-flex items-center gap-1 rounded-full bg-soft py-0.5 pr-1.5 pl-2.5 font-mono text-xs font-semibold text-mint ring-1 ring-mint/35"
                    >
                      <span>{token}</span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleRemoveSkill(skill)}
                        aria-label={t('convo.removeSkill', { skill: token })}
                        className="flex size-4 items-center justify-center rounded-full text-muted hover:bg-canvas hover:text-ink"
                      >
                        <MaterialIcon name="close" size={12} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Row 1: Full-width auto-growing textarea */}
        <div className="relative">
          <label htmlFor="dodo-prompt-input" className="sr-only">
            {inputLabel}
          </label>
          <textarea
            ref={textareaRef}
            id="dodo-prompt-input"
            rows={1}
            value={draft}
            onChange={(event) => {
              notifyPresence(Boolean(event.target.value || hasAttachments || processingImages));
              setDraft(event.target.value);
              setCursorIndex(event.target.selectionStart ?? event.target.value.length);
              if (dismissedQueryKey) setDismissedQueryKey(null);
            }}
            onSelect={(event) => {
              setCursorIndex(event.currentTarget.selectionStart ?? 0);
            }}
            onKeyDown={handleKeyDown}
            maxLength={maxLength}
            onPaste={imagesEnabled ? handlePaste : undefined}
            placeholder={t('convo.placeholder', { agent: agentLabel })}
            disabled={busy}
            style={{ minHeight: `${COMPOSER_MIN_HEIGHT_PX}px` }}
            className={`block ${textareaBoxClass} bg-transparent text-ink placeholder:text-muted/85 focus:ring-0 focus:outline-hidden`}
          />
          <textarea
            ref={measureRef}
            aria-hidden="true"
            tabIndex={-1}
            readOnly
            rows={1}
            value={draft}
            className={`pointer-events-none invisible absolute top-0 left-0 h-0 overflow-hidden ${textareaBoxClass}`}
          />
          {canToggleExpand && (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              aria-label={expanded ? t('convo.collapseInput') : t('convo.expandInput')}
              title={expanded ? t('convo.collapseInput') : t('convo.expandInput')}
              className="absolute top-2 right-2.5 flex size-7 items-center justify-center rounded-full text-muted transition-colors hover:bg-soft/70 hover:text-mint"
            >
              {expanded ? (
                <MaterialIcon name="close_fullscreen" size={15} />
              ) : (
                <MaterialIcon name="open_in_full" size={15} />
              )}
            </button>
          )}
        </div>

        {/* Row 2: Lightweight ghost action icons on the left + circular send button on the right */}
        <div className="flex items-center justify-between gap-2 px-2.5 pt-0.5 pb-2">
          <div className="flex items-center gap-0.5">
            {imagesEnabled && <button
              type="button"
              disabled={busy || processingImages || images.length >= MAX_UPLOAD_IMAGES}
              onClick={() => fileInputRef.current?.click()}
              aria-label={t('convo.attachImage')}
              title={t('convo.attachImage')}
              className={`flex size-9 items-center justify-center rounded-full transition-colors active:scale-95 disabled:opacity-40 ${
                images.length > 0
                  ? 'bg-soft/80 text-mint'
                  : 'text-body/80 hover:bg-soft/60 hover:text-ink'
              }`}
            >
              {processingImages ? (
                <MaterialIcon name="progress_activity" size={19} className="animate-spin text-mint" />
              ) : (
                <MaterialIcon name="add" size={22} />
              )}
            </button>}

            {skillsEnabled && <button
              type="button"
              disabled={busy}
              aria-expanded={manualSkillSheetOpen}
              aria-label={t('convo.skills')}
              title={t('convo.skills')}
              onClick={() => {
                setManualSkillSheetOpen((open) => !open);
                setManualSkillSearch('');
              }}
              className={`flex size-9 items-center justify-center rounded-full font-mono text-[17px] leading-none font-semibold transition-colors active:scale-95 disabled:opacity-40 ${
                manualSkillSheetOpen || selectedSkills.length > 0
                  ? 'bg-soft/80 text-mint'
                  : 'text-body/80 hover:bg-soft/60 hover:text-ink'
              }`}
            >
              {trigger}
            </button>}

            {fileSource && !busy && <WorkspaceFileButton
              key={JSON.stringify(fileSource)}
              source={fileSource}
              onOpen={() => {
                const el = textareaRef.current!;
                fileAnchor.current = { start: el.selectionStart, end: el.selectionEnd };
                setManualSkillSheetOpen(false);
                setDismissedQueryKey(inlineQueryKey);
              }}
              onFinish={path => {
                const el = textareaRef.current!;
                let { start, end } = fileAnchor.current;
                if (path) {
                  const inserted = insertFileReference(draft, start, end, path);
                  if (maxLength && inserted.text.length > maxLength) {
                    setLocalError(t('files.tooLong', { max: maxLength }));
                  } else {
                    notifyPresence(true);
                    flushSync(() => setDraft(inserted.text));
                    start = end = inserted.caret;
                  }
                }
                el.focus({ preventScroll: true });
                el.setSelectionRange(start, end);
                setCursorIndex(start);
              }}
            />}

            {images.length > 0 && (
              <span
                aria-label={t('convo.imageCount', { count: images.length, max: MAX_UPLOAD_IMAGES })}
                className="ml-1 text-[11px] text-muted tabular-nums"
              >
                {images.length}/{MAX_UPLOAD_IMAGES}
              </span>
            )}
          </div>

          <button
            type="submit"
            disabled={!canSend}
            aria-label={t('convo.send')}
            className={`flex size-9 shrink-0 items-center justify-center rounded-full transition-all active:scale-95 ${
              canSend
                ? 'bg-mint-strong text-mint-on shadow-xs hover:bg-mint'
                : 'bg-soft/60 text-muted/45'
            }`}
          >
            <MaterialIcon name="send" size={18} />
          </button>
        </div>
      </form>
    </div>
  );
};
