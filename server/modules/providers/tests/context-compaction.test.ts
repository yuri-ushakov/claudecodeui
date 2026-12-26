import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
import { settleAntigravityPost, stageAntigravityPost } from '../list/antigravity/antigravity-post-handoff.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';
import { contextCompactionService } from '../services/context-compaction.service.js';
import { providerRuntimeService } from '../services/provider-runtime.service.js';
import { compactionThreshold, providerTokenUsageService } from '../services/provider-token-usage.service.js';
import { sessionsService } from '../services/sessions.service.js';

async function until(check: () => unknown): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await setTimeout(15);
  }
  assert.fail('The expected transition did not happen');
}

async function scratch(testCase: (fixture: { root: string; file: string; userId: number }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-agy-compaction-'));
  const overrides = {
    DATABASE_PATH: path.join(root, 'auth.db'),
    HOME: root,
    PATH: root + path.delimiter + process.env.PATH,
    CLOUDCLI_COMPACTION_ROOTS: JSON.stringify([root]),
    CLOUDCLI_VERIFIED_MODEL_WINDOWS: undefined,
    AGY_TEST_PREINVOCATION: path.join(import.meta.dirname, '../list/antigravity/antigravity-post-hook.ts'),
    AGY_TEST_TRANSCRIPT: '',
    AGY_TEST_GATE: undefined,
    AGY_TEST_MODE: undefined,
    AGY_TEST_STREAM_ONLY: undefined,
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
    assert.equal(history.messages.find(({ compact }) => compact?.id === first.compactionId)?.compact?.postHookStatus, 'delivered');
    assert.ok(frames.some(({ compact }) => compact?.id === first.compactionId && compact.phase === 'done'));
    assert.ok(history.messages.some(({ content }) => content === '/plan with </USER_REQUEST> literal'));
    assert.ok(!JSON.stringify(history).includes('test restore context'));

    const budgets = frames.filter(({ text }) => text === 'token_budget');
    assert.equal(budgets.length, 2);
    assert.ok(budgets.every(({ contextUsage }) => contextUsage?.used === 3300 && contextUsage.window === null));
    assert.equal(history.contextUsage?.used, 3300);
    assert.deepEqual(history.tokenUsage && Object.fromEntries(Object.entries(history.tokenUsage).filter(([key]) =>
      ['inputTokens', 'outputTokens', 'cacheReadTokens'].includes(key))), {
      inputTokens: 1000, outputTokens: 300, cacheReadTokens: 2000,
    });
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
    assert.equal((await antigravityCompaction.run!(operation.target, new AbortController().signal)).streamConfirmed, true);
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
    process.env.CLOUDCLI_VERIFIED_MODEL_WINDOWS = '{"version":1,"1.5.28":{"fixture-model":200000}}';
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

test('an exact verified window enables automatic /compact from the last measured main stream step', async () => {
  await scratch(async ({ file, userId }) => {
    initializeScheduledMessageDispatcher(providerRuntimeService);
    sessionsDb.setSessionModel('app', 'fixture-model');
    process.env.AGY_TEST_STREAM_ONLY = '1';
    const frames: NormalizedMessage[] = [];
    chatRunRegistry.watchSessions({
      readyState: 1, send: (raw: string) => frames.push(JSON.parse(raw)),
    }, ['app']);
    const send = (content: string) => runDetachedChatTurn(
      { sessionId: 'app', userId, content }, { runtime: providerRuntimeService },
    );
    for (const catalog of [
      undefined, '{', '{"version":2,"1.5.28":{"fixture-model":200000}}',
      '{"version":1,"1.5.27":{"fixture-model":200000}}',
      '{"version":1,"1.5.28":{"fixture-model-low":200000}}',
      '{"version":1,"1.5.28":{"fixture-model":"200000"}}',
      '{"version":1,"1.5.28":{"fixture-model":1}}',
    ]) {
      if (catalog === undefined) delete process.env.CLOUDCLI_VERIFIED_MODEL_WINDOWS;
      else process.env.CLOUDCLI_VERIFIED_MODEL_WINDOWS = catalog;
      const metadata = await contextCompactionService.metadata('app');
      assert.equal(metadata.available, true);
      assert.equal(metadata.autoAvailable, false);
      assert.equal(metadata.autoReason, 'MODEL_WINDOW_UNVERIFIED');
      assert.equal(metadata.autoThreshold, null);
    }
    assert.equal((await send('unverified')).started, true);
    await until(() => !chatRunRegistry.isProcessing('app'));
    assert.equal(contextCompactionsDb.latest('app'), null);
    assert.equal(frames.find(({ text }) => text === 'token_budget')?.contextUsage?.used, 180_500);

    process.env.CLOUDCLI_VERIFIED_MODEL_WINDOWS = '{"version":1,"1.5.28":{"fixture-model":200000}}';
    const metadata = await contextCompactionService.metadata('app');
    assert.equal(metadata.autoAvailable, true);
    assert.equal(metadata.autoReason, null);
    assert.equal(metadata.autoThreshold, 180_000);
    assert.equal((await send('verified')).started, true);
    await until(() => contextCompactionsDb.latest('app')?.phase === 'completed' && !chatRunRegistry.isProcessing('app'));
    const completed = contextCompactionsDb.latest('app')!;
    assert.equal(completed.trigger, 'auto');
    assert.ok(completed.sourceTurn);
    assert.equal(contextCompactionsDb.epoch('app'), 1);
    assert.equal((await readFile(file, 'utf8')).match(/\/compact/g)?.length, 1);
    const usage = frames.filter(({ text }) => text === 'token_budget').at(-1)?.contextUsage;
    assert.equal(usage?.source, 'agy.stream');
    assert.equal(usage?.used, 180_500);
    assert.equal(usage?.window, 200_000);
  });
});

test('Antigravity detects both trusted PreInvocation command forms and rejects matcher groups', async () => {
  await scratch(async ({ root }) => {
    await mkdir(path.join(root, '.agents'));
    const config = path.join(root, '.agents/hooks.json');
    const hook = { type: 'command', command: 'node "/app/antigravity-post-hook.js"' };
    for (const [settings, expected] of [
      [{ PreInvocation: [{ hooks: [{ command: hook.command }] }] }, true],
      [{ PreInvocation: [hook] }, true],
      [{ PreInvocation: [{ ...hook, matcher: 'different' }] }, false],
      [{ enabled: false, PreInvocation: [hook] }, false],
      [{ PreInvocation: [{ ...hook, type: 'different' }] }, false],
    ] as const) {
      await writeFile(config, JSON.stringify({ 'cloudcli-post-compact': settings }));
      assert.equal(await antigravityCompaction.supportsPost(root), expected);
    }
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

test('native recovery waits for the recorded process group before accepting a persisted stream and boundary', async () => {
  await scratch(async ({ file }) => {
    startForeground();
    await contextCompactionService.request('app', { requestId: 'compact-writer' });
    const op = contextCompactionsDb.active('app')!;
    const cursor = await antigravityCompaction.cursor(file);
    assert.ok(cursor);
    const writer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true });
    const exited = once(writer, 'close');
    try {
      assert.ok(writer.pid);
      contextCompactionsDb.update(op, {
        phase: 'executing', nativeCursor: cursor, streamConfirmed: true, writerPid: writer.pid,
      });
      await appendFile(file, JSON.stringify({
        type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', step_index: 31, content: '# Resuming from a compaction',
      }) + '\n');
      chatRunRegistry.clearAll();
      closeConnection();
      await initializeDatabase();
      await contextCompactionService.recover();
      assert.equal(contextCompactionsDb.latest('app')?.code, 'COMPACT_RESTART_UNCERTAIN');
      assert.equal(contextCompactionsDb.epoch('app'), 0);
      await assert.rejects(contextCompactionService.resolve('app', op.id, 'resolve-uncertain'), {
        code: 'COMPACT_RECOVERY_UNAVAILABLE',
      });
    } finally {
      writer.kill('SIGTERM');
      await exited;
    }
    const resolved = await contextCompactionService.resolve('app', op.id, 'resolve-uncertain');
    assert.equal(resolved.phase, 'compact_confirmed');
    await until(() => contextCompactionsDb.latest('app')?.phase === 'completed');
    assert.equal(contextCompactionsDb.latest('app')?.boundary?.key, '31');
    assert.equal(contextCompactionsDb.epoch('app'), 1);
    assert.doesNotMatch(await readFile(file, 'utf8'), /\/compact/);
  });
});

test('post receipt uses a newline-bounded prefix for large turns, live or after restart', async () => {
  for (const { bytes, exited } of [{ bytes: 271 * 1024, exited: true }, { bytes: 2200 * 1024, exited: false }]) {
    await scratch(async ({ root, file }) => {
      const run = startForeground();
      await contextCompactionService.request('app', { requestId: 'large-post' });
      const op = contextCompactionsDb.active('app')!;
      const ready = contextCompactionsDb.update(op, { phase: 'post_ready', postPayload: 'restore', hasHooks: true })!;
      const staged = await stageAntigravityPost('app', 'native', run.id, root);
      assert.ok(staged?.delivery);
      await rm(staged.delivery.path);
      await appendFile(file, [
        { type: 'USER_INPUT', content: 'first turn' },
        { type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE',
          content: `[cloudcli:post-compact:${ready.id}:${ready.nonce}]\nrestore` },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE' },
        { type: 'GENERIC', content: 'ж'.repeat(bytes / 2) },
      ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      if (exited) await settleAntigravityPost(staged, true);
      else {
        chatRunRegistry.clearAll();
        closeConnection();
        await initializeDatabase();
        await contextCompactionService.recover();
      }
      assert.equal(contextCompactionsDb.latest('app')?.phase, 'completed');
      assert.equal(contextCompactionsDb.latest('app')?.postPayload, null);
      assert.equal(contextCompactionsDb.active('app'), null);
    });
  }
});

test('restart recovers an untouched handoff with no PID and no remaining writer', async () => {
  await scratch(async ({ root }) => {
    const run = startForeground();
    await contextCompactionService.request('app', { requestId: 'unspawned-post' });
    const op = contextCompactionsDb.active('app')!;
    contextCompactionsDb.update(op, { phase: 'post_ready', postPayload: 'restore', hasHooks: true });
    const staged = await stageAntigravityPost('app', 'native', run.id, root);
    assert.ok(staged?.delivery);
    assert.equal(staged.delivery.pid, undefined);

    // The subprocess arguments match the crash window before the parent could persist its PID.
    const writer = spawn(process.execPath, [
      '-e', 'setInterval(() => {}, 1000)', '--', '--output-format', 'stream-json', '--resume', 'native',
    ]);
    const exited = once(writer, 'close');
    try {
      chatRunRegistry.clearAll();
      closeConnection();
      await initializeDatabase();
      await contextCompactionService.recover();
      assert.equal(contextCompactionsDb.active('app')?.code, 'COMPACT_POST_UNCERTAIN');
      assert.equal(chatRunRegistry.blocksCompactionTurn('app'), true);
      await assert.rejects(sessionsService.clearSessionContext('app'), { code: 'SESSION_BUSY' });
    } finally {
      writer.kill('SIGTERM');
      await exited;
    }
    await contextCompactionService.recover();
    assert.equal(contextCompactionsDb.active('app')?.delivery, null);
    assert.equal(contextCompactionsDb.active('app')?.postPayload, 'restore');
    assert.equal(chatRunRegistry.blocksCompactionTurn('app'), false);
    await assert.rejects(stat(staged.delivery.path), { code: 'ENOENT' });
  });
});

test('a stale run never stages post, and both synchronous and asynchronous spawn failures release it', async () => {
  await scratch(async ({ root, userId }) => {
    const run = startForeground();
    await contextCompactionService.request('app', { requestId: 'post-spawn-error' });
    const ready = contextCompactionsDb.update(contextCompactionsDb.active('app')!, {
      phase: 'post_ready', hasHooks: true, postPayload: 'restore',
    })!;
    const staleFrames: unknown[] = [];
    await providerRuntimeService.run('antigravity', 'stale', { sessionId: 'app', cwd: '/no-such-directory' }, {
      runId: run.id, isCurrentRun: () => false, send: (frame) => staleFrames.push(frame),
    });
    assert.deepEqual(staleFrames, []);
    assert.deepEqual(contextCompactionsDb.active('app'), ready);
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });

    const send = (content: string) => runDetachedChatTurn(
      { sessionId: 'app', userId, content }, { runtime: providerRuntimeService },
    );
    assert.equal((await send('invalid\0argument')).started, true);
    await until(() => chatRunRegistry.getRun('app')?.status !== 'running');
    assert.equal(contextCompactionsDb.active('app')?.delivery, null);
    assert.equal(contextCompactionsDb.active('app')?.postPayload, 'restore');
    assert.ok(contextCompactionsDb.active('app')!.sequence > ready.sequence);

    await rm(path.join(root, 'agy'));
    assert.equal((await send('missing CLI')).started, true);
    await until(() => chatRunRegistry.getRun('app')?.status !== 'running');
    assert.equal(contextCompactionsDb.active('app')?.delivery, null);
    assert.equal(contextCompactionsDb.active('app')?.postPayload, 'restore');
  });
});

test('explicit recovery resets only exhausted post preparation and keeps its original boundary', async () => {
  await scratch(async ({ root }) => {
    await mkdir(path.join(root, '.agents'));
    await writeFile(path.join(root, '.agents/hooks.json'), JSON.stringify({
      'cloudcli-post-compact': { PreInvocation: [{ type: 'command', command: 'node /app/antigravity-post-hook.js' }] },
    }));
    await writeFile(path.join(root, 'pre'), '#!/bin/sh\nprintf x >> pre-ran\n', { mode: 0o700 });
    await writeFile(path.join(root, 'post'), '#!/bin/sh\nprintf "restore"\n', { mode: 0o700 });
    await writeFile(path.join(root, '.cloudcli/compaction.json'), JSON.stringify({
      version: 1, enabled: true, hooks: {
        preCompact: { executable: 'pre', args: [] }, sessionStartCompact: { executable: 'post', args: [] },
      },
    }));
    const run = startForeground();
    const request = await contextCompactionService.request('app', { requestId: 'retry-post' });
    const op = contextCompactionsDb.active('app')!;
    const cursor = await antigravityCompaction.cursor(op.target.transcriptPath);
    assert.ok(cursor);
    const boundary = { key: 'one', cursor };
    contextCompactionsDb.update(op, { phase: 'post_pending', postAttempts: 3, boundary, code: 'COMPACT_HOOK_FAILED' });
    await assert.rejects(contextCompactionService.resolve('app', request.compactionId, 'retry-post'), {
      code: 'COMPACT_RECOVERY_UNAVAILABLE',
    });
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });
    await contextCompactionService.resolve('app', request.compactionId, 'retry-post');
    await until(() => contextCompactionsDb.active('app')?.phase === 'post_ready' && !chatRunRegistry.isProcessing('app'));
    assert.equal(contextCompactionsDb.active('app')?.id, request.compactionId);
    assert.deepEqual(contextCompactionsDb.active('app')?.boundary, boundary);
    assert.equal(contextCompactionsDb.active('app')?.postAttempts, 1);
    assert.equal(contextCompactionsDb.active('app')?.postPayload, 'restore');
    assert.equal(contextCompactionsDb.epoch('app'), 1);
    await assert.rejects(stat(path.join(root, 'pre-ran')), { code: 'ENOENT' });
  });
});

test('stalled compact recovery permits explicit context changes only with no running writer', async () => {
  for (const phase of ['post_pending', 'uncertain'] as const) {
    for (const change of [
      () => sessionsService.clearSessionContext('app'),
      () => sessionsService.switchSessionProvider('app', { provider: 'claude' }),
      () => sessionsService.deleteOrArchiveSessionById('app', { force: true }),
    ]) {
      await scratch(async () => {
        const run = startForeground();
        await contextCompactionService.request('app', { requestId: 'stalled' });
        const op = contextCompactionsDb.active('app')!;
        const cursor = await antigravityCompaction.cursor(op.target.transcriptPath);
        assert.ok(cursor);
        contextCompactionsDb.update(op, phase === 'post_pending'
          ? { phase, postAttempts: 3, boundary: { key: 'one', cursor } }
          : { phase, code: 'COMPACT_RESTART_UNCERTAIN' });
        await assert.rejects(change(), { code: 'SESSION_BUSY' });
        chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0 });
        await change();
        assert.ok(!sessionsDb.getSessionById('app')?.provider_session_id);
        assert.equal(chatRunRegistry.blocksCompactionTurn('app'), false);
      });
    }
  }
});

test('cancelling the owned executing slot keeps an unconfirmed epoch and jitter-free backoff', async () => {
  await scratch(async ({ root }) => {
    process.env.AGY_TEST_GATE = path.join(root, 'never-release');
    const { compactionId } = await contextCompactionService.request('app', { requestId: 'cancel' });
    await until(() => contextCompactionsDb.active('app')?.writerPid);
    assert.equal(contextCompactionService.cancel('app', 'wrong-id'), false);
    assert.equal(contextCompactionService.cancel('app', compactionId), true);
    await until(() => contextCompactionsDb.latest('app')?.phase === 'uncertain');
    assert.equal(contextCompactionsDb.latest('app')?.code, 'COMPACT_CANCELLED');
    assert.equal(contextCompactionsDb.epoch('app'), 0);
    assert.equal(chatRunRegistry.isProcessing('app'), false);
  });
});

test('operator can acknowledge pre and post uncertainty only after the writer is gone', async () => {
  for (const phase of ['uncertain', 'post_ready'] as const) {
    await scratch(async ({ root, file }) => {
      const id = 'unknown-' + phase;
      const post = phase === 'post_ready';
      const writer = antigravityCompaction.hasLiveWriter;
      let alive = true;
      antigravityCompaction.hasLiveWriter = async () => alive;
      try {
        const cursor = await antigravityCompaction.cursor(file);
        assert.ok(cursor);
        assert.ok(contextCompactionsDb.accept({
          id, appSessionId: 'app', provider: 'antigravity', epoch: 0, target: {
            nativeId: 'native', cwd: root, model: null, effort: null, permissionMode: null, transcriptPath: file,
          },
          trigger: 'manual', sourceTurn: null, nonce: 'nonce', phase, sequence: 0,
          nativeCursor: cursor, boundary: post ? { key: 'boundary', cursor } : null,
          code: post ? 'COMPACT_POST_UNCERTAIN' : 'COMPACT_PRE_UNCERTAIN', hasHooks: true, streamConfirmed: post,
          postAttempts: 1, postPayload: post ? 'pending' : null,
          delivery: post ? { cursor, path: file, runId: 'aborted-run' } : null,
          retryAt: Date.now() + 10_000, rearmed: false, updatedAt: Date.now(),
        }));
        const before = contextCompactionsDb.latest('app');
        assert.ok(before);
        if (post) assert.ok(contextCompactionsDb.update(before, { boundary: before.boundary }));
        await assert.rejects(contextCompactionService.resolve('app', id, 'resolve-uncertain'), {
          code: 'COMPACT_RECOVERY_UNAVAILABLE',
        });
        alive = false;
        const result = await contextCompactionService.resolve('app', id, 'resolve-uncertain');
        assert.equal(result.code, 'COMPACT_UNCERTAINTY_ACKNOWLEDGED');
        assert.equal(contextCompactionsDb.active('app'), null);
        assert.equal(contextCompactionsDb.epoch('app'), post ? 1 : 0);
        await assert.rejects(contextCompactionService.resolve('app', id, 'resolve-uncertain'), {
          code: 'COMPACT_RECOVERY_UNAVAILABLE',
        });
        assert.match(await readFile(file, 'utf8'), /preserve this/);
      } finally {
        antigravityCompaction.hasLiveWriter = writer;
      }
    });
  }
});
