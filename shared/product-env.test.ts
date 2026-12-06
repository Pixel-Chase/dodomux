import test from 'node:test';
import assert from 'node:assert/strict';

import { readProductEnv } from './product-env.js';

test('a product setting is read under the DODOMUX_ prefix', () => {
  assert.equal(readProductEnv('TMUX_SOCKETS', { DODOMUX_TMUX_SOCKETS: '[]' }), '[]');
  assert.equal(readProductEnv('TMUX_SOCKETS', {}), undefined);
});

test('a setting from before the rename still applies until the current name is set', () => {
  assert.equal(readProductEnv('LIVE_NOTIFY', { CHATMUX_LIVE_NOTIFY: '0' }), '0');
  assert.equal(readProductEnv('LIVE_NOTIFY', { CHATMUX_LIVE_NOTIFY: '0', DODOMUX_LIVE_NOTIFY: '1' }), '1');
  // Set but empty is still a choice: it does not fall back.
  assert.equal(readProductEnv('LIVE_NOTIFY', { CHATMUX_LIVE_NOTIFY: '0', DODOMUX_LIVE_NOTIFY: '' }), '');
});
