type RequestObserver = (write: boolean, ms: number, status: number) => void;
let observer: RequestObserver | undefined;

export function observeConversationRequests(next: RequestObserver) {
  observer = next;
  return () => { if (observer === next) observer = undefined; };
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const report = observer;
  if (!report || !/^\/api\/dodo\/(?:sessions|codex-tasks)\/[^/?]+(?:\?|$|\/(?:send|messages|detail)(?:\?|$))/.test(path)) {
    return request<T>(path, init);
  }
  const start = performance.now();
  const write = (init.method ?? 'GET') !== 'GET';
  let status = 0;
  const slow = window.setTimeout(() => {
    if (observer === report) report(write, 5000, -1);
  }, 5000);
  try {
    return await request<T>(path, init, code => { status = code; });
  } finally {
    window.clearTimeout(slow);
    if (observer === report && !init.signal?.aborted) report(write, Math.round(performance.now() - start), status);
  }
}

async function request<T>(
  path: string,
  init: RequestInit,
  onResponse?: (status: number) => void,
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  onResponse?.(response.status);
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await response.json()
    : { error: await response.text() };

  if (!response.ok) {
    const err = new Error(
      (data && typeof data.error === 'string' && data.error) ||
        `Request failed (${response.status})`,
    ) as Error & { status?: number; code?: string; otherPanes?: number; payload?: Record<string, unknown> };
    err.status = response.status;
    err.code = data?.code ?? (typeof data?.error === 'string' ? data.error : undefined);
    if (typeof data?.otherPanes === 'number') {
      err.otherPanes = data.otherPanes;
    }
    if (data && typeof data === 'object') {
      err.payload = data as Record<string, unknown>;
    }
    throw err;
  }

  return data as T;
}
