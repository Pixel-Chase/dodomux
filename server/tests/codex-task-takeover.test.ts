import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';

import { groupTranscriptTurns } from '../../src/utils/groupTranscriptTurns.js';
import { createCodexTaskRouter } from '../routes/codex-tasks.js';
import { MAX_TASK_REQUEST_BYTES, type TaskDetail, type TaskSkill } from '../../shared/codex-tasks.js';
import { CodexTasks } from '../modules/codex-tasks/index.js';

const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';

test('a late phone can decide once on exactly its loaded thread and continue after a reconnect', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dodo-task-'));
  const socket = join(directory, 'backend.sock');
  const daemon = createServer();
  const wss = new WebSocketServer({ server: daemon });
  const clients = new Map<string, WebSocket>();
  const resumes: string[] = [];
  const answers: string[] = [];
  const uploadRoot = join(directory, 'uploads');
  let cwd = directory;
  const methods: string[] = [];
  const fixtureSkills = ['one', 'two', 'disabled'].map((source, i) => ({
    name: 'check', path: '/private/' + source + '/SKILL.md', description: 'fallback',
    interface: { shortDescription: source }, enabled: i !== 2, scope: i ? 'user' : 'repo',
  }));
  let input: { type: string; name?: string; path?: string; text?: string }[] = [];
  let forceReload = false;
  let disconnectSkills = false;
  const started: string[] = [];
  const archived = '00000000-0000-4000-8000-000000000003';
  const saved = '00000000-0000-4000-8000-000000000004';
  const writes: string[] = [];
  let storedTurn: string | null = 'turn';
  let historyTools: { id: string; type: string; status: string }[] = [];
  let savedStatus = 'notLoaded';
  let resumeError: string | undefined;
  let flags = ['waitingOnApproval'];
  let turnId = 'turn';
  let turnStatus = 'inProgress';
  const interrupts: { threadId: string; turnId: string }[] = [];
  // Pause one daemon reply so the competing HTTP call runs inside the operation lock.
  let hold: { method: string; entered: () => void; release: Promise<void> } | undefined;
  function pause(method: string) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    hold = { method, entered: entered.resolve, release: release.promise };
    return { entered: entered.promise, release: release.resolve };
  }
  let raceAfterResume = false;
  const send = (ws: WebSocket, packet: object) => ws.send(JSON.stringify(packet));
  const resolve = (ws: WebSocket, id: string) =>
    send(ws, { method: 'serverRequest/resolved', params: { threadId: id, requestId: 1 } });
  wss.on('connection', (ws) => {
    let subscription = '';
    ws.on('message', async (raw) => {
      const packet = JSON.parse(raw.toString());
      const { method, params } = packet;
      methods.push(method);
      const reply = (result: unknown) => send(ws, { id: packet.id, result });
      if (method === 'turn/start' || method === 'turn/steer') {
        writes.push(method);
        input = params.input;
      }
      if (hold && hold.method === method) {
        const gate = hold;
        hold = undefined;
        gate.entered();
        await gate.release;
      }
      switch (method) {
        case 'initialize':
          reply({});
          break;
        case 'initialized':
          break;
        case 'thread/loaded/list':
          reply(
            params.cursor ? { data: [second, archived], nextCursor: null } : { data: [first], nextCursor: 'next' },
          );
          break;
        case 'thread/list': {
          assert.equal(params.archived, false);
          assert.equal(params.currentAccountOnly, true);
          const row = { id: saved, projectId: 'proj', name: 'Saved', cwd, status: { type: savedStatus } };
          const eligible = !params.includedThreadIds || params.includedThreadIds.includes(saved);
          reply({ data: eligible ? [row] : [], nextCursor: null });
          break;
        }
        case 'skills/list':
          if (disconnectSkills) { ws.terminate(); break; }
          assert.deepEqual(params.cwds, [cwd]);
          forceReload = params.forceReload;
          reply({ data: [{ cwd, skills: fixtureSkills, errors: [] }] });
          break;
        case 'project/list':
          reply({ data: [{ id: 'proj', name: 'Project', roots: [{ path: '/private/root' }] }], nextCursor: null });
          break;
        case 'thread/read':
          reply({
            thread: {
              id: params.threadId,
              name: 'Same project',
              cwd,
              path: '/private/rollout',
              ephemeral: params.threadId === archived,
              status: { type: params.threadId === saved ? savedStatus : 'active', activeFlags: flags },
            },
          });
          break;
        case 'thread/resume':
          if (params.threadId === saved && resumeError) {
            send(ws, { id: packet.id, error: { code: -32600, message: resumeError } });
            break;
          }
          subscription = params.threadId;
          resumes.push(subscription);
          clients.set(subscription, ws);
          if (subscription === saved) {
            savedStatus = raceAfterResume ? 'active' : 'idle';
            reply({ thread: { id: saved, historyMode: 'paginated' } });
            break;
          }
          send(ws, {
            method: 'item/commandExecution/requestApproval',
            id: 1,
            params: {
              threadId: subscription,
              turnId: 'turn',
              command: 'printf hello',
              availableDecisions: ['accept', 'decline'],
            },
          });
          reply({ thread: { id: subscription, historyMode: subscription === second ? 'legacy' : 'paginated' } });
          break;
        case 'thread/items/list':
          reply({
            data: historyTools.length ? historyTools.toReversed().map(item => ({ turnId: 'turn', item })) : [{ turnId: 'turn', item: { type: 'agentMessage', id: 'same-id', text: subscription } }],
            nextCursor: params.cursor ? null : 'older',
          });
          break;
        case 'thread/turns/list':
          reply({
            data: params.threadId === saved && storedTurn === null ? [] : [
              {
                id: params.threadId === saved ? storedTurn : turnId,
                status: turnStatus,
                items: [{ type: 'agentMessage', id: 'same-id', text: subscription }],
              },
            ],
            nextCursor: null,
          });
          break;
        case 'turn/interrupt':
          interrupts.push(params);
          reply({});
          break;
        case 'turn/start':
          started.push(params.threadId);
          reply({ turn: {} });
          break;
        case 'turn/steer':
          if (params.input[0].text === 'crash') send(ws, { id: packet.id, error: { code: -32603 } });
          else if (params.expectedTurnId !== 'turn') send(ws, { id: packet.id, error: { code: -32602 } });
          else {
            started.push(params.threadId);
            reply({ turn: {} });
          }
          break;
        default:
          if (method === undefined) {
            answers.push(subscription);
            resolve(ws, subscription);
          } else assert.fail(method);
      }
    });
  });
  await new Promise<void>((resolve) => daemon.listen(socket, resolve));
  const tasks = new CodexTasks(socket, uploadRoot);
  const app = express();
  app.use(express.json({ limit: MAX_TASK_REQUEST_BYTES }), createCodexTaskRouter(tasks));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ code: err.code }));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const base = 'http://127.0.0.1:' + (http.address() as { port: number }).port;
  const get = (path: string) => fetch(base + path);
  const post = (path: string, body: object) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  t.after(async () => {
    tasks.close();
    for (const ws of wss.clients) ws.terminate();
    await Promise.all([
      new Promise((resolve) => http.close(resolve)),
      new Promise((resolve) => daemon.close(resolve)),
    ]);
    await rm(directory, { recursive: true, force: true });
  });
  const listing = await (await get('/')).json();
  assert.deepEqual(
    listing.tasks.map((t) => t.id),
    [first, second],
  );
  assert.ok(!JSON.stringify(listing).includes('/private'));
  assert.deepEqual(resumes, []);
  assert.equal((await get('/invalid')).status, 404);
  assert.equal((await get('/' + archived)).status, 409);
  // A saved thread the daemon has not loaded is readable, but opening it must not load it.
  const catalog = await (await get('/catalog')).json();
  assert.deepEqual(catalog.projects, { proj: 'Project' });
  assert.equal(catalog.tasks[0].id, saved);
  assert.equal(catalog.tasks[0].unloaded, true);
  assert.ok(!JSON.stringify(catalog).includes('/private'));
  assert.equal((await get('/' + saved)).status, 200);
  assert.deepEqual(resumes, []);
  const detail = async (id: string): Promise<TaskDetail> => (await get('/' + id)).json();
  const [a, b] = await Promise.all([detail(first), detail(second)]);
  assert.equal(a.messages[0].content, first);
  assert.equal(b.messages[0].content, second);
  assert.equal((await get('/' + first + '/history?cursor=older&attachment=' + a.attachment)).status, 200);
  const answer = (id: string, attachment: string, prompt: string, value = 'accept') =>
    post('/' + id + '/prompts/' + prompt, { attachment, answer: value });
  const dynamicCall = (id: number, tool: string) => send(clients.get(first)!, {
    method: 'item/tool/call', id,
    params: { threadId: first, turnId: 'turn', callId: 'call-' + id, namespace: null, tool, arguments: {} },
  });
  await t.test('client tools neither create phone prompts nor mask pending human requests', async () => {
    dynamicCall(2, 'update_running_summary');
    dynamicCall(3, 'create_attachment');
    send(clients.get(first)!, {
      method: 'mcpServer/elicitation/request', id: 4, params: { threadId: first, turnId: 'turn' },
    });
    const { prompts } = await detail(first);
    assert.deepEqual(prompts.map(p => p.kind), ['command', 'unsupported']);
    assert.equal(prompts[0].token, a.prompts[0].token);
    assert.equal((await answer(first, a.attachment, prompts[1].token)).status, 400);
    assert.deepEqual(answers, []);
    send(clients.get(first)!, { method: 'serverRequest/resolved', params: { threadId: first, requestId: 4 } });
    assert.deepEqual((await detail(first)).prompts, a.prompts);
  });
  const prompt = a.prompts[0].token;
  assert.equal((await answer(second, b.attachment, prompt)).status, 409);
  assert.equal((await answer(first, a.attachment, prompt, 'acceptForSession')).status, 400);
  assert.equal((await answer(first, a.attachment, prompt)).status, 204);
  assert.equal((await answer(first, a.attachment, prompt)).status, 409);
  // Another client decides while the phone is still showing its old card.
  resolve(clients.get(second)!, second);
  await detail(second);
  assert.equal((await answer(second, b.attachment, b.prompts[0].token)).status, 409);
  assert.deepEqual(answers, [first]);
  const closed = once(clients.get(first)!, 'close');
  clients.get(first)!.terminate();
  await closed;
  const fresh = await detail(first);
  assert.notEqual(fresh.attachment, a.attachment);
  assert.equal((await post('/' + first + '/messages', { text: 'next', attachment: a.attachment })).status, 409);
  assert.equal(
    (await post('/' + first + '/messages', { text: 'next', attachment: fresh.attachment, expectedTurnId: 'old' }))
      .status,
    409,
  );
  assert.equal(
    (
      await post('/' + first + '/messages', {
        text: 'next',
        attachment: fresh.attachment,
        expectedTurnId: fresh.activeTurnId,
      })
    ).status,
    204,
  );
  assert.deepEqual(started, [first]);
  // A daemon-side failure is not reported as a changed task.
  const crash = await post('/' + first + '/messages', {
    text: 'crash',
    attachment: fresh.attachment,
    expectedTurnId: fresh.activeTurnId,
  });
  assert.equal(crash.status, 502);
  assert.equal((await crash.json()).code, 'CODEX_FAILED');

  // Exercise the same grouping used by the phone with both wire events and a historical page.
  for (const [left, right, expected] of [
    ['inProgress', 'inProgress', 'turn,turn'],
    ['completed', 'failed', 'turn,turn'],
    ['completed', 'completed', 'tool-group'],
  ] as const) {
    historyTools = [left, right].map((status, i) => ({ id: 'tool' + i, type: 'commandExecution', status }));
    for (const item of historyTools) {
      send(clients.get(first)!, {
        method: item.status === 'inProgress' ? 'item/started' : 'item/completed',
        params: { threadId: first, turnId: 'turn', item },
      });
    }
    const history = await (await get('/' + first + '/history?cursor=older&attachment=' + fresh.attachment)).json();
    assert.equal(groupTranscriptTurns(history.messages).map(entry => entry.type).join(','), expected);
    historyTools = [];
    const liveTools = (await detail(first)).messages.filter(message => message.kind === 'tool');
    assert.equal(groupTranscriptTurns(liveTools).map(entry => entry.type).join(','), expected);
  }

  const stored = await detail(saved);
  assert.equal(stored.task.unloaded, true);
  const fileRequest = { attachment: stored.attachment, expectedRoot: cwd, directory: '' };
  const resumesBeforeFiles = resumes.length;
  assert.equal((await post('/' + saved + '/files', fileRequest)).status, 200);
  assert.equal((await post('/' + saved + '/files', { ...fileRequest, expectedRoot: '/' })).status, 409);
  assert.equal((await post('/' + first + '/files', fileRequest)).status, 409);
  assert.equal(resumes.length, resumesBeforeFiles);
  const continueSaved = (attachment: string) =>
    post('/' + saved + '/messages', { text: 'continue', attachment, expectedTurnId: null, lastStoredTurnId: 'turn' });
  const initialWrites = writes.length;
  assert.equal((await post('/' + saved + '/messages', {
    text: 'missing snapshot', attachment: stored.attachment, expectedTurnId: null,
  })).status, 409);
  assert.equal(writes.length, initialWrites);
  raceAfterResume = true;
  assert.equal((await continueSaved(stored.attachment)).status, 409);
  assert.deepEqual(started, [first]);
  assert.equal((await continueSaved(stored.attachment)).status, 409);

  const lost = once(clients.get(saved)!, 'close');
  clients.get(saved)!.terminate();
  await lost;
  savedStatus = 'notLoaded';
  raceAfterResume = false;
  const reopened = await detail(saved);
  assert.notEqual(stored.attachment, reopened.attachment);
  assert.equal((await continueSaved(reopened.attachment)).status, 204);
  assert.equal((await continueSaved(reopened.attachment)).status, 409);
  assert.deepEqual(started, [first, saved]);
  const liveSaved = await detail(saved);
  const writesBeforeConflict = writes.length;
  assert.equal((await post('/' + saved + '/messages', {
    text: 'outdated', attachment: liveSaved.attachment, expectedTurnId: null, lastStoredTurnId: 'old',
  })).status, 409);
  assert.equal(writes.length, writesBeforeConflict);
  const disconnect = once(clients.get(saved)!, 'close');
  clients.get(saved)!.terminate();
  await disconnect;
  savedStatus = 'notLoaded';
  storedTurn = null;
  const empty = await detail(saved);
  assert.equal(empty.lastStoredTurnId, null);
  assert.equal((await continueSaved(empty.attachment)).status, 409);
  assert.equal(writes.length, writesBeforeConflict);
  const current = await detail(saved);
  assert.equal((await post('/' + saved + '/messages', {
    text: 'first turn', attachment: current.attachment, expectedTurnId: null, lastStoredTurnId: null,
  })).status, 204);
  assert.deepEqual(writes.slice(writesBeforeConflict), ['turn/start']);

  await t.test('interrupt is bound to a loaded running turn and excludes concurrent writes', async () => {
    const stop = (id: string, attachment: string, expectedTurnId: string | null) =>
      post('/' + id + '/interrupt', { attachment, expectedTurnId });
    const stopA = () => stop(first, fresh.attachment, 'turn');
    assert.equal((await stopA()).status, 409); // WAIT
    flags = [];
    assert.equal((await stopA()).status, 409); // RUN with a pending request from resume
    resolve(clients.get(first)!, first);
    assert.equal((await detail(first)).prompts.length, 0);
    assert.equal((await stop(first, a.attachment, 'turn')).status, 409); // old connection
    assert.equal((await stop(first, fresh.attachment, null)).status, 409);
    turnStatus = 'completed';
    assert.equal((await stopA()).status, 409);
    turnId = 'next';
    turnStatus = 'inProgress';
    assert.equal((await stopA()).status, 409); // B is active
    turnId = 'turn';
    const unload = once(clients.get(saved)!, 'close');
    clients.get(saved)!.terminate();
    await unload;
    savedStatus = 'notLoaded';
    const snapshot = await detail(saved);
    const resumeCount = resumes.length;
    assert.equal((await stop(saved, snapshot.attachment, 'turn')).status, 409);
    assert.equal(resumes.length, resumeCount);
    assert.equal((await detail(saved)).task.unloaded, true);

    const sendDuringRun = () => post('/' + first + '/messages', {
      text: 'additional input', attachment: fresh.attachment, expectedTurnId: 'turn',
    });
    const stateGate = pause('thread/turns/list');
    const changedDuringRead = stopA();
    await stateGate.entered;
    send(clients.get(first)!, {
      method: 'thread/status/changed', params: { threadId: first, status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
    });
    stateGate.release();
    assert.equal((await changedDuringRead).status, 409);
    const readGate = pause('thread/turns/list');
    const becamePending = stopA();
    await readGate.entered;
    send(clients.get(first)!, { method: 'item/commandExecution/requestApproval', id: 1, params: { threadId: first } });
    readGate.release();
    assert.equal((await becamePending).status, 409);
    resolve(clients.get(first)!, first);
    assert.equal((await detail(first)).prompts.length, 0);
    const sendGate = pause('turn/steer');
    const sending = sendDuringRun();
    await sendGate.entered;
    try {
      assert.equal((await stopA()).status, 409);
    } finally { sendGate.release(); }
    assert.equal((await sending).status, 204);
    assert.deepEqual(interrupts, []);

    // A client tool with no resolution notification must not block stopping this turn.
    dynamicCall(5, 'update_running_summary');
    assert.deepEqual((await detail(first)).prompts, []);
    const stopGate = pause('turn/interrupt');
    const stopping = stopA();
    await stopGate.entered;
    const writeCount = writes.length;
    try {
      assert.equal((await sendDuringRun()).status, 409);
      assert.equal((await stopA()).status, 409);
    } finally { stopGate.release(); }
    assert.equal(writes.length, writeCount);
    assert.equal((await stopping).status, 204);
    assert.equal((await detail(first)).interruption, 'requested');
    assert.equal((await stopA()).status, 409);
    turnStatus = 'interrupted';
    assert.equal((await detail(first)).interruption, 'interrupted');
    turnId = 'next';
    turnStatus = 'inProgress';
    assert.equal((await detail(first)).interruption, null);
    assert.equal((await stopA()).status, 409);
    assert.deepEqual(interrupts, [{ threadId: first, turnId: 'turn' }]);
  });
  await t.test('rich inputs revalidate the skill source and turn, and leave saved tasks unloaded on rejection', async () => {
    const snapshot = await detail(saved);
    assert.equal(snapshot.task.unloaded, true);
    const route = '/' + saved;
    const skillsUrl = route + '/skills?attachment=' + snapshot.attachment;
    assert.equal((await get(route + '/skills?attachment=expired')).status, 409);
    const resumeCount = resumes.length;
    const { skills }: { skills: TaskSkill[] } = await (await get(skillsUrl)).json();
    assert.equal(skills.length, 2);
    assert.notEqual(skills[0].id, skills[1].id);
    assert.deepEqual(skills.map(s => [s.scope, s.description, s.trigger]), [['project', 'one', '$'], ['user', 'two', '$']]);
    assert.ok(!JSON.stringify(skills).includes('/private'));
    assert.equal(resumes.length, resumeCount);
    cwd = join(directory, 'gone');
    const missing = await get(skillsUrl);
    assert.equal(missing.status, 422);
    assert.equal((await missing.json()).code, 'SKILL_DIRECTORY_UNAVAILABLE');
    cwd = directory;

    const payload = { text: '', attachment: snapshot.attachment, expectedTurnId: null, lastStoredTurnId: null };
    const submit = (extra: object) => post(route + '/messages', { ...payload, ...extra });
    const image = { mediaType: 'image/gif', data: Buffer.from('GIF89a').toString('base64') };
    const writeCount = writes.length;
    const calls = methods.length;
    for (const extra of [
      { images: [image, image, image, image, image] }, { images: [{ ...image, mediaType: 'image/png' }] },
      { images: [{ mediaType: 'image/gif', data: Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(10 * 1024 ** 2)]).toString('base64') }] },
      { images: [{ ...image, data: image.data + '!!!' }] },
      { skillIds: Array(9).fill(skills[0].id) }, { images: [{ path: '/private/file' }] },
    ]) assert.equal((await submit(extra)).status, 400);
    assert.equal(methods.length, calls);
    assert.deepEqual(await readdir(uploadRoot).catch(() => []), []);
    fixtureSkills[1].enabled = false;
    assert.equal((await (await submit({ skillIds: [skills[1].id] })).json()).code, 'UNKNOWN_SKILL');
    fixtureSkills[1].enabled = true;
    const removed = fixtureSkills.splice(1, 1)[0];
    assert.equal((await (await submit({ skillIds: [skills[1].id] })).json()).code, 'UNKNOWN_SKILL');
    fixtureSkills.splice(1, 0, removed);
    assert.equal((await submit({ skillIds: ['missing'] })).status, 400);
    assert.equal(writes.length, writeCount);
    assert.equal(resumes.length, resumeCount);

    const gate = pause('skills/list');
    const raced = submit({ images: [image], skillIds: [skills[1].id] });
    await gate.entered;
    storedTurn = 'external';
    gate.release();
    assert.equal((await raced).status, 409);
    const buckets = await readdir(uploadRoot);
    for (const bucket of buckets) assert.deepEqual(await readdir(join(uploadRoot, bucket)), []);
    assert.equal(writes.length, writeCount);
    assert.equal(resumes.length, resumeCount);

    // Codex 0.177.3: a profile CLI can retain the writer even after the turn ends.
    resumeError = 'thread ' + first + ' already has an active writer';
    assert.equal((await (await submit({ lastStoredTurnId: 'external', text: 'next' })).json()).code, 'CODEX_STALE');
    resumeError = 'thread ' + saved + ' already has an active writer';
    const blocked = await submit({ lastStoredTurnId: 'external', images: [image] });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, 'CODEX_ACTIVE_WRITER');
    assert.equal(writes.length, writeCount);
    for (const bucket of await readdir(uploadRoot)) assert.deepEqual(await readdir(join(uploadRoot, bucket)), []);
    const stillSaved = await detail(saved);
    assert.equal(stillSaved.task.unloaded, true);
    assert.equal(stillSaved.attachment, snapshot.attachment);
    resumeError = undefined;

    assert.equal((await submit({ lastStoredTurnId: 'external', skillIds: [skills[1].id, skills[1].id],
      images: [image], text: 'use $check now', path: '/client/path' })).status, 204);
    assert.equal(forceReload, true);
    assert.deepEqual(input.map(i => i.type), ['text', 'localImage', 'skill']);
    assert.equal(input[0].text, 'use $check now');
    assert.equal(input[2].path, fixtureSkills[1].path);
    assert.equal((await stat(input[1].path!)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(input[1].path!))).mode & 0o777, 0o700);

    turnId = 'turn';
    const running = await detail(first);
    const { skills: live } = await (await get('/' + first + '/skills?attachment=' + running.attachment)).json();
    assert.equal((await post('/' + first + '/messages', { attachment: running.attachment, text: '', skillIds: [live[0].id],
      expectedTurnId: turnId })).status, 204);
    assert.equal(writes.at(-1), 'turn/steer');
    assert.deepEqual(input[1], { type: 'skill', name: 'check', path: fixtureSkills[0].path });
    assert.equal(input[0].text, '[$check](/private/one/SKILL.md)');

    // The daemon rejects this steer after staging. The rejected file must not survive.
    turnId = 'other';
    assert.equal((await post('/' + first + '/messages', { attachment: running.attachment, text: '',
      images: [image], expectedTurnId: turnId })).status, 409);
    const remaining = await Promise.all((await readdir(uploadRoot)).map(bucket => readdir(join(uploadRoot, bucket))));
    assert.equal(remaining.flat().length, 1);

    const bigImage = (size: number) => {
      const bytes = Buffer.alloc(size);
      bytes.write('GIF89a');
      return { mediaType: 'image/gif', data: bytes.toString('base64') };
    };
    const attachment = (await detail(saved)).attachment;
    const near = { ...payload, attachment, lastStoredTurnId: 'external', images: [bigImage(10 * 1024 ** 2), bigImage(1)] };
    const overhead = Buffer.byteLength(JSON.stringify(near)) - near.images[1].data.length;
    const n = 3 * Math.floor((MAX_TASK_REQUEST_BYTES - overhead) / 4);
    near.images[1] = bigImage(n);
    assert.ok(Math.abs(Buffer.byteLength(JSON.stringify(near)) - MAX_TASK_REQUEST_BYTES) < 4);
    assert.equal((await submit(near)).status, 204);
    const before = methods.length;
    near.images[1] = bigImage(n + 3);
    assert.equal((await submit(near)).status, 413);
    assert.equal(methods.length, before);
    disconnectSkills = true;
    const offline = await get(route + '/skills?attachment=' + attachment);
    assert.equal(offline.status, 503);
    assert.equal((await offline.json()).code, 'CODEX_OFFLINE');
  });

});
