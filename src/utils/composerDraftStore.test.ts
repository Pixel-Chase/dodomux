import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildUniqueWatchDescriptors,
  mapWatchTargetsToSessions,
} from '../hooks/useSessionNotificationWatch';
import type { DodoSession } from '../types/dodo';

import {
  clearAllComposerDrafts,
  clearComposerDraft,
  loadComposerDraft,
  loadStagedImages,
  saveComposerDraft,
  saveStagedImages,
} from './composerDraftStore';

function installMemorySessionStorage() {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
  Object.defineProperty(globalThis, 'window', {
    value: { sessionStorage: mockStorage },
    configurable: true,
    writable: true,
  });
  return store;
}

test('composerDraftStore persists text, skills, and staged images per session and clears cleanly on logout', () => {
  const backing = installMemorySessionStorage();
  backing.set('unrelated.key', 'keep-me');

  saveComposerDraft('s-1', {
    draft: 'check tests',
    selectedSkills: [{ name: 'verify', description: 'Run verify', scope: 'project', trigger: '/' }],
  });
  saveStagedImages('s-1', [
    {
      id: 'img-1',
      name: 'shot.png',
      mediaType: 'image/png',
      data: 'AAAA',
      previewUrl: 'data:image/png;base64,AAAA',
      bytes: 3,
    },
  ]);

  assert.equal(loadComposerDraft('s-1').draft, 'check tests');
  assert.equal(loadComposerDraft('s-1').selectedSkills.length, 1);
  assert.equal(loadStagedImages('s-1').length, 1);
  assert.equal(loadComposerDraft('s-2').draft, '');

  clearComposerDraft('s-1');
  assert.equal(loadComposerDraft('s-1').draft, '');
  assert.equal(loadStagedImages('s-1').length, 0);

  saveComposerDraft('s-2', { draft: 'sensitive prompt', selectedSkills: [] });
  clearAllComposerDrafts();
  assert.equal(loadComposerDraft('s-2').draft, '');
  assert.equal(backing.get('unrelated.key'), 'keep-me');
});

function sampleSession(id: string, paneId: string, pid: number): DodoSession {
  return {
    id,
    provider: 'claude',
    title: id,
    alias: null,
    projectPath: '/srv/app',
    branch: 'main',
    status: 'READY',
    tmux: { socketPath: '/tmp/t.sock', sessionId: '$1', windowId: '@1', paneId, sessionName: 'work' },
    generation: { pid, startedAtMs: 1000 },
    activeForegroundProcess: 'claude',
    lineageVerified: true,
    transcriptAvailable: true,
    transcript: 'verified',
    pendingPrompt: null,
    attention: null,
    windowSize: { cols: 80, rows: 24 },
    updatedAt: '2026-12-06T00:00:00Z',
    latestSeq: 1,
    summary: '',
  };
}

test('buildUniqueWatchDescriptors and mapWatchTargetsToSessions keep watch states aligned even with duplicate identities', () => {
  const s1 = sampleSession('s1', '%1', 101);
  const s1Dup = sampleSession('s1-dup', '%1', 101);
  const s2 = sampleSession('s2', '%2', 202);

  const { orderedKeys, descriptors } = buildUniqueWatchDescriptors([s1, s1Dup, s2]);
  assert.equal(descriptors.length, 2);

  const mapped = mapWatchTargetsToSessions([s1, s1Dup, s2], orderedKeys, [
    {
      alias: 'ext:one',
      mappingState: 'one_active',
      reason: 'eligible',
      target: { alias: 'ext:one', kind: 'external_generation', revision: 1, watched: false },
    },
    {
      alias: 'ext:two',
      mappingState: 'one_active',
      reason: 'eligible',
      target: { alias: 'ext:two', kind: 'external_generation', revision: 3, watched: true },
    },
  ]);

  assert.equal(mapped.s1?.alias, 'ext:one');
  assert.equal(mapped.s1?.watched, false);
  assert.equal(mapped['s1-dup']?.alias, 'ext:one');
  assert.equal(mapped.s2?.alias, 'ext:two');
  assert.equal(mapped.s2?.watched, true);
});
