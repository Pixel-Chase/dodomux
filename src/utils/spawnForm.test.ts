import assert from 'node:assert/strict';
import test from 'node:test';

import {
  currentBrowseDirLabel,
  dirSuggestionPrefix,
  displayHomePath,
  mapSpawnErrorKey,
  parentBrowsePath,
  spawnSessionName,
} from './spawnForm';

const VALID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

test('the session name combines agent, folder and a short suffix', () => {
  assert.equal(spawnSessionName('claude', '~/playground/dodomux', 'k3f9ab12'), 'claude-dodomux-k3f9ab');
  assert.equal(spawnSessionName('codex', '~/work/api-server/', 'zz'), 'codex-api-server-zz');
});

test('unsafe characters in the folder never reach the name', () => {
  const name = spawnSessionName('claude', '~/my project (v2)/日本語', 'abc123');
  assert.match(name, VALID);
  assert.ok(!/[ ():]/.test(name));
});

test('a folder with no usable characters still yields a valid name', () => {
  assert.match(spawnSessionName('codex', '~/日本語', 'abc123'), VALID);
  assert.match(spawnSessionName('codex', '~', 'abc123'), VALID);
});

test('a very long folder name is cut but keeps the unique suffix', () => {
  const name = spawnSessionName('claude', `~/${'a'.repeat(200)}`, 'k3f9ab');
  assert.ok(name.length <= 64);
  assert.ok(name.endsWith('-k3f9ab'));
  assert.match(name, VALID);
});

test('suggestions work for home-relative and in-HOME absolute paths, rejecting paths outside HOME', () => {
  assert.equal(dirSuggestionPrefix(''), '');
  assert.equal(dirSuggestionPrefix('~/play'), 'play');
  assert.equal(dirSuggestionPrefix('~'), '');
  assert.equal(dirSuggestionPrefix('work/ap'), 'work/ap');
  assert.equal(dirSuggestionPrefix('/etc'), null);
  assert.equal(dirSuggestionPrefix('/home/alice/playground/do', '/home/alice'), 'playground/do');
  assert.equal(dirSuggestionPrefix('/home/alice/', '/home/alice'), '');
  assert.equal(dirSuggestionPrefix('/home/bob/proj', '/home/alice'), null);
});

test('displayHomePath formats relative and absolute recent paths without ever producing ~//', () => {
  assert.equal(displayHomePath('playground/dodomux'), '~/playground/dodomux');
  assert.equal(displayHomePath('/home/alice/playground/dodomux', '/home/alice'), '~/playground/dodomux');
  assert.equal(displayHomePath('/home/alice', '/home/alice'), '~');
  // Before homeDir loads, an absolute path stays valid as-is rather than becoming ~//...
  assert.equal(displayHomePath('/home/alice/playground/dodomux', null), '/home/alice/playground/dodomux');
});

test('parentBrowsePath and currentBrowseDirLabel navigate cleanly up to ~', () => {
  assert.equal(parentBrowsePath(''), null);
  assert.equal(parentBrowsePath('~'), null);
  assert.equal(parentBrowsePath('~/playground/'), '~/');
  assert.equal(parentBrowsePath('~/playground/dodomux/'), '~/playground/');
  assert.equal(currentBrowseDirLabel('~/playground/do'), '~/playground');
  assert.equal(currentBrowseDirLabel('play'), '~');
});

test('mapSpawnErrorKey translates known server error codes', () => {
  assert.equal(mapSpawnErrorKey('INVALID_CWD'), 'new.err.invalidCwd');
  assert.equal(mapSpawnErrorKey('INVALID_PROMPT'), 'new.err.invalidPrompt');
  assert.equal(mapSpawnErrorKey('FULL_ACCESS_DISABLED'), 'new.err.fullAccessDisabled');
  assert.equal(mapSpawnErrorKey('EXTERNAL_CLI_SPAWN_FAILED'), 'new.err.spawnFailed');
  assert.equal(mapSpawnErrorKey('UNKNOWN'), null);
});
