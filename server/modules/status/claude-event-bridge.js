// Standalone helper copied to the private data directory. Never import app
// modules or print diagnostics. Only --respond may emit a permission decision.
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

function owner() {
  const pane = process.env.TMUX_PANE;
  const socket = process.env.TMUX?.replace(/,\d+,\d+$/, '');
  if (!pane || !socket) return null;
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  let pid = process.ppid;
  // A hook is a child of Claude, usually through /bin/sh. Never search
  // unrelated processes by cwd, session id or most recent transcript.
  for (let depth = 0; depth < 5 && pid > 1; depth++) {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(join(dir, 'sessions', pid + '.json'), 'utf8'));
    } catch {
      pid = Number(fields[1]);
      continue;
    }
    if (receipt.pid !== pid || receipt.kind !== 'interactive' || receipt.parkedJobId ||
        String(receipt.procStart) !== fields[19] || !receipt.tmux?.endsWith('.' + pane)) return null;
    return { pid, ticks: fields[19], session: receipt.sessionId, pane, socket,
      stamp: receipt.statusUpdatedAt, status: receipt.status };
  }
  return null;
}

async function hook(event, timer) {
  let identity = owner();
  if (!identity || identity.session !== event.session_id || event.agent_id) return;
  // The interactive CLI can start this invocation before it publishes the
  // waiting receipt. Only follow this still-live hook's own parent generation.
  if (process.argv[3] === '--respond' && event.hook_event_name === 'PermissionRequest') {
    for (let attempt = 0; identity.status === 'busy' && attempt < 10; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const next = owner();
      if (!next || next.pid !== identity.pid || next.ticks !== identity.ticks ||
          next.session !== identity.session || next.socket !== identity.socket || next.pane !== identity.pane ||
          (next.status === 'busy' && next.stamp !== identity.stamp)) return;
      identity = next;
    }
  }
  const packet = { ...identity, event: event.hook_event_name };
  const input = event.tool_input;
  if (packet.event === 'PermissionRequest' && identity.status === 'waiting') {
    packet.tool = event.tool_name;
    if (packet.tool === 'AskUserQuestion') packet.questions = input?.questions;
    if (packet.tool === 'ExitPlanMode') packet.plan = input?.plan;
    if (packet.tool === 'Bash') packet.command = input?.command;
    if (packet.tool === 'Edit' || packet.tool === 'Write') packet.file = input?.file_path;
    if (process.argv[3] === '--respond' && input && !event.mcp_server) {
      // Never approve a plan with undisplayed extra permission requests.
      if (packet.tool === 'ExitPlanMode' && Object.keys(input).some(k => k !== 'plan' && k !== 'planFilePath')) {
        const review = { ...input };
        delete review.planFilePath;
        packet.plan = input.plan && JSON.stringify(review, null, 2);
      }
      if (packet.tool === 'Edit' || packet.tool === 'Write') packet.change = JSON.stringify(input, null, 2);
      packet.respond = ['AskUserQuestion', 'ExitPlanMode', 'Bash', 'Edit', 'Write'].includes(packet.tool);
      // Include any non-default execution flags with the command for review.
      if (packet.tool === 'Bash' && Object.keys(input).some(k => k !== 'command' && k !== 'description')) {
        packet.command = JSON.stringify(input, null, 2);
      }
    }
  }
  const client = connect(process.argv[2]);
  client.on('error', () => client.destroy());
  client.on('connect', () => {
    const frame = JSON.stringify(packet) + '\n';
    if (!packet.respond) return client.end(frame);
    clearTimeout(timer);
    client.setTimeout(605_000, () => client.destroy());
    client.write(frame);
  });
  if (!packet.respond) return;
  let data = '';
  client.setEncoding('utf8').on('data', chunk => {
    data += chunk;
    if (data.length > 128 * 1024) client.destroy();
  });
  client.on('end', () => {
    try {
      const response = JSON.parse(data);
      const live = owner();
      if (live?.status !== 'waiting' || live.stamp !== identity.stamp || live.session !== identity.session ||
          live.pid !== identity.pid || live.ticks !== identity.ticks) return;
      const decision = { behavior: response.behavior };
      if (response.behavior === 'allow') {
        if (packet.tool === 'AskUserQuestion') {
          if (!input.questions.every(q => typeof response.answers?.[q.question] === 'string')) return;
          decision.updatedInput = { ...input, answers: response.answers };
        }
        if (packet.tool === 'ExitPlanMode') decision.updatedInput = input;
      } else if (response.behavior === 'deny') {
        if (typeof response.message === 'string') decision.message = response.message;
      } else return;
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }) + '\n');
    } catch { /* Disconnect, cancellation or a stale owner leaves the CLI in charge. */ }
  });
}

function runHook() {
  const timer = setTimeout(() => process.exit(0), 800);
  timer.unref();
  let data = '';
  process.stdin.setEncoding('utf8').on('data', chunk => {
    data += chunk;
    if (data.length > 256 * 1024) process.exit(0);
  }).on('end', () => {
    try { void hook(JSON.parse(data), timer).catch(() => {}); } catch { /* Missing receipt, offline or unsupported CLI. */ }
  });
}

// Optional stdio MCP prototype. A separate local connection per request
// carries exactly one decision. Disconnecting never implies consent.
function runChannel() {
  const send = packet => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
  let pending = null;
  const seen = new Set();
  function dispatch({ id, method, params }) {
    if (method === 'initialize') {
      send({ id, result: {
        protocolVersion: '2025-11-25',
        capabilities: { experimental: { 'claude/channel': {}, 'claude/channel/permission': {} } },
        serverInfo: { name: 'dodomux', version: '0.1.0' },
      } });
    } else if (method === 'ping') send({ id, result: {} });
    else if (method === 'notifications/claude/channel/permission_request') {
      pending?.destroy();
      pending = null;
      const request = params?.request_id;
      if (params?.tool_name !== 'Bash' || typeof request !== 'string' || !/^[a-km-z]{5}$/.test(request) ||
          seen.has(request) || seen.size >= 4096) return;
      seen.add(request);
      const identity = owner();
      if (identity?.status !== 'waiting') return;
      const preview = JSON.parse(params.input_preview);
      if (typeof preview?.command !== 'string' || !preview.command || preview.command.length > 3500) return;
      const client = connect(process.argv[2]);
      pending = client;
      client.on('error', () => client.destroy());
      client.on('connect', () => client.write(JSON.stringify({
        ...identity, event: 'Channel', command: preview.command,
      }) + '\n'));
      let answer = '';
      client.setEncoding('utf8').on('data', chunk => {
        answer += chunk;
        if (answer.length > 16) client.destroy();
      });
      client.on('end', () => {
        if (client !== pending || (answer !== 'allow' && answer !== 'deny')) return;
        pending = null;
        try {
          const live = owner();
          if (live?.status !== 'waiting' || live.stamp !== identity.stamp || live.session !== identity.session ||
              live.pid !== identity.pid || live.ticks !== identity.ticks) return;
          send({ method: 'notifications/claude/channel/permission', params: { request_id: request, behavior: answer } });
        } catch { /* Owner exited. */ }
      });
    } else if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
  }
  let buffer = '';
  process.stdin.setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 256 * 1024) process.exit(1);
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try { dispatch(JSON.parse(line)); } catch { /* Unknown frame or stale process. */ }
    }
  }).on('end', () => pending?.destroy());
}

if (process.argv[3] === '--channel') runChannel();
else runHook();
