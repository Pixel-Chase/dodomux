import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { MAX_TASK_SKILLS } from '../../shared/codex-tasks';
import { useI18n } from '../i18n/useI18n';
import type {
  ComposerModelOption,
  DodoCommandItem,
  DodoSkillItem,
  SendTurnInput,
  SkillScope,
  SkillTrigger,
} from '../types/dodo';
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
  filterCommands,
  filterSkills,
  matchTypedBuiltinCommand,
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
import { findModelOption, formatCompactModelPill } from '../utils/modelCatalog';

import { MaterialIcon } from './MaterialIcon';
import { WorkspaceFileButton, type WorkspaceFileSource } from './WorkspaceFileSheet';

type PickerTab = 'skills' | 'commands';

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
  commandSendDisabled?: boolean;
  onDraftPresenceChange?: (present: boolean) => void;
  busy: boolean;
  skills: DodoSkillItem[];
  commands?: DodoCommandItem[];
  skillsLoading: boolean;
  onSend: (input: SendTurnInput) => Promise<boolean>;
  onCommand?: (command: DodoCommandItem, args: string) => Promise<boolean>;
  modelOptions?: readonly ComposerModelOption[];
  modelsLoading?: boolean;
  selectedModel?: string | null;
  selectedEffort?: string | null;
  modelDisabled?: boolean;
  onSelectModel?: (modelId: string, effort?: string) => void | Promise<void>;
};

const SCOPE_STYLES: Record<SkillScope, string> = {
  project: 'bg-mint/15 text-mint',
  user: 'bg-soft text-body',
  builtin: 'bg-canvas text-muted',
};

