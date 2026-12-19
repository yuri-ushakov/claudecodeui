import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import express from 'express';

import { createAgentModule } from '@/modules/agent/index.js';
import {
  apiKeysDb, closeConnection, contextCompactionsDb, initializeDatabase, sessionsDb, userDb, userPreferencesDb,
} from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { getHeldSession, releaseHeldSession } from '@/modules/providers/list/claude/claude-held-session.js';
import {
  abortClaudeSDKSession,
  claudeRuntime,
  steerClaudeSDKSession,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  resolveToolApproval,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, CompactionExecution, ContextCompaction, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

import { claudeCompaction } from '../list/claude/claude-compaction.provider.js';
import { contextCompactionService } from '../services/context-compaction.service.js';
import { providerModelsService } from '../services/provider-models.service.js';
import { providerRuntimeService } from '../services/provider-runtime.service.js';
import { sessionsService } from '../services/sessions.service.js';

/**
 * With "keep session alive" on, one CLI process serves every turn of a
 * conversation. Each turn arrives with a writer of its own — the chat run
 * registry makes one per `chat.send`, from whichever tab or device sent it —
 * so the process must follow the writer, not be restarted for it, and the
 * background work one turn started must still be there for the next.
 */

const NATIVE_ID = 'native-held-session';

/** One scripted CLI process: what it was started with, what it emits, and how it was ended. */
type ScriptedProcess = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  /** Whether the host ended its stdin. */
  released: () => boolean;
  /** How many times the host asked the SDK to interrupt it. */
  interrupts: () => number;
  /** Whether the host closed (terminated) it through the SDK. */
  terminated: () => boolean;
  /** The options it was started with; its callbacks live here. */
  options: () => AnyRecord;
  stdin: AnyRecord[];
  setNativeAsk: (ask: () => Promise<unknown>) => void;
};

type Scripted = ScriptedProcess & {
  /** How many processes were started. */
  starts: () => number;
  /** The n-th process started (0-based); the bare accessors above address the latest. */
  process: (index: number) => ScriptedProcess;
};

type Writer = { send: (message: NormalizedMessage) => void; userId: null; received: NormalizedMessage[] };

function createWriter(): Writer {
  const received: NormalizedMessage[] = [];
  return { send: (message) => { received.push(message); }, userId: null, received };
}

/** A stand-in for the SDK query that keeps reading the prompt stream for as long as it is open. */
function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const processes: ScriptedProcess[] = [];
  const latest = () => processes[processes.length - 1];

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    const queue: Array<Record<string, unknown> | null> = [];
    let wake: (() => void) | null = null;
    let released = false;
    let interrupts = 0;
    let terminated = false;
    const stdin: AnyRecord[] = [];
    let nativeAsk: () => Promise<unknown> = async () => ({ response: 'native answer', synthetic: false });

    void (async () => {
      for await (const message of prompt) { stdin.push(message as AnyRecord); }
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    const process: ScriptedProcess = {
      emit: (message) => { queue.push(message); wake?.(); },
      end: () => { queue.push(null); wake?.(); },
      released: () => released,
      interrupts: () => interrupts,
      terminated: () => terminated,
      options: () => options,
      stdin,
      setNativeAsk: (ask) => { nativeAsk = ask; },
    };
    processes.push(process);

    return Object.assign(iterator, {
      interrupt: async () => { interrupts += 1; },
      stopTask: async () => {},
      askSideQuestion: () => nativeAsk(),
      setModel: async () => {},
      setPermissionMode: async () => {},
      close: () => { terminated = true; process.end(); },
    });
  };

  const script: Scripted = {
    emit: (message) => latest().emit(message),
    end: () => latest()?.end(),
    released: () => latest().released(),
    interrupts: () => latest().interrupts(),
    terminated: () => latest().terminated(),
    options: () => latest().options(),
    get stdin() { return latest()?.stdin ?? []; },
    setNativeAsk: (ask) => latest().setNativeAsk(ask),
    starts: () => processes.length,
    process: (index) => processes[index],
  };

  return { createQuery, script };
}

type Harness = {
  script: Scripted;
  /** Starts a turn on its own writer, as a fresh `chat.send` would; `overrides` change what the turn asks for. */
  turn: (writer: Writer, command?: string, overrides?: AnyRecord) => Promise<unknown>;
  sessionId: string;
  cwd: string;
  context: ProviderRuntimeContext;
};

async function withConversation(
  sessionId: string,
  runTest: (harness: Harness) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-held-'));
  const { createQuery, script } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    createQuery,
  };
  const turn = (writer: Writer, command = 'hello', overrides: AnyRecord = {}) => queryClaudeSDK(
    command,
    { sessionId, cwd, ...overrides, toolsSettings: { keepSessionAlive: true, ...(overrides.toolsSettings ?? {}) } },
    writer as never,
    context,
  );

  try {
    await runTest({ script, turn, sessionId, cwd, context });
  } finally {
    releaseHeldSession(sessionId);
    for (let index = 0; index < script.starts(); index += 1) {
      script.process(index).end();
    }
    await settle();
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

// The SDK can start later than one timer tick under load. Wait for the
// scripted CLI to consume the prompt before it can send any replies.
async function waitFor(ready: () => boolean): Promise<void> {
  for (let attempt = 0; !ready() && attempt < 200; attempt += 1) await settle();
  assert.ok(ready(), 'scripted Claude process did not reach the expected state');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const say = (text: string) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const ack = (id: string, text: string, toolUseResult: Record<string, unknown>) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  tool_use_result: toolUseResult,
});
const taskStarted = (taskId: string, toolUseId: string, taskType: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: taskType,
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'done', duration_ms: 1, num_turns: 1 });
/**
 * What a resumed CLI emits before it looks at the turn's message, when the
 * previous process left a background agent unfinished: the orphan's
 * notification, settled as a prompt of its own without a model call. Shape
 * as observed from CLI 2.1.284.
 */
