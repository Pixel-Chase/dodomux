import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import { AppError } from '@/shared/utils.js';

import type { TaskSkill } from '../../../shared/codex-tasks.js';

import type { CodexConnection } from './connection.js';

type Metadata = {
  name: string; path: string; enabled: boolean; scope: 'repo' | 'user' | 'system' | 'admin';
  description: string; shortDescription?: string; interface?: { shortDescription?: string };
  pluginId?: string;
};
type ScopedSkills = { cwd: string; skills: Metadata[]; errors: unknown[] };
type SkillEntry = { choice: TaskSkill; path: string };
const scopes = { repo: 'project', user: 'user', system: 'builtin', admin: 'builtin' } as const;

export async function listSkillEntries(connection: CodexConnection, cwd: string, threadId: string, forceReload: boolean) {
  // 0.174 still returns global skills for a missing cwd. Verify the project independently.
  if (!isAbsolute(cwd) || !(await stat(cwd).catch(() => null))?.isDirectory()) {
    throw new AppError('The task directory is unavailable.', { statusCode: 422, code: 'SKILL_DIRECTORY_UNAVAILABLE' });
  }
  const { data } = await connection.call<{ data: ScopedSkills[] }>('skills/list', { cwds: [cwd], forceReload });
  const entries: SkillEntry[] = [];
  for (const group of data) {
    if (group.cwd !== cwd) continue;
    if (group.errors.length) console.warn('[Codex] Skill discovery errors:', group.errors.length);
    for (const s of group.skills) {
      if (!s.enabled || !s.name || typeof s.path !== 'string' || !isAbsolute(s.path) || !Object.hasOwn(scopes, s.scope)) continue;
      const id = createHash('sha256').update(JSON.stringify([threadId, s.scope, s.name, s.path, s.pluginId])).digest('hex');
      entries.push({ path: s.path, choice: {
        id, name: s.name, description: s.interface?.shortDescription || s.shortDescription || s.description,
        scope: scopes[s.scope], trigger: '$',
      } });
    }
  }
  return entries;
}

export function resolveSkills(entries: SkillEntry[], ids: string[]) {
  return ids.map(id => {
    const matches = entries.filter(e => e.choice.id === id);
    if (matches.length !== 1) {
      throw new AppError('The selected skill is unavailable.', { statusCode: 400, code: 'UNKNOWN_SKILL' });
    }
    return { type: 'skill' as const, name: matches[0].choice.name, path: matches[0].path };
  });
}

type SelectedSkill = { name: string; path: string };

export function skillMention({ name, path }: SelectedSkill) {
  const destination = path.split('/').map(part => encodeURIComponent(part)
    .replace(/[()]/g, c => c === '(' ? '%28' : '%29')).join('/');
  return `[$${name}](${destination})`;
}

// Periods and colons can separate namespace components, but trailing punctuation
// belongs to the user's sentence and must not make an existing mention disappear.
export const SKILL_REFERENCE = /\$([\w-]+(?:[.:][\w-]+)*)/g;

export function skillText(draft: string, skills: SelectedSkill[], steer: boolean): string {
  if (!skills.length) return draft;
  const references = new Map<string, string[]>();
  for (const skill of skills) {
    const tokens = references.get(skill.name) ?? [];
    const token = steer ? skillMention(skill) : '$' + skill.name;
    if (!tokens.includes(token)) tokens.push(token);
    references.set(skill.name, tokens);
  }
  // Normalize a previously rendered link before inserting the verified selection.
  let body = draft;
  for (const skill of skills) body = body.replaceAll(skillMention(skill), () => '$' + skill.name);
  const text = body.replace(SKILL_REFERENCE, (original, name: string) => {
    const tokens = references.get(name);
    references.delete(name);
    return tokens ? tokens.join(' ') : original;
  });
  return [...Array.from(references.values()).flat(), text].filter(Boolean).join(' ');
}
