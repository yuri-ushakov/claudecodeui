import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { Codex } from '@openai/codex-sdk';
import type { CodexOptions, Thread } from '@openai/codex-sdk';

import { closeConnection, contextCompactionsDb, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

import { codexAppServer } from '../list/codex/codex-app-server.client.js';
import { codexCompaction } from '../list/codex/codex-compaction.provider.js';
import { codexRuntime } from '../list/codex/codex-runtime.provider.js';
import { contextCompactionService } from '../services/context-compaction.service.js';
import { providerTokenUsageService } from '../services/provider-token-usage.service.js';
import { sessionsService } from '../services/sessions.service.js';

async function scratch(behavior: string, check: (file: string) => Promise<void>, indexed = true) {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-codex-compact-'));
  const file = path.join(root, 'sessions', 'rollout-native-codex.jsonl');
  const env = {
    DATABASE_PATH: process.env.DATABASE_PATH, CLOUDCLI_COMPACTION_ROOTS: process.env.CLOUDCLI_COMPACTION_ROOTS,
    CODEX_HOME: process.env.CODEX_HOME,
  };
  const resolveCommand = codexAppServer.resolveCommand;
  const probe = codexCompaction.probe;
  try {
    closeConnection();
    process.env.DATABASE_PATH = path.join(root, 'isolated.db');
    process.env.CLOUDCLI_COMPACTION_ROOTS = JSON.stringify([root]);
    process.env.CODEX_HOME = root;
    await initializeDatabase();
    await mkdir(path.join(root, '.cloudcli'));
    await mkdir(path.join(root, '.claude'));
    await mkdir(path.dirname(file));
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
    if (indexed) sessionsDb.updateSessionTranscriptPath('app-codex', file);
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

async function settleOperation() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const operation = contextCompactionsDb.latest('app-codex');
    if (operation && ['completed', 'failed', 'uncertain', 'post_ready', 'cancelled'].includes(operation.phase)
      && chatRunRegistry.getRun('app-codex')?.status !== 'running') return operation;
    await setTimeout(15);
  }
  assert.fail('Compact operation did not settle');
}

async function requestAndSettle() {
  const request = await contextCompactionService.request('app-codex', { requestId: 'compact-request' });
  return { request, operation: await settleOperation() };
}

test('Codex retains the auto limit and live usage around an unindexed long turn, and injects post once', async (t) => {
  await scratch('success', async (file) => {
    const model = 'gpt-6.1-sol';
    sessionsDb.setSessionModel('app-codex', model);
    const rows = [
      { type: 'turn_context', payload: { model } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        last_token_usage: { total_tokens: 260_000 }, model_context_window: 272_000,
      } } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'x'.repeat(270 * 1024) } },
      { type: 'compacted', payload: { message: 'prior summary' } },
      { type: 'event_msg', payload: { type: 'context_compacted' } },
    ];
    await writeFile(file, rows.map((row) => JSON.stringify({ ...row, timestamp: new Date().toISOString() })).join('\n') + '\n', { flag: 'a' });
    assert.equal(sessionsDb.getSessionById('app-codex')?.jsonl_path, null);
    const stale = await providerTokenUsageService.readCurrentCodexContextUsage('app-codex', 'native-codex', 0, model);
    assert.equal(stale?.state, 'stale');
    assert.equal(stale.used, null);
    assert.equal(stale.window, 272_000);
    const metadata = await contextCompactionService.metadata('app-codex');
    assert.equal(metadata.autoAvailable, true);
    assert.equal(metadata.autoThreshold, 244_800);
    const wrongModel = await providerTokenUsageService.readCurrentCodexContextUsage('app-codex', 'native-codex', 0, 'gpt-6.1-terra');
    assert.equal(wrongModel?.window ?? null, null);

    const resume = t.mock.method(Codex.prototype, 'resumeThread', function (this: Codex) {
      const { config } = (this as unknown as { options: CodexOptions }).options;
      assert.deepEqual(config, { model_auto_compact_token_limit: 244_800, model_auto_compact_token_limit_scope: 'total' });
      return { async runStreamed() { return { events: [] }; } } as unknown as Thread;
    });
    await codexRuntime.run('check restored limit', {
      sessionId: 'app-codex', cwd: path.dirname(path.dirname(file)), model,
    }, { send() {} }, {
      resolveProviderSessionId: () => 'native-codex',
      resolveResumeModel: async () => model,
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: model }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
      readContextUsage: providerTokenUsageService.readCurrentCodexContextUsage,
    });
    assert.equal(resume.mock.callCount(), 1);
    assert.equal(resume.mock.calls[0].error, undefined);

    const { request, operation } = await requestAndSettle();
    assert.equal(operation.phase, 'completed');
    assert.equal(operation.id, request.compactionId);
    assert.equal(await readFile(file + '.calls', 'utf8'), 'compact\ninject\n');
    assert.equal(await readFile(path.join(path.dirname(file), '..', 'post-count'), 'utf8'), 'x');
    // Index the rollout for the history reader, which is outside the live usage path.
    sessionsDb.updateSessionTranscriptPath('app-codex', file);
    const history = await sessionsService.fetchHistory('app-codex');
    const live = chatRunRegistry.getRun('app-codex')?.events ?? [];
    const boundary = history.messages.filter(({ compact }) => compact?.id === request.compactionId);
    assert.equal(boundary.length, 1);
    assert.equal(boundary[0].compact?.phase, 'done');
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
  }, false);
});

