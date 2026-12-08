import { CLAUDE_FALLBACK_MODEL_ALIASES, type ClaudeModelCatalog } from '../../shared/claude-models';
import type { TaskModelOption } from '../../shared/codex-tasks';
import type { MessageKey } from '../i18n/messages/en';
import type { ComposerModelOption, ComposerReasoningEffortOption } from '../types/dodo';

type ClaudeFallbackAlias = (typeof CLAUDE_FALLBACK_MODEL_ALIASES)[number];

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/**
 * Fallback only, for when Claude Code could not list its models: maps a model
 * id from a transcript (e.g. `claude-opus-4-6`) to the alias of its family.
 * A family it does not know maps to `default`.
 */
export function resolveClaudeModelAlias(rawModel: string | null | undefined): ClaudeFallbackAlias {
  const value = (rawModel ?? '').trim().toLowerCase();
  if (!value || value === 'default') return 'default';
  if (value === 'opusplan' || value.includes('opusplan')) return 'opusplan';
  if (value === 'opus' || value.includes('opus')) return 'opus';
  if (value === 'sonnet' || value.includes('sonnet')) return 'sonnet';
  if (value === 'haiku' || value.includes('haiku')) return 'haiku';
  return 'default';
}

const hasClaudeModelList = (catalog: ClaudeModelCatalog | null | undefined): catalog is ClaudeModelCatalog =>
  catalog?.source === 'claude' && catalog.models.length > 0;

/**
 * The model options for a Claude pane: Claude Code's own `/model` list in its
 * order when the server could read it, otherwise the long-standing aliases.
 * An option also matches the full model id its alias resolves to, so the
 * transcript's `claude-fable-5-2` selects `fable`; models Claude Code lists as
 * further models are secondary.
 */
export function buildClaudeModelOptions(
  catalog: ClaudeModelCatalog | null | undefined,
  t: TranslateFn,
): ComposerModelOption[] {
  if (!hasClaudeModelList(catalog)) return buildFallbackClaudeModelOptions(t);
  return catalog.models.map((entry) => {
    const isDefaultEntry = entry.value === 'default';
    // The pill names the model the default runs, e.g. `Opus 5.5`.
    const twin = isDefaultEntry && entry.resolvedModel
      ? catalog.models.find((other) => other.value !== 'default' && other.resolvedModel === entry.resolvedModel)
      : undefined;
    return {
      id: entry.value,
      label: isDefaultEntry ? t('convo.model.default') : entry.displayName,
      shortLabel: isDefaultEntry ? (twin?.displayName ?? t('convo.model.default')) : entry.displayName,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.resolvedModel ? { matchIds: [entry.resolvedModel] } : {}),
      ...(entry.overflow ? { secondary: true } : {}),
    };
  });
}

/**
 * The model a Claude pane runs, as the composer should look it up. With
 * Claude Code's list the id is matched as is; with the fallback aliases a
 * full id is mapped to its family, and an unknown one is shown verbatim.
 */
export function claudeSessionModelId(
  rawModel: string | null | undefined,
  catalog: ClaudeModelCatalog | null | undefined,
): string {
  const raw = (rawModel ?? '').trim();
  if (!raw) return 'default';
  if (hasClaudeModelList(catalog)) return raw;
  const alias = resolveClaudeModelAlias(raw);
  return alias === 'default' ? raw : alias;
}

function buildFallbackClaudeModelOptions(t: TranslateFn): ComposerModelOption[] {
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

/** The option a model id names: by its id, then by a full model id it resolves to. */
export function findModelOption(
  options: readonly ComposerModelOption[] | undefined,
  modelId: string | null | undefined,
): ComposerModelOption | undefined {
  const raw = (modelId ?? '').trim();
  if (!raw || !options?.length) return undefined;
  return options.find((opt) => opt.id === raw) ?? options.find((opt) => opt.matchIds?.includes(raw));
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
 * send button, e.g. `Fable 5.2`, `Opus`, or `GPT-5.4 · High`.
 */
export function formatCompactModelPill(args: {
  selectedModelId: string | null | undefined;
  selectedEffort?: string | null;
  options: readonly ComposerModelOption[];
  defaultLabel: string;
  t?: TranslateFn;
}): string {
  const rawId = (args.selectedModelId ?? '').trim();
  const matched = findModelOption(args.options, rawId);

  const baseLabel = matched
    ? (matched.shortLabel || matched.label)
    : rawId || args.options.find((opt) => opt.isDefault)?.shortLabel || args.defaultLabel;

  const effort = (args.selectedEffort ?? '').trim();
  if (!effort) return baseLabel;
  const matchedEffort = matched?.efforts?.find((item) => item.value === effort);
  const effortLabel = matchedEffort?.label ?? (args.t ? formatReasoningEffortLabel(effort, args.t) : effort);
  return `${baseLabel} · ${effortLabel}`;
}
