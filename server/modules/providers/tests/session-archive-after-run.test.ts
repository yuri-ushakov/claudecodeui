import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { connectedClients } from '@/modules/websocket/index.js';

/**
 * A run's caller archives its session right after the response. The sessions
 * watcher polls transcripts every 6 s, so the run's last lines are usually
 * not indexed yet — and indexing a transcript newer than the row un-archives
 * it. `archiveSessionAfterRun` brings the row up to date with its transcript
 * before archiving, so the next poll leaves it archived.
 */

// The Claude synchronizer resolves `os.homedir()` when the registry module is
// first imported: HOME must point at the fixture before that import.
const fixtureHome = await mkdtemp(path.join(os.tmpdir(), 'session-archive-home-'));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;

const { sessionSynchronizerService } = await import(
  '@/modules/providers/services/session-synchronizer.service.js'
);
const { sessionsService } = await import('@/modules/providers/services/sessions.service.js');

process.on('exit', () => {
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  if (previousUserProfile === undefined) {
    delete process.env.USERPROFILE;
  } else {
    process.env.USERPROFILE = previousUserProfile;
  }
});

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-archive-db-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const PROJECT_PATH = '/tmp/session-archive-project';
const transcriptDirectory = path.join(fixtureHome, '.claude', 'projects', '-tmp-session-archive-project');

/**
 * An app session whose transcript the index has seen once (mid-run), after
 * which the run wrote its last lines: the file is newer than the row, as it
 * is when the caller archives before the watcher's next poll.
 */
async function createRunSession(appId: string, nativeId: string, options: { indexed: boolean }): Promise<string> {
  await mkdir(transcriptDirectory, { recursive: true });
  const transcript = path.join(transcriptDirectory, `${nativeId}.jsonl`);
  await writeFile(transcript, `${JSON.stringify({ type: 'user', sessionId: nativeId, cwd: PROJECT_PATH })}\n`);
  const startedAt = new Date(Date.now() - 60_000);
  await utimes(transcript, startedAt, startedAt);

  sessionsDb.createAppSession(appId, 'claude', PROJECT_PATH, 'Scheduled run');
  sessionsDb.assignProviderSessionId(appId, nativeId);
  if (options.indexed) {
    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    assert.equal(sessionsDb.getSessionById(appId)?.jsonl_path, transcript);
  }

  await appendFile(transcript, `${JSON.stringify({ type: 'assistant', sessionId: nativeId, cwd: PROJECT_PATH })}\n`);
  const endedAt = new Date(Date.now() - 1_000);
  await utimes(transcript, endedAt, endedAt);
  return transcript;
}

test('a plain archive right after a run is undone by the next watcher poll (the race this guards)', async () => {
  await withIsolatedDatabase(async () => {
    const transcript = await createRunSession('app-plain', 'native-plain', { indexed: true });

    await sessionsService.deleteOrArchiveSessionById('app-plain');
    assert.equal(sessionsDb.getSessionById('app-plain')?.isArchived, 1);

    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    assert.equal(sessionsDb.getSessionById('app-plain')?.isArchived, 0, 'the newer transcript re-opens the row');
  });
});

test('archiveSessionAfterRun keeps the session archived through the next watcher poll', async () => {
  await withIsolatedDatabase(async () => {
    const transcript = await createRunSession('app-run', 'native-run', { indexed: true });

    const result = await sessionsService.archiveSessionAfterRun('app-run');
    assert.deepEqual(result, { sessionId: 'app-run', action: 'archived', deletedFromDisk: false });

    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    const row = sessionsDb.getSessionById('app-run');
    assert.equal(row?.isArchived, 1, 'nothing newer on disk: the row stays archived');
    assert.equal(row?.jsonl_path, transcript, 'the transcript is kept on disk and on the row');
  });
});

