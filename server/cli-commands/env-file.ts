import fs from 'node:fs';
import path from 'node:path';

/**
 * Minimal KEY=value environment file editor used by `dodo setup`.
 *
 * - Keeps comments, ordering and unrelated keys intact.
 * - Writes atomically (temp file + rename) with mode 0600 inside a 0700 directory,
 *   because the file sits next to the session-signing secrets.
 */

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseEnvText(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!KEY_PATTERN.test(key)) continue;
    values.set(key, line.slice(separator + 1).trim().replace(/^['"]|['"]$/g, ''));
  }
  return values;
}

export function readEnvFile(filePath: string): Map<string, string> {
  try {
    return parseEnvText(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return new Map();
    throw error;
  }
}

function assertSafeValue(key: string, value: string): void {
  if (!KEY_PATTERN.test(key)) {
    throw new Error(`Invalid environment key: ${key}`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${key} must not contain line breaks.`);
  }
}

/**
 * Applies `updates` (null deletes a key) to the file and returns the new text.
 */
export function applyEnvUpdates(existingText: string, updates: Record<string, string | null>): string {
  const pending = new Map(Object.entries(updates));
  for (const [key, value] of pending) {
    if (value !== null) assertSafeValue(key, value);
  }

  const output: string[] = [];
  for (const rawLine of existingText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const separator = trimmed.indexOf('=');
    const key = !trimmed.startsWith('#') && separator > 0 ? trimmed.slice(0, separator).trim() : null;
    if (key && pending.has(key)) {
      const value = pending.get(key);
      pending.delete(key);
      if (value !== null && value !== undefined) output.push(`${key}=${value}`);
      continue;
    }
    output.push(rawLine);
  }
  while (output.length > 0 && output[output.length - 1] === '') output.pop();
  for (const [key, value] of pending) {
    if (value !== null && value !== undefined) output.push(`${key}=${value}`);
  }
  return `${output.join('\n')}\n`;
}

export function writeEnvFile(filePath: string, updates: Record<string, string | null>): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let existing = '';
  try {
    existing = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  const next = applyEnvUpdates(existing, updates);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tempPath, next, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  fs.chmodSync(filePath, 0o600);
}
