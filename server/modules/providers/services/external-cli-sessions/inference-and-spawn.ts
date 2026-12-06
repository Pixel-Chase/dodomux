import { constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute, relative, sep, delimiter, dirname } from 'node:path';
import { mkdir, realpath, stat, lstat, access } from 'node:fs/promises';


import {
  supportsExternalCliFullAccess,
  type ExternalSpawnCli,
  type FullAccessExternalSpawnCli,
} from '../../../../../shared/external-cli-spawn.js';
import type { TmuxPaneIdentity } from '../../../../../shared/tmux.js';
import { tmuxPaneIdentityKey } from '../../../../../shared/tmux.js';
import { resolveTmuxSpawnLaunch } from '../tmux-spawn-scope.service.js';
import { isFullAccessSpawnDisabled } from '../full-access-spawn-policy.js';
import { PANE_TAGS } from '../tmux-pane-tags.js';

import type { ExternalCliSession, ExternalPane, ProcessTreeEntry } from './contracts-and-resume.js';
import type { ExternalProviderSessionInference } from './provider-runtime-inference.js';
import { applyInferredProviderSessionIds, inferClaudeSessionIds } from './provider-runtime-inference.js';
import { inferFreshCodexThreadIds, inferOpenCodexThreadIds } from './codex-runtime-inference.js';
import { inferSharedCodexForkIds } from './codex-fork-inference.js';
import { runCommand } from './process-classification.js';


export async function inferExternalProviderSessionIds(args: {
  sessions: ExternalCliSession[];
  attemptableSessions: ExternalCliSession[];
  panes: ExternalPane[];
  procs: ProcessTreeEntry[];
}): Promise<ExternalProviderSessionInference> {
  const safeSessions = args.sessions.filter((session) => !session.connectionIssue);
  const attemptableTargetKeys = new Set(
    args.attemptableSessions.map((session) => tmuxPaneIdentityKey(session.tmux)),
  );

  const [observedCodex, inferredClaude, freshCodex] = await Promise.all([
    inferOpenCodexThreadIds({
      sessions: safeSessions,
      panes: args.panes,
      procs: args.procs,
    }),
    inferClaudeSessionIds({
      sessions: safeSessions,
      panes: args.panes,
      procs: args.procs,
    }),
    args.attemptableSessions.some((session) => session.kind === 'codex')
      ? inferFreshCodexThreadIds({
        sessions: args.attemptableSessions,
        panes: args.panes,
        procs: args.procs,
      })
      : Promise.resolve(new Map<string, string>()),
  ]);
  const inferredFreshCodex = new Map(
    [...freshCodex].filter(([targetKey]) => attemptableTargetKeys.has(targetKey)),
  );
  const inferredForks = await inferSharedCodexForkIds({
    sessions: safeSessions,
    panes: args.panes,
    procs: args.procs,
    observed: observedCodex,
    attemptableTargetKeys,
  });
  const authoritativeTargetKeys = new Set([
    ...observedCodex.keys(),
    ...inferredClaude.keys(),
  ]);
  const directIds = new Map([
    ...inferredFreshCodex,
    ...inferredForks,
    ...inferredClaude,
    ...observedCodex,
  ]);
  const withDirectIds = applyInferredProviderSessionIds(
    safeSessions,
    directIds,
    authoritativeTargetKeys,
    new Set(inferredForks.keys()),
  );
  // Claude and Codex bind through receipts, resume ids and open transcripts;
  // the indexed-database inference only served providers DodoMux dropped.
  void withDirectIds;
  return {
    ids: directIds,
    authoritativeTargetKeys,
    displayOverrideTargetKeys: new Set(inferredForks.keys()),
  };
}

export function normalizeExternalPaneOutput(output: string, maxChars = 32_768): string {
  const plain = output
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001A\u001C-\u001F\u007F]/g, '')
    .trimEnd();
  return plain.length > maxChars ? plain.slice(-maxChars) : plain;
}

