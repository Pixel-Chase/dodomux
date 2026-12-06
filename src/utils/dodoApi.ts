export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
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
