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

/** Whether this device currently receives push notifications. */
export async function isPushActive(
  registration: PushRegistrationLike,
  permission: NotificationPermission,
): Promise<boolean> {
  if (permission !== 'granted') return false;
  return (await registration.pushManager.getSubscription()) !== null;
}

export async function syncExistingPush(
  registration: PushRegistrationLike,
  api: PushApi,
  permission: NotificationPermission,
  signal: AbortSignal,
): Promise<boolean> {
  if (permission !== 'granted' || signal.aborted) return false;
  const { publicKey } = await api<{ publicKey: string }>('/api/settings/push/vapid-public-key', { signal });
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription || signal.aborted || !sameKey(subscription.options?.applicationServerKey, urlBase64ToUint8Array(publicKey))) {
    return false;
  }
  await api('/api/settings/push/register', {
    method: 'POST',
    body: JSON.stringify(subscription.toJSON()),
    signal,
  });
  return true;
}

/**
 * Subscribes this device and registers it with the server. A subscription made
 * for another server key (for example after the server's keys were reset)
 * is replaced, because the push service would reject the server's messages.
 */
export async function enablePush(registration: PushRegistrationLike, api: PushApi, mode: 'subscribe' | 'register' = 'subscribe'): Promise<void> {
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
  await api('/api/settings/push/' + mode, {
    method: 'POST',
    body: JSON.stringify(subscription.toJSON()),
  });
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
