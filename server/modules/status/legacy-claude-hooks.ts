import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { ClaudeQuotaError, readClaudeSettings, serialized, shQuote, writeSettings } from './claude-quota.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function removeLegacyClaudeHooks(homeDir = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR || join(homeDir, '.claude')) {
  return serialized(async () => {
    const dir = join(homeDir, '.dodomux', 'claude-events');
    const wrapper = join(dir, 'observe.sh');
    const command = shQuote(wrapper);
    const settingsFile = join(configDir, 'settings.json');
    const settings = await readClaudeSettings(settingsFile);
    const hooks = settings.value.hooks;
    if (hooks === undefined) return false;
    if (!isRecord(hooks)) throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Invalid Claude hooks.');

    let changed = false;
    for (const event of ['UserPromptSubmit', 'PermissionRequest', 'Stop', 'SessionEnd']) {
      const groups = hooks[event];
      if (groups === undefined) continue;
      if (!Array.isArray(groups)) throw new ClaudeQuotaError('CLAUDE_SETTINGS_UNREADABLE', 'Invalid Claude hook list.');
      const remaining = groups.flatMap(group => {
        if (!isRecord(group) || !Array.isArray(group.hooks)) return [group];
        const others = group.hooks.filter(hook => !(isRecord(hook) && hook.type === 'command' &&
          (hook.command === command || (event === 'PermissionRequest' && hook.command === command + ' --respond'))));
        if (others.length === group.hooks.length) return [group];
        changed = true;
        return others.length ? [{ ...group, hooks: others }] : [];
      });
      if (remaining.length) hooks[event] = remaining;
      else if (groups.length) delete hooks[event];
    }
    if (!changed) return false;
    if (!Object.keys(hooks).length) delete settings.value.hooks;
    await writeSettings(settingsFile, settings);

    const info = await fs.lstat(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (info?.isDirectory() && info.uid === process.getuid?.()) {
      await fs.rm(wrapper, { force: true });
      await fs.rm(join(dir, 'bridge.mjs'), { force: true });
      await fs.rmdir(dir).catch(error => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
      });
    }
    return true;
  });
}