const orphanSettled = () => ({
  type: 'result', subtype: 'success', session_id: NATIVE_ID, duration_ms: 0, duration_api_ms: 0, num_turns: 0,
  origin: { kind: 'task-notification' },
});

const texts = (writer: Writer) => writer.received
  .filter((message) => message.kind === 'text' && message.role === 'assistant')
  .map((message) => message.content);
const kinds = (writer: Writer) => writer.received.map((message) => message.kind);

test('a turn from another writer is served by the same process, and its events go to that writer', async () => {
  await withConversation('app-held-writers', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    const first = turn(station);
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(say('first answer'));
    script.emit(result());
    await first;

    assert.equal(script.starts(), 1);
    assert.equal(script.released(), false, 'the process stays for the conversation');
    assert.deepEqual(texts(station), ['first answer']);

    // The user picks the conversation up on another device: a new socket, a
    // new run, a new writer.
    const tablet = createWriter();
    const second = turn(tablet, 'and now?');
    await waitFor(() => script.stdin.length === 2);
    script.emit(say('second answer'));
    script.emit(result());
    await second;

    assert.equal(script.starts(), 1, 'no second process for the second writer');
    assert.deepEqual(texts(tablet), ['second answer']);
    assert.deepEqual(texts(station), ['first answer'], 'the old writer is left alone');
    assert.ok(kinds(tablet).includes('complete'), 'the second turn completes on its own writer');
    assert.ok(getHeldSession(sessionId), 'the process is still held afterwards');
  });
});

test('a held Claude process can switch from acceptEdits to bypass and still respects a CLI refusal', async () => {
  await withConversation('app-held-bypass', async ({ script, turn, sessionId }) => {
    const first = turn(createWriter(), 'hello', { permissionMode: 'acceptEdits' });
    await waitFor(() => script.stdin.length === 1);
    script.emit(result());
    await first;

    const held = getHeldSession(sessionId);
    assert.ok(held?.instance);
    const options = script.options();
    assert.equal(options.permissionMode, 'acceptEdits');
    const canSwitch = options.allowDangerouslySkipPermissions;
    const modes: string[] = [];
    held.instance.setPermissionMode = async (mode) => {
      if (mode === 'bypassPermissions' && !canSwitch) throw new Error('bypass_not_launched');
      modes.push(mode);
    };
    await held.applyTurn({ permissionMode: 'bypassPermissions' });
    assert.equal(canSwitch, true);
    assert.equal(options.permissionMode, 'bypassPermissions');
    await held.applyTurn({ permissionMode: 'plan' });
    assert.deepEqual(modes, ['bypassPermissions', 'plan']);

    held.instance.setPermissionMode = async () => { throw new Error('bypass_disabled'); };
    await assert.rejects(held.applyTurn({ permissionMode: 'bypassPermissions' }), /bypass_disabled/);
    assert.equal(held.fingerprint.permissionMode, 'plan');
    assert.equal(options.permissionMode, 'plan');
  });
});

