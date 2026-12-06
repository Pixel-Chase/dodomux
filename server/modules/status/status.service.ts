import type { ServerStatusResponse } from '../../../shared/server-status.js';

import { createClaudeQuotaIntegration, type ClaudeQuotaIntegration } from './claude-quota.js';
import { createCodexQuotaReader, type CodexQuotaReader } from './codex-quota.js';
import { createSystemSampler, type SystemSampler } from './system-metrics.js';

export type ServerStatusService = {
  /** `rates: false` skips CPU usage and network rates, for readers that only need levels (the push monitor). */
  read(options?: { rates?: boolean }): Promise<ServerStatusResponse>;
};

export function createServerStatusService(deps: {
  system: SystemSampler;
  codex: CodexQuotaReader;
  claude: Pick<ClaudeQuotaIntegration, 'read'>;
  now?: () => number;
}): ServerStatusService {
  const now = deps.now ?? (() => Date.now());
  return {
    async read(options = {}) {
      const [system, claude, codex] = await Promise.all([
        deps.system.read(options),
        deps.claude.read(),
        deps.codex.read(),
      ]);
      return { generatedAt: now(), system, quotas: { claude, codex } };
    },
  };
}

export const claudeQuotaIntegration = createClaudeQuotaIntegration();

export const serverStatusService = createServerStatusService({
  system: createSystemSampler(),
  codex: createCodexQuotaReader(),
  claude: claudeQuotaIntegration,
});
