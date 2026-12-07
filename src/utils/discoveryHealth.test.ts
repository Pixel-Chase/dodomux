import test from 'node:test';
import assert from 'node:assert/strict';

import {
  discoveryNoticeFor,
  INITIAL_DISCOVERY_HEALTH,
  nextDiscoveryHealth,
  SUSTAINED_DISCOVERY_FAILURE_MS,
  terminalListBody,
} from './discoveryHealth';

test('failed scans become a sustained notice after a while, and one success clears them', () => {
  let health = nextDiscoveryHealth(INITIAL_DISCOVERY_HEALTH, false, 1_000);
  assert.equal(discoveryNoticeFor(health), 'none');

  health = nextDiscoveryHealth(health, true, 2_000);
  assert.equal(discoveryNoticeFor(health), 'unknown');
  health = nextDiscoveryHealth(health, true, 2_000 + SUSTAINED_DISCOVERY_FAILURE_MS - 1);
  assert.equal(health.unknownSinceMs, 2_000, 'the run keeps its first failure time');
  assert.equal(discoveryNoticeFor(health), 'unknown');
  health = nextDiscoveryHealth(health, true, 2_000 + SUSTAINED_DISCOVERY_FAILURE_MS);
  assert.equal(discoveryNoticeFor(health), 'sustained');

  health = nextDiscoveryHealth(health, false, 40_000);
  assert.equal(discoveryNoticeFor(health), 'none');
  health = nextDiscoveryHealth(health, true, 41_000);
  assert.equal(discoveryNoticeFor(health), 'unknown', 'a new failure starts a new run');
});

test('an unreadable tmux with no known session is not shown as an empty list', () => {
  const body = (notice: 'none' | 'unknown' | 'sustained', knownCount: number, visibleCount: number, loaded = true) => (
    terminalListBody({ loaded, notice, knownCount, visibleCount })
  );
  assert.equal(body('none', 0, 0, false), 'loading');
  assert.equal(body('none', 0, 0), 'empty');
  assert.equal(body('unknown', 0, 0), 'unknown');
  assert.equal(body('sustained', 0, 0), 'unknown');
  assert.equal(body('unknown', 2, 2), 'rows', 'last known sessions stay listed');
  assert.equal(body('unknown', 2, 0), 'empty', 'a filter that hides every known session');
});
