import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-routes-')), 'db.sqlite');
const { AppError } = await import('../shared/utils.js');
const { createDodoTakeoverRouter } = await import('../routes/dodo-takeover.js');
const { dodoSessionId } = await import('../modules/dodo/session-id.js');
const { createVerifiedTmuxActionTarget } = await import('../modules/providers/services/tmux-fresh-verifier.service.js');

type Deps = NonNullable<Parameters<typeof createDodoTakeoverRouter>[0]>;
type Pane = { socketPath: string; sessionId: string; windowId: string; paneId: string };

const paneA: Pane = { socketPath: '/tmp/dodo-test.sock', sessionId: '$1', windowId: '@1', paneId: '%1' };
const paneB: Pane = { socketPath: '/tmp/dodo-test.sock', sessionId: '$2', windowId: '@2', paneId: '%2' };
const generation = { pid: 4242, startedAtMs: 1_700_000_000_000 };
const idA = dodoSessionId(paneA);
const idB = dodoSessionId(paneB);

function discovered(tmux: Pane) {
  return { tmuxName: `work-${tmux.paneId.slice(1)}`, tmux, kind: 'claude' as const, cwd: '/srv/project', agentPid: generation.pid, startedAtMs: generation.startedAtMs };
}

/** A router over fake panes that records every host read and every key sent. */
async function fixture(t: test.TestContext, overrides: Partial<Deps> = {}) {
  const calls = { discover: 0, captures: [] as string[], sent: [] as string[] };
  const deps: Partial<Deps> = {
    isHostTmuxAvailable: async () => true,
    discover: async () => {
      calls.discover += 1;
      return { ok: true, sessions: [discovered(paneA), discovered(paneB)] };
    },
    assertFreshTarget: (async (tmux: unknown, process: unknown) => {
      const pane = tmux as Pane;
      const { pid, startedAtMs } = (process ?? {}) as Partial<typeof generation>;
      if (!pane?.paneId || pid !== generation.pid || startedAtMs !== generation.startedAtMs) {
        throw Object.assign(new Error('The selected tmux pane now belongs to a different agent process.'), {
          statusCode: 409, code: 'TMUX_PROCESS_GENERATION_MISMATCH',
        });
      }
      return createVerifiedTmuxActionTarget(pane, generation, 'claude', 'work');
    }) as Deps['assertFreshTarget'],
    capturePane: (async (target: { tmux: Pane }) => {
      calls.captures.push(target.tmux.paneId);
      return `screen of ${target.tmux.paneId}`;
    }) as Deps['capturePane'],
    readWindowSize: async () => ({ cols: 120, rows: 40 }),
    readClaudeStatus: async () => null,
    sendText: (async (target: { tmux: Pane }, text: string) => { calls.sent.push(`${target.tmux.paneId}:text:${text}`); }) as Deps['sendText'],
    sendRawInput: (async (target: { tmux: Pane }) => { calls.sent.push(`${target.tmux.paneId}:raw`); }) as Deps['sendRawInput'],
    // Never start the real Claude Code: without a list, the fallback aliases apply.
    claudeModels: {
      get: async () => ({ source: 'fallback', claudeVersion: null, fetchedAt: null, models: [] }),
      noteObservedModel: () => {},
    },
    ...overrides,
  };
  const app = express();
  app.use(express.json());
  app.use('/api/dodo', createDodoTakeoverRouter(deps));
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dodo`;
  const request = async (pathname: string, body?: unknown) => {
    const response = await fetch(`${base}${pathname}`, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { calls, request, base };
}

test('session discovery never captures a screen', async (t) => {
  const { calls, request } = await fixture(t);
  const list = await request('/sessions');
  assert.equal(list.status, 200);
  assert.equal(list.body.discovery, 'ok');
  assert.deepEqual((list.body.sessions as Array<{ id: string }>).map((session) => session.id), [idA, idB]);
  assert.equal(calls.discover, 1);
  assert.deepEqual(calls.captures, []);
});

test('a Codex pane is a terminal: no transcript, no structured action, raw input only', async (t) => {
  let activityLookups = 0;
  const { request, calls } = await fixture(t, {
    discover: async () => ({ ok: true, sessions: [{ ...discovered(paneA), kind: 'codex' }] }),
    assertFreshTarget: async () => createVerifiedTmuxActionTarget(paneA, generation, 'codex', 'work'),
    resolveActivity: (async () => { activityLookups += 1; return { status: 'unavailable', appSession: null }; }) as never,
  });
  const session = (await request(`/sessions/${idA}/detail`)).body.session as { transcript: string; transcriptAvailable: boolean };
  assert.equal(session.transcript, 'unavailable');
  assert.equal(session.transcriptAvailable, false);
  assert.equal(activityLookups, 0);
  const body = { tmux: paneA, generation, message: 'hello', model: 'opus' };
  for (const endpoint of ['send', 'model', 'files']) {
    const refused = await request(`/sessions/${idA}/${endpoint}`, body);
    assert.equal(refused.status, 409, endpoint);
    assert.equal(refused.body.code, 'PANE_IS_TERMINAL_ONLY', endpoint);
  }
  assert.deepEqual((await request(`/sessions/${idA}/skills`)).body, { skills: [] });
  assert.equal((await request(`/sessions/${idA}/input`, { tmux: paneA, generation, keys: ['Enter'] })).status, 200);
  assert.deepEqual(calls.sent.filter((value) => value.includes('hello') || value.endsWith(':answer') || value.endsWith(':custom')), []);
});

test('files are scoped to the selected Claude pane and process generation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dodo-pane-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'example.ts'), '');
  const { request, calls } = await fixture(t, {
    assertFreshTarget: async (_pane, process) => {
      assert.deepEqual(process, generation);
      return createVerifiedTmuxActionTarget(paneA, generation, 'claude', 'work', null, null, root);
    },
  });
  const body = { tmux: paneA, generation, directory: '', expectedRoot: root };
  const result = await request(`/sessions/${idA}/files`, body);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.entries, [{ name: 'example.ts', kind: 'file', size: 0 }]);
  assert.equal((await request(`/sessions/${idB}/files`, body)).status, 409);
  assert.equal((await request(`/sessions/${idA}/files`, { ...body, expectedRoot: '/' })).status, 409);
  assert.deepEqual(calls.sent, []);
});

test('refreshing one session never captures another pane', async (t) => {
  const { calls, request } = await fixture(t);
  const detail = await request(`/sessions/${idA}/detail?limit=100&terminal=1`);
  assert.equal(detail.status, 200);
  assert.equal((detail.body.session as { id: string }).id, idA);
  assert.equal(detail.body.cliOutput, 'screen of %1');
  assert.equal(calls.discover, 1);
  assert.deepEqual(calls.captures, ['%1']);

  const missing = await request('/sessions/deadbeef-9-9-9/detail');
  assert.equal(missing.status, 404);
  assert.deepEqual(calls.captures, ['%1']);
});

test('a failed discovery is reported as unknown, not as "no sessions"', async (t) => {
  const { calls, request } = await fixture(t, { discover: async () => ({ ok: false, sessions: [] }) });
  const list = await request('/sessions');
  assert.equal(list.status, 200);
  assert.equal(list.body.tmuxRuntime, 'host');
  assert.equal(list.body.discovery, 'unavailable');
  assert.deepEqual(list.body.sessions, []);

  const detail = await request(`/sessions/${idA}/detail`);
  assert.equal(detail.status, 503);
  assert.equal(detail.body.code, 'DISCOVERY_UNAVAILABLE');
  assert.deepEqual(calls.captures, []);
});

test('the detail page asks the transcript for one page only', async (t) => {
  const asked: unknown[] = [];
  const { request } = await fixture(t, {
    discover: async () => ({
      ok: true,
      sessions: [{ ...discovered(paneA), providerSessionId: 'native-1', binding: 'observed' as never }],
    }),
    resolveActivity: (async () => ({ status: 'unresolved', appSession: { session_id: 'app-1' } })) as never,
    fetchHistoryPage: async (sessionId, options) => {
      asked.push({ sessionId, ...options });
      return options.before === 'gone'
        ? { messages: [], hasMore: false, total: 3, cursorLost: true }
        : {
          messages: [{ id: 'm2', sessionId, timestamp: '2026-12-05T10:00:00.000Z', provider: 'claude', kind: 'text', role: 'assistant', content: 'hello' }],
          hasMore: true,
          total: 3,
          cursorLost: false,
        };
    },
  });
  const tail = await request(`/sessions/${idA}/detail?limit=1`);
  assert.equal((tail.body.messages as unknown[]).length, 1);
  assert.equal(tail.body.hasMore, true);
  assert.equal(tail.body.cursorLost, false);
  assert.equal(tail.body.cliOutput, undefined);

  const lost = await request(`/sessions/${idA}/detail?limit=1&before=gone`);
  assert.equal(lost.body.cursorLost, true);
  assert.equal(lost.body.cliOutput, undefined);
  assert.deepEqual(asked, [
    { sessionId: 'app-1', limit: 1, before: null },
    { sessionId: 'app-1', limit: 1, before: 'gone' },
  ]);
});

const actions: Array<[string, Record<string, unknown>, string]> = [
  ['send', { message: 'continue' }, 'text:continue'],
  ['input', { keys: ['Enter'] }, 'raw'],
];

test('an action runs when the URL session, the pane and the process generation name one target', async (t) => {
  const { calls, request } = await fixture(t);
  for (const [action, body] of actions) {
    const response = await request(`/sessions/${idA}/${action}`, { ...body, tmux: paneA, generation });
    assert.equal(response.status, 200, action);
  }
  assert.deepEqual(calls.sent, actions.map(([, , sent]) => `%1:${sent}`));
});

test('an action whose URL session names a different pane than its body sends nothing', async (t) => {
  const { calls, request } = await fixture(t);
  for (const [action, body] of actions) {
    const response = await request(`/sessions/${idB}/${action}`, { ...body, tmux: paneA, generation });
    assert.equal(response.status, 409, action);
    assert.equal(response.body.code, 'SESSION_TARGET_MISMATCH', action);
  }
  assert.deepEqual(calls.sent, []);
  assert.deepEqual(calls.captures, []);
});

test('an action for a replaced agent process sends nothing', async (t) => {
  const { calls, request } = await fixture(t);
  for (const [action, body] of actions) {
    const response = await request(`/sessions/${idA}/${action}`, {
      ...body, tmux: paneA, generation: { ...generation, startedAtMs: generation.startedAtMs + 1 },
    });
    assert.equal(response.status, 409, action);
    assert.equal(response.body.code, 'TMUX_PROCESS_GENERATION_MISMATCH', action);
  }
  assert.deepEqual(calls.sent, []);
});

test('a tool image is served only from a verified transcript, as checked raster bytes', async (t) => {
  // A real 1×1 PNG.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const asked: string[] = [];
  const pane = (binding?: 'observed') => async () => ({
    ok: true,
    sessions: [{ ...discovered(paneA), providerSessionId: 'native-1', ...(binding ? { binding } : {}) }],
  });
  const fetchToolResult = (async (sessionId: string, toolId: string) => {
    asked.push(`${sessionId}:${toolId}`);
    if (toolId !== 'toolu_1') {
      throw Object.assign(new Error('Tool result not found.'), { statusCode: 404, code: 'TOOL_RESULT_NOT_FOUND' });
    }
    return {
      toolId,
      toolResult: {
        content: '',
        images: [
          { mediaType: 'image/png', data: png },
          // Bytes that are not the PNG they claim to be.
          { mediaType: 'image/png', data: Buffer.from('<svg onload=alert(1)>').toString('base64') },
        ],
      },
    };
  }) as Deps['fetchToolResult'];
  const resolveActivity = (async () => ({ status: 'unresolved', appSession: { session_id: 'app-1' } })) as never;

  const { base } = await fixture(t, { discover: pane('observed'), resolveActivity, fetchToolResult });
  const image = await fetch(`${base}/sessions/${idA}/tool-images/toolu_1/0`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(image.headers.get('content-security-policy'), "default-src 'none'");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(png, 'base64'));

  assert.equal((await fetch(`${base}/sessions/${idA}/tool-images/toolu_1/1`)).status, 404);
  assert.equal((await fetch(`${base}/sessions/${idA}/tool-images/toolu_1/7`)).status, 404);
  assert.equal((await fetch(`${base}/sessions/${idA}/tool-images/toolu_2/0`)).status, 404);
  assert.equal((await fetch(`${base}/sessions/${idA}/tool-images/bad%2F..%2Fx/0`)).status, 400);
  assert.equal((await fetch(`${base}/sessions/${idA}/tool-images/toolu_1/-1`)).status, 400);
  assert.deepEqual(asked, ['app-1:toolu_1', 'app-1:toolu_1', 'app-1:toolu_1', 'app-1:toolu_2']);

  // An id the pane's own process does not vouch for never serves the transcript's images.
  asked.length = 0;
  const guessed = await fixture(t, { discover: pane(), resolveActivity, fetchToolResult });
  assert.equal((await fetch(`${guessed.base}/sessions/${idA}/tool-images/toolu_1/0`)).status, 404);
  assert.deepEqual(asked, []);
});

test('skills endpoint lists session skills and returns 404 for unknown sessions', async (t) => {
  const seen: Array<{ provider: string; projectPath?: string | null }> = [];
  const { base } = await fixture(t, {
    discoverSkills: async (opts) => {
      seen.push(opts);
      return [{ name: 'frontend-design', description: 'UI guidance', scope: 'project', trigger: '/' }];
    },
  });

  const ok = await fetch(`${base}/sessions/${idA}/skills`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    skills: [{ name: 'frontend-design', description: 'UI guidance', scope: 'project', trigger: '/' }],
  });
  assert.deepEqual(seen, [{ provider: 'claude', projectPath: '/srv/project' }]);

  const missing = await fetch(`${base}/sessions/deadbeef-9-9-9/skills`);
  assert.equal(missing.status, 404);
});

test('send with images stages files only after target verification, and message-images serves verified attachments only', async (t) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const uploadRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dodomux-route-uploads-'));
  t.after(() => fs.rmSync(uploadRootDir, { recursive: true, force: true }));

  const stagedTurns: Array<{ pane: string; message?: string; imagePaths?: readonly string[] }> = [];
  const pane = (binding?: 'observed') => async () => ({
    ok: true,
    sessions: [{ ...discovered(paneA), providerSessionId: 'native-1', ...(binding ? { binding } : {}) }],
  });
  const resolveActivity = (async () => ({ status: 'unresolved', appSession: { session_id: 'app-1' } })) as never;

  let uploadedPath = '';
  const { request, base } = await fixture(t, {
    discover: pane('observed'),
    resolveActivity,
    uploadRootDir,
    sendTurn: (async (target, submission) => {
      stagedTurns.push({ pane: target.tmux.paneId, ...submission });
      uploadedPath = submission.imagePaths?.[0] ?? '';
    }) as Deps['sendTurn'],
    fetchMessageImages: async (_sessionId, messageId) => {
      if (messageId !== 'm-user-1') {
        throw Object.assign(new Error('Not found'), { statusCode: 404, code: 'MESSAGE_IMAGES_NOT_FOUND' });
      }
      return [
        { path: uploadedPath } as never,
        { data: `data:image/png;base64,${png}` },
        { path: '/etc/hosts' } as never,
      ];
    },
  });

  // Stale generation is rejected BEFORE staging any file on disk.
  const staleRes = await request(`/sessions/${idA}/send`, {
    message: 'look',
    images: [{ mediaType: 'image/png', data: png }],
    tmux: paneA,
    generation: { ...generation, startedAtMs: generation.startedAtMs + 99 },
  });
  assert.equal(staleRes.status, 409);
  assert.deepEqual(fs.readdirSync(uploadRootDir), []);

  // Valid target stages the raster file and invokes sendTurn.
  const okRes = await request(`/sessions/${idA}/send`, {
    message: '/frontend-design check layout\nand spacing',
    images: [{ mediaType: 'image/png', data: png }],
    tmux: paneA,
    generation,
  });
  assert.equal(okRes.status, 200);
  assert.equal(stagedTurns.length, 1);
  assert.equal(stagedTurns[0]?.message, '/frontend-design check layout\nand spacing');
  assert.equal(stagedTurns[0]?.imagePaths?.length, 1);
  assert.equal(fs.existsSync(uploadedPath), true);

  // Verified message-images serves inline base64 only: no path is read, not even DodoMux's own upload.
  const imgInline = await fetch(`${base}/sessions/${idA}/message-images/m-user-1/1`);
  assert.equal(imgInline.status, 200);
  assert.equal(imgInline.headers.get('content-type'), 'image/png');
  assert.equal(imgInline.headers.get('content-security-policy'), "default-src 'none'");
  assert.deepEqual(Buffer.from(await imgInline.arrayBuffer()), Buffer.from(png, 'base64'));

  const imgDisk = await fetch(`${base}/sessions/${idA}/message-images/m-user-1/0`);
  assert.equal(imgDisk.status, 404);

  const imgOutside = await fetch(`${base}/sessions/${idA}/message-images/m-user-1/2`);
  assert.equal(imgOutside.status, 404);

  // A pane whose process does not vouch for the id refuses to serve user images.
  const guessed = await fixture(t, {
    discover: pane(),
    resolveActivity,
    uploadRootDir,
    fetchMessageImages: async () => [{ data: `data:image/png;base64,${png}` }],
  });
  assert.equal((await fetch(`${guessed.base}/sessions/${idA}/message-images/m-user-1/0`)).status, 404);
});

test('close endpoint enforces mode allowlist, target verification, and multi-pane blast-radius guard', async (t) => {
  const called: Array<{ fn: string; allowOtherPanes?: boolean }> = [];
  const { base } = await fixture(t, {
    stopAgentProcess: async () => {
      called.push({ fn: 'stop-agent' });
    },
    killPane: async () => {
      called.push({ fn: 'kill-pane' });
    },
    killSession: async (_target, _run, options) => {
      if (!options?.allowOtherPanes) {
        throw new AppError('Session holds 2 other panes.', {
          code: 'TMUX_SESSION_HAS_OTHER_PANES',
          statusCode: 409,
          details: { otherPanes: 2 },
        });
      }
      called.push({ fn: 'kill-session', allowOtherPanes: true });
    },
  });

  const targetBody = {
    tmux: paneA,
    generation,
  };

  // Invalid mode rejected with 400.
  const badMode = await fetch(`${base}/sessions/${idA}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...targetBody, mode: 'rm-rf' }),
  });
  assert.equal(badMode.status, 400);

  // Stale generation / mismatched URL session rejected with 409 before hitting close actions.
  const wrongTarget = await fetch(`${base}/sessions/${idB}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...targetBody, mode: 'kill-pane' }),
  });
  assert.equal(wrongTarget.status, 409);

  // Multi-pane session without explicit allowOtherPanes returns 409 + otherPanes count.
  const blocked = await fetch(`${base}/sessions/${idA}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...targetBody, mode: 'kill-session' }),
  });
  assert.equal(blocked.status, 409);
  const blockedJson = (await blocked.json()) as { code?: string; otherPanes?: number };
  assert.equal(blockedJson.code, 'TMUX_SESSION_HAS_OTHER_PANES');
  assert.equal(blockedJson.otherPanes, 2);

  // Explicit confirmation + stop-agent + kill-pane all succeed.
  for (const body of [
    { ...targetBody, mode: 'stop-agent' },
    { ...targetBody, mode: 'kill-pane' },
    { ...targetBody, mode: 'kill-session', allowOtherPanes: true },
  ]) {
    const res = await fetch(`${base}/sessions/${idA}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200);
  }

  assert.deepEqual(called, [
    { fn: 'stop-agent' },
    { fn: 'kill-pane' },
    { fn: 'kill-session', allowOtherPanes: true },
  ]);
});

test('alias endpoint enforces target verification and session list applies alias > tmuxName > folder priority', async (t) => {
  let currentAlias: string | undefined = '支付网关重构';
  const aliasCalls: Array<{ alias: unknown; syncTmuxSessionName?: boolean }> = [];
  const { base, request } = await fixture(t, {
    discover: async () => ({
      ok: true,
      sessions: [
        { ...discovered(paneA), alias: currentAlias },
        { ...discovered(paneB), tmuxName: '0', cwd: '/srv/checkout-api' },
      ],
    }),
    readGitBranch: async (cwd) => (cwd === '/srv/project' ? 'feat/alias' : ''),
    setAlias: async (_target, rawAlias, options) => {
      aliasCalls.push({ alias: rawAlias, syncTmuxSessionName: options?.syncTmuxSessionName });
      const normalized = typeof rawAlias === 'string' && rawAlias.trim() ? rawAlias.trim() : null;
      currentAlias = normalized ?? undefined;
      return {
        alias: normalized,
        tmuxSessionRenamed: Boolean(normalized && options?.syncTmuxSessionName),
        syncSkippedReason: null,
      };
    },
  });

  const initialList = await request('/sessions');
  const sessions = initialList.body.sessions as Array<{ id: string; title: string; alias: string | null; branch: string }>;
  assert.equal(sessions[0]?.title, '支付网关重构');
  assert.equal(sessions[0]?.alias, '支付网关重构');
  assert.equal(sessions[0]?.branch, 'feat/alias');
  // Numeric tmuxName ('0') falls back to folder basename ('checkout-api').
  assert.equal(sessions[1]?.title, 'checkout-api');
  assert.equal(sessions[1]?.alias, null);
  assert.equal(sessions[1]?.branch, '');

  // Mismatched URL session ID or stale generation rejected with 409 before touching tmux.
  const staleRes = await fetch(`${base}/sessions/${idB}/alias`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ alias: 'hijack', tmux: paneA, generation }),
  });
  assert.equal(staleRes.status, 409);
  assert.equal(aliasCalls.length, 0);

  // Verified update + optional single-pane session rename succeeds.
  const updateRes = await fetch(`${base}/sessions/${idA}/alias`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ alias: 'auth-service', syncTmuxSessionName: true, tmux: paneA, generation }),
  });
  assert.equal(updateRes.status, 200);
  const updateBody = (await updateRes.json()) as { ok?: boolean; alias?: string | null; tmuxSessionRenamed?: boolean };
  assert.equal(updateBody.ok, true);
  assert.equal(updateBody.alias, 'auth-service');
  assert.equal(updateBody.tmuxSessionRenamed, true);

  // Clearing alias falls back to non-numeric tmuxName ('work-1').
  const clearRes = await fetch(`${base}/sessions/${idA}/alias`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ alias: null, tmux: paneA, generation }),
  });
  assert.equal(clearRes.status, 200);
  const afterClear = await request('/sessions');
  const updatedSessions = afterClear.body.sessions as Array<{ title: string; alias: string | null }>;
  assert.equal(updatedSessions[0]?.title, 'work-1');
  assert.equal(updatedSessions[0]?.alias, null);
});

test('Claude model switching validates allowlist, enforces idle verified pane state, and surfaces active model', async (t) => {
  let waiting = false;
  const { calls, request } = await fixture(t, {
    discover: async () => ({
      ok: true,
      sessions: [{ ...discovered(paneA), providerSessionId: 'native-1', binding: 'observed' as const }],
    }),
    resolveActivity: (async () => ({
      status: 'resolved',
      activity: 'idle',
      terminalOutcome: null,
      appSession: { session_id: 'app-sess-1' },
    })) as never,
    assertFreshTarget: async () => createVerifiedTmuxActionTarget(paneA, generation, 'claude', 'work', 'native-1', 'observed'),
    readClaudeStatus: async () => waiting ? { status: 'waiting', statusUpdatedAt: 5, procStart: '111' } : null,
    fetchHistoryPage: (async () => ({
      messages: [
        {
          id: 'm1',
          sessionId: 'app-sess-1',
          timestamp: '2026-07-03T10:00:00.000Z',
          provider: 'claude',
          kind: 'text',
          role: 'assistant',
          content: 'Ready.',
          model: 'claude-sonnet-4-6',
        },
      ],
      hasMore: false,
      total: 1,
      cursorLost: false,
    })) as never,
  });

  // Initial detail detects transcript assistant model.
  const initialDetail = await request(`/sessions/${idA}/detail?limit=20`);
  assert.equal(initialDetail.status, 200);
  assert.equal((initialDetail.body.session as { model?: string }).model, 'claude-sonnet-4-6');

  // Unallowlisted model strings are rejected with 400 before sending anything to tmux.
  const badModel = await request(`/sessions/${idA}/model`, {
    model: 'opus; rm -rf /',
    tmux: paneA,
    generation,
  });
  assert.equal(badModel.status, 400);
  assert.equal(badModel.body.code, 'INVALID_MODEL');
  assert.deepEqual(calls.sent, []);

  // Stale generation or mismatched pane is rejected with 409.
  const wrongPane = await request(`/sessions/${idB}/model`, {
    model: 'opus',
    tmux: paneA,
    generation,
  });
  assert.equal(wrongPane.status, 409);
  assert.deepEqual(calls.sent, []);

  // While an interactive approval prompt is open, switching model is refused with 409.
  waiting = true;
  const detail = await request(`/sessions/${idA}/detail`);
  assert.equal((detail.body.session as { status: string }).status, 'WAIT');
  const blockedSend = await request(`/sessions/${idA}/send`, { message: '1', tmux: paneA, generation });
  assert.equal(blockedSend.status, 409);
  const blockedByPrompt = await request(`/sessions/${idA}/model`, {
    model: 'opus',
    tmux: paneA,
    generation,
  });
  assert.equal(blockedByPrompt.status, 409);
  assert.equal(blockedByPrompt.body.code, 'MODEL_SWITCH_BUSY');
  assert.deepEqual(calls.sent, []);

  // Once idle, switching sends `/model opus` to the verified pane and updates detail.
  waiting = false;
  const switched = await request(`/sessions/${idA}/model`, {
    model: 'opus',
    tmux: paneA,
    generation,
  });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.model, 'opus');
  assert.deepEqual(calls.sent, ['%1:text:/model opus']);

  const updatedDetail = await request(`/sessions/${idA}/detail?limit=20`);
  assert.equal((updatedDetail.body.session as { model?: string }).model, 'opus');
});

test('Claude model switching offers exactly the models the installed Claude Code lists', async (t) => {
  const observed: string[] = [];
  const transcript = { model: 'claude-fable-5-2', timestamp: '2026-01-01T10:00:00.000Z' };
  const catalog = {
    source: 'claude' as const,
    claudeVersion: '2.1.339',
    fetchedAt: '2026-12-07T00:00:00.000Z',
    models: [
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: '', overflow: false },
      { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: '', overflow: false },
      { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', description: '', overflow: true },
    ],
  };
  const { calls, request, base } = await fixture(t, {
    discover: async () => ({
      ok: true,
      sessions: [{ ...discovered(paneA), providerSessionId: 'native-1', binding: 'observed' as const }],
    }),
    resolveActivity: (async () => ({
      status: 'resolved', activity: 'idle', terminalOutcome: null, appSession: { session_id: 'app-sess-1' },
    })) as never,
    fetchHistoryPage: (async () => ({
      messages: [{
        id: 'm1', sessionId: 'app-sess-1', timestamp: transcript.timestamp, provider: 'claude',
        kind: 'text', role: 'assistant', content: 'Ready.', model: transcript.model,
      }],
      hasMore: false, total: 1, cursorLost: false,
    })) as never,
    claudeModels: { get: async () => catalog, noteObservedModel: (model) => { observed.push(model); } },
  });

  const listed = await fetch(`${base}/claude/models`);
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), catalog);

  // The transcript model is reported as is and handed to the catalog.
  const detail = await request(`/sessions/${idA}/detail?limit=20`);
  assert.equal((detail.body.session as { model?: string }).model, 'claude-fable-5-2');
  assert.deepEqual(observed, ['claude-fable-5-2']);

  // A fallback alias Claude Code no longer lists is refused, and so is a case variant.
  for (const model of ['opusplan', 'Fable', 'claude-fable-5-2']) {
    const refused = await request(`/sessions/${idA}/model`, { model, tmux: paneA, generation });
    assert.equal(refused.status, 400, model);
    assert.equal(refused.body.code, 'INVALID_MODEL', model);
  }
  assert.deepEqual(calls.sent, []);

  const detailModel = async () => ((await request(`/sessions/${idA}/detail?limit=20`)).body.session as { model?: string }).model;
  const switchTo = async (model: string) => {
    const switched = await request(`/sessions/${idA}/model`, { model, tmux: paneA, generation });
    assert.equal(switched.status, 200, model);
    assert.equal(switched.body.model, model);
  };

  await switchTo('fable');
  assert.equal(await detailModel(), 'fable');
  // A later reply from the model `fable` runs keeps the alias that was chosen.
  transcript.timestamp = '2099-01-01T00:00:00.000Z';
  assert.equal(await detailModel(), 'fable');

  transcript.timestamp = '2026-01-01T11:00:00.000Z';
  await switchTo('claude-opus-4-6');
  assert.equal(await detailModel(), 'claude-opus-4-6');
  // A later reply from another model than the switch selected wins.
  transcript.timestamp = '2099-01-02T00:00:00.000Z';
  assert.equal(await detailModel(), 'claude-fable-5-2');
  assert.deepEqual(calls.sent, ['%1:text:/model fable', '%1:text:/model claude-opus-4-6']);
});

test('retired Claude replies never forward a stale decision to tmux', async t => {
  const { calls, base } = await fixture(t);
  const response = await fetch(`${base}/sessions/${idA}/prompt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tmux: paneA, generation, promptId: 'hook.old', behavior: 'allow' }),
  });
  assert.equal(response.status, 404);
  assert.deepEqual(calls.sent, []);
});

