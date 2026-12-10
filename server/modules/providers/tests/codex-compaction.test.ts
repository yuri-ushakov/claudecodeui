import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { closeConnection, contextCompactionsDb, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

import { codexAppServer } from '../list/codex/codex-app-server.client.js';
import { codexCompaction } from '../list/codex/codex-compaction.provider.js';
import { contextCompactionService } from '../services/context-compaction.service.js';
import { providerTokenUsageService } from '../services/provider-token-usage.service.js';
import { sessionsService } from '../services/sessions.service.js';

async function scratch(behavior: string, check: (file: string) => Promise<void>) {
  const root = await mkdtemp('/tmp/cloudcli-codex-compact-');
  const file = path.join(root, 'rollout.jsonl');
  const env = { DATABASE_PATH: process.env.DATABASE_PATH, CLOUDCLI_COMPACTION_ROOTS: process.env.CLOUDCLI_COMPACTION_ROOTS };
  const resolveCommand = codexAppServer.resolveCommand;
  const probe = codexCompaction.probe;
  try {
    closeConnection();
    process.env.DATABASE_PATH = path.join(root, 'isolated.db');
    process.env.CLOUDCLI_COMPACTION_ROOTS = JSON.stringify([root]);
    await initializeDatabase();
    await mkdir(path.join(root, '.cloudcli'));
    await mkdir(path.join(root, '.claude'));
    await writeFile(path.join(root, '.claude/settings.json'), '{"autoCompactWindow":300000}');
    await writeFile(path.join(root, '.cloudcli/compaction.json'), JSON.stringify({
      version: 1, enabled: true,
      hooks: { preCompact: { executable: 'pre', args: [] }, sessionStartCompact: { executable: 'post', args: [] } },
    }));
    await writeFile(path.join(root, 'pre'), '#!/bin/sh\nprintf x >> pre-count\n', { mode: 0o700 });
    await writeFile(path.join(root, 'post'), '#!/bin/sh\nprintf x >> post-count\nprintf PRIVATE-POST-PAYLOAD\n', { mode: 0o700 });
    await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: 'native-codex' } }) + '\n');
    sessionsDb.createAppSession('app-codex', 'codex', root);
    sessionsDb.assignProviderSessionId('app-codex', 'native-codex');
    sessionsDb.updateSessionTranscriptPath('app-codex', file);
    codexCompaction.probe = async () => '0.167.0';
    codexAppServer.resolveCommand = () => ({
      command: process.execPath,
      args: [path.join(import.meta.dirname, 'fixtures/fake-codex-compaction.ts'), file, behavior],
      env: { ...process.env, CLOUDCLI_TEST_ROOT: root },
    });
    await check(file);
  } finally {
    chatRunRegistry.clearAll();
    codexAppServer.resolveCommand = resolveCommand;
    codexCompaction.probe = probe;
    closeConnection();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

async function requestAndSettle() {
  const request = await contextCompactionService.request('app-codex', { requestId: 'compact-request' });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const operation = contextCompactionsDb.latest('app-codex');
    if (operation && ['completed', 'failed', 'uncertain', 'post_ready'].includes(operation.phase)
      && chatRunRegistry.getRun('app-codex')?.status !== 'running') return { request, operation };
    await setTimeout(15);
  }
  assert.fail('Compact operation did not settle');
}

test('Codex reserves one manual compact and injects one durable developer item', async () => {
  await scratch('success', async (file) => {
    const { request, operation } = await requestAndSettle();
    assert.equal(operation.phase, 'completed');
    assert.equal(operation.id, request.compactionId);
    assert.equal(await readFile(file + '.calls', 'utf8'), 'compact\ninject\n');
    assert.equal(await readFile(path.join(path.dirname(file), 'post-count'), 'utf8'), 'x');
    const history = await sessionsService.fetchHistory('app-codex');
    const live = chatRunRegistry.getRun('app-codex')?.events ?? [];
    const boundary = history.messages.filter(({ compact }) => compact?.phase === 'done');
    assert.equal(boundary.length, 1);
    assert.equal(boundary[0].compact?.id, request.compactionId);
    assert.ok(live.some(({ compact }) => compact?.id === request.compactionId && compact.postHookStatus === 'delivered'));
    assert.ok(!JSON.stringify(history).includes('PRIVATE-POST-PAYLOAD'));
    const usage = (await providerTokenUsageService.getSessionTokenUsage('app-codex', true)).contextUsage;
    assert.equal(usage?.used, 35009);
    assert.ok(usage.contextEpoch > 0);
    assert.deepEqual(history.contextUsage, usage);
    assert.deepEqual(live.slice().reverse().find(({ contextUsage }) => contextUsage)?.contextUsage, usage);
    const replay = await contextCompactionService.request('app-codex', { requestId: 'compact-request' });
    assert.equal(replay.compactionId, request.compactionId);
    assert.equal(await readFile(file + '.calls', 'utf8'), 'compact\ninject\n');
  });
});

