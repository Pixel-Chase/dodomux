import assert from 'node:assert/strict';
import test from 'node:test';

import type { ClaudeModelCatalog } from '../../shared/claude-models';
import { en } from '../i18n/messages/en';
import type { MessageKey } from '../i18n/messages/en';

import {
  buildClaudeModelOptions,
  buildCodexModelOptions,
  claudeSessionModelId,
  findModelOption,
  formatCompactModelPill,
  resolveClaudeModelAlias,
} from './modelCatalog';

const t = (key: MessageKey, params?: Record<string, string | number>): string =>
  Object.entries(params ?? {}).reduce<string>((text, [name, value]) => text.replace(`{${name}}`, String(value)), en[key]);

const claudeCatalog: ClaudeModelCatalog = {
  source: 'claude',
  claudeVersion: '2.1.339',
  fetchedAt: '2026-12-07T00:00:00.000Z',
  models: [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks', overflow: false },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work', overflow: false },
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For your toughest challenges', overflow: false },
    { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: '', overflow: true },
  ],
};

test('resolveClaudeModelAlias maps full transcript model ids to fallback aliases', () => {
  assert.equal(resolveClaudeModelAlias(null), 'default');
  assert.equal(resolveClaudeModelAlias('default'), 'default');
  assert.equal(resolveClaudeModelAlias('claude-opus-4-6'), 'opus');
  assert.equal(resolveClaudeModelAlias('claude-sonnet-4-6'), 'sonnet');
  assert.equal(resolveClaudeModelAlias('claude-haiku-4-5-20251001'), 'haiku');
  assert.equal(resolveClaudeModelAlias('opusplan'), 'opusplan');
});

test('formatCompactModelPill renders compact Claude and Codex labels with reasoning effort', () => {
  const claudeOptions = buildClaudeModelOptions(null, t);
  assert.equal(
    formatCompactModelPill({
      selectedModelId: claudeSessionModelId('claude-opus-4-6', null),
      options: claudeOptions,
      defaultLabel: 'Default',
      t,
    }),
    'Opus',
  );
  assert.equal(
    formatCompactModelPill({
      selectedModelId: null,
      options: claudeOptions,
      defaultLabel: 'Default',
      t,
    }),
    'Default',
  );

  const codexOptions = buildCodexModelOptions(
    [
      {
        id: 'gpt-5.4',
        model: 'gpt-5.4',
        displayName: 'GPT-5.4',
        description: 'Frontier coding model',
        isDefault: true,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'medium', description: 'Balanced' },
          { reasoningEffort: 'xhigh', description: 'Deepest' },
        ],
      },
    ],
    t,
  );
  assert.equal(
    formatCompactModelPill({
      selectedModelId: 'gpt-5.4',
      selectedEffort: 'xhigh',
      options: codexOptions,
      defaultLabel: 'Default',
      t,
    }),
    'GPT-5.4 · Extra high',
  );
});

test('Claude options follow the model list Claude Code reports, Fable included', () => {
  const options = buildClaudeModelOptions(claudeCatalog, t);
  assert.deepEqual(options.map((option) => [option.id, option.label, option.shortLabel, Boolean(option.secondary)]), [
    ['default', 'Default', 'Opus 5.5', false],
    ['opus', 'Opus 5.5', 'Opus 5.5', false],
    ['fable', 'Fable 5.2', 'Fable 5.2', false],
    ['claude-fable-5-1', 'Fable 5.1', 'Fable 5.1', true],
  ]);
  assert.equal(options[0]?.description, 'Opus 5.5 · Best for everyday, complex tasks');
  assert.equal(options[3]?.description, undefined);

  // A transcript's full id selects the alias that runs it; the default comes first.
  assert.equal(findModelOption(options, claudeSessionModelId('claude-fable-5-2', claudeCatalog))?.id, 'fable');
  assert.equal(findModelOption(options, claudeSessionModelId('claude-opus-5-5', claudeCatalog))?.id, 'default');
  assert.equal(findModelOption(options, claudeSessionModelId('opus', claudeCatalog))?.id, 'opus');
  assert.equal(findModelOption(options, claudeSessionModelId('claude-fable-5-1', claudeCatalog))?.id, 'claude-fable-5-1');
  assert.equal(claudeSessionModelId(null, claudeCatalog), 'default');
  // A model the list does not know is not guessed from its name.
  assert.equal(findModelOption(options, claudeSessionModelId('claude-opus-4-1', claudeCatalog)), undefined);

  const pill = (model: string) =>
    formatCompactModelPill({ selectedModelId: claudeSessionModelId(model, claudeCatalog), options, defaultLabel: 'Default', t });
  assert.equal(pill('claude-fable-5-2'), 'Fable 5.2');
  assert.equal(pill('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(pill('claude-opus-4-1'), 'claude-opus-4-1');
});

test('without a list from Claude Code the fallback aliases apply and an unknown id is shown as is', () => {
  for (const catalog of [null, { source: 'fallback', claudeVersion: null, fetchedAt: null, models: [] } satisfies ClaudeModelCatalog]) {
    const options = buildClaudeModelOptions(catalog, t);
    assert.deepEqual(options.map((option) => option.id), ['default', 'sonnet', 'opus', 'haiku', 'opusplan']);
    assert.equal(claudeSessionModelId('claude-sonnet-4-6', catalog), 'sonnet');
    assert.equal(claudeSessionModelId('claude-fable-5-2', catalog), 'claude-fable-5-2');
    assert.equal(
      formatCompactModelPill({ selectedModelId: claudeSessionModelId('claude-fable-5-2', catalog), options, defaultLabel: 'Default', t }),
      'claude-fable-5-2',
    );
  }
});
