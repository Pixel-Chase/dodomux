// Load environment variables from .env before other imports execute.
import fs from 'fs';
import os from 'os';
import path from 'path';

import { findAppRoot, getModuleDir } from './utils/runtime-paths.js';

const __dirname = getModuleDir(import.meta.url);
const APP_ROOT = findAppRoot(__dirname);
// The installed service runs the compiled server (dist-server/server). A source
// checkout (`npm run dev`) reads only its own, untracked `.env`: the installed
// service's configuration (~/.dodomux/dodomux.env, or the file its
// DODOMUX_ENV_FILE names) holds production settings such as the HTTPS origin,
// passkey domain and proxies, which would refuse a session on http://localhost.
const RUNNING_FROM_SOURCE = path.basename(path.dirname(__dirname)) !== 'dist-server';
const ENV_FILES = RUNNING_FROM_SOURCE
  ? [path.join(APP_ROOT, '.env')]
  : [
    process.env.DODOMUX_ENV_FILE,
    path.join(os.homedir(), '.dodomux', 'dodomux.env'),
    path.join(APP_ROOT, '.env'),
  ];

for (const candidate of ENV_FILES.filter(Boolean)) {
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

// The installed service keeps its database in ~/.dodomux; a source checkout
// keeps its own in the untracked <checkout>/.dodomux-dev, so development needs
// no setup and never opens production data. DATABASE_PATH overrides both.
const DEFAULT_DATABASE_PATH = RUNNING_FROM_SOURCE
  ? path.join(APP_ROOT, '.dodomux-dev', 'dodomux.db')
  : path.join(os.homedir(), '.dodomux', 'dodomux.db');

if (!process.env.DATABASE_PATH) {
  process.env.DATABASE_PATH = DEFAULT_DATABASE_PATH;
}
