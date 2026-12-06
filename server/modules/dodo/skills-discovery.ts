import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type DodoSkillProvider = 'claude' | 'codex';
export type DodoSkillScope = 'project' | 'user' | 'builtin';
export type DodoSkillTrigger = '/' | '$';

/**
 * Metadata for one skill or built-in slash command exposed to the mobile UI.
 * Host filesystem paths are intentionally omitted so private directory layouts
 * never leave the server.
 */
export type DodoSkillItem = {
  name: string;
  description: string;
  scope: DodoSkillScope;
  trigger: DodoSkillTrigger;
};

const SKILL_HEAD_MAX_BYTES = 4_096;
const SKILL_DESCRIPTION_MAX_CHARS = 180;
const VALID_SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;

const CLAUDE_BUILTIN_COMMANDS: readonly DodoSkillItem[] = [
  {
    name: 'compact',
    description: 'Summarize conversation history to free up context window space.',
    scope: 'builtin',
    trigger: '/',
  },
  {
    name: 'review',
    description: 'Review code changes and highlight bugs or regressions.',
    scope: 'builtin',
    trigger: '/',
  },
  {
    name: 'clear',
    description: 'Clear the current conversation context and start fresh.',
    scope: 'builtin',
    trigger: '/',
  },
  {
    name: 'init',
    description: 'Analyze the codebase and generate a CLAUDE.md project guide.',
    scope: 'builtin',
    trigger: '/',
  },
];

const CODEX_BUILTIN_COMMANDS: readonly DodoSkillItem[] = [
  {
    name: 'review',
    description: 'Inspect and review pending working tree or branch changes.',
    scope: 'builtin',
    trigger: '/',
  },
  {
    name: 'compact',
    description: 'Compact the conversation thread to reclaim context budget.',
    scope: 'builtin',
    trigger: '/',
  },
  {
    name: 'clear',
    description: 'Start a clean conversation context in the active session.',
    scope: 'builtin',
    trigger: '/',
  },
];

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function cleanSingleLine(value: string): string {
  const collapsed = value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > SKILL_DESCRIPTION_MAX_CHARS
    ? `${collapsed.slice(0, SKILL_DESCRIPTION_MAX_CHARS - 1)}…`
    : collapsed;
}

/**
 * Parses `name` and `description` from the YAML frontmatter at the top of a
 * `SKILL.md` or `.claude/commands/*.md` file without loading a full YAML parser.
 * Supports plain scalars, quoted strings, and folded/literal (`>` / `|`) blocks.
 */
export function parseSkillFrontmatter(
  headText: string,
  fallbackName: string,
): { name: string; description: string } | null {
  const normalized = headText.replace(/\r\n?/g, '\n');
  let name = fallbackName;
  let description = '';

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx > 4) {
      const yamlBlock = normalized.slice(4, endIdx);
      const lines = yamlBlock.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
        if (!match) continue;
        const key = match[1]!.toLowerCase();
        const rawVal = match[2]!.trim();

        if (key === 'name' && rawVal && rawVal !== '>' && rawVal !== '|') {
          name = stripSurroundingQuotes(rawVal);
        } else if (key === 'description') {
          if (rawVal === '>' || rawVal === '|-' || rawVal === '>-' || rawVal === '|') {
            const folded: string[] = [];
            for (let j = i + 1; j < lines.length; j += 1) {
              const sub = lines[j]!;
              if (/^\s+\S/.test(sub)) {
                folded.push(sub.trim());
                i = j;
              } else if (!sub.trim()) {
                i = j;
              } else {
                break;
              }
            }
            description = folded.join(' ');
          } else {
            description = stripSurroundingQuotes(rawVal);
          }
        }
      }
      if (!description) {
        const body = normalized.slice(endIdx + 4).trim();
        const firstParagraph = body
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line && !line.startsWith('#'));
        if (firstParagraph) description = firstParagraph;
      }
    }
  } else {
    const firstParagraph = normalized
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith('#'));
    if (firstParagraph) description = firstParagraph;
  }

  const cleanedName = name.trim().replace(/^[/$]+/, '');
  if (!VALID_SKILL_NAME_RE.test(cleanedName)) {
    return null;
  }

  return {
    name: cleanedName,
    description: cleanSingleLine(description),
  };
}

