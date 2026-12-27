import type { CompletionNotificationDevice, CompletionNotificationStatus } from '../../shared/completion-notifications';

/**
 * Web Push on this device. The browser's own push subscription is the source
 * of truth for the switch: it is on only while the browser holds a
 * subscription and notification permission is granted.
 */

export type PushApi = <T>(path: string, init?: RequestInit) => Promise<T>;

type SubscriptionLike = {
  endpoint: string;
  options?: { applicationServerKey?: ArrayBuffer | null };
  toJSON(): unknown;
  unsubscribe(): Promise<boolean>;
};

export type PushRegistrationLike = {
  pushManager: {
    getSubscription(): Promise<SubscriptionLike | null>;
    subscribe(options: { userVisibleOnly: boolean; applicationServerKey: BufferSource }): Promise<SubscriptionLike>;
  };
};

export function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function sameKey(current: ArrayBuffer | null | undefined, expected: Uint8Array): boolean {
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === expected.length && bytes.every((value, index) => value === expected[index]);
}

export type PushState = { endpoint: string; device: CompletionNotificationDevice | null };

export async function getPushEndpoint(registration: PushRegistrationLike, permission: NotificationPermission) {
  if (permission !== 'granted') return null;
  return (await registration.pushManager.getSubscription())?.endpoint ?? null;
}

export async function readPushDevice(api: PushApi, endpoint: string, signal: AbortSignal): Promise<CompletionNotificationDevice> {
  const { device } = await api<CompletionNotificationStatus>('/api/settings/completion-notifications/status', {
    method: 'POST', body: JSON.stringify({ deviceEndpoint: endpoint, descriptors: [] }), signal,
  });
  if (!device || device.reason === 'device_endpoint_missing') throw new Error('Push registration could not be checked.');
  return device;
}

async function registerPush(subscription: SubscriptionLike, api: PushApi, mode: 'subscribe' | 'register', signal?: AbortSignal) {
  const result = await api<{ success: boolean; device: CompletionNotificationDevice }>('/api/settings/push/' + mode, {
    method: 'POST', body: JSON.stringify(subscription.toJSON()), signal,
  });
  if (!result.success || !result.device?.registered) throw new Error('Push registration was not confirmed.');
  return { endpoint: subscription.endpoint, device: result.device };
}

export async function syncExistingPush(
  registration: PushRegistrationLike,
  api: PushApi,
  permission: NotificationPermission,
  signal: AbortSignal,
  endpoint: string,
): Promise<PushState | null> {
  if (permission !== 'granted' || signal.aborted) return null;
  const { publicKey } = await api<{ publicKey: string }>('/api/settings/push/vapid-public-key', { signal });
  const subscription = await registration.pushManager.getSubscription();
  if (subscription?.endpoint !== endpoint || signal.aborted || !sameKey(subscription.options?.applicationServerKey, urlBase64ToUint8Array(publicKey))) {
    return null;
  }
  return registerPush(subscription, api, 'register', signal);
}

/**
 * Subscribes this device and registers it with the server. A subscription made
 * for another server key (for example after the server's keys were reset)
 * is replaced, because the push service would reject the server's messages.
 */
export async function enablePush(registration: PushRegistrationLike, api: PushApi, mode: 'subscribe' | 'register' = 'subscribe'): Promise<PushState> {
  const { publicKey } = await api<{ publicKey: string }>('/api/settings/push/vapid-public-key');
  const serverKey = urlBase64ToUint8Array(publicKey);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !sameKey(subscription.options?.applicationServerKey, serverKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: serverKey,
  });
  return registerPush(subscription, api, mode);
}

/**
 * Stops push notifications to this device: the server forgets the endpoint and
 * the browser drops the subscription. Either step alone already stops delivery
 * (the server removes an endpoint the push service reports as gone), so a
 * failed server call does not keep the device subscribed.
 */
export async function disablePush(registration: PushRegistrationLike, api: PushApi): Promise<void> {
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;
  try {
    await api('/api/settings/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    });
  } catch {
    // The browser unsubscribe below still stops delivery.
  }
  if (!(await subscription.unsubscribe())) {
    throw new Error('The browser did not remove the push subscription.');
  }
}
