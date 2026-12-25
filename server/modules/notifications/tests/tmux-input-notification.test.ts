import assert from 'node:assert/strict';
import test from 'node:test';

import {
  notifyTmuxInputRequiredIfWatched,
  tmuxInputNotificationsEnabled,
} from '@/modules/notifications/services/tmux-input-notification.service.js';

test('DODOMUX_LIVE_NOTIFY=0 disables the receipt INPUT notification producer', () => {
  const previous = process.env.DODOMUX_LIVE_NOTIFY;
  try {
    process.env.DODOMUX_LIVE_NOTIFY = '0';
    assert.equal(tmuxInputNotificationsEnabled(), false);
    assert.doesNotThrow(() => notifyTmuxInputRequiredIfWatched(null as never, 'receipt-occurrence'));
    process.env.DODOMUX_LIVE_NOTIFY = '1';
    assert.equal(tmuxInputNotificationsEnabled(), true);
  } finally {
    if (previous === undefined) delete process.env.DODOMUX_LIVE_NOTIFY;
    else process.env.DODOMUX_LIVE_NOTIFY = previous;
  }
});
