import type { ContextCompaction } from '@/shared/index.js';

import { getConnection } from '../connection.js';

const ACTIVE = "phase NOT IN ('completed', 'failed', 'cancelled', 'uncertain')";

function decode(row: unknown): ContextCompaction | null {
  return row ? JSON.parse((row as { journal: string }).journal) as ContextCompaction : null;
}

/** Providers owns transitions. This repository atomically persists journal, boundary and dedup keys. */
export const contextCompactionsDb = {
  active(appSessionId: string): ContextCompaction | null {
    return decode(getConnection().prepare(
      `SELECT journal FROM context_compactions WHERE app_session_id = ? AND ${ACTIVE}`,
    ).get(appSessionId));
  },

  latest(appSessionId: string): ContextCompaction | null {
    return decode(getConnection().prepare(
      'SELECT journal FROM context_compactions WHERE app_session_id = ? ORDER BY rowid DESC LIMIT 1',
    ).get(appSessionId));
  },

  pending(): ContextCompaction[] {
    return getConnection().prepare(`SELECT journal FROM context_compactions WHERE ${ACTIVE}`).all()
      .map((row) => decode(row)!);
  },

  confirmed(appSessionId: string): ContextCompaction[] {
    return getConnection().prepare(
      'SELECT journal FROM context_compactions WHERE app_session_id = ? AND confirmed = 1 ORDER BY epoch',
    ).all(appSessionId).map((row) => decode(row)!);
  },

  epoch(appSessionId: string): number {
    const row = getConnection().prepare(
      'SELECT MAX(epoch) AS epoch FROM context_compactions WHERE app_session_id = ? AND confirmed = 1',
    ).get(appSessionId) as { epoch: number | null };
    return row.epoch === null ? 0 : row.epoch + 1;
  },

  byRequest(appSessionId: string, requestId: string): ContextCompaction | null {
    return decode(getConnection().prepare(
      `SELECT c.journal FROM context_compaction_requests r JOIN context_compactions c ON c.id = r.compaction_id
       WHERE r.app_session_id = ? AND r.request_id = ?`,
    ).get(appSessionId, requestId));
  },

  accept(operation: ContextCompaction, requestId?: string): ContextCompaction | null {
    const db = getConnection();
    return db.transaction(() => {
      const { appSessionId, epoch, sourceTurn, phase, sequence, id } = operation;
      const existing = requestId ? this.byRequest(appSessionId, requestId) : null;
      if (existing) return existing;
      const active = this.active(appSessionId);
      if (!active && !db.prepare(
        `INSERT OR IGNORE INTO context_compactions
           (id, app_session_id, epoch, source_turn, phase, sequence, journal) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, appSessionId, epoch, sourceTurn, phase, sequence, JSON.stringify(operation)).changes) return null;
      const accepted = active ?? operation;
      if (requestId) db.prepare(
        'INSERT INTO context_compaction_requests VALUES (?, ?, ?)',
      ).run(appSessionId, requestId, accepted.id);
      return accepted;
    }).immediate();
  },

  update(previous: ContextCompaction, patch: Partial<ContextCompaction>): ContextCompaction | null {
    const next = { ...previous, ...patch, sequence: previous.sequence + 1, updatedAt: Date.now() };
    const result = getConnection().prepare(
      `UPDATE context_compactions SET phase = ?, sequence = ?, confirmed = ?, journal = ?
       WHERE id = ? AND sequence = ?`,
    ).run(next.phase, next.sequence, Number(next.boundary !== null), JSON.stringify(next), previous.id, previous.sequence);
    return result.changes ? next : null;
  },
};
