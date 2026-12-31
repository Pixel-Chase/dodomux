// Standalone PreToolUse hook, copied to DodoMux's private data folder. It only
// records a question Claude Code is about to show, so the phone can display it.
// It must stay dependency-free, never print and never fail: any output or
// exit code could be taken as a decision about the tool call.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_INPUT = 256 * 1024;
const dir = process.argv[2];

/** The Claude process that started this hook, proven by its own PID receipt. */
function owner(sessionId) {
  const sessions = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions');
  let pid = process.ppid;
  // The hook is a descendant of Claude, usually through a shell or two.
  for (let depth = 0; depth < 6 && pid > 1; depth++) {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(join(sessions, pid + '.json'), 'utf8'));
    } catch {
      pid = Number(fields[1]);
      continue;
    }
    const matches = receipt.pid === pid && String(receipt.procStart) === fields[19] && receipt.sessionId === sessionId;
    return matches ? { pid, procStart: fields[19] } : null;
  }
  return null;
}

/** Questions of Claude processes that have ended are of no use to anyone. */
function removeEnded() {
  for (const name of readdirSync(dir)) {
    const pid = /^(\d+)\.json$/.exec(name)?.[1];
    if (!pid) continue;
    try {
      readFileSync(`/proc/${pid}/stat`);
    } catch {
      rmSync(join(dir, name), { force: true });
    }
  }
}

function record(raw) {
  const event = JSON.parse(raw);
  const questions = event.tool_input?.questions;
  if (event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'AskUserQuestion' || event.agent_id ||
      typeof event.tool_use_id !== 'string' || !Array.isArray(questions)) return;
  const process_ = owner(event.session_id);
  if (!process_) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  removeEnded();
  const file = join(dir, process_.pid + '.json');
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({
    version: 1, ...process_, sessionId: event.session_id, toolUseId: event.tool_use_id, askedAt: Date.now(), questions,
  }), { mode: 0o600 });
  renameSync(temp, file);
}

let raw = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  raw += chunk;
  if (raw.length > MAX_INPUT) process.exit(0);
}).on('end', () => {
  try { record(raw); } catch { /* The question stays in the terminal. */ }
});
