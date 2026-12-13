import { initializeDatabase, viewportEvents } from '@/modules/database/index.js';

import { FRAME_LIMITS, RETENTION_MS } from '../../shared/diagnostics.js';

type Row = ReturnType<typeof viewportEvents.since>[number];

function describe(row: Row) {
  const { at, seq, page, kind, bins, ...metrics } = row.event;
  const values = Object.entries(metrics).map(([key, value]) => `${key}=${value}`);
  if (bins) values.push(`bins=${bins.join(',')}`);
  return `#${row.id} ${new Date(at).toISOString()} [${seq}] ${page} ${kind} ${values.join(' ')}`.trim();
}

function percentile(bins: number[], p: number) {
  const count = bins.reduce((a, b) => a + b, 0);
  if (!count) return '—';
  let rank = Math.ceil(count * p);
  const index = bins.findIndex(n => (rank -= n) <= 0);
  return index < FRAME_LIMITS.length ? `≤${FRAME_LIMITS[index]}ms` : '>500ms';
}

export function summarize(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const label = `v${row.version} / ${row.ios === 'other' ? '其他系统' : 'iOS ' + row.ios} / ${row.standalone ? 'PWA' : '浏览器'}`;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(row);
  }
  const lines = [`收到 ${rows.length} 条记录，${new Set(rows.map(r => r.device)).size} 个匿名设备编号。时间为 UTC，异常为候选线索。`];
  for (const [label, group] of groups) {
    const bins = Array<number>(FRAME_LIMITS.length + 1).fill(0);
    const counts = new Map<string, number>();
    let max = 0;
    for (const { event } of group) {
      counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
      event.bins?.forEach((n, i) => { bins[i] += n; });
      if (event.kind === 'frames') max = Math.max(max, event.ms ?? 0);
    }
    lines.push(label, [...counts].map(([k, n]) => `${k}=${n}`).join(' '),
      `帧间隔 P95 ${percentile(bins, 0.95)}  P99 ${percentile(bins, 0.99)}  最大 ${max}ms`,
      '最新记录 ' + describe(group.at(-1)!));
    const candidates = group.filter(r => ['overrun', 'rebound', 'oscillation', 'resets', 'slow', 'stall'].includes(r.event.kind));
    lines.push(...candidates.slice(-10).map(describe), ...group.filter(r => r.event.kind === 'mark').slice(-5).map(describe));
  }
  return lines.join('\n');
}

export async function runDiagnostics(action: string | null, target: string | null, options: { since?: string; yes?: boolean }) {
  const span = /^(\d+)(m|h|d)$/.exec(options.since ?? (action === 'list' ? '30m' : '24h'));
  const duration = span ? Number(span[1]) * (span[2] === 'd' ? 86400_000 : span[2] === 'h' ? 3600_000 : 60_000) : 0;
  if (!duration || duration > RETENTION_MS) throw new Error('--since 范围为 1m 至 7d，例如 30m、24h、7d');
  if (action === 'clear' && (!options.yes || target)) throw new Error('清空全部设备诊断记录请使用 dodo diagnostics clear --yes');
  if (action === 'inspect' && (!target || !/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(Number(target)))) {
    throw new Error('请提供 summary 中的事件编号');
  }
  await initializeDatabase();
  viewportEvents.prune();
  if (action === 'clear') {
    console.log(`已删除 ${viewportEvents.clear()} 条诊断记录`);
  } else if (action === 'inspect') {
    const rows = viewportEvents.inspect(Number(target));
    if (!rows.length) throw new Error('事件不存在或已过期');
    const selected = rows.find(row => row.id === Number(target))!;
    console.log(`v${selected.version} ios=${selected.ios} standalone=${selected.standalone} received=${new Date(selected.received).toISOString()}`);
    for (const row of rows) console.log(row === selected ? '→' : ' ', describe(row));
  } else if (action === 'list') {
    const rows = viewportEvents.since(Date.now() - duration);
    for (const row of rows.sort((a, b) => a.event.at - b.event.at || a.id - b.id)) {
      console.log(describe(row));
    }
  } else if (!action || action === 'summary') {
    console.log(summarize(viewportEvents.since(Date.now() - duration)));
  } else {
    throw new Error('dodo diagnostics summary | list | inspect <id> | clear --yes');
  }
}
