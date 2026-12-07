import { parseHostDiscoveryPanes, parseHostDiscoveryProcesses } from '../host-discovery-snapshot.service.js';

import type { ExternalLocalCliKind, ExternalPane, ProcessTreeEntry } from './contracts-and-resume.js';

/** Parses pane identity and DodoMux's optional provider/session user-options. */
export function parseExternalPanes(output: string): ExternalPane[] {
  return parseHostDiscoveryPanes(output).map((pane) => ({
    name: pane.name,
    tmux: pane.tmux,
    pid: pane.pid,
    command: pane.command,
    ...(pane.cwd ? { cwd: pane.cwd } : {}),
    ...(pane.taggedKind && ['claude', 'codex'].includes(pane.taggedKind)
      ? { taggedKind: pane.taggedKind as ExternalLocalCliKind }
      : {}),
    ...(pane.fullAccess ? { fullAccess: true } : {}),
    ...(pane.alias ? { alias: pane.alias } : {}),
  }));
}

/** Parses `ps -eo pid,ppid,comm[,args]` output (header tolerated). */
export function parsePsTree(output: string): ProcessTreeEntry[] {
  return parseHostDiscoveryProcesses(output);
}
