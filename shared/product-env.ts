import { ENVIRONMENT_PREFIX } from './productIdentity.js';

/** The prefix upstream ChatMux used; still read so existing deployments keep their settings. */
const LEGACY_ENVIRONMENT_PREFIX = 'CHATMUX_';

/**
 * Reads the product setting `<prefix><name>`, e.g. `DODOMUX_TMUX_SOCKETS`.
 * A value set under the legacy prefix is used only when the current name is unset.
 */
export function readProductEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`${ENVIRONMENT_PREFIX}${name}`] ?? env[`${LEGACY_ENVIRONMENT_PREFIX}${name}`];
}