/** Exercise the actual API key, policy, run registry and Claude runtime with only the CLI scripted. */
async function withAgentConversation(
  t: TestContext,
  run: (harness: Harness, post: (body?: AnyRecord) => Promise<Response>, userId: number) => Promise<void>,
) {
  await withConversation('app-agent-held', async (harness) => {
    const { cwd, sessionId, context } = harness;
    const previousPath = process.env.DATABASE_PATH;
    closeConnection();
    process.env.DATABASE_PATH = path.join(cwd, 'agent.db');
    try {
      await initializeDatabase();
      userDb.createUser('other-user', 'unused');
      const userId = Number(userDb.createUser('owner', 'unused').id);
      const { apiKey } = apiKeysDb.createApiKey(userId, 'test');
      sessionsDb.createAppSession(sessionId, 'claude', cwd);
      sessionsDb.assignProviderSessionId(sessionId, NATIVE_ID);
      sessionsDb.setSessionModel(sessionId, 'opus');
      context.resolveProviderSessionId = () => NATIVE_ID;
      context.resolveResumeModel = (id, model) => providerModelsService.resolveResumeModel('claude', id, model);
      t.mock.method(providerModelsService, 'getProviderModels', context.getProviderModels);
      const unexpected = async () => { throw new Error('unexpected provider'); };
      const app = express();
      app.use(express.json());
      app.use('/api/agent', createAgentModule({
        queryClaude: (command, options, writer) => queryClaudeSDK(command, options, writer, context),
        queryCursor: unexpected, queryCodex: unexpected, queryOpenCode: unexpected, queryAntigravity: unexpected,
      }));
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/agent`;
      try {
        await run(harness, (body = {}) => fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
          body: JSON.stringify({ projectPath: cwd, sessionId: NATIVE_ID, message: 'wake', ...body }),
          signal: AbortSignal.timeout(5000),
        }), userId);
      } finally {
        harness.script.end();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      chatRunRegistry.clearAll();
      closeConnection();
      if (previousPath === undefined) delete process.env.DATABASE_PATH;
      else process.env.DATABASE_PATH = previousPath;
    }
  });
}

/** Finish the opening chat turn before the HTTP request arrives. */
async function startHeldChat({ script, turn, sessionId }: Harness, userId: number, settings: AnyRecord = {}, effort?: string) {
  const toolsSettings = { keepSessionAlive: true, ...settings };
  userPreferencesDb.savePreferences(userId, { claudePermissions: toolsSettings });
  const first = turn(createWriter(), 'chat', { turnSource: 'chat', toolsSettings, effort });
  await waitFor(() => script.stdin.length === 1);
  script.emit(result());
  await first;
  const held = getHeldSession(sessionId);
  assert.ok(held);
  return held;
}

test('agent reuses the chat process with the key owner policy and applies the requested mode and model', async (t) => {
  await withAgentConversation(t, async (harness, post, userId) => {
    const { script, sessionId } = harness;
    const held = await startHeldChat(harness, userId, { skipPermissions: true, disallowedTools: ['Write'] }, 'high');
    const models: string[] = [];
    const modes: string[] = [];
    held.instance!.setModel = async (model) => { models.push(model); };
    held.instance!.setPermissionMode = async (mode) => { modes.push(mode); };

    const response = await post({ permissionMode: 'default', model: 'sonnet', toolsSettings: { keepSessionAlive: false } });
    assert.equal(response.status, 200);
    await waitFor(() => script.stdin.length === 2 || script.starts() > 1);
    assert.equal(script.starts(), 1);
    script.emit(say('awake'));
    script.emit(result());
    const frames = await response.text();
    assert.equal(getHeldSession(sessionId), held);
    assert.equal(held.closed, false);
    assert.equal(script.released(), false);
    assert.equal(script.interrupts(), 0);
    assert.deepEqual(models, ['sonnet']);
    assert.deepEqual(modes, ['default']);
    assert.equal(held.sdkOptions?.permissionMode, 'default');
    assert.match(frames, /"type":"status".*"type":"session-id".*awake.*"type":"done"/s);
    assert.equal(sessionsDb.getSessionById(sessionId)?.model, 'opus');
  });
});

test('agent gets HTTP 409 before SSE or JSON when the held process is reserved outside the registry', async (t) => {
  await withAgentConversation(t, async (harness, post, userId) => {
    const { script, sessionId } = harness;
    const held = await startHeldChat(harness, userId);
    assert.ok(held.reserve());
    for (const request of [{ stream: true }, { stream: false }, { stream: true, effort: 'high' }]) {
      const response = await post({ ...request, model: 'sonnet' });
      assert.equal(response.status, 409);
      assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
      assert.match((await response.json() as { error: string }).error, /already serving a turn/);
      assert.equal(chatRunRegistry.isProcessing(sessionId), false);
      assert.equal(held.busy, true);
      assert.equal(held.fingerprint.model, 'opus');
      assert.equal(held.closed, false);
      assert.equal(script.starts(), 1);
      assert.equal(script.stdin.length, 1);
    }
    held.cancelReservation();
    // Chat left the SDK mode unset, which may inherit bypass from user settings.
    // An explicit API default still has to switch the CLI to manual approval.
    const modes: string[] = [];
    held.instance!.setPermissionMode = async (mode) => { modes.push(mode); };
    const retry = await post({ permissionMode: 'default' });
    await waitFor(() => script.stdin.length === 2);
    script.emit(result());
    assert.match(await retry.text(), /"type":"session-id"/);
    assert.deepEqual(modes, ['default']);
    assert.equal(script.starts(), 1);
  });
});

test('agent cannot retire a held conversation when the owner policy is unavailable', async (t) => {
  await withAgentConversation(t, async (harness, post, userId) => {
    const { script, sessionId } = harness;
    await startHeldChat(harness, userId);
    t.mock.method(userPreferencesDb, 'getPreferences', () => { throw new Error('database is locked'); });
    const log = t.mock.method(console, 'log', () => {});
    const response = await post();
    assert.equal(response.status, 503);
    assert.equal(log.mock.calls.filter(({ arguments: [message] }) =>
      typeof message === 'string' && message.endsWith('decision=policy-unavailable')).length, 1);
    assert.equal(getHeldSession(sessionId)?.closed, false);
    assert.equal(script.starts(), 1);
    assert.equal(chatRunRegistry.isProcessing(sessionId), false);
  });
});

test('agent reports a held CLI exit during context usage lookup before acknowledging the turn', async (t) => {
  await withAgentConversation(t, async (harness, post, userId) => {
    const { context, script, sessionId } = harness;
    const held = await startHeldChat(harness, userId);
    const readContextUsage = t.mock.fn(async () => {
      script.end();
      await waitFor(() => held.closed);
      return null;
    });
    context.readContextUsage = readContextUsage;

    const response = await post();
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(readContextUsage.mock.callCount(), 1);
    const frames = await response.text();
    assert.doesNotMatch(frames, /"type":"session-id"/);
    assert.match(frames, /"type":"error".*session is no longer held/);
    assert.equal(held.busy, false);
    assert.equal(getHeldSession(sessionId), null);
    assert.equal(chatRunRegistry.isProcessing(sessionId), false);
    assert.equal(script.starts(), 1);
    assert.equal(script.stdin.length, 1);
  });
});

test('agent acknowledges only an admitted turn and reports a later CLI failure in the stream', async (t) => {
  await withAgentConversation(t, async (harness, post, userId) => {
    const { script } = harness;
    const held = await startHeldChat(harness, userId);
    held.instance!.setModel = async () => { throw new Error('model unavailable'); };
    const rejected = await (await post({ model: 'sonnet' })).text();
    assert.doesNotMatch(rejected, /"type":"session-id"/);
    assert.match(rejected, /"type":"error".*model unavailable.*"type":"done"/s);
    assert.equal(held.busy, false);
    assert.equal(script.stdin.length, 1);

    const accepted = await post();
    assert.equal(accepted.status, 200);
    await waitFor(() => script.stdin.length === 2);
    script.end();
    assert.match(await accepted.text(), /"type":"session-id".*"kind":"error".*"kind":"complete".*"exitCode":1.*"type":"done"/s);
    assert.equal(script.starts(), 1);
  });
});

test('agent without a held process or saved policy still resumes once and ignores request tool settings', async (t) => {
  await withAgentConversation(t, async ({ script, sessionId }, post) => {
    const response = await post({ toolsSettings: { keepSessionAlive: true } });
    await waitFor(() => script.stdin.length === 1);
    script.emit(result());
    await waitFor(script.released);
    script.end();
    assert.match(await response.text(), /"type":"session-id"/);
    assert.equal(script.starts(), 1);
    assert.equal(script.options().resume, NATIVE_ID);
    assert.equal(script.options().permissionMode, 'bypassPermissions');
    assert.ok(!getHeldSession(sessionId));
  });
});

test('editing the first prompt replaces the held process and reports the new native session', async () => {
  await withConversation('app-held-edit', async ({ script, turn, context }) => {
    const first = turn(createWriter());
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(result());
    await first;

    context.resolveProviderSessionId = () => NATIVE_ID;
    const reported: string[] = [];
    const writer = { ...createWriter(), setSessionId: (id: string) => reported.push(id) };
    const edited = turn(writer, 'new first prompt', { resumeFromScratch: true });
    await waitFor(() => script.starts() === 2 && script.stdin.length === 1);
    assert.equal(script.process(0).released(), true);
    assert.equal(script.options().resume, undefined);
    script.emit({ ...init(), session_id: 'native-after-edit' });
    script.emit({ ...result(), session_id: 'native-after-edit' });
    await edited;
    assert.deepEqual(reported, ['native-after-edit']);
    assert.equal(kinds(writer).filter((kind) => kind === 'complete').length, 1);
    assert.equal(script.released(), false);
  });
});

test('clearing context releases an idle process and starts the next turn without a resume', async () => {
  await withConversation('app-held-clear-context', async ({ script, turn, sessionId }) => {
    const first = turn(createWriter());
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(result());
    await first;
    const oldProcess = script.process(0);
    assert.equal(oldProcess.released(), false);

    claudeRuntime.discardSessionContext(sessionId);
    assert.equal(getHeldSession(sessionId), null);
    await settle();
    assert.equal(oldProcess.released(), true);

    const second = turn(createWriter());
    await waitFor(() => script.starts() >= 2 && script.stdin.length === 1);
    assert.equal(script.starts(), 2);
    assert.equal(script.options().resume, undefined);
    script.emit(init());
    script.emit(result());
    await second;
  });
});

test('a permission request raised in a later turn reaches that turn\'s writer', async () => {
  await withConversation('app-held-permissions', async ({ script, turn }) => {
    const station = createWriter();
    const first = turn(station);
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(result());
    await first;

    // `canUseTool` was built for the first turn, around the first writer.
    const tablet = createWriter();
    const second = turn(tablet, 'run it');
    await waitFor(() => script.stdin.length === 2);
    const canUseTool = script.options().canUseTool as (
      toolName: string, input: unknown, context: unknown,
    ) => Promise<{ behavior: string }>;
    const decision = canUseTool('Bash', { command: 'ls' }, {});
    await settle();

    const request = tablet.received.find((message) => message.kind === 'permission_request');
    assert.ok(request, 'the prompt lands on the writer of the turn being served');
    assert.equal(station.received.some((message) => message.kind === 'permission_request'), false);

    resolveToolApproval(request.requestId as string, { allow: true });
    assert.equal((await decision).behavior, 'allow');
    script.emit(result());
    await second;
  });
});

test('background work started in one turn outlives the next and reports through the latest writer', async () => {
  await withConversation('app-held-background', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    const first = turn(station);
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'work for a while', run_in_background: true }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(ack('toolu_agent', 'Agent launched in background. Task ID: a1', { status: 'async_launched', taskId: 'a1' }));
    script.emit(result());
    await first;

    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => [entry.sessionId, entry.tasks.map((task) => task.taskId)]), [[sessionId, ['a1']]]);
    assert.equal(script.released(), false);

    // The next message goes into the same process; the agent is untouched.
    const tablet = createWriter();
    const second = turn(tablet, 'how is it going?');
    await waitFor(() => script.stdin.length === 2);
    script.emit(say('still running'));
    script.emit(result());
    await second;

    assert.equal(script.starts(), 1, 'the second turn did not start a process');
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => entry.tasks.map((task) => task.taskId)), [['a1']], 'the agent is still tracked');
    assert.equal(script.released(), false);

    // The agent finishes between turns: the CLI settles the task and pushes a
    // follow-up turn relaying its result. Nobody is "in a turn" now, so this
    // is exactly what a per-turn handler would drop.
    const completesBefore = kinds(tablet).filter((kind) => kind === 'complete').length;
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(say('the agent found the answer'));
    script.emit(result());
    await settle();

    assert.deepEqual(listClaudeSDKBackgroundWork(), [], 'the task settled');
    assert.deepEqual(texts(tablet), ['still running', 'the agent found the answer'], 'the follow-up reaches the latest writer');
    assert.equal(texts(station).length, 0, 'and not the one that started the work');
    assert.equal(kinds(tablet).filter((kind) => kind === 'complete').length, completesBefore, 'a follow-up turn is not a second completion');
    assert.equal(script.released(), false, 'the process is kept for the conversation, not released with the work');
  });
});

test('with the option off, every turn is its own process as before', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-oneshot-'));
  const { createQuery, script } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id),
    isProviderInstalled: async () => true,
    createQuery,
  };
  try {
    const first = queryClaudeSDK('hello', { sessionId: 'app-oneshot', cwd }, createWriter() as never, context);
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(result());
    await settle();
    assert.equal(script.released(), true, 'nothing outstanding: stdin closes at the result');
    script.end();
    await first;
    assert.equal(getHeldSession('app-oneshot'), null);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a turn the held process cannot serve ends it for good and gets a working permission channel on the new one', async () => {
  await withConversation('app-held-replaced', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    const first = turn(station);
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'work for a while', run_in_background: true }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(ack('toolu_agent', 'Agent launched in background. Task ID: a1', { status: 'async_launched', taskId: 'a1' }));
    script.emit(result());
    await first;
    const old = script.process(0);

    // The next message needs another working directory: the CLI fixed that
    // at startup, so this turn cannot go into the same process.
    const tablet = createWriter();
    const otherCwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-held-other-'));
    try {
      const second = turn(tablet, 'from elsewhere', { cwd: otherCwd });
      await waitFor(() => script.starts() >= 2 && script.stdin.length === 1);

      assert.equal(script.starts(), 2, 'a second process was started');
      assert.equal(old.released(), true, 'the old process had its stdin ended');
      assert.equal(old.interrupts(), 0, 'and was not sent an interrupt it could no longer answer');
      assert.equal(getHeldSession(sessionId)?.fingerprint.cwd, otherCwd, 'the new process is the one held now');
      assert.deepEqual(listClaudeSDKBackgroundWork(), [], 'the old process\'s work is no longer tracked: it died with it');

      const fresh = script.process(1);
      assert.equal(fresh.released(), false, 'the new process\'s stdin is open');

      // Its permission channel works: `canUseTool` reaches the writer of the
      // turn being served, and the answer goes back.
      const canUseTool = fresh.options().canUseTool as (
        toolName: string, input: unknown, context: unknown,
      ) => Promise<{ behavior: string }>;
      const decision = canUseTool('Bash', { command: 'uname' }, {});
      await settle();
      const request = tablet.received.find((message) => message.kind === 'permission_request');
      assert.ok(request, 'the prompt lands on the new turn\'s writer');
      resolveToolApproval(request.requestId as string, { allow: true });
      assert.equal((await decision).behavior, 'allow');
      assert.equal(fresh.released(), false, 'still open after the request');

      // Meanwhile the old process, which did not exit on its own, is ended
      // properly rather than left waiting on its agent with no stdin - and
      // that ending does not touch the new process.
      await new Promise((resolve) => { setTimeout(resolve, 5200); });
      assert.equal(old.terminated(), true, 'the old process was terminated after its grace');
      assert.equal(fresh.released(), false, 'the new process is untouched');
      assert.equal(getHeldSession(sessionId)?.fingerprint.cwd, otherCwd, 'and still registered');

      fresh.emit(result());
      await second;
    } finally {
      await rm(otherCwd, { recursive: true, force: true });
    }
  });
});

test('a notification the resumed CLI settles by itself does not end the turn or close its stdin', async () => {
  // The case behind every "Stream closed" seen in the field: the previous
  // process died with a background agent running, and the next process, on
  // resume, first reports that agent as orphaned - a task-notification prompt
  // of its own, settled with a `result` before the user's message is even
  // looked at. Taken for the end of the turn, that result closed stdin under
  // the turn that then ran, and every permission request failed.
  await withConversation('app-oneshot-orphan', async ({ script, turn }) => {
    const station = createWriter();
    const running = turn(station, 'carry on', { toolsSettings: { keepSessionAlive: false } });
    await waitFor(() => script.stdin.length === 1);

    script.emit(taskNotification('orphan', 'toolu_old', 'failed'));
    script.emit(init());
    script.emit(orphanSettled());
    await settle();

    assert.equal(kinds(station).includes('complete'), false, 'the client is not told the turn is over');
    assert.equal(script.released(), false, 'stdin stays open for the turn still to come');

    // The turn proper: its permission channel works.
    script.emit(init());
    const canUseTool = script.options().canUseTool as (
      toolName: string, input: unknown, context: unknown,
    ) => Promise<{ behavior: string }>;
    const decision = canUseTool('Bash', { command: 'git status' }, {});
    await settle();
    const request = station.received.find((message) => message.kind === 'permission_request');
    assert.ok(request, 'the prompt reaches the writer');
    resolveToolApproval(request.requestId as string, { allow: true });
    assert.equal((await decision).behavior, 'allow');
    assert.equal(script.released(), false, 'still open after the request');

    script.emit(say('done'));
    script.emit(result());
    await settle();
    assert.equal(kinds(station).filter((kind) => kind === 'complete').length, 1, 'the turn completes on its own result');
    assert.equal(script.released(), true, 'and with nothing outstanding, stdin closes then');
    script.end();
    await running;
  });
});

test('the same notification on a held process leaves the turn being served', async () => {
  await withConversation('app-held-orphan', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    const first = turn(station);
    await waitFor(() => script.stdin.length === 1);

    script.emit(taskNotification('orphan', 'toolu_old', 'failed'));
    script.emit(init());
    script.emit(orphanSettled());
    await settle();

    assert.equal(kinds(station).includes('complete'), false);
    assert.equal(getHeldSession(sessionId)?.busy, true, 'the turn is still being served');

    script.emit(say('answer'));
    script.emit(result());
    await first;
    assert.equal(kinds(station).filter((kind) => kind === 'complete').length, 1);
    assert.equal(getHeldSession(sessionId)?.busy, false);
  });
});

test('a held process let go when the switch is turned off leaves the next one-shot turn its stdin', async () => {
  // The turn after the switch goes off retires the held process explicitly;
  // its grace-period termination fires seconds later, while the one-shot
  // process of the new turn is up. Everything deferred must be by instance:
  // the new process keeps its stdin, and its permission channel keeps working.
  await withConversation('app-held-then-oneshot', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    const first = turn(station);
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'work for a while', run_in_background: true }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(ack('toolu_agent', 'Agent launched in background. Task ID: a1', { status: 'async_launched', taskId: 'a1' }));
    script.emit(result());
    await first;
    const old = script.process(0);
    assert.ok(getHeldSession(sessionId), 'held, with an agent running');

    const tablet = createWriter();
    const second = turn(tablet, 'switch is off now', { toolsSettings: { keepSessionAlive: false } });
    await waitFor(() => script.starts() >= 2 && script.stdin.length === 1);

    assert.equal(script.starts(), 2, 'a one-shot process was started');
    assert.equal(script.options().allowDangerouslySkipPermissions, undefined);
    assert.equal(getHeldSession(sessionId), null, 'nothing is held any more');
    assert.equal(old.released(), true, 'the old process had its stdin ended');
    const fresh = script.process(1);
    assert.equal(fresh.released(), false);

    // Past the old process's grace: it was terminated, the new one untouched.
    await new Promise((resolve) => { setTimeout(resolve, 5200); });
    assert.equal(old.terminated(), true, 'the old process was terminated after its grace');
    assert.equal(fresh.released(), false, 'the new process still has its stdin');

    const canUseTool = fresh.options().canUseTool as (
      toolName: string, input: unknown, context: unknown,
    ) => Promise<{ behavior: string }>;
    const decision = canUseTool('Bash', { command: 'uname' }, {});
    await settle();
    const request = tablet.received.find((message) => message.kind === 'permission_request');
    assert.ok(request, 'the prompt lands on the new turn\'s writer');
    resolveToolApproval(request.requestId as string, { allow: true });
    assert.equal((await decision).behavior, 'allow');
    assert.equal(fresh.released(), false);

    fresh.emit(result());
    await settle();
    fresh.end();
    await second;
  });
});

test('a changed allowed-tool list is applied to the held process instead of costing a new one', async () => {
  await withConversation('app-held-allowed', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    const first = turn(station, 'hello', { toolsSettings: { allowedTools: ['Bash(git:*)'] } });
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(result());
    await first;

    // The user remembered a rule (or another device already had it).
    const tablet = createWriter();
    const second = turn(tablet, 'again', { toolsSettings: { allowedTools: ['Bash(git:*)', 'Bash(ls:*)'] } });
    await waitFor(() => script.stdin.length === 2);

    assert.equal(script.starts(), 1, 'same process');
    assert.deepEqual(script.options().allowedTools, ['Bash(git:*)', 'Bash(ls:*)'], 'the list the callback reads was updated');
    assert.ok(getHeldSession(sessionId), 'the process is still held');
    script.emit(result());
    await second;

    // A changed disallowed list is different: the CLI enforces it from
    // startup, so it does need a new process.
    const third = turn(tablet, 'once more', { toolsSettings: { disallowedTools: ['Write'] } });
    await waitFor(() => script.starts() >= 2 && script.stdin.length === 1);
    assert.equal(script.starts(), 2, 'a disallowed-tool change starts a new process');
    script.emit(result());
    await third;
  });
});

test('Stop on a held process interrupts the turn and keeps the process with its background work', async () => {
  await withConversation('app-held-stop', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    const first = turn(station);
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'work for a while', run_in_background: true }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(ack('toolu_agent', 'Agent launched in background. Task ID: a1', { status: 'async_launched', taskId: 'a1' }));
    script.emit(result());
    await first;
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => entry.tasks.map((task) => task.taskId)), [['a1']]);

    // A second turn is in flight when the user presses Stop.
    const second = turn(station, 'and now this');
    await waitFor(() => script.stdin.length === 2);
    script.emit(say('working on it'));
    assert.equal(await abortClaudeSDKSession(sessionId), true);
    await second;

    assert.equal(script.interrupts(), 1, 'the turn was interrupted');
    assert.equal(script.released(), false, 'the process kept its stdin');
    assert.equal(script.terminated(), false, 'and was not terminated');
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => entry.tasks.map((task) => task.taskId)), [['a1']], 'the agent is still tracked');

    // The result the CLI still sends for the interrupted turn lands between turns, harmlessly.
    script.emit(result());
    await settle();

    // The next turn is served by the same process.
    const third = turn(station, 'carry on');
    await waitFor(() => script.stdin.length === 3);
    script.emit(say('carrying on'));
    script.emit(result());
    await third;
    assert.equal(script.starts(), 1, 'no new process was started');
    assert.ok(texts(station).includes('carrying on'));
  });
});


test('hq: held steering waits for unread messages and the next writer reuses the process', { timeout: 5000 }, async () => {
  await withConversation('app-held-steering', async ({ script, turn, sessionId }) => {
    const station = createWriter();
    let finished = false;
    const first = turn(station).then(() => { finished = true; });
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    await settle();
    const messageId = '0b5c3f8e-6d1a-4c2b-9e7f-1a2b3c4d5e6f';
    assert.equal(await steerClaudeSDKSession(sessionId, 'one more thing', { messageId }), true);
    await settle();
    assert.equal(script.stdin[1]?.priority, 'next');
    assert.equal(script.stdin[1]?.uuid, messageId);
    script.emit(orphanSettled());
    script.emit(result());
    await settle();
    assert.equal(finished, false, 'unread steering keeps this run active');
    assert.equal(getHeldSession(sessionId)?.busy, true);
    assert.equal(kinds(station).includes('complete'), false);

    script.emit(init());
    script.emit({ type: 'user', session_id: NATIVE_ID, isReplay: true, uuid: messageId,
      message: { role: 'user', content: 'one more thing' } });
    script.emit(result());
    await first;
    assert.equal(kinds(station).filter((kind) => kind === 'complete').length, 1);
    assert.equal(script.released(), false);

    const tablet = createWriter();
    const second = turn(tablet, 'next turn');
    await waitFor(() => script.stdin.length === 3);
    const secondId = '9a9a9a9a-0000-4000-8000-000000000000';
    assert.equal(await steerClaudeSDKSession(sessionId, 'also this', { messageId: secondId }), true);
    script.emit({ type: 'user', session_id: NATIVE_ID, isReplay: true, uuid: secondId,
      message: { role: 'user', content: 'also this' } });
    script.emit(result());
    await second;
    assert.equal(script.starts(), 1);
    assert.equal(script.stdin.length, 4);
    assert.equal(script.released(), false);
    assert.equal(kinds(tablet).filter((kind) => kind === 'complete').length, 1);
  });
});

test('hq: a native side question across held turns never releases the conversation process', { timeout: 5000 }, async () => {
  await withConversation('app-held-native-question', async ({ script, turn, sessionId, cwd, context }) => {
    const first = turn(createWriter());
    await waitFor(() => script.stdin.length === 1);
    script.emit(init());
    await settle();
    let answer!: (value: unknown) => void;
    script.setNativeAsk(() => new Promise((resolve) => { answer = resolve; }));
    const deltas: string[] = [];
    const question = claudeRuntime.askSideQuestion({
      appSessionId: sessionId, providerSessionId: NATIVE_ID, question: 'where?', projectPath: cwd,
      model: null, signal: new AbortController().signal,
    }, { delta: (text: string) => { deltas.push(text); } }, context);
    await settle();
    script.emit(result());
    await first;
    assert.equal(script.released(), false, 'turn completion leaves held stdin open');
    const second = turn(createWriter(), 'next turn');
    await waitFor(() => script.stdin.length === 2);
    answer({ response: 'native answer', synthetic: false });
    assert.equal((await question).status, 'done');
    assert.deepEqual(deltas, ['native answer']);
    assert.equal(script.released(), false, 'settling a pending question never closes the next turn');
    script.emit(result());
    await second;
    assert.equal(script.starts(), 1);
    assert.equal(script.released(), false);
  });
});


test('hq: held MCP elicitation follows chat and unattended API turns in both directions', { timeout: 5000 }, async () => {
  await withConversation('app-held-elicitation', async ({ script, turn }) => {
    const apiWriter = createWriter();
    const first = turn(apiWriter, 'API turn', { unattended: true });
    await waitFor(() => script.stdin.length === 1);
    const onElicitation = script.options().onElicitation;
    const request = { serverName: 'test-server', message: 'Choose a target', mode: 'form' };
    const elicitationOptions = { signal: new AbortController().signal };
    assert.deepEqual(await onElicitation(request, elicitationOptions), { action: 'decline' });
    assert.equal(kinds(apiWriter).includes('permission_request'), false);
    script.emit(init());
    script.emit(result());
    await first;

    const chatWriter = createWriter();
    const second = turn(chatWriter, 'chat turn');
    await waitFor(() => script.stdin.length === 2);
    const pending = onElicitation(request, elicitationOptions);
    await settle();
    const approval = chatWriter.received.find((message) => message.kind === 'permission_request');
    assert.ok(approval, 'the callback from an API-started process now asks the chat audience');
    resolveToolApproval(approval.requestId as string, { allow: false });
    assert.deepEqual(await pending, { action: 'decline' });
    script.emit(result());
    await second;

    const lastWriter = createWriter();
    const third = turn(lastWriter, 'API turn again', { unattended: true });
    await waitFor(() => script.stdin.length === 3);
    assert.deepEqual(await onElicitation(request, elicitationOptions), { action: 'decline' });
    assert.equal(kinds(lastWriter).includes('permission_request'), false);
    script.emit(result());
    await third;
    assert.equal(script.starts(), 1, 'changing elicitation policy never replaces the conversation process');
    assert.equal(script.released(), false);
  });
});

test('managed Claude compact uses the retained SDK process and requires a boundary and successful post hook', async () => {
  await withConversation('app-managed-claude', async ({ script, turn, sessionId, cwd, context }) => {
    context.resolveProviderSessionId = () => NATIVE_ID;
    const first = turn(createWriter());
    await waitFor(() => script.stdin.length === 1);
    assert.equal(script.starts(), 1);
    script.emit(init());
    script.emit(say('first answer'));
    script.emit(result());
    await first;
    assert.equal(script.starts(), 1);

    const transcriptPath = path.join(cwd, 'test-transcript.jsonl');
    await writeFile(transcriptPath, '{"type":"user"}\n');
    const cursor = await claudeCompaction.cursor(transcriptPath);
    assert.ok(cursor);
    const operation: ContextCompaction = {
      id: 'op', appSessionId: sessionId, provider: 'claude', epoch: 0, trigger: 'manual',
      target: { nativeId: NATIVE_ID, cwd, transcriptPath, focus: 'keep the plan', model: null, effort: null, permissionMode: null },
      sourceTurn: null, nonce: 'nonce', nativeCursor: cursor, boundary: null,
      phase: 'executing', sequence: 0, code: null, hasHooks: true, streamConfirmed: false,
      postAttempts: 0, postPayload: null, delivery: null, retryAt: 0, rearmed: false, updatedAt: Date.now(),
    };
    const run = providerRuntimeService.run;
    providerRuntimeService.run = (_provider, command, options, writer) => queryClaudeSDK(command, options, writer, context);
    try {
      const hook = { type: 'system', hook_event: 'SessionStart', hook_name: 'SessionStart:compact', hook_id: 'post', session_id: NATIVE_ID };
      const boundary = { type: 'system', subtype: 'compact_boundary', session_id: NATIVE_ID, uuid: 'native-boundary' };
      const observations: CompactionExecution[] = [];
      const compact = claudeCompaction.runManaged!(
        operation, new AbortController().signal, createWriter(), () => {},
        async (value) => { observations.push(value); },
      );
      await waitFor(() => script.stdin.length === 2);
      assert.equal(script.starts(), 1);
      assert.match(JSON.stringify(script.stdin.at(-1)), /\/compact keep the plan/);
      script.emit({ ...hook, subtype: 'hook_started' });
      script.emit(boundary);
      await appendFile(transcriptPath, JSON.stringify(boundary) + '\n');
      script.emit({ ...hook, subtype: 'hook_response', outcome: 'success', exit_code: 0, stdout: 'private restore context' });
      script.emit({ ...result(), is_error: false });
      await compact;
      assert.deepEqual(observations, [{
        streamConfirmed: true, nativePostReady: true, boundaryKey: 'native-boundary', code: null,
      }]);
      assert.equal((await claudeCompaction.boundary(operation.target, cursor))?.key, 'native-boundary');
      assert.equal(getHeldSession(sessionId)?.closed, false);
      assert.equal(script.interrupts(), 0);
    } finally {
      providerRuntimeService.run = run;
    }
  });
});

for (const action of ['resolve', 'clear', 'switch']) {
  test(`held Claude allows ${action} after a native hook fails`, async (t) => {
    await withConversation(`app-held-${action}`, async ({ script, turn, sessionId, cwd, context }) => {
      const previousEnv = { DATABASE_PATH: process.env.DATABASE_PATH, CLOUDCLI_COMPACTION_ROOTS: process.env.CLOUDCLI_COMPACTION_ROOTS };
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', '--', 'claude', '--resume', NATIVE_ID],
        { stdio: 'ignore' });
      const childExit = once(child, 'close');
      const transcriptPath = path.join(cwd, 'transcript.jsonl');
      try {
        closeConnection();
        process.env.DATABASE_PATH = path.join(cwd, 'test.db');
        process.env.CLOUDCLI_COMPACTION_ROOTS = JSON.stringify([cwd]);
        await initializeDatabase();
        await mkdir(path.join(cwd, '.cloudcli'));
        await mkdir(path.join(cwd, '.claude'));
        await writeFile(path.join(cwd, '.claude/settings.json'), '{"autoCompactWindow":300000}');
        await writeFile(path.join(cwd, '.cloudcli/compaction.json'), JSON.stringify({
          version: 1, enabled: true,
          hooks: { preCompact: { executable: 'hook', args: [] }, sessionStartCompact: { executable: 'hook', args: [] } },
        }));
        await writeFile(path.join(cwd, 'hook'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
        await writeFile(transcriptPath, '{"type":"user"}\n');
        sessionsDb.createAppSession(sessionId, 'claude', cwd);
        sessionsDb.assignProviderSessionId(sessionId, NATIVE_ID);
        sessionsDb.updateSessionTranscriptPath(sessionId, transcriptPath);
        context.resolveProviderSessionId = () => NATIVE_ID;
        t.mock.method(claudeCompaction, 'probe', async () => '2.1.337');
        const run: typeof providerRuntimeService.run = (_provider, command, options, writer) =>
          queryClaudeSDK(command, options, writer, context);
        t.mock.method(providerRuntimeService, 'run', run);

        const first = turn(createWriter());
        await waitFor(() => script.stdin.length === 1);
        script.emit(init());
        script.emit(result());
        await first;
        const held = getHeldSession(sessionId)!;
        Object.assign(held.instance!, { transport: { process: { pid: child.pid } } });

        await contextCompactionService.request(sessionId, { requestId: 'reject-pre' });
        await waitFor(() => script.stdin.length === 2);
        script.emit({ ...result(), is_error: true });
        await waitFor(() => chatRunRegistry.getRun(sessionId)?.status !== 'running');
        assert.equal(contextCompactionsDb.latest(sessionId)?.phase, 'failed');
        assert.equal(contextCompactionsDb.latest(sessionId)?.code, 'COMPACT_NATIVE_REJECTED');
        assert.equal(contextCompactionsDb.latest(sessionId)?.nativeWriterPid, undefined);
        assert.equal(chatRunRegistry.blocksCompactionTurn(sessionId), false);

        const { compactionId } = await contextCompactionService.request(sessionId, { requestId: 'fail-post' });
        await waitFor(() => script.stdin.length === 3);
        const executing = contextCompactionsDb.latest(sessionId)!;
        assert.equal(executing.nativeWriterPid, child.pid);
        assert.equal(await claudeCompaction.hasLiveWriter(executing), true);
        await assert.rejects(sessionsService.clearSessionContext(sessionId), { code: 'SESSION_BUSY' });
        const boundary = { type: 'system', subtype: 'compact_boundary', session_id: NATIVE_ID, uuid: 'boundary' };
        const hook = { type: 'system', hook_event: 'SessionStart', hook_name: 'SessionStart:compact', hook_id: 'post', session_id: NATIVE_ID };
        await appendFile(transcriptPath, JSON.stringify(boundary) + '\n');
        script.emit(boundary);
        script.emit({ ...hook, subtype: 'hook_started' });
        script.emit({ ...hook, subtype: 'hook_response', outcome: 'error', exit_code: 2 });
        script.emit({ ...result(), is_error: false });
        await waitFor(() => chatRunRegistry.getRun(sessionId)?.status !== 'running');
        const pending = contextCompactionsDb.latest(sessionId)!;
        assert.equal(pending.code, 'COMPACT_POST_UNCERTAIN');
        assert.equal(pending.nativeWriterPid, undefined);
        assert.equal(await claudeCompaction.hasLiveWriter({ ...pending, nativeWriterPid: child.pid }), false);
        assert.equal(held.closed, false);

        if (action === 'resolve') {
          const resolved = await contextCompactionService.resolve(sessionId, compactionId, 'resolve-uncertain');
          assert.equal(resolved.phase, 'completed');
          assert.equal(chatRunRegistry.blocksCompactionTurn(sessionId), false);
          assert.equal(held.closed, false);
        } else {
          if (action === 'clear') {
            assert.equal((await sessionsService.clearSessionContext(sessionId)).cleared, true);
          } else {
            assert.equal((await sessionsService.switchSessionProvider(sessionId, { provider: 'codex' })).switched, true);
          }
          assert.equal(held.closed, true);
          assert.equal(chatRunRegistry.blocksCompactionTurn(sessionId), false);
          assert.equal(sessionsDb.getSessionById(sessionId)?.provider_session_id, null);
        }
        assert.equal(script.starts(), 1);
      } finally {
        child.kill();
        await childExit;
        chatRunRegistry.clearAll();
        closeConnection();
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  });
}