test('the question Claude waits on is shown until the transcript has it', async (t) => {
  let status: 'waiting' | 'busy' = 'waiting';
  let recorded = false;
  let questions: unknown[] = [{ question: 'Which?', multiSelect: false, options: [{ label: 'Red', description: 'warm' }] }];
  const asked: unknown[] = [];
  const { request } = await fixture(t, {
    discover: async () => ({
      ok: true,
      sessions: [{ ...discovered(paneA), providerSessionId: 'native-1', binding: 'observed' as const }],
    }),
    resolveActivity: (async () => ({ status: 'unresolved', appSession: { session_id: 'app-1' } })) as never,
    assertFreshTarget: async () => createVerifiedTmuxActionTarget(paneA, generation, 'claude', 'work', 'native-1', 'observed'),
    readClaudeStatus: async () => ({ status, statusUpdatedAt: 5, procStart: '111' }),
    readQuestion: async (target) => {
      asked.push(target);
      return { toolUseId: 'toolu_1', questions };
    },
    fetchHistoryPage: (async () => ({
      messages: recorded ? [{
        id: 'm1', sessionId: 'app-1', timestamp: '2026-12-31T10:00:00.000Z', provider: 'claude', kind: 'tool_use',
        toolName: 'AskUserQuestion', toolId: 'toolu_1', toolInput: { questions },
        toolResult: { content: 'answered', toolUseResult: { answers: { 'Which?': 'Red' } } },
      }] : [],
      hasMore: false, total: 0, cursorLost: false,
    })) as never,
  });
  const detail = async (query = '') => (await request(`/sessions/${idA}/detail${query}`)).body;

  assert.deepEqual((await detail()).pendingQuestion, {
    id: 'toolu_1',
    questions: [{ question: 'Which?', multiSelect: false, options: [{ label: 'Red', description: 'warm' }] }],
  });
  assert.deepEqual(asked, [{ pid: generation.pid, procStart: '111', sessionId: 'native-1', waitingSince: 5 }]);
  assert.equal((await detail('?before=m0')).pendingQuestion, undefined);

  recorded = true;
  const answered = await detail();
  assert.equal(answered.pendingQuestion, undefined);
  assert.equal((answered.messages as Array<{ askQuestions: Array<{ answer?: string }> }>)[0].askQuestions[0].answer, 'Red');

  // Fields this version does not know leave the terminal button.
  recorded = false;
  questions = [{ title: 'new shape' }];
  assert.equal((await detail()).pendingQuestion, undefined);

  asked.length = 0;
  status = 'busy';
  assert.equal((await detail()).pendingQuestion, undefined);
  assert.deepEqual(asked, []);
});