test('a changed Codex thread fails with its original reason before any compact RPC', async () => {
  await scratch('mismatch', async (file) => {
    const { operation } = await requestAndSettle();
    assert.equal(operation.phase, 'failed');
    assert.equal(operation.code, 'COMPACT_THREAD_CHANGED');
    assert.equal(operation.nativeWriterPid, undefined);
    await assert.rejects(readFile(file + '.calls'), { code: 'ENOENT' });
    assert.equal(chatRunRegistry.blocksCompactionTurn('app-codex'), false);
  });
});

for (const step of ['resume', 'compact']) {
  test(`stopping Codex during ${step} respects the native write boundary`, async () => {
    await scratch(`hold-${step}`, async (file) => {
      const { compactionId } = await contextCompactionService.request('app-codex', { requestId: 'stop' });
      let calls = '';
      for (let attempt = 0; !calls && attempt < 200; attempt += 1) {
        calls = await readFile(file + '.calls', 'utf8').catch(() => '');
        if (!calls) await setTimeout(15);
      }
      assert.equal(calls, `${step}\n`);
      assert.equal(contextCompactionService.cancel('app-codex', compactionId), true);
      const operation = await settleOperation();
      assert.equal(operation.phase, step === 'resume' ? 'cancelled' : 'uncertain');
      assert.equal(operation.code, step === 'resume' ? 'COMPACT_CANCELLED' : 'COMPACT_RESTART_UNCERTAIN');
      assert.equal(operation.nativeWriterPid, undefined);
      assert.equal(chatRunRegistry.blocksCompactionTurn('app-codex'), step === 'compact');
      assert.equal(await readFile(file + '.calls', 'utf8'), calls);
    });
  });
}

test('dispatch protects a journaled native PID and recovery clears it once the writer exits', async () => {
  await scratch('success', async (file) => {
    const turn = chatRunRegistry.startRun({
      appSessionId: 'app-codex', provider: 'codex', providerSessionId: 'native-codex', connection: null, userId: null,
    });
    assert.ok(turn);
    await contextCompactionService.request('app-codex', { requestId: 'recorded-native-writer' });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = once(child, 'close');
    try {
      assert.ok(child.pid);
      const accepted = contextCompactionsDb.active('app-codex')!;
      const waiting = contextCompactionsDb.update(accepted, { nativeWriterPid: child.pid })!;
      chatRunRegistry.clearAll();
      assert.equal(await contextCompactionService.dispatch('app-codex'), true);
      assert.deepEqual(contextCompactionsDb.active('app-codex'), waiting);
      await assert.rejects(readFile(file + '.calls'), { code: 'ENOENT' });
      contextCompactionsDb.update(waiting, { phase: 'executing', nativeCursor: await codexCompaction.cursor(file) });
    } finally {
      child.kill();
      await exited;
    }
    await contextCompactionService.recover();
    const operation = contextCompactionsDb.latest('app-codex');
    assert.equal(operation?.code, 'COMPACT_RESTART_UNCERTAIN');
    assert.equal(operation?.nativeWriterPid, undefined);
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
  for (const behavior of ['modified', 'competing-hook']) {
    await scratch(behavior, async (file) => {
      await assert.rejects(contextCompactionService.request('app-codex', { requestId: 'untrusted' }), {
        code: 'COMPACT_UNSUPPORTED',
      });
      await assert.rejects(readFile(file + '.calls'));
    });
  }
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
    assert.equal(await readFile(path.join(path.dirname(file), '..', 'post-count'), 'utf8'), 'x');
  });
});
