import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import {
  closeConnection, contextCompactionsDb, initializeDatabase, scheduledMessagesDb, sessionDraftsDb, sessionsDb, userDb,
} from '@/modules/database/index.js';
import { closeScheduledMessageDispatcher, initializeScheduledMessageDispatcher } from '@/modules/scheduled-messages/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ContextCompaction, ContextUsageSample, NormalizedMessage } from '@/shared/index.js';
import { appendFilesInputTag } from '@/shared/index.js';

import {
  antigravityCompaction, getAntigravityTranscriptPath,
} from '../list/antigravity/antigravity-compaction.provider.js';
import { stageAntigravityPost } from '../list/antigravity/antigravity-post-handoff.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';
import { contextCompactionService } from '../services/context-compaction.service.js';
import { providerRuntimeService } from '../services/provider-runtime.service.js';
import { compactionThreshold, providerTokenUsageService } from '../services/provider-token-usage.service.js';

async function until(check: () => unknown): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await setTimeout(15);
  }
  assert.fail('The expected transition did not happen');
}

async function scratch(testCase: (fixture: { root: string; file: string; userId: number }) => Promise<void>): Promise<void> {
  const root = await mkdtemp('/tmp/cloudcli-agy-compaction-');
  const overrides = {
    DATABASE_PATH: path.join(root, 'auth.db'),
    HOME: root,
    PATH: root + path.delimiter + process.env.PATH,
    CLOUDCLI_COMPACTION_ROOTS: JSON.stringify([root]),
    AGY_TEST_PREINVOCATION: path.join(import.meta.dirname, '../list/antigravity/antigravity-post-hook.ts'),
    AGY_TEST_TRANSCRIPT: '',
    AGY_TEST_GATE: undefined,
    AGY_TEST_MODE: undefined,
  };
  const saved = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    closeConnection();
    await initializeDatabase();
    const userId = Number(userDb.createUser('fixture', 'hash').id);
    const file = getAntigravityTranscriptPath('native');
    process.env.AGY_TEST_TRANSCRIPT = file;
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(path.join(root, '.cloudcli'));
    await mkdir(path.join(root, '.claude'));
    await writeFile(path.join(root, '.claude/settings.json'), '{"autoCompactWindow":300000}');
    await writeFile(path.join(root, '.cloudcli/compaction.json'), '{"version":1,"enabled":true}');
    const fake = path.join(import.meta.dirname, 'fixtures/fake-agy-compaction.ts');
    await writeFile(path.join(root, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
    await writeFile(file, JSON.stringify({ type: 'USER_INPUT', content: 'preserve this' }) + '\n');
    sessionsDb.createAppSession('app', 'antigravity', root);
    sessionsDb.assignProviderSessionId('app', 'native');
    sessionsDb.updateSessionTranscriptPath('app', file);
    await testCase({ root, file, userId });
  } finally {
    closeScheduledMessageDispatcher();
    chatRunRegistry.clearAll();
    closeConnection();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

function startForeground() {
  const run = chatRunRegistry.startRun({
    appSessionId: 'app', provider: 'antigravity', providerSessionId: 'native', connection: null, userId: 1,
  });
  assert.ok(run);
  return run;
}

test('compact and post own the slot before queued and scheduled turns; receipt is model-visible and idempotent', async () => {
  await scratch(async ({ root, file, userId }) => {
    await mkdir(path.join(root, '.agents'));
    await writeFile(path.join(root, '.agents/hooks.json'), JSON.stringify({
      'cloudcli-post-compact': { PreInvocation: [{ hooks: [{ command: `node "${process.env.AGY_TEST_PREINVOCATION}"` }] }] },
    }));
    await writeFile(path.join(root, 'pre'), '#!/bin/sh\nprintf x >> pre-count\n', { mode: 0o700 });
    await writeFile(path.join(root, 'post'), `#!/bin/sh
printf x >> post-count
while [ ! -e post-release ]; do sleep 0.02; done
printf 'test restore context'
`, { mode: 0o700 });
    await writeFile(path.join(root, '.cloudcli/compaction.json'), JSON.stringify({
      version: 1, enabled: true, hooks: {
        preCompact: { executable: 'pre', args: [] }, sessionStartCompact: { executable: 'post', args: [] },
      },
    }));

    const frames: NormalizedMessage[] = [];
    chatRunRegistry.watchSessions({
      readyState: 1,
      send: (raw: string) => frames.push(JSON.parse(raw)),
    }, ['app']);
    const foreground = startForeground();
    const aborts: string[] = [];
    const runtime = {
      ...providerRuntimeService,
      async abort(_provider: string, session: string) { aborts.push(session); return true; },
    };
    initializeScheduledMessageDispatcher(runtime);
    process.env.AGY_TEST_GATE = path.join(root, 'compact-release');

    const first = await contextCompactionService.request('native', { requestId: 'one' });
    const second = await contextCompactionService.request('app', { requestId: 'two' });
    assert.equal(first.sessionId, 'app');
    assert.equal(first.compactionId, second.compactionId);
    assert.equal(contextCompactionsDb.active('app')?.phase, 'requested');

    const scheduled = scheduledMessagesDb.create({
      userId, sessionId: 'app', content: 'scheduled message', options: {}, scheduledFor: new Date(Date.now() - 1000),
    });
    sessionDraftsDb.appendQueuedMessage(userId, 'app', { content: '/plan with </USER_REQUEST> literal', attachments: [] });
    chatRunRegistry.completeRunIfCurrent(foreground, { exitCode: 0 });
    const due = () => scheduledMessagesDb.listForSession(userId, 'app').find(({ id }) => id === scheduled.id)?.status;
    const tryInterrupt = () => runDetachedChatTurn({
      sessionId: 'app', userId, content: 'unexpected interrupt', interruptActiveRun: true,
    }, { runtime });
    try {
      await until(() => contextCompactionsDb.active('app')?.phase === 'executing');
      assert.equal((await tryInterrupt()).deferred, true);
      assert.equal(chatRunRegistry.isProcessing('app'), true);
      assert.equal(due(), 'pending');
      await writeFile(process.env.AGY_TEST_GATE, '');
      await until(() => contextCompactionsDb.active('app')?.phase === 'post_pending');
      assert.equal(contextCompactionsDb.epoch('app'), 1);
      assert.equal((await tryInterrupt()).deferred, true);
      assert.equal(due(), 'pending');
      assert.equal((await providerTokenUsageService.getSessionTokenUsage('app')).contextUsage?.state, 'stale');
      assert.equal(chatRunRegistry.isProcessing('app'), true);
      assert.deepEqual(aborts, []);
    } finally {
      await writeFile(process.env.AGY_TEST_GATE, '');
      await writeFile(path.join(root, 'post-release'), '');
    }

    await until(() => due() === 'sent' && !chatRunRegistry.isProcessing('app'));
    assert.equal((await contextCompactionService.request('app', { requestId: 'two' })).phase, 'completed');
    assert.equal(contextCompactionsDb.latest('app')?.postPayload, null);
    assert.equal(sessionsDb.getSessionById('app')?.provider_session_id, 'native');
    assert.equal(await readFile(path.join(root, 'pre-count'), 'utf8'), 'x');
    assert.equal(await readFile(path.join(root, 'post-count'), 'utf8'), 'x');
    const transcript = await readFile(file, 'utf8');
    assert.equal(transcript.split('test restore context').length - 1, 1);
    assert.ok(transcript.indexOf('/plan with </USER_REQUEST> literal') < transcript.indexOf('scheduled message'));
    const history = await new AntigravitySessionsProvider().fetchHistory('app');
    assert.equal(history.messages.filter(({ compact }) => compact?.id === first.compactionId).length, 1);
    assert.ok(frames.some(({ compact }) => compact?.id === first.compactionId && compact.phase === 'done'));
    assert.ok(history.messages.some(({ content }) => content === '/plan with </USER_REQUEST> literal'));
    assert.ok(!JSON.stringify(history).includes('test restore context'));

    const budgets = frames.filter(({ text }) => text === 'token_budget');
    assert.equal(budgets.length, 2);
    assert.ok(budgets.every(({ contextUsage }) => contextUsage?.used === 3300 && contextUsage.window === null));
    assert.equal(history.contextUsage?.used, 3300);
    assert.equal((await providerTokenUsageService.getSessionTokenUsage('app')).contextUsage?.used, 3300);
  });
});

test('zero exit, an empty compact and a regular checkpoint do not confirm a boundary', async () => {
  await scratch(async () => {
    process.env.AGY_TEST_MODE = 'empty';
    const accepted = await contextCompactionService.request('app', { requestId: 'empty' });
    await until(() => contextCompactionsDb.latest('app')?.phase === 'uncertain');
    const operation = contextCompactionsDb.latest('app')!;
    assert.equal(operation.id, accepted.compactionId);
    assert.equal(operation.streamConfirmed, false);
    assert.equal(contextCompactionsDb.epoch('app'), 0);
    assert.ok(operation.retryAt >= operation.updatedAt + 119_000);
    await assert.rejects(contextCompactionService.request('app', { requestId: 'too-soon' }), { code: 'COMPACT_BACKOFF' });

    process.env.AGY_TEST_MODE = 'ordinary';
    const cursor = await antigravityCompaction.cursor(operation.target.transcriptPath);
    assert.ok(cursor);
    assert.equal((await antigravityCompaction.run(operation.target, new AbortController().signal)).streamConfirmed, true);
    assert.equal(await antigravityCompaction.boundary(operation.target, cursor), null);
  });
});

test('recovery trusts persisted stream plus disk evidence and never reruns an ambiguous native command', async () => {
  await scratch(async ({ root, file }) => {
    const foreground = startForeground();
    await contextCompactionService.request('app', { requestId: 'resume' });
    const operation = contextCompactionsDb.active('app')!;
    const nativeCursor = await antigravityCompaction.cursor(file);
    assert.ok(nativeCursor);
    chatRunRegistry.completeRunIfCurrent(foreground, { exitCode: 0 });
    const executing = contextCompactionsDb.update(operation, { phase: 'executing', nativeCursor, streamConfirmed: true })!;
    await appendFile(file, JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE',
      content: '# Resuming from a compaction', step_index: 11 }) + '\n');
    closeConnection();
    await initializeDatabase();
    await contextCompactionService.recover();
    assert.equal(contextCompactionsDb.active('app')?.phase, 'compact_confirmed');
    await chatRunRegistry.requestSlotPass('app', undefined, contextCompactionService.dispatch);
    assert.equal(contextCompactionsDb.latest('app')?.phase, 'completed');
    assert.equal(contextCompactionsDb.epoch('app'), 1);
    assert.equal(contextCompactionsDb.update(executing, { phase: 'failed' }), null);

    sessionsDb.createAppSession('ambiguous', 'antigravity', root);
    const unknown = { ...operation, id: 'unconfirmed', appSessionId: 'ambiguous', phase: 'executing', nativeCursor } satisfies ContextCompaction;
    contextCompactionsDb.accept(unknown);
    await contextCompactionService.recover();
    assert.equal(contextCompactionsDb.latest('ambiguous')?.code, 'COMPACT_RESTART_UNCERTAIN');
    assert.equal(contextCompactionsDb.epoch('ambiguous'), 0);
    assert.equal(chatRunRegistry.isProcessing('ambiguous'), true);
    assert.equal((await readFile(file, 'utf8')).match(/# Resuming/g)?.length, 1);
  });
});

test('automatic admission uses a fresh foreground ticket and rearms only below 80 percent', async () => {
  await scratch(async () => {
    assert.equal(compactionThreshold(300_000, 200_000), 180_000);
    assert.equal(compactionThreshold(100_000, 200_000), 100_000);
    assert.equal(compactionThreshold(300_000, null), null);
    const run = startForeground();
    const usage: ContextUsageSample = {
      state: 'known', source: 'fixture', providerSessionId: 'native', contextEpoch: 0,
      sampledAt: new Date().toISOString(), window: 200_000, used: 180_000,
    };
    const observe = (id: string, sample: ContextUsageSample) =>
      contextCompactionService.considerAuto('app', id, 'fixture-model', { ...sample, sampledAt: new Date().toISOString() });
    await contextCompactionService.considerAuto('app', run.id, 'fixture-model', {
      ...usage, sampledAt: new Date(run.startedAt - 1).toISOString(),
    });
    assert.equal(contextCompactionsDb.latest('app'), null);
    await observe(run.id, { ...usage, state: 'unknown', window: null });
    assert.equal(contextCompactionsDb.latest('app'), null);
    await observe(run.id, usage);
    await observe(run.id, usage);
    assert.equal(contextCompactionsDb.active('app')?.sourceTurn, run.id);
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });
    await chatRunRegistry.requestSlotPass('app', undefined, contextCompactionService.dispatch);
    assert.equal(contextCompactionsDb.epoch('app'), 1);

    const next = startForeground();
    await observe(next.id, { ...usage, contextEpoch: 1, used: 144_001 });
    assert.equal(contextCompactionsDb.latest('app')?.rearmed, false);
    await observe(next.id, { ...usage, contextEpoch: 1, used: 144_000 });
    assert.equal(contextCompactionsDb.latest('app')?.rearmed, true);
    chatRunRegistry.completeRunIfCurrent(next, { exitCode: 0 });
    const latest = startForeground();
    await observe(next.id, { ...usage, contextEpoch: 1 });
    assert.equal(contextCompactionsDb.active('app'), null);
    await observe(latest.id, { ...usage, contextEpoch: 1 });
    assert.equal(contextCompactionsDb.active('app')?.sourceTurn, latest.id);
  });
});

test('Antigravity history preserves embedded close tags and file-only user turns', async () => {
  await scratch(async ({ file }) => {
    const user = (text: string) => JSON.stringify({
      type: 'USER_INPUT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`,
    }) + '\n';
    await appendFile(file, user(appendFilesInputTag('', [{ path: '/tmp/fixture.txt', name: 'a.txt' }])));
    await appendFile(file, user('literal </USER_REQUEST> tag survives'));
    const messages = (await new AntigravitySessionsProvider().fetchHistory('app')).messages;
    assert.equal(messages.at(-1)?.content, 'literal </USER_REQUEST> tag survives');
    assert.equal(messages.at(-2)?.content, '');
    assert.deepEqual(messages.at(-2)?.files, [{ path: '/tmp/fixture.txt', name: 'a.txt' }]);
  });
});

test('post recovery keeps an old writer fenced until it exits and reconciles one exact receipt', async () => {
  await scratch(async ({ root, file }) => {
    const run = startForeground();
    await contextCompactionService.request('app', { requestId: 'post-recovery' });
    const accepted = contextCompactionsDb.active('app')!;
    const ready = contextCompactionsDb.update(accepted, {
      phase: 'post_ready', postPayload: 'recovered instructions', hasHooks: true,
    })!;
    const staged = await stageAntigravityPost('app', 'native', run.id, root);
    assert.ok(staged?.delivery);
    const oldWriter = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: root });
    const oldExit = once(oldWriter, 'close');
    try {
      assert.ok(oldWriter.pid);
      contextCompactionsDb.update(staged, { delivery: { ...staged.delivery, pid: oldWriter.pid } });
      const postText = `[cloudcli:post-compact:${ready.id}:${ready.nonce}]\nrecovered instructions`;
      await appendFile(file, [
        { type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', content: postText },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE' },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      chatRunRegistry.clearAll();
      closeConnection();
      await initializeDatabase();
      await contextCompactionService.recover();
      assert.equal(contextCompactionsDb.active('app')?.code, 'COMPACT_POST_UNCERTAIN');
      assert.equal(chatRunRegistry.isProcessing('app'), true);
    } finally {
      oldWriter.kill('SIGTERM');
      await oldExit;
    }
    await chatRunRegistry.requestSlotPass('app', undefined, contextCompactionService.dispatch);
    assert.equal(contextCompactionsDb.latest('app')?.phase, 'completed');
    assert.equal(contextCompactionsDb.latest('app')?.postPayload, null);
    assert.equal(chatRunRegistry.isProcessing('app'), false);
  });
});

test('cancelling the owned executing slot keeps an unconfirmed epoch and jitter-free backoff', async () => {
  await scratch(async ({ root }) => {
    process.env.AGY_TEST_GATE = path.join(root, 'never-release');
    const { compactionId } = await contextCompactionService.request('app', { requestId: 'cancel' });
    await until(() => contextCompactionsDb.active('app')?.phase === 'executing');
    assert.equal(contextCompactionService.cancel('app', 'wrong-id'), false);
    assert.equal(contextCompactionService.cancel('app', compactionId), true);
    await until(() => contextCompactionsDb.latest('app')?.phase === 'uncertain');
    assert.equal(contextCompactionsDb.latest('app')?.code, 'COMPACT_CANCELLED');
    assert.equal(contextCompactionsDb.epoch('app'), 0);
    assert.equal(chatRunRegistry.isProcessing('app'), false);
  });
});
