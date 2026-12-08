import assert from 'node:assert/strict';
import test from 'node:test';

import { en, type MessageKey } from '../i18n/messages/en';
import { zh } from '../i18n/messages/zh';

import { mapApiErrorKey, resolveApiError } from './apiError';

const tZh = (key: MessageKey) => zh[key];
const tEn = (key: MessageKey) => en[key];

test('mapApiErrorKey maps known backend codes and ignores unknown ones', () => {
  assert.equal(mapApiErrorKey('PUSH_TEST_RATE_LIMITED'), 'apiErr.pushTestRateLimited');
  assert.equal(mapApiErrorKey('TMUX_PANE_GENERATION_MISMATCH'), 'apiErr.paneChanged');
  assert.equal(mapApiErrorKey('MODEL_SWITCH_BUSY'), 'apiErr.modelSwitchBusy');
  assert.equal(mapApiErrorKey('UNKNOWN_ERROR_CODE'), null);
  assert.equal(mapApiErrorKey(undefined), null);
});

test('resolveApiError prefers mapped code translations and falls back without leaking English messages', () => {
  const rateLimited = Object.assign(new Error('Please wait a few seconds'), {
    code: 'PUSH_TEST_RATE_LIMITED',
    status: 429,
  });
  assert.equal(resolveApiError(rateLimited, tZh, 'settings.push.testFailed'), zh['apiErr.pushTestRateLimited']);
  assert.equal(resolveApiError(rateLimited, tEn, 'settings.push.testFailed'), en['apiErr.pushTestRateLimited']);

  const rawEnglish = new Error('Internal English server message');
  assert.equal(resolveApiError(rawEnglish, tZh, 'convo.err.send'), zh['convo.err.send']);
  assert.equal(resolveApiError(rawEnglish, tEn, 'convo.err.send'), en['convo.err.send']);
});
