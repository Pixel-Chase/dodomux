// Service Worker for DodoMux PWA
const CACHE_NAME = 'dodomux-v2-__DODOMUX_RUNNING_VERSION__';
const urlsToCache = ['/manifest.json'];
const ACTIVATE_MESSAGE = 'dodomux:activate';

// Only the production build output (`/assets/<name>-<hash>.<ext>`) never changes
// under the same URL, so only it may be served from the cache first. A dev
// server serves source files such as `/src/assets/fonts/…` at fixed URLs:
// caching those first would keep an old icon font forever.
function isImmutableBuildAsset(url) {
  try {
    return new URL(url, self.location.origin).pathname.startsWith('/assets/');
  } catch {
    return false;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(urlsToCache))
  );
});

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>DodoMux Offline</title>
  <script>
    (function () {
      var stored = null;
      try { stored = window.localStorage.getItem('dodomux.theme'); } catch (_) {}
      var theme = stored === 'light' || stored === 'dark' ? stored : null;
      if (!theme) {
        theme = window.matchMedia && !window.matchMedia('(prefers-color-scheme: dark)').matches ? 'light' : 'dark';
      }
      document.documentElement.dataset.theme = theme;
    })();
  </script>
  <style>
    :root {
      color-scheme: dark;
      --canvas: #0b1220; --surface: #111c2e; --line: rgba(39, 64, 95, 0.55);
      --ink: #e6fffb; --body: #b9d7e3; --muted: #7da6b8; --mint: #57f1db;
      --pending: #fbbf24; --pending-glow: rgba(251, 191, 36, 0.6);
      --button: #2dd4bf; --button-text: #003731;
    }
    :root[data-theme='light'] {
      color-scheme: light;
      --canvas: #f6fafb; --surface: #ffffff; --line: #d5e3e6;
      --ink: #1a2e35; --body: #3f5a63; --muted: #66818a; --mint: #0c6a84;
      --pending: #f59e0b; --pending-glow: rgba(245, 158, 11, 0.45);
      --button: #0e7490; --button-text: #ffffff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: var(--canvas);
      color: var(--body);
      font-family: system-ui, -apple-system, 'PingFang SC', 'Noto Sans SC', sans-serif;
    }
    .card {
      width: 100%;
      max-width: 400px;
      background: var(--surface);
      border-radius: 20px;
      padding: 28px 24px;
      text-align: center;
      border: 1px solid var(--line);
    }
    .dot {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: var(--pending);
      margin-bottom: 12px;
      box-shadow: 0 0 12px var(--pending-glow);
    }
    h1 {
      margin: 0 0 10px;
      font-size: 20px;
      color: var(--ink);
    }
    p {
      margin: 0 0 18px;
      font-size: 14px;
      line-height: 1.6;
      color: var(--muted);
    }
    .status {
      font-size: 12px;
      color: var(--mint);
      margin-bottom: 18px;
      min-height: 18px;
    }
    button {
      width: 100%;
      height: 46px;
      border: 0;
      border-radius: 14px;
      background: var(--button);
      color: var(--button-text);
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    button:active { transform: scale(0.98); }
    button:disabled { opacity: 0.6; cursor: default; }
  </style>
</head>
<body>
  <main class="card">
    <span class="dot" aria-hidden="true"></span>
    <h1 id="t-title">DodoMux Tunnel Offline</h1>
    <p id="t-body">Waiting for HTTPS / WSS connection to reconnect. Your background tmux tasks continue running safely.</p>
    <div class="status" id="t-status" role="status"></div>
    <button type="button" id="retry-btn">Retry now</button>
  </main>
  <script>
    (function () {
      var stored = null;
      try {
        stored = window.localStorage.getItem('dodomux_locale');
      } catch (_) {
        stored = null;
      }
      var zh = stored === 'zh';
      document.documentElement.lang = zh ? 'zh-CN' : 'en';
      var titleEl = document.getElementById('t-title');
      var bodyEl = document.getElementById('t-body');
      var statusEl = document.getElementById('t-status');
      var btn = document.getElementById('retry-btn');
      if (zh) {
        document.title = 'DodoMux 离线';
        titleEl.textContent = 'DodoMux 连接暂时离线';
        bodyEl.textContent = '正在等待 HTTPS / WSS 隧道恢复。你机器上后台运行的 tmux 会话不受任何影响。';
        btn.textContent = '立即重试';
      }
      var delay = 2000;
      var timer = null;
      var probing = false;
      function probe() {
        if (probing) return;
        probing = true;
        btn.disabled = true;
        statusEl.textContent = zh ? '正在探测服务器连通性…' : 'Checking server reachability…';
        fetch('/health', { cache: 'no-store' })
          .then(function (res) {
            if (res && res.ok) {
              statusEl.textContent = zh ? '连接已恢复，正在重新加载…' : 'Back online, reloading…';
              window.location.reload();
              return;
            }
            throw new Error('unhealthy');
          })
          .catch(function () {
            probing = false;
            btn.disabled = false;
            statusEl.textContent = zh
              ? '暂未恢复，将在 ' + Math.round(delay / 1000) + ' 秒后自动重试'
              : 'Still offline — retrying in ' + Math.round(delay / 1000) + 's';
            if (timer) clearTimeout(timer);
            timer = setTimeout(probe, delay);
            delay = Math.min(15000, delay * 2);
          });
      }
      btn.addEventListener('click', function () {
        delay = 2000;
        if (timer) clearTimeout(timer);
        probe();
      });
      window.addEventListener('online', function () {
        delay = 2000;
        if (timer) clearTimeout(timer);
        probe();
      });
      timer = setTimeout(probe, delay);
    })();
  </script>
</body>
</html>`;

self.addEventListener('fetch', (event) => {
  const url = event.request.url;
  if (url.includes('/api/') || url.includes('/ws') || url.includes('/shell')) {
    return;
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() =>
        new Response(OFFLINE_HTML, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        })
      )
    );
    return;
  }

  if (isImmutableBuildAsset(url)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          const contentType = response.headers.get('content-type') || '';
          const isCacheable =
            response.ok && response.status === 200 && !contentType.includes('text/html');
          if (isCacheable) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        });
      })
    );
    return;
  }

  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});

self.addEventListener('message', (event) => {
  if (event.data === ACTIVATE_MESSAGE) {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name))
        )
      )
      // The cache name only changes with the release, so also drop what an older
      // worker cached first but should not have (dev-server source assets).
      .then(() => caches.open(CACHE_NAME))
      .then((cache) =>
        cache.keys().then((requests) =>
          Promise.all(
            requests
              .filter((request) => {
                const path = new URL(request.url, self.location.origin).pathname;
                return !isImmutableBuildAsset(request.url) && !urlsToCache.includes(path);
              })
              .map((request) => cache.delete(request))
          )
        )
      )
      .then(() => self.clients.claim())
  );
});

const MAX_NOTIFICATION_TITLE_LENGTH = 256;

function notificationTitle(value) {
  return typeof value === 'string' && value.trim() && value.length <= MAX_NOTIFICATION_TITLE_LENGTH
    ? value
    : 'DodoMux';
}

function navigationHref(navigation) {
  if (!navigation || typeof navigation.href !== 'string' || !navigation.href.startsWith('/')) {
    return null;
  }
  try {
    const url = new URL(navigation.href, self.location.origin);
    return url.origin === self.location.origin ? navigation.href : null;
  } catch {
    return null;
  }
}

function isSameOriginClient(client) {
  try {
    return new URL(client.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

function focusClientOrOpen(target, onFocused) {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
    const client = clientList.find(isSameOriginClient);
    if (client) {
      await client.focus();
      return onFocused(client);
    }
    return self.clients.openWindow(target);
  });
}

function clientMatchesSessionHref(client, href) {
  if (!href.startsWith('/session/')) return false;
  try {
    const url = new URL(client.url);
    return url.origin === self.location.origin && url.pathname === new URL(href, self.location.origin).pathname;
  } catch {
    return false;
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

self.addEventListener('push', (event) => {
  let payload;
  try {
    payload = event.data?.json() ?? {};
  } catch {
    payload = { title: 'DodoMux', body: event.data.text() };
  }

  // The server puts the pane's in-app link in `navigation`. data.sessionId is a
  // transcript id, not the phone's session id, so it is never turned into a link.
  const nav = navigationHref(payload.navigation) || '/';
  const title = notificationTitle(payload.title);
  const body = typeof payload.body === 'string' ? payload.body : '';
  const code = typeof payload.data?.code === 'string' ? payload.data.code : '';
  const isTestPush = code === 'push.test';
  const options = {
    body,
    icon: '/logo-256.png',
    badge: '/logo-128.png',
    data: {
      ...(payload.data || {}),
      navigation: { href: nav }
    },
    tag: payload.tag || payload.data?.tag || 'dodomux-agent-alert',
    renotify: true
  };

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);

      // The server counts the sessions waiting for the user.
      if (!isTestPush && Number.isInteger(payload.badgeCount) && payload.badgeCount >= 0) {
        try {
          if (payload.badgeCount > 0) await self.navigator?.setAppBadge?.(payload.badgeCount);
          else await self.navigator?.clearAppBadge?.();
        } catch {
          // Ignore unsupported badging environments.
        }
      }

      if (!isTestPush && nav.startsWith('/session/')) {
        try {
          const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          const activeOnSameSession = clientList.find(
            (client) => client.visibilityState === 'visible' && clientMatchesSessionHref(client, nav),
          );
          activeOnSameSession?.postMessage({
            type: 'push:foreground',
            urlPath: nav,
          });
        } catch {
          return;
        }
      }
    })(),
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        let subscription = event.newSubscription || null;
        if (!subscription) {
          let applicationServerKey = event.oldSubscription?.options?.applicationServerKey || null;
          if (!applicationServerKey) {
            const keyRes = await fetch('/api/settings/push/vapid-public-key', { credentials: 'include' });
            if (!keyRes.ok) return;
            const keyData = await keyRes.json();
            if (typeof keyData?.publicKey !== 'string' || !keyData.publicKey) return;
            applicationServerKey = urlBase64ToUint8Array(keyData.publicKey);
          }
          subscription = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey,
          });
        }
        if (!subscription) return;
        await fetch('/api/settings/push/register', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(subscription.toJSON()),
        });
      } catch {
        // Silent fallback: the next foreground visit can still resync subscription.
      }
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const href = navigationHref(event.notification.data?.navigation) || '/';
  const sessionMatch = new URL(href, self.location.origin).pathname.match(/^\/session\/([^/?#]+)$/);
  const sessionId = sessionMatch ? decodeURIComponent(sessionMatch[1]) : null;

  event.waitUntil(
    focusClientOrOpen(href, (client) => {
      client.postMessage({
        type: 'notification:navigate',
        sessionId,
        urlPath: href
      });
      try {
        return Promise.resolve(client.navigate(href)).catch(() => undefined);
      } catch {
        return Promise.resolve();
      }
    })
  );
});
