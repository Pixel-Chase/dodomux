import assert from 'node:assert/strict';
import test from 'node:test';

import { pairCodeFromSearch, paneView, parseRoute, routeUrl, urlWithoutPairCode, type AppRoute } from './appRoute';

test('the root is the session list', () => {
  assert.deepEqual(parseRoute('/', ''), { name: 'list' });
});

test('a session link opens that session', () => {
  assert.deepEqual(parseRoute('/session/%253', ''), { name: 'session', id: '%3' });
});

test('settings and new-session live in the hash', () => {
  assert.deepEqual(parseRoute('/', '#/settings'), { name: 'settings' });
  assert.deepEqual(parseRoute('/', '#/new'), { name: 'new' });
});

test('unknown paths and hashes fall back to the list', () => {
  assert.deepEqual(parseRoute('/elsewhere', '#/nope'), { name: 'list' });
});

test('a session path wins over a hash', () => {
  assert.deepEqual(parseRoute('/session/a', '#/settings'), { name: 'session', id: 'a' });
});

test('every route survives a round trip through its URL', () => {
  const routes: AppRoute[] = [
    { name: 'codex-task', id: '00000000-0000-4000-8000-000000000001' },
    { name: 'list' },
    { name: 'codex' },
    { name: 'session', id: '%3', view: 'terminal' },
    { name: 'session', id: '%3', view: 'conversation' },
    { name: 'session', id: '%3' },
    { name: 'new' },
    { name: 'settings' },
  ];
  for (const route of routes) {
    const url = new URL(routeUrl(route), 'https://dodo.example.com');
    assert.deepEqual(parseRoute(url.pathname, url.hash, url.search), route);
  }
});

test('a pane link accepts only a known view, independent of the hash', () => {
  assert.deepEqual(parseRoute('/session/a', '#/codex', '?tab=terminal'), { name: 'session', id: 'a', view: 'terminal' });
  assert.deepEqual(parseRoute('/session/a', '', '?tab=unknown'), { name: 'session', id: 'a' });
});

test('an invalid Codex task link returns to the Codex list', () => {
  assert.deepEqual(parseRoute('/', '#/codex/invalid'), { name: 'codex' });
});

test('Claude can switch either way and Codex panes default to terminal', () => {
  const claude = { provider: 'claude', transcript: 'unverified' } as const;
  assert.deepEqual(paneView(claude), { view: 'conversation', hasConversation: true });
  assert.deepEqual(paneView(claude, 'terminal'), { view: 'terminal', hasConversation: true });
  const codex = { provider: 'codex', transcript: 'verified', conversationKey: 'bound' } as const;
  assert.deepEqual(paneView(codex), { view: 'terminal', hasConversation: true });
  assert.deepEqual(paneView(codex, 'conversation'), { view: 'conversation', hasConversation: true });
  for (const unbound of [{ ...codex, transcript: 'unverified' as const }, { ...codex, conversationKey: null }]) {
    assert.deepEqual(paneView(unbound, 'conversation'), { view: 'terminal', hasConversation: false });
  }
});

test('the status page lives in the hash', () => {
  assert.deepEqual(parseRoute('/', '#/status'), { name: 'status' });
  assert.equal(routeUrl({ name: 'status' }), '/#/status');
});

test('a pairing link carries its code until it is used', () => {
  assert.equal(pairCodeFromSearch('?code=ABCD-1234'), 'ABCD-1234');
  assert.equal(pairCodeFromSearch(''), null);
});

test('a used pairing link leaves only the list address', () => {
  assert.equal(urlWithoutPairCode('/pair', '?code=ABCD', ''), '/');
  assert.equal(urlWithoutPairCode('/', '?code=ABCD&lang=zh', '#/settings'), '/?lang=zh#/settings');
  assert.equal(urlWithoutPairCode('/session/%253', '', ''), null, 'nothing to remove');
});
