import assert from 'node:assert/strict';
import test from 'node:test';

import type { DodoSkillItem } from '../types/dodo';

import {
  COMPOSER_COLLAPSED_MAX_HEIGHT_PX,
  COMPOSER_MIN_HEIGHT_PX,
  composePromptMessage,
  computeTextareaMetrics,
  detectSkillQuery,
  extractLeadingSkillTokens,
  filterCommands,
  filterSkills,
  matchTypedBuiltinCommand,
  shouldSubmitOnEnter,
  stripSkillQueryRange,
} from './composerInput';

test('shouldSubmitOnEnter handles IME composition, touch vs fine pointer, and modifier keys', () => {
  const base = {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    finePointer: true,
  };

  assert.equal(shouldSubmitOnEnter(base), true);
  assert.equal(shouldSubmitOnEnter({ ...base, isComposing: true }), false);
  assert.equal(shouldSubmitOnEnter({ ...base, shiftKey: true }), false);
  assert.equal(shouldSubmitOnEnter({ ...base, finePointer: false }), false);
  assert.equal(shouldSubmitOnEnter({ ...base, finePointer: false, metaKey: true }), true);
  assert.equal(shouldSubmitOnEnter({ ...base, finePointer: false, ctrlKey: true }), true);
  assert.equal(shouldSubmitOnEnter({ ...base, key: 'a' }), false);
});

test('computeTextareaMetrics auto-grows from single-line up to collapsed or expanded ceiling', () => {
  assert.deepEqual(computeTextareaMetrics(32, false), {
    heightPx: COMPOSER_MIN_HEIGHT_PX,
    canToggleExpand: false,
    overflowY: 'hidden',
  });

  assert.deepEqual(computeTextareaMetrics(96, false), {
    heightPx: 96,
    canToggleExpand: false,
    overflowY: 'hidden',
  });

  assert.deepEqual(computeTextareaMetrics(128, false), {
    heightPx: 128,
    canToggleExpand: true,
    overflowY: 'hidden',
  });

  assert.deepEqual(computeTextareaMetrics(240, false), {
    heightPx: COMPOSER_COLLAPSED_MAX_HEIGHT_PX,
    canToggleExpand: true,
    overflowY: 'auto',
  });

  assert.deepEqual(computeTextareaMetrics(240, true, 360), {
    heightPx: 240,
    canToggleExpand: true,
    overflowY: 'hidden',
  });
});

test('detectSkillQuery triggers at start or after whitespace without matching file paths or URLs', () => {
  assert.deepEqual(detectSkillQuery('/rev', 4), {
    trigger: '/',
    query: 'rev',
    replaceStart: 0,
    replaceEnd: 4,
  });

  assert.deepEqual(detectSkillQuery('please run /find-sk next', 19), {
    trigger: '/',
    query: 'find-sk',
    replaceStart: 11,
    replaceEnd: 19,
  });
  assert.equal(detectSkillQuery('run $check', 10, '$')?.query, 'check');
  assert.equal(detectSkillQuery('run /check', 10, '$'), null);
  assert.equal(detectSkillQuery('run /check', 10, ['/', '$'])?.trigger, '/');
  assert.equal(detectSkillQuery('run $check', 10, ['/', '$'])?.trigger, '$');
  assert.equal(detectSkillQuery('please run $find-sk next', 19), null);

  // File paths and URLs must not open the skill menu.
  assert.equal(detectSkillQuery('check src/App.tsx', 17), null);
  assert.equal(detectSkillQuery('https://example.com/docs', 24), null);
  assert.equal(detectSkillQuery('/home/user/image.png', 20), null);

  const range = detectSkillQuery('hello /st world', 9)!;
  assert.equal(stripSkillQueryRange('hello /st world', range), 'hello world');
  assert.equal(stripSkillQueryRange('/st rest', detectSkillQuery('/st rest', 3)!), 'rest');
});

test('filterSkills ranks name-prefix matches first and also searches descriptions', () => {
  const catalog: DodoSkillItem[] = [
    { name: 'stitch-design-assets', description: 'Fetch Stitch screens', scope: 'user', trigger: '/' },
    { name: 'review', description: 'Review git diff and Stitch changes', scope: 'builtin', trigger: '/' },
    { name: 'find-skills', description: 'Discover skills', scope: 'project', trigger: '/' },
  ];

  assert.deepEqual(
    filterSkills(catalog, 'stitch').map((item) => item.name),
    ['stitch-design-assets', 'review'],
  );
  assert.deepEqual(
    filterSkills(catalog, '').map((item) => item.name),
    ['stitch-design-assets', 'review', 'find-skills'],
  );
});

test('composePromptMessage prepends selected skill tokens without duplicating manual prefixes', () => {
  const skills = [
    { trigger: '/' as const, name: 'frontend-design' },
    { trigger: '/' as const, name: 'review' },
  ];

  assert.equal(composePromptMessage({ selectedSkills: skills, draft: 'polish composer' }), '/frontend-design /review polish composer');
  assert.equal(composePromptMessage({ selectedSkills: [skills[0]!], draft: '/frontend-design polish' }), '/frontend-design polish');
  assert.equal(composePromptMessage({ selectedSkills: [skills[0]!], draft: '   ' }), '/frontend-design');
  assert.equal(composePromptMessage({ selectedSkills: [], draft: 'line 1\nline 2' }), 'line 1\nline 2');
});

test('extractLeadingSkillTokens highlights leading skill tokens while leaving Unix paths untouched', () => {
  assert.deepEqual(extractLeadingSkillTokens('/frontend-design build mobile bar'), {
    badges: ['/frontend-design'],
    body: 'build mobile bar',
  });
  assert.deepEqual(extractLeadingSkillTokens('$find-skills search test runner'), {
    badges: ['$find-skills'],
    body: 'search test runner',
  });
  assert.deepEqual(extractLeadingSkillTokens('/compact', '/compact'), {
    badges: ['/compact'],
    body: '',
  });
  assert.deepEqual(extractLeadingSkillTokens('/tmp/dodomux-uploads/a.png check this'), {
    badges: [],
    body: '/tmp/dodomux-uploads/a.png check this',
  });
});

test('filterCommands and matchTypedBuiltinCommand support unified slash built-in commands', () => {
  const commands = [
    { id: 'clear', name: 'clear', description: 'Start a new blank session', keywords: ['new', 'reset'], acceptsArgs: false },
    { id: 'compact', name: 'compact', description: 'Compact context', acceptsArgs: false },
    { id: 'review', name: 'review', description: 'Review git changes', acceptsArgs: true },
  ];

  assert.deepEqual(filterCommands(commands, 'new').map((c) => c.id), ['clear']);
  assert.deepEqual(filterCommands(commands, 'rev').map((c) => c.id), ['review']);

  assert.deepEqual(matchTypedBuiltinCommand('/clear', commands), { command: commands[0], args: '' });
  assert.equal(matchTypedBuiltinCommand('/clear unexpected', commands), null);
  assert.deepEqual(matchTypedBuiltinCommand('/review check auth flow', commands), {
    command: commands[2],
    args: 'check auth flow',
  });
  assert.equal(matchTypedBuiltinCommand('/unknown', commands), null);
});
