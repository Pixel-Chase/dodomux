import assert from 'node:assert/strict';
import test from 'node:test';

import { en } from '../i18n/messages/en';
import type { MessageKey } from '../i18n/messages/en';

import {
  buildClaudeModelOptions,
  buildCodexModelOptions,
  formatCompactModelPill,
  resolveClaudeModelAlias,
} from './modelCatalog';

const t = (key: MessageKey) => en[key];

test('resolveClaudeModelAlias maps full transcript model ids and aliases consistently', () => {
  assert.equal(resolveClaudeModelAlias(null), 'default');
  assert.equal(resolveClaudeModelAlias('default'), 'default');
  assert.equal(resolveClaudeModelAlias('claude-opus-4-6'), 'opus');
  assert.equal(resolveClaudeModelAlias('claude-sonnet-4-6'), 'sonnet');
  assert.equal(resolveClaudeModelAlias('claude-haiku-4-5-20251001'), 'haiku');
  assert.equal(resolveClaudeModelAlias('opusplan'), 'opusplan');
});

test('formatCompactModelPill renders compact Claude and Codex labels with reasoning effort', () => {
  const claudeOptions = buildClaudeModelOptions(t);
  assert.equal(
    formatCompactModelPill({
      selectedModelId: 'claude-opus-4-6',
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
