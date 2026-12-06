import assert from 'node:assert/strict';
import test from 'node:test';

import {
  cpuUsagePercent,
  createSystemSampler,
  diskFromStatfs,
  isWslKernelRelease,
  networkRates,
  parseMeminfo,
  parseNetDev,
  parseProcStat,
} from '@/modules/status/index.js';

const PROC_STAT = [
  'cpu  4705 356 584 3699 23 23 0 0 0 0',
  'cpu0 1393280 32966 572056 13343292 6130 0 17875 0 23933 0',
  'intr 114930548 113199788 3 0 5 263 0 4',
].join('\n');

test('parseProcStat counts iowait as idle and steal as busy', () => {
  assert.deepEqual(parseProcStat(PROC_STAT), { idle: 3699 + 23, total: 4705 + 356 + 584 + 3699 + 23 + 23 });
  assert.deepEqual(parseProcStat('cpu  10 0 10 80 0 0 0 5'), { idle: 80, total: 105 });
});

test('parseProcStat rejects a missing or malformed cpu line', () => {
  assert.equal(parseProcStat('cpu0 1 2 3 4\n'), null);
  assert.equal(parseProcStat('cpu  1 2 x 4'), null);
  assert.equal(parseProcStat('cpu  1 2'), null);
});

test('cpuUsagePercent is the busy share between two samples, null without progress', () => {
  assert.equal(cpuUsagePercent({ idle: 100, total: 200 }, { idle: 175, total: 300 }), 25);
  assert.equal(cpuUsagePercent({ idle: 100, total: 200 }, { idle: 100, total: 200 }), null);
  assert.equal(cpuUsagePercent({ idle: 100, total: 200 }, { idle: 90, total: 300 }), null);
});

test('parseMeminfo uses MemAvailable and falls back to free + buffers + cache', () => {
  assert.deepEqual(
    parseMeminfo('MemTotal:       16267316 kB\nMemFree:         1000000 kB\nMemAvailable:   10731148 kB\n'),
    { totalBytes: 16267316 * 1024, availableBytes: 10731148 * 1024 },
  );
  assert.deepEqual(
    parseMeminfo('MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 250 kB\n'),
    { totalBytes: 1000 * 1024, availableBytes: 400 * 1024 },
  );
  assert.equal(parseMeminfo('SwapTotal: 0 kB\n'), null);
});

const NET_DEV = [
  'Inter-|   Receive                                                |  Transmit',
  ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
  '    lo: 9000000   1000    0    0    0     0          0         0  9000000   1000    0    0    0     0       0          0',
  '  eth0: 1500000   1200    0    0    0     0          0         0   300000    900    0    0    0     0       0          0',
  '  eth1:  500000    100    0    0    0     0          0         0   100000     50    0    0    0     0       0          0',
  'docker0: 777777    10    0    0    0     0          0         0   777777     10    0    0    0     0       0          0',
  'veth12ab: 55555    10    0    0    0     0          0         0    55555     10    0    0    0     0       0          0',
  'tailscale0: 4444   10    0    0    0     0          0         0     4444     10    0    0    0     0       0          0',
].join('\n');

test('parseNetDev sums physical interfaces only', () => {
  assert.deepEqual(parseNetDev(NET_DEV), { rxBytes: 2_000_000, txBytes: 400_000 });
  assert.equal(parseNetDev(NET_DEV.split('\n').slice(0, 3).join('\n')), null);
});

test('networkRates divides by elapsed time and treats a counter reset as no traffic', () => {
  assert.deepEqual(networkRates({ rxBytes: 1000, txBytes: 1000 }, { rxBytes: 5000, txBytes: 3000 }, 2000), {
    rxBytesPerSecond: 2000,
    txBytesPerSecond: 1000,
  });
  assert.deepEqual(networkRates({ rxBytes: 5000, txBytes: 5000 }, { rxBytes: 10, txBytes: 20 }, 1000), {
    rxBytesPerSecond: 0,
    txBytesPerSecond: 0,
  });
  assert.equal(networkRates({ rxBytes: 0, txBytes: 0 }, { rxBytes: 1, txBytes: 1 }, 0), null);
});

test('isWslKernelRelease recognizes WSL kernels', () => {
  assert.equal(isWslKernelRelease('6.6.123.2-microsoft-standard-WSL2+'), true);
  assert.equal(isWslKernelRelease('4.4.0-19041-Microsoft'), true);
  assert.equal(isWslKernelRelease('6.8.0-49-generic'), false);
});

test('diskFromStatfs reports the share a user can fill, like df', () => {
  // 1000 blocks, 100 free of which 50 are reserved for root.
  const disk = diskFromStatfs('system', { bsize: 4096, blocks: 1000, bfree: 100, bavail: 50 });
  assert.deepEqual(disk, {
    id: 'system',
    totalBytes: 1000 * 4096,
    usedBytes: 900 * 4096,
    freeBytes: 50 * 4096,
    usedPercent: 94.7,
  });
  assert.equal(diskFromStatfs('system', { bsize: 4096, blocks: 0, bfree: 0, bavail: 0 }), null);
});

