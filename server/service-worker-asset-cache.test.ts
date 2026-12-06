import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const ORIGIN = 'http://localhost:3000';

type Listener = (event: unknown) => void;

/** Runs public/sw.js against an in-memory Cache Storage and a fake network. */
async function assetCacheRuntime() {
  const source = (await readFile(new URL('../public/sw.js', import.meta.url), 'utf8'))
    .replaceAll('__DODOMUX_RUNNING_VERSION__', '2.0.0');
  const listeners = new Map<string, Listener>();
  const stores = new Map<string, Map<string, Response>>();
  const fetched: string[] = [];
  let networkBody = 'fresh';

  const keyOf = (request: string | { url: string }) => new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;
  const cacheFor = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name)!;
    return {
      put: async (request: { url: string }, response: Response) => { store.set(keyOf(request), response); },
      match: async (request: { url: string }) => store.get(keyOf(request))?.clone(),
      keys: async () => [...store.keys()].map((url) => ({ url })),
      delete: async (request: { url: string }) => store.delete(keyOf(request)),
      addAll: async (urls: string[]) => {
        for (const url of urls) store.set(keyOf(url), new Response('{}'));
      },
    };
  };
  const caches = {
    open: async (name: string) => cacheFor(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async (request: { url: string }) => {
      for (const store of stores.values()) {
        const hit = store.get(keyOf(request));
        if (hit) return hit.clone();
      }
      return undefined;
    },
  };
  const self = {
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    location: { origin: ORIGIN },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    registration: { showNotification: async () => {} },
  };
  const fetchFake = async (request: { url: string }) => {
    fetched.push(new URL(request.url).pathname);
    return new Response(networkBody, { status: 200, headers: { 'content-type': 'font/woff2' } });
  };
  runInContext(source, createContext({ self, URL, Response, caches, fetch: fetchFake }));

  return {
    fetched,
    stores,
    setNetworkBody: (body: string) => { networkBody = body; },
    seed: async (path: string, body: string) => {
      await (await caches.open('dodomux-v2-2.0.0')).put({ url: `${ORIGIN}${path}` }, new Response(body));
    },
    async get(path: string): Promise<string> {
      let responded: Promise<Response> | undefined;
      listeners.get('fetch')!({
        request: { url: `${ORIGIN}${path}`, mode: 'no-cors' },
        respondWith: (value: Promise<Response>) => { responded = value; },
      });
      assert.ok(responded, `${path} should be answered by the service worker`);
      const response = await responded;
      // Let the background cache.put of a cache-first miss settle.
      await new Promise((resolve) => setImmediate(resolve));
      return response.text();
    },
    async activate() {
      let completion: Promise<unknown> | undefined;
      listeners.get('activate')!({ waitUntil: (value: Promise<unknown>) => { completion = value; } });
      await completion;
    },
  };
}

test('hashed build assets are served from the cache after the first load', async () => {
  const sw = await assetCacheRuntime();
  assert.equal(await sw.get('/assets/material-symbols-D3WO-nSi.woff2'), 'fresh');
  sw.setNetworkBody('changed');
  assert.equal(await sw.get('/assets/material-symbols-D3WO-nSi.woff2'), 'fresh');
  assert.deepEqual(sw.fetched, ['/assets/material-symbols-D3WO-nSi.woff2']);
});

test('dev-server source assets at fixed URLs always come from the network', async () => {
  const sw = await assetCacheRuntime();
  // What an older service worker cached before the icon font was regenerated.
  await sw.seed('/src/assets/fonts/material-symbols.woff2', 'stale font');
  assert.equal(await sw.get('/src/assets/fonts/material-symbols.woff2'), 'fresh');
  sw.setNetworkBody('regenerated font');
  assert.equal(await sw.get('/src/assets/fonts/material-symbols.woff2'), 'regenerated font');
  assert.deepEqual(sw.fetched, ['/src/assets/fonts/material-symbols.woff2', '/src/assets/fonts/material-symbols.woff2']);
});

test('activation drops cached entries that are not immutable build assets', async () => {
  const sw = await assetCacheRuntime();
  await sw.seed('/src/assets/fonts/material-symbols.woff2', 'stale font');
  await sw.seed('/assets/index-Bv3Fv56m.js', 'built');
  await sw.seed('/manifest.json', '{}');
  await sw.activate();
  const kept = [...(sw.stores.get('dodomux-v2-2.0.0')?.keys() ?? [])].map((url) => new URL(url).pathname).sort();
  assert.deepEqual(kept, ['/assets/index-Bv3Fv56m.js', '/manifest.json']);
});