async function safeRealpath(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

function isContainedInRealRoot(targetReal: string, rootReal: string): boolean {
  return targetReal === rootReal || targetReal.startsWith(`${rootReal}${path.sep}`);
}

async function readHeadUtf8(filePath: string, containmentRootReal: string | null): Promise<string | null> {
  const fileReal = await safeRealpath(filePath);
  if (!fileReal) return null;
  if (containmentRootReal && !isContainedInRealRoot(fileReal, containmentRootReal)) {
    return null;
  }

  let handle: fs.FileHandle | null = null;
  try {
    const stat = await fs.stat(fileReal);
    if (!stat.isFile()) return null;
    handle = await fs.open(fileReal, 'r');
    const length = Math.min(stat.size, SKILL_HEAD_MAX_BYTES);
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function scanSkillSubdirs(args: {
  dirPath: string;
  scope: DodoSkillScope;
  trigger: DodoSkillTrigger;
  containmentRootReal: string | null;
}): Promise<DodoSkillItem[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(args.dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: DodoSkillItem[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillMdPath = path.join(args.dirPath, entry.name, 'SKILL.md');
    const head = await readHeadUtf8(skillMdPath, args.containmentRootReal);
    if (head === null) continue;
    const parsed = parseSkillFrontmatter(head, entry.name);
    if (!parsed) continue;
    items.push({
      name: parsed.name,
      description: parsed.description,
      scope: args.scope,
      trigger: args.trigger,
    });
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

async function scanFlatCommandMarkdownFiles(args: {
  dirPath: string;
  scope: DodoSkillScope;
  trigger: DodoSkillTrigger;
  containmentRootReal: string | null;
}): Promise<DodoSkillItem[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(args.dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: DodoSkillItem[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const baseName = entry.name.slice(0, -3);
    const filePath = path.join(args.dirPath, entry.name);
    const head = await readHeadUtf8(filePath, args.containmentRootReal);
    if (head === null) continue;
    const parsed = parseSkillFrontmatter(head, baseName);
    if (!parsed) continue;
    items.push({
      name: parsed.name,
      description: parsed.description,
      scope: args.scope,
      trigger: args.trigger,
    });
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

export type DiscoverSessionSkillsOptions = {
  provider: DodoSkillProvider;
  projectPath?: string | null;
  homeDir?: string;
  codexHomeDir?: string;
};

/**
 * Discovers project-scoped skills, global user skills, and built-in commands
 * for a verified Claude Code or Codex tmux session.
 *
 * Project directories enforce realpath containment inside `projectPath` so an
 * untrusted repository symlink cannot read metadata outside the workspace.
 */
export async function discoverSessionSkills(
  options: DiscoverSessionSkillsOptions,
): Promise<DodoSkillItem[]> {
  const homeDir = options.homeDir ?? os.homedir();
  const codexHome = options.codexHomeDir ?? (process.env.CODEX_HOME?.trim() || path.join(homeDir, '.codex'));

  const rawProject = options.projectPath?.trim() ?? '';
  const projectRootReal =
    rawProject && path.isAbsolute(rawProject) && rawProject !== path.parse(rawProject).root
      ? await safeRealpath(rawProject)
      : null;

  const collected: DodoSkillItem[] = [];

  if (options.provider === 'claude') {
    if (projectRootReal) {
      collected.push(
        ...(await scanSkillSubdirs({
          dirPath: path.join(projectRootReal, '.claude', 'skills'),
          scope: 'project',
          trigger: '/',
          containmentRootReal: projectRootReal,
        })),
        ...(await scanFlatCommandMarkdownFiles({
          dirPath: path.join(projectRootReal, '.claude', 'commands'),
          scope: 'project',
          trigger: '/',
          containmentRootReal: projectRootReal,
        })),
      );
    }

    collected.push(
      ...(await scanSkillSubdirs({
        dirPath: path.join(homeDir, '.claude', 'skills'),
        scope: 'user',
        trigger: '/',
        containmentRootReal: null,
      })),
      ...(await scanFlatCommandMarkdownFiles({
        dirPath: path.join(homeDir, '.claude', 'commands'),
        scope: 'user',
        trigger: '/',
        containmentRootReal: null,
      })),
      ...CLAUDE_BUILTIN_COMMANDS,
    );
  } else {
    if (projectRootReal) {
      collected.push(
        ...(await scanSkillSubdirs({
          dirPath: path.join(projectRootReal, '.agents', 'skills'),
          scope: 'project',
          trigger: '$',
          containmentRootReal: projectRootReal,
        })),
        ...(await scanSkillSubdirs({
          dirPath: path.join(projectRootReal, '.codex', 'skills'),
          scope: 'project',
          trigger: '$',
          containmentRootReal: projectRootReal,
        })),
      );
    }

    collected.push(
      ...(await scanSkillSubdirs({
        dirPath: path.join(codexHome, 'skills'),
        scope: 'user',
        trigger: '$',
        containmentRootReal: null,
      })),
      ...(await scanSkillSubdirs({
        dirPath: path.join(homeDir, '.agents', 'skills'),
        scope: 'user',
        trigger: '$',
        containmentRootReal: null,
      })),
      ...CODEX_BUILTIN_COMMANDS,
    );
  }

  const deduped: DodoSkillItem[] = [];
  const seen = new Set<string>();
  for (const item of collected) {
    const key = `${item.trigger}:${item.name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}
