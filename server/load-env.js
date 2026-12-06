// Load environment variables from .env before other imports execute.
import fs from 'fs';
import os from 'os';
import path from 'path';

import { findAppRoot, getModuleDir } from './utils/runtime-paths.js';

const __dirname = getModuleDir(import.meta.url);
const APP_ROOT = findAppRoot(__dirname);

for (const candidate of [
  process.env.DODOMUX_ENV_FILE,
  path.join(os.homedir(), '.dodomux', 'dodomux.env'),
  path.join(APP_ROOT, '.env'),
].filter(Boolean)) {
  try {
    if (!fs.existsSync(candidate)) continue;
    const envFile = fs.readFileSync(candidate, 'utf8');
    envFile.split('\n').forEach((line) => {
      const trimmedLine = line.trim();
      if (trimmedLine && !trimmedLine.startsWith('#')) {
        const [key, ...valueParts] = trimmedLine.split('=');
        if (key && valueParts.length > 0 && !process.env[key]) {
          process.env[key] = valueParts.join('=').trim().replace(/^['"]|['"]$/g, '');
        }
      }
    });
  } catch {
    // Optional env file
  }
}

// Isolate DodoMux local storage in ~/.dodomux/dodomux.db
export const DODOMUX_DATA_DIR = path.join(os.homedir(), '.dodomux');
export const DEFAULT_DATABASE_PATH = path.join(DODOMUX_DATA_DIR, 'dodomux.db');

if (!process.env.DATABASE_PATH) {
  process.env.DATABASE_PATH = DEFAULT_DATABASE_PATH;
}
