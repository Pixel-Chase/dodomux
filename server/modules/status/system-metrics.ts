import fs from 'node:fs/promises';
import os from 'node:os';

import type { DiskStatus, SystemStatus } from '../../../shared/server-status.js';

/**
 * Machine readings for the Status page, from /proc, statfs and `os`. CPU
 * usage and network rates are differences between two samples, so the
 * sampler keeps the previous one; a reading that cannot be taken is null
 * rather than a guess.
 */

export type CpuTimes = { idle: number; total: number };
export type NetworkCounters = { rxBytes: number; txBytes: number };

/** The aggregate `cpu` line of /proc/stat. iowait counts as idle, as `top` does. */
export function parseProcStat(text: string): CpuTimes | null {
  const line = text.split('\n').find((entry) => entry.startsWith('cpu '));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  if (fields.length < 4 || fields.some((value) => !Number.isFinite(value) || value < 0)) return null;
  // user nice system idle iowait irq softirq steal [guest guest_nice]: guest time is already in user/nice.
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields;
  return { idle: idle + iowait, total: user + nice + system + idle + iowait + irq + softirq + steal };
}

export function cpuUsagePercent(previous: CpuTimes, current: CpuTimes): number | null {
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  if (total <= 0 || idle < 0) return null;
  return clampPercent(((total - idle) / total) * 100);
}

/** MemTotal and MemAvailable of /proc/meminfo, in bytes. Old kernels without MemAvailable fall back to free + buffers + cache. */
export function parseMeminfo(text: string): { totalBytes: number; availableBytes: number } | null {
  const values = new Map<string, number>();
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)\s*kB/.exec(line);
    if (match) values.set(match[1], Number(match[2]) * 1024);
  }
  const total = values.get('MemTotal');
  if (!total) return null;
  const available = values.get('MemAvailable')
    ?? (values.get('MemFree') ?? 0) + (values.get('Buffers') ?? 0) + (values.get('Cached') ?? 0);
  return { totalBytes: total, availableBytes: Math.min(available, total) };
}

/**
 * Interfaces that carry traffic already counted on a physical interface (or
 * none at all): loopback, container bridges and veth pairs, and tunnels whose
 * encrypted packets also cross the real NIC.
 */
const VIRTUAL_INTERFACE = /^(lo|veth|docker|br-|virbr|cni|flannel|cali|vxlan|tun|tap|wg|tailscale|zt)/;

/** Summed receive/transmit byte counters of /proc/net/dev over the physical interfaces. */
export function parseNetDev(text: string): NetworkCounters | null {
  let rxBytes = 0;
  let txBytes = 0;
  let seen = false;
  for (const line of text.split('\n')) {
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim();
    if (!name || name.includes('|') || VIRTUAL_INTERFACE.test(name)) continue;
    const fields = line.slice(separator + 1).trim().split(/\s+/).map(Number);
    // Receive: bytes packets errs drop fifo frame compressed multicast; transmit starts at field 8.
    if (fields.length < 9 || !Number.isFinite(fields[0]) || !Number.isFinite(fields[8])) continue;
    rxBytes += fields[0];
    txBytes += fields[8];
    seen = true;
  }
  return seen ? { rxBytes, txBytes } : null;
}

export function networkRates(
  previous: NetworkCounters,
  current: NetworkCounters,
  elapsedMs: number,
): { rxBytesPerSecond: number; txBytesPerSecond: number } | null {
  if (elapsedMs <= 0) return null;
  const seconds = elapsedMs / 1000;
  // A counter that went backwards (interface reset or removed) is no traffic, not negative traffic.
  return {
    rxBytesPerSecond: Math.max(0, current.rxBytes - previous.rxBytes) / seconds,
    txBytesPerSecond: Math.max(0, current.txBytes - previous.txBytes) / seconds,
  };
}

/** WSL kernels say so in their release string ("…-microsoft-standard-WSL2"). */
export function isWslKernelRelease(release: string): boolean {
  return /microsoft|wsl/i.test(release);
}

