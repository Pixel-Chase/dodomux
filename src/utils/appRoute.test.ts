import assert from 'node:assert/strict';
import test from 'node:test';

import { parseRoute, routeUrl, type AppRoute } from './appRoute';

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
    { name: 'list' },
    { name: 'session', id: '%3' },
    { name: 'new' },
    { name: 'settings' },
  ];
  for (const route of routes) {
    const url = new URL(routeUrl(route), 'https://dodo.example.com');
    assert.deepEqual(parseRoute(url.pathname, url.hash), route);
  }
});

test('the status page lives in the hash', () => {
  assert.deepEqual(parseRoute('/', '#/status'), { name: 'status' });
  assert.equal(routeUrl({ name: 'status' }), '/#/status');
});