function isWithinHome(home: string, target: string): boolean {
  const rel = relative(home, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function expandExternalCliCwd(input: string, home: string): string | null {
  if (input.includes('\0')) return null;
  const trimmed = input.trim();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : join(home, trimmed);
}

type EnsureHomeCwdIo = {
  realpath(pathname: string): Promise<string>;
  lstat(pathname: string): Promise<{ isDirectory(): boolean }>;
  mkdir(pathname: string): Promise<unknown>;
  stat(pathname: string): Promise<{ isDirectory(): boolean }>;
};

const defaultEnsureHomeCwdIo: EnsureHomeCwdIo = {
  realpath,
  lstat,
  mkdir,
  stat,
};

function hasFsErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** Creates a missing absolute cwd by walking every component below canonical HOME. */
export async function ensureHomeCwd(
  cwd: string,
  home = homedir(),
  io: EnsureHomeCwdIo = defaultEnsureHomeCwdIo,
): Promise<string | null> {
  if (cwd.includes('\0') || !isAbsolute(cwd)) return null;
  try {
    const homeReal = await io.realpath(home);
    const rel = relative(homeReal, cwd);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const components = rel.split(sep).filter(Boolean);

    if (process.platform !== 'win32') {
      // Node has no openat/mkdirat, so a race-free create under HOME is not
      // possible here. Fail closed: accept only an existing directory whose
      // canonical path is exactly the requested one (no symlink anywhere).
      const target = join(homeReal, ...components);
      const resolved = await io.realpath(target);
      if (resolved !== target) return null;
      return (await io.stat(resolved)).isDirectory() ? resolved : null;
    }

    // Windows fallback: nix does not expose the Unix openat/mkdirat contract
    // there, so retain the existing stepwise behavior on that platform.
    let canonicalPath = homeReal;
    for (const component of components) {
      const expectedPath = join(canonicalPath, component);
      try {
        const entry = await io.lstat(expectedPath);
        if (!entry.isDirectory()) return null;
      } catch (error) {
        if (!hasFsErrorCode(error, 'ENOENT')) return null;
        try {
          await io.mkdir(expectedPath);
        } catch (mkdirError) {
          if (!hasFsErrorCode(mkdirError, 'EEXIST')) return null;
          const racedEntry = await io.lstat(expectedPath);
          if (!racedEntry.isDirectory()) return null;
        }
      }

      const resolved = await io.realpath(expectedPath);
      if (resolved !== expectedPath) return null;
      canonicalPath = resolved;
    }

    return (await io.stat(canonicalPath)).isDirectory() ? canonicalPath : null;
  } catch {
    return null;
  }
}

/** Resolves a web spawn cwd and rejects traversal/symlink escape outside HOME. */
export async function resolveExternalCliCwd(input: string): Promise<string | null> {
  const home = homedir();
  const expanded = expandExternalCliCwd(input, home);
  if (!expanded) return null;
  try {
    const [homeReal, resolved] = await Promise.all([realpath(home), realpath(expanded)]);
    if (!isWithinHome(homeReal, resolved)) return null;
    return (await stat(resolved)).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

/** Resolves a web spawn cwd, creating a missing directory only after containment is proven. */
export async function ensureExternalCliCwd(input: string): Promise<string | null> {
  const home = homedir();
  const expanded = expandExternalCliCwd(input, home);
  return expanded ? ensureHomeCwd(expanded, home) : null;
}

export type { ExternalSpawnCli } from '../../../../../shared/external-cli-spawn.js';

export const EXTERNAL_CLI_COMMANDS: Record<ExternalSpawnCli, readonly string[]> = {
  claude: ['claude'],
  codex: ['codex'],
};

export type ExternalCliExecutableResolverOptions = {
  path?: string;
  pathExt?: string;
  platform?: NodeJS.Platform;
  isExecutable?: (candidate: string) => Promise<boolean>;
};

export function withoutNodeModulesBins(pathValue: string): string {
  return pathValue
    .split(delimiter)
    .filter((entry) => entry && !(dirname(entry).endsWith(`${sep}node_modules`) && entry.endsWith(`${sep}.bin`)))
    .join(delimiter);
}

export function buildExternalCliRuntimePath(
  pathValue = process.env.PATH ?? '',
  home = homedir(),
  nodeExecutable = process.execPath,
  executable?: string,
): string {
  const preferred = [
    executable ? dirname(executable) : null,
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.npm-global', 'bin'),
    dirname(nodeExecutable),
  ].filter((entry): entry is string => Boolean(entry));
  const inherited = withoutNodeModulesBins(pathValue).split(delimiter).filter(Boolean);
  return [...new Set([...preferred, ...inherited])].join(delimiter);
}

/** Resolves user-installed agents without letting DodoMux's npm scripts shadow them. */
export async function resolveExternalCliExecutable(
  cli: ExternalSpawnCli,
  options: ExternalCliExecutableResolverOptions = {},
): Promise<string> {
  const commands = EXTERNAL_CLI_COMMANDS[cli];
  const platform = options.platform ?? process.platform;
  const searchPath = options.path === undefined
    ? buildExternalCliRuntimePath()
    : withoutNodeModulesBins(options.path);
  const extensions = platform === 'win32'
    ? (options.pathExt ?? process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];
  const isExecutable = options.isExecutable ?? (async (candidate: string) => {
    try {
      await access(candidate, fsConstants.X_OK);
      return (await stat(candidate)).isFile();
    } catch {
      return false;
    }
  });

  for (const directory of searchPath.split(delimiter).filter(Boolean)) {
    for (const command of commands) {
      for (const extension of extensions) {
        const candidate = join(directory, `${command}${extension}`);
        if (await isExecutable(candidate)) {
          return candidate;
        }
      }
    }
  }
  return commands[0];
}

export function buildExternalCliTmuxSpawnArgs(
  executable: string,
  tmuxName: string,
  cwd: string,
  runtimePath = buildExternalCliRuntimePath(process.env.PATH ?? '', homedir(), process.execPath, executable),
  cliArgs: readonly string[] = [],
): string[] {
  // Codex and OMP terminate during detached startup without an initial grid.
  // The explicit PATH also preserves user-installed Node/Bun launchers when
  // DodoMux itself runs under systemd's intentionally minimal environment.
  return [
    'new-session', '-d',
    '-x', '120', '-y', '40',
    '-e', `PATH=${runtimePath}`,
    '-s', tmuxName,
    '-c', cwd,
    '/usr/bin/env', `PATH=${runtimePath}`, executable, ...cliArgs,
  ];
}

export const MAX_SPAWN_PROMPT_LENGTH = 16_000;

export function normalizeExternalSpawnPrompt(prompt: unknown): string | undefined {
  if (prompt === undefined || prompt === null) return undefined;
  if (typeof prompt !== 'string' || prompt.includes('\0')) {
    throw new Error('Initial prompt must be a plain string without null bytes.');
  }
  const trimmed = prompt.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_SPAWN_PROMPT_LENGTH) {
    throw new Error(`Initial prompt must not exceed ${MAX_SPAWN_PROMPT_LENGTH} characters.`);
  }
  return trimmed;
}

export function externalCliFullAccessArgs(
  cli: ExternalSpawnCli,
  fullAccess: boolean,
): readonly string[] {
  if (!fullAccess) return [];
  if (!supportsExternalCliFullAccess(cli)) {
    throw new Error(`${cli} does not support full-access interactive startup.`);
  }
  const args: Record<FullAccessExternalSpawnCli, readonly string[]> = {
    claude: ['--dangerously-skip-permissions'],
    codex: ['--dangerously-bypass-approvals-and-sandbox'],
  };
  return args[cli];
}

function parseSpawnedPaneIdentity(output: string): TmuxPaneIdentity | null {
  const [socketPath, sessionId, windowId, paneId] = output.trim().split('\t');
  if (
    !socketPath
    || !socketPath.startsWith('/')
    || !sessionId || !/^\$\d+$/.test(sessionId)
    || !windowId || !/^@\d+$/.test(windowId)
    || !paneId || !/^%\d+$/.test(paneId)
  ) {
    return null;
  }
  return { socketPath, sessionId, windowId, paneId };
}

/**
 * Boots and tags a native CLI in a fresh detached tmux session. Session
 * creation may fork the tmux server, so under systemd it runs in a transient
 * scope instead of dodomux.service's cgroup (see tmux-spawn-scope.service).
 */
export async function spawnExternalCliSession(
  cli: ExternalSpawnCli,
  tmuxName: string,
  cwd: string,
  options: {
    fullAccess?: boolean;
    prompt?: string;
    readPaneIdentity?: boolean;
    environment?: Readonly<Record<string, string | undefined>>;
    launch?: typeof resolveTmuxSpawnLaunch;
    run?: typeof runCommand;
  } = {},
): Promise<{ tmux: TmuxPaneIdentity | null }> {
  const fullAccess = options.fullAccess === true;
  if (fullAccess && isFullAccessSpawnDisabled(options.environment)) {
    throw new Error('Full-access startup is disabled by the server deployment.');
  }
  const normalizedPrompt = normalizeExternalSpawnPrompt(options.prompt);
  const run = options.run ?? runCommand;
  const executable = await resolveExternalCliExecutable(cli);
  const launch = await (options.launch ?? resolveTmuxSpawnLaunch)();
  const cliArgs = [
    ...externalCliFullAccessArgs(cli, fullAccess),
    // `--` terminates option parsing so a prompt starting with `-` is never a CLI flag.
    ...(normalizedPrompt ? ['--', normalizedPrompt] : []),
  ];
  await run(launch.command, [
    ...launch.prefixArgs,
    ...buildExternalCliTmuxSpawnArgs(executable, tmuxName, cwd, undefined, cliArgs),
  ]);
  try {
    await run('tmux', ['set-option', '-t', tmuxName, PANE_TAGS.cli_kind, cli]);
    if (fullAccess) {
      await run('tmux', ['set-option', '-t', tmuxName, PANE_TAGS.full_access, '1']);
    }
  } catch (error) {
    await run('tmux', ['kill-session', '-t', `=${tmuxName}`]).catch(() => undefined);
    throw error;
  }
  if (!options.readPaneIdentity) {
    return { tmux: null };
  }
  const paneOutput = await run('tmux', [
    'display-message',
    '-p',
    '-t',
    `=${tmuxName}:`,
    '#{socket_path}\t#{session_id}\t#{window_id}\t#{pane_id}',
  ]).catch(() => '');
  return { tmux: parseSpawnedPaneIdentity(paneOutput) };
}

export type CurrentTmuxPaneIdentity =
  | Readonly<{ state: 'hosted'; tmux: TmuxPaneIdentity }>
  | Readonly<{ state: 'not-hosted' }>
  | Readonly<{ state: 'unavailable' }>;
