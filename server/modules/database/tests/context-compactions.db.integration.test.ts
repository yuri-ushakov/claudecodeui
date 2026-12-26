import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import type { ContextCompaction } from '@/shared/index.js';

import { closeConnection, contextCompactionsDb, initializeDatabase, sessionsDb } from '../index.js';
import { INIT_SCHEMA_SQL } from '../schema.js';

test('compaction migration upgrades an isolated database copy and publishes the boundary with the epoch', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-compaction-migration-'));
  const previous = process.env.DATABASE_PATH;
  const legacyFile = path.join(dir, 'legacy.db');
  const copy = path.join(dir, 'copy.db');
  const transcript = path.join(dir, 'old.jsonl');
  const legacy = new Database(legacyFile);
  legacy.exec(INIT_SCHEMA_SQL);
  legacy.prepare('INSERT INTO projects (project_id, project_path) VALUES (?, ?)').run('project', dir);
  legacy.prepare('INSERT INTO sessions (session_id, provider, project_path, jsonl_path, custom_name) VALUES (?, ?, ?, ?, ?)')
    .run('app', 'antigravity', dir, transcript, 'Existing history');
  legacy.close();
  await writeFile(transcript, '{"type":"USER_INPUT","content":"preserved"}\n');
  await copyFile(legacyFile, copy);
  process.env.DATABASE_PATH = copy;
  try {
    await initializeDatabase();
    await initializeDatabase();
    assert.equal(sessionsDb.getSessionById('app')?.jsonl_path, transcript);
    assert.equal(sessionsDb.getSessionById('app')?.custom_name, 'Existing history');
    const operation = {
      id: 'op', appSessionId: 'app', epoch: 0, sourceTurn: 'turn', phase: 'requested',
      sequence: 0, boundary: null, postPayload: null,
    } as ContextCompaction;
    assert.equal(contextCompactionsDb.accept(operation, 'request-a')?.id, 'op');
    assert.equal(contextCompactionsDb.accept({ ...operation, id: 'other' }, 'request-b')?.id, 'op');
    const boundary = { key: '7', cursor: { dev: 1, ino: 2, offset: 3 } };
    assert.equal(contextCompactionsDb.update(operation, { phase: 'compact_confirmed', boundary })?.sequence, 1);
    assert.equal(contextCompactionsDb.update(operation, { phase: 'failed' }), null);
    closeConnection();
    await initializeDatabase();
    assert.equal(contextCompactionsDb.epoch('app'), 1);
    assert.deepEqual(contextCompactionsDb.byRequest('app', 'request-b')?.boundary, boundary);
    assert.equal(contextCompactionsDb.confirmed('app').length, 1);
    const finished = contextCompactionsDb.byRequest('app', 'request-a')!;
    contextCompactionsDb.update(finished, { phase: 'completed' });
    assert.equal(contextCompactionsDb.accept({ ...operation, id: 'duplicate' }), null);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