test('archiveSessionAfterRun indexes a transcript the row does not know yet before archiving', async () => {
  await withIsolatedDatabase(async () => {
    const transcript = await createRunSession('app-short', 'native-short', { indexed: false });
    assert.equal(sessionsDb.getSessionById('app-short')?.jsonl_path ?? null, null);

    await sessionsService.archiveSessionAfterRun('app-short');

    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    const row = sessionsDb.getSessionById('app-short');
    assert.equal(row?.jsonl_path, transcript);
    assert.equal(row?.isArchived, 1);
  });
});

test('a session that gets new activity after archiving comes back, as any archived session does', async () => {
  await withIsolatedDatabase(async () => {
    const transcript = await createRunSession('app-again', 'native-again', { indexed: true });
    await sessionsService.archiveSessionAfterRun('app-again');

    await appendFile(transcript, `${JSON.stringify({ type: 'user', sessionId: 'native-again', cwd: PROJECT_PATH })}\n`);
    const later = new Date();
    await utimes(transcript, later, later);
    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    assert.equal(sessionsDb.getSessionById('app-again')?.isArchived, 0);
  });
});

test('archiveSessionAfterRun refuses an unknown session with 404', async () => {
  await withIsolatedDatabase(async () => {
    await assert.rejects(
      () => sessionsService.archiveSessionAfterRun('nope'),
      (error: { statusCode?: number }) => error.statusCode === 404,
    );
  });
});

test('archiveSessionAfterRun tells open sidebars the session is archived (scheduled runs)', async () => {
  await withIsolatedDatabase(async () => {
    await createRunSession('app-live', 'native-live', { indexed: true });
    const frames: Array<Record<string, unknown>> = [];
    const connection = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) };
    connectedClients.add(connection as never);

    try {
      await sessionsService.archiveSessionAfterRun('app-live');
    } finally {
      connectedClients.delete(connection as never);
    }

    const archived = frames.filter((frame) => frame.kind === 'session_archived');
    assert.equal(archived.length, 1);
    assert.equal(archived[0].sessionId, 'app-live');
    assert.equal(archived[0].providerSessionId, 'native-live');
    assert.equal(archived[0].action, 'archived');
  });
});

/**
 * Real Claude transcripts: message rows carry `timestamp`; when a held session
 * closes (minutes after its last message) Claude appends metadata rows without
 * one — `last-prompt`, `api-request-route`, `cost-state` — which moves the
 * file's mtime. Seen on scheduled runs 25–27.12: archived after the run, back
 * in the sidebar ten minutes later.
 */
async function createTimestampedRun(appId: string, nativeId: string): Promise<{ transcript: string; lastMessageAt: Date }> {
  await mkdir(transcriptDirectory, { recursive: true });
  const transcript = path.join(transcriptDirectory, `${nativeId}.jsonl`);
  const startedAt = new Date(Date.now() - 30 * 60_000);
  const lastMessageAt = new Date(startedAt.getTime() + 13 * 60_000);
  const row = (type: string, at: Date) => JSON.stringify({ type, sessionId: nativeId, cwd: PROJECT_PATH, timestamp: at.toISOString() });
  await writeFile(transcript, `${row('user', startedAt)}\n${row('assistant', lastMessageAt)}\n`);
  await utimes(transcript, lastMessageAt, lastMessageAt);

  sessionsDb.createAppSession(appId, 'claude', PROJECT_PATH, 'Scheduled run');
  sessionsDb.assignProviderSessionId(appId, nativeId);
  // The watcher indexed the transcript while the run was going on.
  await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
  return { transcript, lastMessageAt };
}

async function appendClosingMetadata(transcript: string, nativeId: string, at: Date): Promise<void> {
  const rows = [
    { type: 'last-prompt', lastPrompt: 'run the report', sessionId: nativeId },
    { type: 'api-request-route', provider: 'anthropic', sessionId: nativeId },
    { type: 'cost-state', totalCostUSD: 1.5, sessionId: nativeId },
  ];
  await appendFile(transcript, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  await utimes(transcript, at, at);
}

test('metadata Claude appends when a held session closes does not un-archive it', async () => {
  await withIsolatedDatabase(async () => {
    const { transcript, lastMessageAt } = await createTimestampedRun('app-meta', 'native-meta');
    await sessionsService.archiveSessionAfterRun('app-meta');
    assert.equal(sessionsDb.getSessionById('app-meta')?.isArchived, 1);

    await appendClosingMetadata(transcript, 'native-meta', new Date(lastMessageAt.getTime() + 10 * 60_000));
    // The watcher's poll and the start-up scan both index through the same
    // per-file path (`ClaudeSessionSynchronizer.indexSession`).
    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);

    const row = sessionsDb.getSessionById('app-meta');
    assert.equal(row?.isArchived, 1, 'no new message: the row stays archived');
    assert.equal(Date.parse(row?.updated_at ?? ''), lastMessageAt.getTime(), 'updated_at is the last message time, not mtime');
  });
});