export function diskFromStatfs(id: DiskStatus['id'], stats: { bsize: number; blocks: number; bfree: number; bavail: number }): DiskStatus | null {
  const totalBytes = stats.blocks * stats.bsize;
  if (!(totalBytes > 0)) return null;
  const usedBytes = (stats.blocks - stats.bfree) * stats.bsize;
  const freeBytes = stats.bavail * stats.bsize;
  // Like df: the share of the space a normal user can fill, so reserved blocks do not hide a full disk.
  const usable = usedBytes + freeBytes;
  return {
    id,
    totalBytes,
    usedBytes,
    freeBytes,
    usedPercent: usable > 0 ? clampPercent((usedBytes / usable) * 100) : 0,
  };
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

type Sample = { at: number; cpu: CpuTimes | null; network: NetworkCounters | null };

export type SystemSamplerDeps = {
  readFile: (path: string) => Promise<string>;
  statfs: (path: string) => Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;
  deviceOf: (path: string) => Promise<number>;
  now: () => number;
  delay: (ms: number) => Promise<void>;
  homeDir: () => string;
  cores: () => number;
  loadAverage: () => number[];
  uptime: () => number;
  kernelRelease: () => string;
  platform: NodeJS.Platform;
};

const defaultDeps: SystemSamplerDeps = {
  readFile: (path) => fs.readFile(path, 'utf8'),
  statfs: (path) => fs.statfs(path),
  deviceOf: async (path) => (await fs.stat(path)).dev,
  now: () => Date.now(),
  delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  homeDir: () => os.homedir(),
  cores: () => os.availableParallelism(),
  loadAverage: () => os.loadavg(),
  uptime: () => os.uptime(),
  kernelRelease: () => os.release(),
  platform: process.platform,
};

/** A previous sample older than this is too stale to difference against; take a fresh pair instead. */
const MAX_SAMPLE_AGE_MS = 30_000;
const FIRST_SAMPLE_GAP_MS = 250;

export type SystemSampler = {
  /** All readings. `rates: false` skips CPU usage and network rates (and leaves the previous sample alone). */
  read(options?: { rates?: boolean }): Promise<SystemStatus>;
};

export function createSystemSampler(overrides: Partial<SystemSamplerDeps> = {}): SystemSampler {
  const deps: SystemSamplerDeps = { ...defaultDeps, ...overrides };
  let previous: Sample | null = null;

  const optional = async <T>(read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch {
      return null;
    }
  };

  const takeSample = async (): Promise<Sample> => {
    const [stat, netDev] = await Promise.all([
      optional(() => deps.readFile('/proc/stat')),
      optional(() => deps.readFile('/proc/net/dev')),
    ]);
    return {
      at: deps.now(),
      cpu: stat == null ? null : parseProcStat(stat),
      network: netDev == null ? null : parseNetDev(netDev),
    };
  };

  const readRates = async (): Promise<{ cpu: number | null; network: SystemStatus['network'] }> => {
    let base = previous;
    if (!base || deps.now() - base.at > MAX_SAMPLE_AGE_MS) {
      base = await takeSample();
      await deps.delay(FIRST_SAMPLE_GAP_MS);
    }
    const current = await takeSample();
    previous = current;
    return {
      cpu: base.cpu && current.cpu ? cpuUsagePercent(base.cpu, current.cpu) : null,
      network: base.network && current.network ? networkRates(base.network, current.network, current.at - base.at) : null,
    };
  };

  const readDisks = async (): Promise<DiskStatus[]> => {
    const disks: DiskStatus[] = [];
    const root = await optional(() => deps.statfs('/'));
    const system = root ? diskFromStatfs('system', root) : null;
    if (system) disks.push(system);
    const home = deps.homeDir();
    const [rootDevice, homeDevice] = await Promise.all([optional(() => deps.deviceOf('/')), optional(() => deps.deviceOf(home))]);
    if (homeDevice != null && homeDevice !== rootDevice) {
      const stats = await optional(() => deps.statfs(home));
      const disk = stats ? diskFromStatfs('home', stats) : null;
      if (disk) disks.push(disk);
    }
    return disks;
  };

  return {
    async read(options = {}) {
      const [rates, meminfo, disks] = await Promise.all([
        options.rates === false ? Promise.resolve(null) : readRates(),
        optional(() => deps.readFile('/proc/meminfo')),
        readDisks(),
      ]);
      const memory = meminfo == null ? null : parseMeminfo(meminfo);
      const load = deps.loadAverage();
      return {
        cpu: {
          usagePercent: rates?.cpu ?? null,
          cores: deps.cores(),
          loadAverage: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
        },
        memory: memory
          ? {
              totalBytes: memory.totalBytes,
              availableBytes: memory.availableBytes,
              usedBytes: memory.totalBytes - memory.availableBytes,
              usedPercent: clampPercent(((memory.totalBytes - memory.availableBytes) / memory.totalBytes) * 100),
            }
          : null,
        disks,
        network: rates?.network ?? null,
        uptimeSeconds: Math.floor(deps.uptime()),
        environment: deps.platform !== 'linux' ? 'other' : isWslKernelRelease(deps.kernelRelease()) ? 'wsl' : 'linux',
      };
    },
  };
}
