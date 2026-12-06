import assert from 'node:assert/strict';
import test from 'node:test';

import { toolImageUrl, userMessageImageUrl } from './toolImage';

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