test('a new message after archiving still un-archives a timestamped transcript', async () => {
  await withIsolatedDatabase(async () => {
    const { transcript, lastMessageAt } = await createTimestampedRun('app-cont', 'native-cont');
    await sessionsService.archiveSessionAfterRun('app-cont');
    await appendClosingMetadata(transcript, 'native-cont', new Date(lastMessageAt.getTime() + 10 * 60_000));
    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    assert.equal(sessionsDb.getSessionById('app-cont')?.isArchived, 1);

    const continuedAt = new Date();
    await appendFile(transcript, `${JSON.stringify({ type: 'user', sessionId: 'native-cont', cwd: PROJECT_PATH, timestamp: continuedAt.toISOString() })}\n`);
    await utimes(transcript, continuedAt, continuedAt);
    await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
    assert.equal(sessionsDb.getSessionById('app-cont')?.isArchived, 0, 'the user continued the chat');
  });
});

/** Indexes a disk-discovered transcript and returns its row's `updated_at` as epoch ms. */
async function indexedUpdatedAt(nativeId: string, content: string, mtime: Date): Promise<number> {
  await mkdir(transcriptDirectory, { recursive: true });
  const transcript = path.join(transcriptDirectory, `${nativeId}.jsonl`);
  await writeFile(transcript, content);
  await utimes(transcript, mtime, mtime);
  await sessionSynchronizerService.synchronizeProviderFile('claude', transcript);
  return Date.parse(sessionsDb.getSessionById(nativeId)?.updated_at ?? '');
}

test('a transcript without message timestamps falls back to the file mtime', async () => {
  await withIsolatedDatabase(async () => {
    const mtime = new Date(Date.now() - 5 * 60_000);
    const content = `${JSON.stringify({ type: 'user', sessionId: 'native-nots', cwd: PROJECT_PATH })}\n`
      + `${JSON.stringify({ type: 'cost-state', sessionId: 'native-nots' })}\n`;
    assert.equal(await indexedUpdatedAt('native-nots', content, mtime), mtime.getTime());
  });
});

test('a torn last row is skipped: the previous message timestamp is used', async () => {
  await withIsolatedDatabase(async () => {
    const messageAt = new Date(Date.now() - 20 * 60_000);
    const content = `${JSON.stringify({ type: 'user', sessionId: 'native-torn', cwd: PROJECT_PATH, timestamp: messageAt.toISOString() })}\n`
      + `{"type":"assistant","sessionId":"native-torn","timestamp":"${new Date().toISOString()}","message":{"content":"half`;
    assert.equal(await indexedUpdatedAt('native-torn', content, new Date()), messageAt.getTime());
  });
});

test('a last message further back than the tail is found by reading the whole file', async () => {
  await withIsolatedDatabase(async () => {
    const messageAt = new Date(Date.now() - 20 * 60_000);
    // One metadata row bigger than the 2 MiB tail buffer follows the message.
    const bulky = JSON.stringify({ type: 'last-prompt', sessionId: 'native-big', lastPrompt: 'x'.repeat(3 * 1024 * 1024) });
    const content = `${JSON.stringify({ type: 'user', sessionId: 'native-big', cwd: PROJECT_PATH, timestamp: messageAt.toISOString() })}\n${bulky}\n`;
    assert.equal(await indexedUpdatedAt('native-big', content, new Date()), messageAt.getTime());
  });
});
