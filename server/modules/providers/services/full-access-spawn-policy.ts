import { readProductEnv } from '../../../../shared/product-env.js';

/** Read as `DODOMUX_DISABLE_FULL_ACCESS` (the legacy prefix is still honored). */
export const FULL_ACCESS_DISABLE_ENV = 'DISABLE_FULL_ACCESS';

/** A deployment-wide, server-authoritative kill switch for dangerous startup. */
export function isFullAccessSpawnDisabled(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = readProductEnv(FULL_ACCESS_DISABLE_ENV, environment)?.trim().toLowerCase();
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}
