import { RETENTION_MS, type DiagnosticBatch, type DiagnosticEvent } from '../../../../shared/diagnostics.js';
import { getConnection } from '../connection.js';

type EventRow = Omit<DiagnosticBatch, 'events' | 'standalone'> & {
  id: number;
  received: number;
  standalone: number;
  event: string;
};

const MAX_EVENTS = 50_000;
function decode(row: EventRow) {
  return { ...row, event: JSON.parse(row.event) as DiagnosticEvent };
}

export const viewportEvents = {
  prune(now = Date.now()) {
    return getConnection().prepare('DELETE FROM viewport_events WHERE received < ?').run(now - RETENTION_MS);
  },

  append(batch: DiagnosticBatch, now = Date.now()) {
    const db = getConnection();
    const insert = db.prepare(`INSERT INTO viewport_events
      (received, device, run, seq, at, version, ios, standalone, event)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run, seq) DO NOTHING`);
    db.transaction(() => {
      for (const e of batch.events) {
        insert.run(now, batch.device, batch.run, e.seq, e.at, batch.version, batch.ios,
          Number(batch.standalone), JSON.stringify(e));
      }
      viewportEvents.prune(now);
      // Bounded by actual rows, even with gaps in ids from retries.
      db.prepare(`DELETE FROM viewport_events WHERE id <=
        (SELECT id FROM viewport_events ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(MAX_EVENTS);
    })();
  },

  since(from: number) {
    return getConnection().prepare<[number], EventRow>(
      'SELECT * FROM viewport_events WHERE received >= ? ORDER BY id',
    ).all(from).map(decode);
  },

  inspect(id: number) {
    const db = getConnection();
    const center = db.prepare<[number], { run: string; at: number }>(
      'SELECT run, at FROM viewport_events WHERE id = ?',
    ).get(id);
    if (!center) return [];
    return db.prepare<[string, number, number], EventRow>(
      'SELECT * FROM viewport_events WHERE run = ? AND at BETWEEN ? AND ? ORDER BY seq',
    ).all(center.run, center.at - 120_000, center.at + 15_000).map(decode);
  },

  clear() {
    return getConnection().prepare('DELETE FROM viewport_events').run().changes;
  },
};
