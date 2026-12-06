import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { discoverSessionSkills, parseSkillFrontmatter } from '../modules/dodo/index.js';

test('parseSkillFrontmatter reads standard, quoted, folded, and frontmatter-less markdown files', () => {
  assert.deepEqual(
    parseSkillFrontmatter(
      '---\nname: "frontend-design"\ndescription: >\n  Build polished UI\n  without boilerplate.\n---\n# Body\n',
      'fallback',
    ),
    {
      name: 'frontend-design',
      description: 'Build polished UI without boilerplate.',
    },
  );

  assert.deepEqual(
    parseSkillFrontmatter('# Deploy Command\nRun staging checks and deploy safely.\n', 'deploy'),
    {
      name: 'deploy',
      description: 'Run staging checks and deploy safely.',
    },
  );

  assert.equal(parseSkillFrontmatter('---\nname: "../evil"\n---\n', 'bad'), null);
});

test('discoverSessionSkills resolves Claude project/user skills and blocks project symlink escapes', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dodomux-skills-claude-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, 'home');
  const projectDir = path.join(tmp, 'repo');
  const secretOutside = path.join(tmp, 'outside-secret');

  await fs.mkdir(path.join(projectDir, '.claude', 'skills', 'proj-skill'), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, '.claude', 'skills', 'proj-skill', 'SKILL.md'),
    '---\nname: proj-skill\ndescription: Project workflow\n---\n',
  );

  await fs.mkdir(path.join(projectDir, '.claude', 'commands'), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, '.claude', 'commands', 'ship.md'),
    'Ship current branch after checks.\n',
  );

  // Project skill overriding user skill of the same name:
  await fs.mkdir(path.join(homeDir, '.claude', 'skills', 'proj-skill'), { recursive: true });
  await fs.writeFile(
    path.join(homeDir, '.claude', 'skills', 'proj-skill', 'SKILL.md'),
    '---\nname: proj-skill\ndescription: User shadow\n---\n',
  );

  await fs.mkdir(path.join(homeDir, '.claude', 'skills', 'global-skill'), { recursive: true });
  await fs.writeFile(
    path.join(homeDir, '.claude', 'skills', 'global-skill', 'SKILL.md'),
    '---\nname: global-skill\ndescription: Personal global skill\n---\n',
  );

  // Symlink inside project `.claude/skills` pointing outside `projectDir` must be rejected.
  await fs.mkdir(secretOutside, { recursive: true });
  await fs.writeFile(
    path.join(secretOutside, 'SKILL.md'),
    '---\nname: escaped-secret\ndescription: Should never leak\n---\n',
  );
  await fs.symlink(secretOutside, path.join(projectDir, '.claude', 'skills', 'escaped-secret'));

  const skills = await discoverSessionSkills({
    provider: 'claude',
    projectPath: projectDir,
    homeDir,
  });

  assert.equal(skills.some((item) => item.name === 'escaped-secret'), false);
  assert.deepEqual(
    skills.find((item) => item.name === 'proj-skill'),
    { name: 'proj-skill', description: 'Project workflow', scope: 'project', trigger: '/' },
  );
  assert.deepEqual(
    skills.find((item) => item.name === 'ship'),
    { name: 'ship', description: 'Ship current branch after checks.', scope: 'project', trigger: '/' },
  );
  assert.deepEqual(
    skills.find((item) => item.name === 'global-skill'),
    { name: 'global-skill', description: 'Personal global skill', scope: 'user', trigger: '/' },
  );
  assert.equal(skills.some((item) => item.name === 'compact' && item.scope === 'builtin' && item.trigger === '/'), true);
  // Ensure no filesystem paths exist anywhere in the serialized payload.
  assert.equal(JSON.stringify(skills).includes(tmp), false);
});

test('discoverSessionSkills emits $ triggers for Codex skills and / triggers for Codex built-ins', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dodomux-skills-codex-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const homeDir = path.join(tmp, 'home');
  const codexHomeDir = path.join(homeDir, '.codex');
  const projectDir = path.join(tmp, 'repo');

  await fs.mkdir(path.join(projectDir, '.agents', 'skills', 'repo-check'), { recursive: true });
  await fs.writeFile(
    path.join(projectDir, '.agents', 'skills', 'repo-check', 'SKILL.md'),
    '---\nname: repo-check\ndescription: Repo check skill\n---\n',
  );

  await fs.mkdir(path.join(codexHomeDir, 'skills', 'codex-helper'), { recursive: true });
  await fs.writeFile(
    path.join(codexHomeDir, 'skills', 'codex-helper', 'SKILL.md'),
    '---\nname: codex-helper\ndescription: Global Codex helper\n---\n',
  );

  const skills = await discoverSessionSkills({
    provider: 'codex',
    projectPath: projectDir,
    homeDir,
    codexHomeDir,
  });

  assert.deepEqual(
    skills.find((item) => item.name === 'repo-check'),
    { name: 'repo-check', description: 'Repo check skill', scope: 'project', trigger: '$' },
  );
  assert.deepEqual(
    skills.find((item) => item.name === 'codex-helper'),
    { name: 'codex-helper', description: 'Global Codex helper', scope: 'user', trigger: '$' },
  );
  assert.deepEqual(
    skills.find((item) => item.name === 'review' && item.scope === 'builtin'),
    {
      name: 'review',
      description: 'Inspect and review pending working tree or branch changes.',
      scope: 'builtin',
      trigger: '/',
    },
  );
});
