import test from 'node:test';
import assert from 'node:assert/strict';

import {
  disablePush,
  enablePush,
  getPushEndpoint,
  readPushDevice,
  syncExistingPush,
  urlBase64ToUint8Array,
  type PushApi,
  type PushRegistrationLike,
} from './pushSubscription';

const SERVER_KEY = 'BPm1zDj0ePTe1u8xKQ0SU7AJR9v1vKnD9Yv2f3vT3cQ';

function fakeDevice(options: { existingKey?: Uint8Array; unsubscribeResult?: boolean } = {}) {
  const log: string[] = [];
  const makeSubscription = (endpoint: string, key: Uint8Array) => ({
    endpoint,
    options: { applicationServerKey: key.buffer.slice(0) as ArrayBuffer },
    toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => {
      log.push(`browser-unsubscribe ${endpoint}`);
      current = null;
      return options.unsubscribeResult ?? true;
    },
  });
  let current: ReturnType<typeof makeSubscription> | null = options.existingKey
    ? makeSubscription('https://push.example/old', options.existingKey)
    : null;
  const registration: PushRegistrationLike = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: async ({ applicationServerKey }) => {
        log.push('browser-subscribe');
        current = makeSubscription('https://push.example/new', new Uint8Array(applicationServerKey as Uint8Array));
        return current;
      },
    },
  };
  return { registration, log, current: () => current };
}

const registered = { supported: true, registered: true, setupRequired: false, reason: null };
const endpoint = 'https://push.example/old';

function fakeApi(log: string[], failPaths: string[] = []): PushApi {
  return (async (path: string, init?: RequestInit) => {
    log.push(`api ${path}${init?.body ? ` ${init.body}` : ''}`);
    if (failPaths.includes(path)) throw new Error('offline');
    if (path.endsWith('vapid-public-key')) return { publicKey: SERVER_KEY };
    return { success: true, device: registered };
  }) as PushApi;
}

test('device status checks only the current endpoint without requiring pane discovery', async () => {
  const log: string[] = [];
  const device = await readPushDevice(fakeApi(log), endpoint, new AbortController().signal);
  assert.deepEqual(device, registered);
  assert.deepEqual(log, ['api /api/settings/completion-notifications/status {"deviceEndpoint":"https://push.example/old","descriptors":[]}']);
});

test('resync does not claim success without a confirmed registration', async () => {
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  const api = (async (path: string) => path.endsWith('vapid-public-key') ? { publicKey: SERVER_KEY } : {
    success: true, device: { ...registered, registered: false, reason: 'endpoint_not_registered' },
  }) as PushApi;
  await assert.rejects(enablePush(device.registration, api, 'register'), /not confirmed/);
});

test('automatic sync discards a check for a previously selected endpoint', async () => {
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  const synced = await syncExistingPush(device.registration, fakeApi(device.log), 'granted', new AbortController().signal, 'https://push.example/stale');
  assert.equal(synced, null);
  assert.deepEqual(device.log, ['api /api/settings/push/vapid-public-key']);
});

test('the switch reflects the browser subscription and the permission', async () => {
  const subscribed = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  assert.equal(await getPushEndpoint(subscribed.registration, 'granted'), endpoint);
  assert.equal(await getPushEndpoint(subscribed.registration, 'denied'), null);
  assert.equal(await getPushEndpoint(fakeDevice().registration, 'granted'), null);
});

test('sync restores an existing endpoint without subscribing or changing notification preferences', async () => {
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  const controller = new AbortController();
  const synced = await syncExistingPush(device.registration, fakeApi(device.log), 'granted', controller.signal, endpoint);
  assert.deepEqual(synced, { endpoint, device: registered });
  assert.deepEqual(device.log, [
    'api /api/settings/push/vapid-public-key',
    'api /api/settings/push/register {"endpoint":"https://push.example/old","keys":{"p256dh":"p","auth":"a"}}',
  ]);
});

test('sync never recreates a missing subscription, changes its key, or overrides revoked permission', async () => {
  const controller = new AbortController();
  for (const device of [fakeDevice(), fakeDevice({ existingKey: new Uint8Array([1]) })]) {
    assert.equal(await syncExistingPush(device.registration, fakeApi(device.log), 'granted', controller.signal, endpoint), null);
    assert.deepEqual(device.log, ['api /api/settings/push/vapid-public-key']);
  }
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  assert.equal(await syncExistingPush(device.registration, fakeApi(device.log), 'denied', controller.signal, endpoint), null);
  const pending = syncExistingPush(device.registration, fakeApi(device.log), 'granted', controller.signal, endpoint);
  controller.abort();
  assert.equal(await pending, null);
  assert.deepEqual(device.log, ['api /api/settings/push/vapid-public-key']);
});

test('turning push off unregisters the endpoint on the server and in the browser', async () => {
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  await disablePush(device.registration, fakeApi(device.log));
  assert.deepEqual(device.log, [
    'api /api/settings/push/unsubscribe {"endpoint":"https://push.example/old"}',
    'browser-unsubscribe https://push.example/old',
  ]);
  assert.equal(device.current(), null);
  assert.equal(await getPushEndpoint(device.registration, 'granted'), null);
});

test('turning push off still drops the browser subscription when the server is unreachable', async () => {
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  await disablePush(device.registration, fakeApi(device.log, ['/api/settings/push/unsubscribe']));
  assert.equal(device.current(), null);
});

test('turning push off reports a browser that keeps the subscription', async () => {
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY), unsubscribeResult: false });
  await assert.rejects(disablePush(device.registration, fakeApi(device.log)), /did not remove/);
});

test('turning push on subscribes once and registers the subscription', async () => {
  const device = fakeDevice();
  const enabled = await enablePush(device.registration, fakeApi(device.log));
  assert.deepEqual(enabled, { endpoint: 'https://push.example/new', device: registered });
  assert.deepEqual(device.log, [
    'api /api/settings/push/vapid-public-key',
    'browser-subscribe',
    'api /api/settings/push/subscribe {"endpoint":"https://push.example/new","keys":{"p256dh":"p","auth":"a"}}',
  ]);

  // Turning it on again reuses the subscription.
  device.log.length = 0;
  await enablePush(device.registration, fakeApi(device.log));
  assert.ok(!device.log.includes('browser-subscribe'));
});

test('a subscription made for another server key is replaced', async () => {
  const device = fakeDevice({ existingKey: new Uint8Array([1, 2, 3]) });
  await enablePush(device.registration, fakeApi(device.log));
  assert.deepEqual(device.log.slice(1, 3), ['browser-unsubscribe https://push.example/old', 'browser-subscribe']);
  assert.equal(device.current()?.endpoint, 'https://push.example/new');
});

test('manual resync leaves the global notification policy alone', async () => {
  const device = fakeDevice({ existingKey: urlBase64ToUint8Array(SERVER_KEY) });
  const synced = await enablePush(device.registration, fakeApi(device.log), 'register');
  assert.deepEqual(synced, { endpoint, device: registered });
  assert.deepEqual(device.log, [
    'api /api/settings/push/vapid-public-key',
    'api /api/settings/push/register {"endpoint":"https://push.example/old","keys":{"p256dh":"p","auth":"a"}}',
  ]);
});