function fakeDeps(overrides: Record<string, unknown> = {}) {
  let clock = 1_000_000;
  const stats = ['cpu  100 0 0 900 0 0 0 0', 'cpu  150 0 0 950 0 0 0 0', 'cpu  250 0 0 1050 0 0 0 0'];
  const nets = [
    '  eth0: 1000 0 0 0 0 0 0 0 1000 0 0 0 0 0 0 0',
    '  eth0: 1500 0 0 0 0 0 0 0 1250 0 0 0 0 0 0 0',
    '  eth0: 9500 0 0 0 0 0 0 0 5250 0 0 0 0 0 0 0',
  ];
  let statReads = 0;
  let netReads = 0;
  const delays: number[] = [];
  const files: Record<string, () => string> = {
    '/proc/stat': () => stats[Math.min(statReads++, stats.length - 1)],
    '/proc/net/dev': () => nets[Math.min(netReads++, nets.length - 1)],
    '/proc/meminfo': () => 'MemTotal: 1000 kB\nMemAvailable: 250 kB\n',
  };
  return {
    delays,
    advance: (ms: number) => {
      clock += ms;
    },
    deps: {
      readFile: async (file: string) => {
        const read = files[file];
        if (!read) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return read();
      },
      statfs: async () => ({ bsize: 1024, blocks: 100, bfree: 60, bavail: 60 }),
      deviceOf: async () => 1,
      now: () => clock,
      delay: async (ms: number) => {
        delays.push(ms);
        clock += ms;
      },
      homeDir: () => '/home/someone',
      cores: () => 8,
      loadAverage: () => [0.6, 0.34, 0.38],
      uptime: () => 280_800.7,
      kernelRelease: () => '6.6.123.2-microsoft-standard-WSL2+',
      platform: 'linux' as NodeJS.Platform,
      ...overrides,
    },
  };
}

test('the first read takes two samples; later reads difference against the previous one', async () => {
  const fake = fakeDeps();
  const sampler = createSystemSampler(fake.deps);

  const first = await sampler.read();
  assert.deepEqual(fake.delays, [250]);
  assert.equal(first.cpu.usagePercent, 50);
  assert.deepEqual(first.network, { rxBytesPerSecond: 2000, txBytesPerSecond: 1000 });
  assert.deepEqual(first.memory, { totalBytes: 1024000, availableBytes: 256000, usedBytes: 768000, usedPercent: 75 });
  assert.deepEqual(first.disks, [{ id: 'system', totalBytes: 102400, usedBytes: 40960, freeBytes: 61440, usedPercent: 40 }]);
  assert.equal(first.cpu.cores, 8);
  assert.deepEqual(first.cpu.loadAverage, [0.6, 0.34, 0.38]);
  assert.equal(first.uptimeSeconds, 280_800);
  assert.equal(first.environment, 'wsl');

  fake.advance(4000);
  const second = await sampler.read();
  assert.deepEqual(fake.delays, [250], 'a recent previous sample needs no extra wait');
  assert.equal(second.cpu.usagePercent, 50);
  assert.deepEqual(second.network, { rxBytesPerSecond: 2000, txBytesPerSecond: 1000 });
});

test('a read without rates leaves CPU and network empty and takes no sample', async () => {
  const fake = fakeDeps();
  const sampler = createSystemSampler(fake.deps);
  const status = await sampler.read({ rates: false });
  assert.equal(status.cpu.usagePercent, null);
  assert.equal(status.network, null);
  assert.deepEqual(fake.delays, []);
  assert.equal(status.memory?.usedPercent, 75);
});

test('a stale previous sample is replaced by a fresh pair', async () => {
  const fake = fakeDeps();
  const sampler = createSystemSampler(fake.deps);
  await sampler.read();
  fake.advance(60_000);
  await sampler.read();
  assert.deepEqual(fake.delays, [250, 250]);
});

test('a home directory on its own filesystem is reported as a second disk', async () => {
  const fake = fakeDeps({
    deviceOf: async (file: string) => (file === '/' ? 1 : 2),
    statfs: async (file: string) => (file === '/'
      ? { bsize: 1024, blocks: 100, bfree: 60, bavail: 60 }
      : { bsize: 1024, blocks: 1000, bfree: 50, bavail: 50 }),
  });
  const status = await createSystemSampler(fake.deps).read({ rates: false });
  assert.deepEqual(status.disks.map((disk) => [disk.id, disk.usedPercent]), [['system', 40], ['home', 95]]);
});

test('readings that cannot be taken are null instead of guessed', async () => {
  const fake = fakeDeps({
    readFile: async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    statfs: async () => {
      throw new Error('EACCES');
    },
    kernelRelease: () => '6.8.0-49-generic',
  });
  const status = await createSystemSampler(fake.deps).read();
  assert.equal(status.cpu.usagePercent, null);
  assert.equal(status.network, null);
  assert.equal(status.memory, null);
  assert.deepEqual(status.disks, []);
  assert.equal(status.environment, 'linux');
});