test('wrong terminal thread and duplicate receipt stay uncertain', async () => {
  await scratch('foreign', async () => {
    const { operation } = await requestAndSettle();
    assert.equal(operation.phase, 'uncertain');
    assert.equal(operation.boundary, null);
  });
  await scratch('duplicate', async (file) => {
    const { operation } = await requestAndSettle();
    assert.equal(operation.code, 'COMPACT_POST_UNCERTAIN');
    assert.equal(await codexCompaction.postReceipt?.(operation), 'unknown');
    assert.equal(await readFile(file + '.calls', 'utf8'), 'compact\ninject\n');
  });
});

test('modified hook trust and an open tool refuse compact without touching the native writer', async () => {
  await scratch('modified', async (file) => {
    await assert.rejects(contextCompactionService.request('app-codex', { requestId: 'untrusted' }), {
      code: 'COMPACT_UNSUPPORTED',
    });
    await assert.rejects(readFile(file + '.calls'));
  });
  await scratch('success', async (file) => {
    await writeFile(file, JSON.stringify({
      type: 'response_item', payload: { type: 'function_call', call_id: 'still-live' },
    }) + '\n', { flag: 'a' });
    const { operation } = await requestAndSettle();
    assert.equal(operation.code, 'COMPACT_NATIVE_BUSY');
    await assert.rejects(readFile(file + '.calls'));
  });
});

test('two boundaries in one Codex turn survive pagination and a fresh connection', async () => {
  await scratch('success', async (file) => {
    const rows = [
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'one-turn' } },
      { type: 'compacted', payload: { message: 'first compact' } },
      { type: 'event_msg', payload: { type: 'context_compacted' } },
      { type: 'compacted', payload: { message: 'second compact' } },
      { type: 'event_msg', payload: { type: 'context_compacted' } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { total_tokens: 900000 },
        last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 35009 },
        model_context_window: 272000,
      } } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'one-turn' } },
    ];
    // Equal timestamps deliberately force the decoder to use transcript order.
    const timestamp = '2026-12-10T08:00:00.000Z';
    await writeFile(file, rows.map((row) => JSON.stringify({ ...row, timestamp })).join('\n') + '\n', { flag: 'a' });
    const newest = await sessionsService.fetchHistory('app-codex', { limit: 1, offset: 0 });
    const oldest = await sessionsService.fetchHistory('app-codex', { limit: 1, offset: 1 });
    const ids = [...newest.messages, ...oldest.messages].map(({ compact }) => compact?.id);
    assert.ok(ids.every(Boolean));
    assert.equal(new Set(ids).size, 2);
    closeConnection();
    await initializeDatabase();
    const usage = (await providerTokenUsageService.getSessionTokenUsage('app-codex', true)).contextUsage;
    assert.equal(usage?.used, 35009);
    assert.equal(usage.contextEpoch, Date.parse(timestamp) + 1);
    assert.deepEqual(newest.contextUsage, usage);
    assert.deepEqual(oldest.contextUsage, usage);
  });
});

test('an absent developer item is retried only after its writer exits', async () => {
  await scratch('absent', async (file) => {
    const { operation } = await requestAndSettle();
    assert.equal(operation.code, 'COMPACT_POST_UNCERTAIN');
    assert.equal(await codexCompaction.postReceipt?.(operation), 'absent');
    const hasLiveWriter = codexCompaction.hasLiveWriter;
    try {
      codexCompaction.hasLiveWriter = async () => true;
      await contextCompactionService.dispatch('app-codex');
      assert.equal(contextCompactionsDb.active('app-codex')?.deliveryAttempts, 1);
      assert.equal(await readFile(file + '.calls', 'utf8'), 'compact\ninject\n');
    } finally {
      codexCompaction.hasLiveWriter = hasLiveWriter;
    }

    await contextCompactionService.dispatch('app-codex');
    await contextCompactionService.dispatch('app-codex');
    await contextCompactionService.dispatch('app-codex');
    const afterRetry = contextCompactionsDb.active('app-codex');
    assert.equal(afterRetry?.nonce, operation.nonce);
    assert.equal(afterRetry?.deliveryAttempts, 2);
    assert.equal(afterRetry?.code, 'COMPACT_POST_UNCERTAIN');
    assert.equal(await readFile(file + '.calls', 'utf8'), 'compact\ninject\ninject\n');
    assert.equal(await readFile(path.join(path.dirname(file), 'post-count'), 'utf8'), 'x');
  });
});
