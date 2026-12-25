import assert from 'node:assert/strict';
import test from 'node:test';

import { observeTmuxInputActivity } from '@/modules/providers/services/tmux-input-occurrence.service.js';

test('shares a stable INPUT occurrence between receipt and transcript observers', () => {
  const identity = {
    provider: 'codex',
    providerSessionId: `cross-producer-${Date.now()}`,
  };

  observeTmuxInputActivity(identity, 'receipt', false);
  const receiptOccurrence = observeTmuxInputActivity(identity, 'receipt', true);
  // The transcript's delayed RUN snapshot is stale; it must join the current
  // occurrence rather than advancing the sequence.
  observeTmuxInputActivity(identity, 'transcript', false);
  const transcriptOccurrence = observeTmuxInputActivity(identity, 'transcript', true);
  assert.ok(receiptOccurrence);
  assert.equal(transcriptOccurrence, receiptOccurrence);

  observeTmuxInputActivity(identity, 'receipt', false);
  // Both observers see the real next RUN; only the first transition advances.
  observeTmuxInputActivity(identity, 'transcript', false);
  const nextReceiptOccurrence = observeTmuxInputActivity(identity, 'receipt', true);
  const nextTranscriptOccurrence = observeTmuxInputActivity(identity, 'transcript', true);
  assert.ok(nextReceiptOccurrence);
  assert.notEqual(nextReceiptOccurrence, receiptOccurrence);
  assert.equal(nextTranscriptOccurrence, nextReceiptOccurrence);
});
