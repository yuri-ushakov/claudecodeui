import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { parseAgyModelsOutput } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import {
  formatDeniedActionsError,
} from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import {
  AntigravitySessionsProvider,
  extractAgyErrorText,
  unwrapAntigravityUserPrompt,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { resolveProjectAdditionalDirectories } from '@/modules/providers/shared/project-additional-dirs.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

import { buildPermissionArgs } from '../list/antigravity/antigravity-compaction.provider.js';

const PROJECT_PATH = '/tmp/hq-switch-project';

async function withIsolatedDb(runTest: (dir: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'agy-switch-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest(tempDirectory);
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('parseAgyModelsOutput extracts model ids and labels cleanly', () => {
  const sample = [
    '\r\x1b[32mFetching available models...\x1b[0m',
    'gemini-4-neon-high             Gemini 4 Neon (High)',
    'claude-opus-5-5-high           Claude Opus 5.5 (High)',
    'gemini-4-neon-high             Duplicate Should Skip',
  ].join('\n');

  const models = parseAgyModelsOutput(sample);
  assert.deepEqual(models, [
    { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  ]);
});

test('unwrapAntigravityUserPrompt strips USER_REQUEST and ADDITIONAL_METADATA wrappers', () => {
  const wrapped = '<USER_REQUEST>\nПривет, покажи статус\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime: 2026\n</ADDITIONAL_METADATA>';
  assert.equal(unwrapAntigravityUserPrompt(wrapped), 'Привет, покажи статус');
});

test('AntigravitySessionsProvider reads transcript.jsonl with tool calls and usage', async () => {
  await withIsolatedDb(async (dir) => {
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-10T06:00:00Z',
        content: '<USER_REQUEST>\nCheck status\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T06:00:01Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 200,
        output_tokens: 150,
        thinking: 'Checking live units.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'bin/hq-live' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-10T06:00:02Z',
        content: 'Всего: 0',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T06:00:03Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1500,
        cache_read_tokens: 1000,
        output_tokens: 50,
        response: 'Живых юнитов нет.',
      }),
    ];
    await writeFile(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const provider = new AntigravitySessionsProvider();
    const history = await provider.fetchHistory('s1', { transcriptPath, limit: null, offset: 0 });
    assert.equal(history.total, 4);
    assert.equal(history.messages[0].role, 'user');
    assert.equal(history.messages[0].content, 'Check status');
    assert.equal(history.messages[1].kind, 'thinking');
    assert.equal(history.messages[2].kind, 'tool_use');
    assert.equal(history.messages[2].toolName, 'Bash');
    assert.equal(history.messages[2].toolResult?.content, 'Всего: 0');
    assert.equal(history.messages[3].kind, 'text');
    assert.equal(history.messages[3].content, 'Живых юнитов нет.');
    assert.equal((history.tokenUsage as { used: number; total: number }).used, 2550);
    assert.equal((history.tokenUsage as { used: number; total: number }).total, 1_000_000);
  });
});

test('resolveProjectAdditionalDirectories reads .claude/settings.json and skips missing paths', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'add-dirs-'));
  try {
    const repoA = path.join(dir, 'repoA');
    const claudeDir = path.join(dir, 'hq', '.claude');
    await mkdir(repoA, { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({ permissions: { additionalDirectories: [repoA, path.join(dir, 'does-not-exist')] } }),
      'utf8',
    );
    const resolved = resolveProjectAdditionalDirectories(path.join(dir, 'hq'));
    assert.deepEqual(resolved, [repoA]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('switchSessionProvider preserves old provider transcript and stitches new provider segment', { concurrency: false }, async () => {
  await withIsolatedDb(async (dir) => {
    const claudePath = path.join(dir, 'claude-1.jsonl');
    const claudeRows = [
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-12-10T05:00:00.000Z',
        sessionId: 'claude-1',
        cwd: PROJECT_PATH,
        message: { role: 'user', content: [{ type: 'text', text: 'Старт на Claude' }] },
      },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-12-10T05:00:05.000Z',
        sessionId: 'claude-1',
        cwd: PROJECT_PATH,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Ответ Claude' }] },
      },
    ];
    await writeFile(claudePath, `${claudeRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    sessionsDb.createSession(
      'claude-1',
      'claude',
      PROJECT_PATH,
      'Main HQ',
      '2026-12-10T05:00:00.000Z',
      '2026-12-10T05:00:05.000Z',
      claudePath,
    );

    const switched = await sessionsService.switchSessionProvider('claude-1', {
      provider: 'antigravity',
      model: 'gemini-4-neon-high',
    });
    assert.equal(switched.switched, true);
    assert.equal(switched.previousProvider, 'claude');
    assert.equal(switched.provider, 'antigravity');
    assert.equal(switched.model, 'gemini-4-neon-high');

    const rowAfterSwitch = sessionsDb.getSessionById('claude-1');
    assert.equal(rowAfterSwitch?.provider, 'antigravity');
    assert.equal(rowAfterSwitch?.provider_session_id, null);

    // Simulate a turn running on Antigravity under the same app session id.
    const agyPath = path.join(dir, 'agy-1.jsonl');
    await writeFile(
      agyPath,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-10T06:00:00Z', content: '<USER_REQUEST>\nПродолжаем на Neon\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-10T06:00:02Z', model: 'gemini-4-neon-high', response: 'Готов, Neon в деле.' }),
      ].join('\n') + '\n',
      'utf8',
    );
    sessionsDb.assignProviderSessionId('claude-1', 'agy-conv-1');
    sessionsDb.updateSessionTranscriptPath('claude-1', agyPath);

    const history = await sessionsService.fetchHistory('claude-1');
    const contents = history.messages.map((m) => m.content);
    assert.deepEqual(contents, [
      'Старт на Claude',
      'Ответ Claude',
      'Provider switched from claude (new context)',
      'Продолжаем на Neon',
      'Готов, Neon в деле.',
    ]);
    assert.equal(history.messages[2].contextCleared, true);
  });
});

test('switchSessionProvider rejects while a run is in progress', { concurrency: false }, async () => {
  await withIsolatedDb(async () => {
    const created = sessionsService.createAppSession('claude', PROJECT_PATH, 'Main HQ');
    chatRunRegistry.startRun({
      appSessionId: created.sessionId,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId: 1,
    });

    await assert.rejects(
      sessionsService.switchSessionProvider(created.sessionId, { provider: 'antigravity' }),
      (err: unknown) => (err as { code?: string; statusCode?: number }).code === 'SESSION_BUSY'
        && (err as { statusCode?: number }).statusCode === 409,
    );
  });
});

test('buildPermissionArgs defaults Antigravity headless runs to --dangerously-skip-permissions', () => {
  assert.deepEqual(buildPermissionArgs('bypassPermissions'), ['--dangerously-skip-permissions']);
  assert.deepEqual(buildPermissionArgs('default'), ['--dangerously-skip-permissions']);
  assert.deepEqual(buildPermissionArgs('auto'), ['--mode', 'auto']);
  assert.deepEqual(buildPermissionArgs('acceptEdits'), ['--mode', 'accept-edits']);
  assert.deepEqual(buildPermissionArgs('plan'), ['--mode', 'plan']);
});

test('formatDeniedActionsError formats denied tool names and stderr hints', () => {
  const msg = formatDeniedActionsError(
    [{ action: 'command', display_name: 'Bash' }, { action: 'command', display_name: 'Bash' }],
    'warning: --mode auto is not available',
  );
  assert.match(msg, /Bash/);
  assert.match(msg, /Bypass Permissions/);
  assert.match(msg, /AppArmor|--mode auto is not available/);
});

test('AntigravitySessionsProvider normalizes tool_use/tool_result and extracts structured errors', () => {
  const provider = new AntigravitySessionsProvider();
  const [useMsg] = provider.normalizeMessage(
    {
      type: 'tool_use',
      toolId: 'conv-3',
      toolName: 'run_command',
      toolInput: { CommandLine: 'echo hi' },
    },
    'conv',
  );
  assert.equal(useMsg.kind, 'tool_use');
  assert.equal(useMsg.toolName, 'Bash');
  assert.equal((useMsg.toolInput as Record<string, unknown>).command, 'echo hi');
  assert.equal(useMsg.toolResult, undefined);

  const [errResult] = provider.normalizeMessage(
    {
      type: 'tool_result',
      toolId: 'conv-3',
      state: 'ERROR',
      error: { type: 'TOOL_ERROR', message: 'permission check failed' },
    },
    'conv',
  );
  assert.equal(errResult.kind, 'tool_result');
  assert.equal(errResult.toolId, 'conv-3');
  assert.equal(errResult.isError, true);
  assert.equal(errResult.content, 'permission check failed');

  const [canceledResult] = provider.normalizeMessage(
    {
      type: 'tool_result',
      toolId: 'conv-4',
      state: 'CANCELED',
    },
    'conv',
  );
  assert.equal(canceledResult.kind, 'tool_result');
  assert.equal(canceledResult.isError, true);
  assert.equal(canceledResult.content, 'Step was canceled');
  assert.equal(extractAgyErrorText({ message: 'boom' }), 'boom');
});

test('AntigravitySessionsProvider unwraps JSON-encoded transcript tool args and marks CANCELED as error', async () => {
  await withIsolatedDb(async (dir) => {
    const transcriptPath = path.join(dir, 'transcript-canceled.jsonl');
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-10T06:44:34Z',
        content: '<USER_REQUEST>\nПроверка\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T06:44:36Z',
        model: 'gemini-4-neon-high',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"cd /home/yuri/Projects/hq && ls"' } },
          { name: 'run_command', args: { CommandLine: '"echo 2"' } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-10T06:44:42Z',
        content: 'permission check failed',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        status: 'CANCELED',
        created_at: '2026-12-10T06:44:43Z',
        content: 'Step was canceled',
      }),
    ];
    await writeFile(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const provider = new AntigravitySessionsProvider();
    const history = await provider.fetchHistory('s-canceled', { transcriptPath, limit: null, offset: 0 });
    assert.equal(history.total, 3);
    const firstTool = history.messages[1];
    const secondTool = history.messages[2];
    assert.equal((firstTool.toolInput as Record<string, unknown>).command, 'cd /home/yuri/Projects/hq && ls');
    assert.equal(firstTool.toolResult?.isError, true);
    assert.equal(secondTool.toolResult?.isError, true);
  });
});

test('switchSessionProvider defaults antigravity to bypassPermissions, preserves plan, and stores ISO updated_at', { concurrency: false }, async () => {
  await withIsolatedDb(async () => {
    const s1 = sessionsService.createAppSession('claude', PROJECT_PATH, 'Main Auto');
    sessionsDb.setSessionPermissionMode(s1.sessionId, 'auto');

    const switched1 = await sessionsService.switchSessionProvider(s1.sessionId, {
      provider: 'antigravity',
      model: 'gemini-4-neon-high',
    });
    assert.equal(switched1.permissionMode, 'bypassPermissions');
    const row1 = sessionsDb.getSessionById(s1.sessionId);
    assert.equal(row1?.permission_mode, 'bypassPermissions');
    assert.match(row1?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const s2 = sessionsService.createAppSession('claude', PROJECT_PATH, 'Main Plan');
    sessionsDb.setSessionPermissionMode(s2.sessionId, 'plan');
    const switched2 = await sessionsService.switchSessionProvider(s2.sessionId, {
      provider: 'antigravity',
      model: 'gemini-4-neon-high',
    });
    assert.equal(switched2.permissionMode, 'plan');
  });
});