const TEXT_TRIGGERS: readonly SkillTrigger[] = ['/'];
const STRUCTURED_TRIGGERS: readonly SkillTrigger[] = ['/', '$'];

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
  commandSendDisabled,
  onDraftPresenceChange,
  busy,
  skills,
  commands = [],
  skillsLoading,
  onSend,
  onCommand,
  modelOptions,
  modelsLoading = false,
  selectedModel,
  selectedEffort,
  modelDisabled = false,
  onSelectModel,
}) => {
  const { t } = useI18n();
  const triggers = skillMode === 'structured' ? STRUCTURED_TRIGGERS : TEXT_TRIGGERS;
  const skillKey = (skill: DodoSkillItem) => (skillMode === 'structured' ? skill.id : skillToken(skill));

  const [draft, setDraft] = useState(() => loadComposerDraft(draftKey).draft);
  const [cursorIndex, setCursorIndex] = useState(() => loadComposerDraft(draftKey).draft.length);
  const [expanded, setExpanded] = useState(false);
  const [canToggleExpand, setCanToggleExpand] = useState(false);

  const [selectedSkills, setSelectedSkills] = useState<DodoSkillItem[]>(
    () => (skillsEnabled ? loadComposerDraft(draftKey).selectedSkills : []),
  );
  const [selectedCommand, setSelectedCommand] = useState<DodoCommandItem | null>(null);
  const [manualSkillSheetOpen, setManualSkillSheetOpen] = useState(false);
  const [manualSkillSearch, setManualSkillSearch] = useState('');
  const [pinnedTab, setPinnedTab] = useState<PickerTab | null>(null);
  const [dismissedQueryKey, setDismissedQueryKey] = useState<string | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState(0);

  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [moreModelsOpen, setMoreModelsOpen] = useState(false);
  const modelListRef = useRef<HTMLDivElement | null>(null);
  const moreModelsToggleRef = useRef<HTMLButtonElement | null>(null);
  // What the model list should scroll to once it renders: the models just unfolded, or the active one.
  const modelListScroll = useRef<'more' | 'active' | null>(null);

  const [images, setImages] = useState<DraftImageAttachment[]>(() => (imagesEnabled ? loadStagedImages(draftKey) : []));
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

  const hasCatalogEntries = skills.length > 0 || commands.length > 0 || skillsLoading;
  const inlineQuery = useMemo(
    () => (skillsEnabled ? detectSkillQuery(draft, cursorIndex, triggers) : null),
    [skillsEnabled, draft, cursorIndex, triggers],
  );
  const inlineQueryKey = inlineQuery ? `${inlineQuery.replaceStart}:${inlineQuery.trigger}${inlineQuery.query}` : null;
  const inlineAutocompleteOpen = Boolean(
    inlineQuery && inlineQueryKey !== dismissedQueryKey && hasCatalogEntries,
  );

  const pickerOpen = manualSkillSheetOpen || inlineAutocompleteOpen;
  const activeSearchQuery = manualSkillSheetOpen ? manualSkillSearch : (inlineQuery?.query ?? '');

  const filteredSkills = useMemo(
    () => filterSkills(skills, activeSearchQuery),
    [activeSearchQuery, skills],
  );
  const filteredCommands = useMemo(
    () => filterCommands(commands, activeSearchQuery),
    [activeSearchQuery, commands],
  );

  const effectiveTab: PickerTab = useMemo(() => {
    if (pinnedTab) return pinnedTab;
    if (inlineQuery?.trigger === '$') return 'skills';
    if (filteredSkills.length === 0 && filteredCommands.length > 0) return 'commands';
    if (skills.length === 0 && commands.length > 0 && !skillsLoading) return 'commands';
    return 'skills';
  }, [pinnedTab, inlineQuery?.trigger, filteredSkills.length, filteredCommands.length, skills.length, commands.length, skillsLoading]);

  const activeListLength = effectiveTab === 'skills' ? filteredSkills.length : filteredCommands.length;

  useEffect(() => {
    setHighlightedIndex(0);
  }, [manualSkillSearch, inlineQueryKey, manualSkillSheetOpen, effectiveTab]);

  useEffect(() => {
    if (!pickerOpen) setPinnedTab(null);
  }, [pickerOpen]);

  const hasDraft = Boolean(
    draft || selectedSkills.length || selectedCommand || images.length || processingImages,
  );
  const presence = useRef(hasDraft);
  const notifyPresence = (present: boolean) => {
    if (presence.current !== present) {
      presence.current = present;
      onDraftPresenceChange?.(present);
    }
  };

  useEffect(() => {
    if (!hasDraft && presence.current) {
      presence.current = false;
      onDraftPresenceChange?.(false);
    }
  }, [hasDraft, onDraftPresenceChange]);

  const skillLabel = (skill: DodoSkillItem) => {
    const token = `/${skill.name}`;
    if (skill.id && skills.some((other) => other.name === skill.name && other.id !== skill.id)) {
      return `${token} · ${skill.id.slice(0, 8)}`;
    }
    return token;
  };

  const finishInlineOrManualSelection = () => {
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

  const handleSelectSkill = (skill: DodoSkillItem) => {
    const key = skillKey(skill);
    if (!key) return;
    if (
      skillMode === 'structured'
      && selectedSkills.length >= MAX_TASK_SKILLS
      && !selectedSkills.some((item) => skillKey(item) === key)
    ) {
      setLocalError(t('task.skillLimit', { max: MAX_TASK_SKILLS }));
      return;
    }
    setLocalError(null);
    notifyPresence(true);
    setSelectedSkills((prev) => (prev.some((item) => skillKey(item) === key) ? prev : [...prev, skill]));
    finishInlineOrManualSelection();
  };

  const handleSelectCommand = (command: DodoCommandItem) => {
    setLocalError(null);
    notifyPresence(true);
    setSelectedCommand(command);
    finishInlineOrManualSelection();
  };

  const handleRemoveSkill = (target: DodoSkillItem) => {
    const key = skillKey(target);
    const remaining = selectedSkills.filter((item) => skillKey(item) !== key);
    notifyPresence(Boolean(draft || remaining.length || selectedCommand || images.length || processingImages));
    setSelectedSkills(remaining);
  };

  const handleRemoveCommand = () => {
    notifyPresence(Boolean(draft || selectedSkills.length || images.length || processingImages));
    setSelectedCommand(null);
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

  const typedBuiltin = useMemo(() => {
    if (selectedCommand || selectedSkills.length > 0 || images.length > 0) return null;
    return matchTypedBuiltinCommand(draft, commands);
  }, [selectedCommand, selectedSkills.length, images.length, draft, commands]);

  const effectiveCommand = selectedCommand ?? typedBuiltin?.command ?? null;

  const composedMessage = useMemo(
    () => (skillMode === 'text' ? composePromptMessage({ selectedSkills, draft }) : draft),
    [skillMode, selectedSkills, draft],
  );

  const isCommandDispatch = Boolean(effectiveCommand);
  const effectiveSendDisabled = isCommandDispatch
    ? (commandSendDisabled ?? sendDisabled)
    : sendDisabled;

  const canSend =
    !busy
    && !effectiveSendDisabled
    && !processingImages
    && (
      Boolean(selectedCommand)
      || composedMessage.trim().length > 0
      || selectedSkills.length > 0
      || images.length > 0
    );

  const hasAttachments = selectedSkills.length > 0 || Boolean(selectedCommand) || images.length > 0;

  const resetComposerState = () => {
    notifyPresence(false);
    clearComposerDraft(draftKey);
    setDraft('');
    setCursorIndex(0);
    setExpanded(false);
    setSelectedSkills([]);
    setSelectedCommand(null);
    setImages([]);
    setDismissedQueryKey(null);
  };

  const submitTurn = async () => {
    if (!canSend) return;
    setLocalError(null);
    setManualSkillSheetOpen(false);
    setModelPopoverOpen(false);

    if (selectedCommand) {
      const extraText = draft.trim();
      const hasDisallowedExtras =
        selectedSkills.length > 0
        || images.length > 0
        || (!selectedCommand.acceptsArgs && extraText.length > 0);
      if (hasDisallowedExtras) {
        setLocalError(t('convo.commandOnlyHint', { command: selectedCommand.name }));
        return;
      }
      const ok = onCommand
        ? await onCommand(selectedCommand, extraText)
        : await onSend({
            message: extraText ? `/${selectedCommand.name} ${extraText}` : `/${selectedCommand.name}`,
            ...(selectedModel ? { model: selectedModel } : {}),
            ...(selectedEffort ? { effort: selectedEffort } : {}),
          });
      if (ok) resetComposerState();
      return;
    }

    if (typedBuiltin && onCommand) {
      const ok = await onCommand(typedBuiltin.command, typedBuiltin.args);
      if (ok) resetComposerState();
      return;
    }

    const ok = await onSend({
      message: composedMessage,
      ...(skillMode === 'structured' && selectedSkills.length
        ? { skillIds: selectedSkills.flatMap((s) => (s.id ? [s.id] : [])) }
        : {}),
      ...(images.length > 0
        ? { images: images.map(({ mediaType, data }) => ({ mediaType, data })) }
        : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedEffort ? { effort: selectedEffort } : {}),
    });
    if (ok) resetComposerState();
  };

  const handleFormSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void submitTurn();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const isComposing = event.nativeEvent.isComposing;

    if (inlineAutocompleteOpen && activeListLength > 0 && !isComposing) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setHighlightedIndex((prev) => (prev + 1) % activeListLength);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setHighlightedIndex((prev) => (prev - 1 + activeListLength) % activeListLength);
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        if (effectiveTab === 'skills') {
          const picked = filteredSkills[highlightedIndex] ?? filteredSkills[0];
          if (picked) handleSelectSkill(picked);
        } else {
          const picked = filteredCommands[highlightedIndex] ?? filteredCommands[0];
          if (picked) handleSelectCommand(picked);
        }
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

  const showModelSelector = Boolean(modelOptions && (modelOptions.length > 0 || modelsLoading));
  const activeModelOption = useMemo(() => {
    if (!modelOptions?.length) return undefined;
    const raw = (selectedModel ?? '').trim();
    // A model the list does not know selects nothing, never a different model.
    if (raw) return findModelOption(modelOptions, raw);
    return modelOptions.find((opt) => opt.isDefault) ?? modelOptions[0];
  }, [modelOptions, selectedModel]);
  const primaryModelOptions = useMemo(() => modelOptions?.filter((opt) => !opt.secondary) ?? [], [modelOptions]);
  const secondaryModelOptions = useMemo(() => modelOptions?.filter((opt) => opt.secondary) ?? [], [modelOptions]);

  useLayoutEffect(() => {
    const target = modelListScroll.current;
    const list = modelListRef.current;
    if (!target || !list || !modelPopoverOpen) return;
    modelListScroll.current = null;
    const anchor = target === 'more'
      ? moreModelsToggleRef.current
      : list.querySelector<HTMLElement>('[aria-current="true"]');
    if (anchor) list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - 6;
  }, [modelPopoverOpen, moreModelsOpen]);

  const renderModelOption = (option: ComposerModelOption) => {
    const isSelected = activeModelOption?.id === option.id;
    return (
      <button
        key={option.id}
        type="button"
        aria-current={isSelected ? 'true' : undefined}
        disabled={busy || modelDisabled}
        onClick={() => {
          const nextEffort = option.efforts?.length
            ? (option.efforts.some((e) => e.value === selectedEffort)
                ? (selectedEffort ?? option.defaultEffort)
                : (option.defaultEffort ?? option.efforts[0]?.value))
            : undefined;
          void onSelectModel?.(option.id, nextEffort);
          if (!option.efforts?.length) setModelPopoverOpen(false);
        }}
        className={`flex w-full items-start justify-between gap-2.5 rounded-xl px-3 py-2 text-left transition-colors disabled:opacity-50 ${
          isSelected ? 'bg-soft' : 'hover:bg-soft/70 active:bg-soft'
        }`}
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-ink">{option.label}</span>
            {option.isDefault && (
              <span className="shrink-0 rounded-full bg-canvas px-1.5 py-px text-[10px] text-muted">
                {t('convo.model.default')}
              </span>
            )}
          </div>
          {option.description && (
            <p className="line-clamp-2 text-[11px] leading-snug text-muted">{option.description}</p>
          )}
        </div>
        <MaterialIcon
          name="check_circle"
          size={16}
          filled={isSelected}
          className={`mt-0.5 shrink-0 ${isSelected ? 'text-mint' : 'text-muted opacity-0'}`}
        />
      </button>
    );
  };

  const modelPillLabel = useMemo(() => {
    if (!modelOptions) return '';
    return formatCompactModelPill({
      selectedModelId: selectedModel,
      selectedEffort,
      options: modelOptions,
      defaultLabel: t('convo.model.default'),
      t,
    });
  }, [modelOptions, selectedModel, selectedEffort, t]);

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

      {/* Unified "/" two-tab picker popover (Skills + Built-in Commands) */}
      {pickerOpen && (
        <section
          aria-label={t('convo.skillsTitle')}
          className="overflow-hidden rounded-2xl bg-surface shadow-lg ring-1 ring-line/60"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line/40 px-2.5 py-1.5">
            <div role="tablist" aria-label={t('convo.skillsTitle')} className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'skills'}
                onClick={() => setPinnedTab('skills')}
                className={`inline-flex h-7 items-center gap-1.5 rounded-xl px-2.5 text-xs font-semibold transition-colors ${
                  effectiveTab === 'skills'
                    ? 'bg-soft text-mint ring-1 ring-mint/35'
                    : 'text-muted hover:bg-soft/50 hover:text-ink'
                }`}
              >
                <span>{t('convo.tab.skills')}</span>
                <span className="rounded-full bg-canvas/70 px-1.5 py-px text-[10px] text-muted tabular-nums">
                  {filteredSkills.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'commands'}
                onClick={() => setPinnedTab('commands')}
                className={`inline-flex h-7 items-center gap-1.5 rounded-xl px-2.5 text-xs font-semibold transition-colors ${
                  effectiveTab === 'commands'
                    ? 'bg-soft text-mint ring-1 ring-mint/35'
                    : 'text-muted hover:bg-soft/50 hover:text-ink'
                }`}
              >
                <span>{t('convo.tab.commands')}</span>
                <span className="rounded-full bg-canvas/70 px-1.5 py-px text-[10px] text-muted tabular-nums">
                  {filteredCommands.length}
                </span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                setManualSkillSheetOpen(false);
                if (inlineQueryKey) setDismissedQueryKey(inlineQueryKey);
              }}
              aria-label={t('common.cancel')}
              className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted hover:bg-soft hover:text-ink"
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

          <div role="tabpanel" className="max-h-52 overflow-y-auto overscroll-y-contain p-1.5">
            {effectiveTab === 'skills' ? (
              skillsLoading && skills.length === 0 ? (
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
              )
            ) : filteredCommands.length === 0 ? (
              <p className="px-3 py-4 text-center text-xs text-muted">{t('convo.commandsEmpty')}</p>
            ) : (
              filteredCommands.map((cmd, idx) => {
                const active = idx === highlightedIndex && inlineAutocompleteOpen && !manualSkillSheetOpen;
                const isPicked = selectedCommand?.id === cmd.id;
                return (
                  <button
                    key={cmd.id}
                    type="button"
                    onClick={() => handleSelectCommand(cmd)}
                    className={`flex w-full flex-col gap-0.5 rounded-xl px-3 py-2 text-left transition-colors ${
                      active || isPicked ? 'bg-soft' : 'hover:bg-soft/70 active:bg-soft'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs font-semibold text-cyan-signal">/{cmd.name}</span>
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${SCOPE_STYLES.builtin}`}>
                        {t('convo.skillScope.builtin')}
                      </span>
                    </div>
                    {cmd.description && (
                      <p className="line-clamp-2 text-[11px] leading-snug text-body">{cmd.description}</p>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </section>
      )}

      {/* Model & reasoning effort picker popover */}
      {modelPopoverOpen && showModelSelector && !pickerOpen && (
        <section
          aria-label={t('convo.model.title')}
          className="overflow-hidden rounded-2xl bg-surface shadow-lg ring-1 ring-line/60"
        >
          <div className="flex items-center justify-between gap-2 border-b border-line/40 px-3.5 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <MaterialIcon name="psychology" size={16} className="text-mint" />
              <span className="truncate text-xs font-semibold text-ink">{t('convo.model.title')}</span>
            </div>
            <button
              type="button"
              onClick={() => setModelPopoverOpen(false)}
              aria-label={t('common.cancel')}
              className="flex size-7 items-center justify-center rounded-full text-muted hover:bg-soft hover:text-ink"
            >
              <MaterialIcon name="close" size={16} />
            </button>
          </div>

          {modelDisabled && (
            <p className="border-b border-line/30 bg-canvas/50 px-3.5 py-1.5 text-[11px] text-pending">
              {t('convo.model.busyHint')}
            </p>
          )}

          <div ref={modelListRef} className="max-h-72 overflow-y-auto overscroll-y-contain p-1.5">
            {modelsLoading && (!modelOptions || modelOptions.length === 0) ? (
              <p className="px-3 py-4 text-center text-xs text-muted">{t('convo.model.loading')}</p>
            ) : (
              <>
                {primaryModelOptions.map(renderModelOption)}
                {secondaryModelOptions.length > 0 && (
                  <button
                    ref={moreModelsToggleRef}
                    type="button"
                    aria-expanded={moreModelsOpen}
                    onClick={() => {
                      if (!moreModelsOpen) modelListScroll.current = 'more';
                      setMoreModelsOpen(!moreModelsOpen);
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[11px] font-semibold text-muted hover:bg-soft/70 active:bg-soft"
                  >
                    <span>{t('convo.model.more', { count: secondaryModelOptions.length })}</span>
                    <MaterialIcon
                      name="expand_more"
                      size={15}
                      className={`shrink-0 transition-transform duration-150 ${moreModelsOpen ? 'rotate-180' : ''}`}
                    />
                  </button>
                )}
                {moreModelsOpen && secondaryModelOptions.map(renderModelOption)}
              </>
            )}
          </div>

          {activeModelOption?.efforts && activeModelOption.efforts.length > 0 && (
            <div className="border-t border-line/40 bg-canvas/45 px-3 py-2.5">
              <p className="mb-1.5 text-[11px] font-semibold text-muted">{t('convo.model.effort')}</p>
              <div className="flex flex-wrap gap-1.5">
                {activeModelOption.efforts.map((effortOpt) => {
                  const effectiveEffort = selectedEffort || activeModelOption.defaultEffort || '';
                  const active = effectiveEffort === effortOpt.value;
                  return (
                    <button
                      key={effortOpt.value}
                      type="button"
                      disabled={busy || modelDisabled}
                      title={effortOpt.description}
                      onClick={() => {
                        void onSelectModel?.(activeModelOption.id, effortOpt.value);
                        setModelPopoverOpen(false);
                      }}
                      className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors disabled:opacity-50 ${
                        active
                          ? 'bg-mint-strong text-mint-on'
                          : 'bg-surface text-body ring-1 ring-line/50 hover:bg-soft hover:text-ink'
                      }`}
                    >
                      {effortOpt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Moshi-style unified two-row rounded composer card */}
      <form
        onSubmit={handleFormSubmit}
        className="rounded-3xl bg-surface/95 shadow-sm ring-1 ring-line/55 transition-shadow focus-within:ring-mint/55"
      >
        {imagesEnabled && (
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            onChange={handleFileChange}
            className="sr-only"
            tabIndex={-1}
          />
        )}

        {/* Inline selected command/skill chips + image thumbnails inside the top of the card */}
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
                        const remaining = images.filter((item) => item.id !== image.id);
                        notifyPresence(
                          Boolean(draft || selectedSkills.length || selectedCommand || remaining.length || processingImages),
                        );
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

            {(selectedCommand || selectedSkills.length > 0) && (
              <div className="flex flex-wrap gap-1.5">
                {selectedCommand && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-cyan-signal/15 py-0.5 pr-1.5 pl-2.5 font-mono text-xs font-semibold text-cyan-signal ring-1 ring-cyan-signal/40">
                    <span>/{selectedCommand.name}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleRemoveCommand}
                      aria-label={t('convo.removeSkill', { skill: `/${selectedCommand.name}` })}
                      className="flex size-4 items-center justify-center rounded-full text-muted hover:bg-canvas hover:text-ink"
                    >
                      <MaterialIcon name="close" size={12} />
                    </button>
                  </span>
                )}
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
              if (modelPopoverOpen) setModelPopoverOpen(false);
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
              data-diagnostic={expanded ? 'collapse' : 'expand'}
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

        {/* Row 2: Action icons on the left + compact model pill & circular send button on the right */}
        <div className="flex items-center justify-between gap-1.5 px-2.5 pt-0.5 pb-2">
          <div className="flex shrink-0 items-center gap-0.5">
            {imagesEnabled && (
              <button
                type="button"
                disabled={busy || processingImages || images.length >= MAX_UPLOAD_IMAGES}
                data-diagnostic="attachment"
                onClick={() => fileInputRef.current?.click()}
                aria-label={
                  images.length > 0
                    ? `${t('convo.attachImage')} (${t('convo.imageCount', { count: images.length, max: MAX_UPLOAD_IMAGES })})`
                    : t('convo.attachImage')
                }
                title={t('convo.attachImage')}
                className={`relative flex size-9 items-center justify-center rounded-full transition-colors active:scale-95 disabled:opacity-40 ${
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
                {images.length > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-mint-strong px-1 text-[10px] leading-none font-bold text-mint-on tabular-nums"
                  >
                    {images.length}
                  </span>
                )}
              </button>
            )}

            {skillsEnabled && (
              <button
                type="button"
                disabled={busy}
                data-diagnostic="skills"
                aria-expanded={manualSkillSheetOpen}
                aria-label={t('convo.skills')}
                title={t('convo.skills')}
                onClick={() => {
                  setModelPopoverOpen(false);
                  setManualSkillSheetOpen((open) => !open);
                  setManualSkillSearch('');
                }}
                className={`flex size-9 items-center justify-center rounded-full font-mono text-[17px] leading-none font-semibold transition-colors active:scale-95 disabled:opacity-40 ${
                  manualSkillSheetOpen || selectedSkills.length > 0 || Boolean(selectedCommand)
                    ? 'bg-soft/80 text-mint'
                    : 'text-body/80 hover:bg-soft/60 hover:text-ink'
                }`}
              >
                /
              </button>
            )}

            {fileSource && !busy && (
              <WorkspaceFileButton
                key={JSON.stringify(fileSource)}
                source={fileSource}
                onOpen={() => {
                  const el = textareaRef.current!;
                  fileAnchor.current = { start: el.selectionStart, end: el.selectionEnd };
                  setManualSkillSheetOpen(false);
                  setModelPopoverOpen(false);
                  setDismissedQueryKey(inlineQueryKey);
                }}
                onFinish={(path) => {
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
              />
            )}
          </div>

          <div className="flex min-w-0 items-center gap-1.5">
            {showModelSelector && (
              <button
                type="button"
                disabled={busy}
                data-diagnostic="models"
                aria-expanded={modelPopoverOpen}
                aria-label={`${t('convo.model.select')}: ${modelPillLabel}`}
                title={`${t('convo.model.select')}: ${modelPillLabel}`}
                onClick={() => {
                  setManualSkillSheetOpen(false);
                  if (inlineQueryKey) setDismissedQueryKey(inlineQueryKey);
                  if (!modelPopoverOpen) {
                    setMoreModelsOpen(Boolean(activeModelOption?.secondary));
                    if (activeModelOption?.secondary) modelListScroll.current = 'active';
                  }
                  setModelPopoverOpen(!modelPopoverOpen);
                }}
                className={`inline-flex h-8 max-w-[138px] min-w-0 items-center gap-0.5 rounded-full px-2.5 text-xs font-medium transition-colors active:scale-95 disabled:opacity-45 sm:max-w-[190px] ${
                  modelPopoverOpen
                    ? 'bg-soft text-mint ring-1 ring-mint/40'
                    : 'bg-soft/55 text-body hover:bg-soft hover:text-ink'
                }`}
              >
                <span className="truncate">{modelPillLabel}</span>
                <MaterialIcon
                  name="expand_more"
                  size={15}
                  className={`shrink-0 text-muted transition-transform duration-150 ${modelPopoverOpen ? 'rotate-180' : ''}`}
                />
              </button>
            )}

            <button
              data-diagnostic="submit"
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
        </div>
      </form>
    </div>
  );
};
