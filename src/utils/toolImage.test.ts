import assert from 'node:assert/strict';
import test from 'node:test';

import { codexImageUrl, toolImageUrl, userMessageImageUrl } from './toolImage';

test('tool and user message image URLs escape session, tool and message ids', () => {
  assert.equal(
    toolImageUrl('dodo:%1/x', 'toolu_01AbC', 0),
    '/api/dodo/sessions/dodo%3A%251%2Fx/tool-images/toolu_01AbC/0',
  );
  assert.equal(toolImageUrl('s1', 'call/../x', 2), '/api/dodo/sessions/s1/tool-images/call%2F..%2Fx/2');
  assert.equal(
    userMessageImageUrl('dodo:%1/x', 'msg_1:text', 1),
    '/api/dodo/sessions/dodo%3A%251%2Fx/message-images/msg_1%3Atext/1',
  );
});

test('Codex task image URLs pass turn/item compound ids in query parameters without encoded path slashes', () => {
  const threadId = '00000000-0000-4000-8000-000000000001';
  assert.equal(
    codexImageUrl(threadId, 'turn-1/msg&2', 'markdown', 11000),
    '/api/dodo/codex-tasks/' + threadId + '/item-image?kind=markdown&item=turn-1%2Fmsg%262&index=11000',
  );
  assert.equal(
    userMessageImageUrl(threadId, 'turn-1/msg-2', 0, 'codex'),
    `/api/dodo/codex-tasks/${threadId}/item-image?kind=user&item=turn-1%2Fmsg-2&index=0`,
  );
  assert.equal(
    toolImageUrl(threadId, 'turn-1/call-9', 1, 'codex'),
    `/api/dodo/codex-tasks/${threadId}/item-image?kind=tool&item=turn-1%2Fcall-9&index=1`,
  );
  assert.equal(
    toolImageUrl(threadId, 'turn-1/call-9', 1, 'codex', true),
    `/api/dodo/codex-tasks/${threadId}/item-image?kind=recorded&item=turn-1%2Fcall-9&index=1`,
  );
});
