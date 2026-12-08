import type { TaskModelOption } from '../../shared/codex-tasks';
import type { MessageKey } from '../i18n/messages/en';
import type { ComposerModelOption, ComposerReasoningEffortOption } from '../types/dodo';

export const CLAUDE_MODEL_ALIASES = ['default', 'sonnet', 'opus', 'haiku', 'opusplan'] as const;
export type ClaudeModelAlias = (typeof CLAUDE_MODEL_ALIASES)[number];

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/**
 * Maps a raw model identifier from a Claude transcript or `/model` command
 * (e.g. `claude-opus-4-6`, `claude-3-7-sonnet-20250219`, `opusplan`) to the
 * canonical Claude CLI alias when recognizable.
 */
export function resolveClaudeModelAlias(rawModel: string | null | undefined): ClaudeModelAlias {
  const value = (rawModel ?? '').trim().toLowerCase();
  if (!value || value === 'default') return 'default';
  if (value === 'opusplan' || value.includes('opusplan')) return 'opusplan';
  if (value === 'opus' || value.includes('opus')) return 'opus';
  if (value === 'sonnet' || value.includes('sonnet')) return 'sonnet';
  if (value === 'haiku' || value.includes('haiku')) return 'haiku';
  return 'default';
}

export function buildClaudeModelOptions(t: TranslateFn): ComposerModelOption[] {
  return [
    {
      id: 'default',
      label: t('convo.model.default'),
      shortLabel: t('convo.model.default'),
      description: t('convo.model.claude.defaultDesc'),
      isDefault: true,
    },
    {
      id: 'sonnet',
      label: 'Claude Sonnet',
      shortLabel: 'Sonnet',
      description: t('convo.model.claude.sonnetDesc'),
    },
    {
      id: 'opus',
      label: 'Claude Opus',
      shortLabel: 'Opus',
      description: t('convo.model.claude.opusDesc'),
    },
    {
      id: 'haiku',
      label: 'Claude Haiku',
      shortLabel: 'Haiku',
      description: t('convo.model.claude.haikuDesc'),
    },
    {
      id: 'opusplan',
      label: 'Opus Plan',
      shortLabel: 'OpusPlan',
      description: t('convo.model.claude.opusplanDesc'),
    },
  ];
}

const EFFORT_KEYS: Record<string, MessageKey> = {
  minimal: 'convo.model.effort.minimal',
  low: 'convo.model.effort.low',
  medium: 'convo.model.effort.medium',
  high: 'convo.model.effort.high',
  xhigh: 'convo.model.effort.xhigh',
};

export function formatReasoningEffortLabel(effort: string, t: TranslateFn): string {
  const key = EFFORT_KEYS[effort.trim().toLowerCase()];
  return key ? t(key) : effort;
}

export function buildCodexModelOptions(
  catalog: readonly TaskModelOption[],
  t: TranslateFn,
): ComposerModelOption[] {
  return catalog.map((entry) => {
    const efforts: ComposerReasoningEffortOption[] = entry.supportedReasoningEfforts.map((opt) => ({
      value: opt.reasoningEffort,
      label: formatReasoningEffortLabel(opt.reasoningEffort, t),
      ...(opt.description ? { description: opt.description } : {}),
    }));
    return {
      id: entry.model,
      label: entry.displayName || entry.model,
      shortLabel: entry.displayName || entry.model,
      description: entry.description,
      isDefault: entry.isDefault,
      ...(entry.defaultReasoningEffort ? { defaultEffort: entry.defaultReasoningEffort } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
    };
  });
}

/**
 * Produces a concise pill label suitable for a 375px phone toolbar next to the
 * send button, e.g. `Opus`, `Sonnet`, or `GPT-5.4 · High`.
 */
export function formatCompactModelPill(args: {
  selectedModelId: string | null | undefined;
  selectedEffort?: string | null;
  options: readonly ComposerModelOption[];
  defaultLabel: string;
  t?: TranslateFn;
}): string {
  const rawId = (args.selectedModelId ?? '').trim();
  const matched =
    args.options.find((opt) => opt.id === rawId)
    ?? (rawId ? args.options.find((opt) => opt.id === resolveClaudeModelAlias(rawId) && opt.id !== 'default') : undefined);

  const baseLabel = matched
    ? (matched.shortLabel || matched.label)
    : rawId || args.options.find((opt) => opt.isDefault)?.shortLabel || args.defaultLabel;

  const effort = (args.selectedEffort ?? '').trim();
  if (!effort) return baseLabel;
  const matchedEffort = matched?.efforts?.find((item) => item.value === effort);
  const effortLabel = matchedEffort?.label ?? (args.t ? formatReasoningEffortLabel(effort, args.t) : effort);
  return `${baseLabel} · ${effortLabel}`;
}
