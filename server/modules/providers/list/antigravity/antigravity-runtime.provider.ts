import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';

import { contextCompactionsDb, sessionsDb } from '@/modules/database/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  appendFilesInputTag,
  createCompleteMessage,
  createNormalizedMessage,
} from '@/shared/index.js';
import type { AnyRecord, ContextCompaction, ContextUsageSample, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';
import { compactionTranscriptCursor, readCompactionTranscriptAfter } from '@/shared/utils.js';

import {
  antigravityContextUsage, antigravityLegacyBudget, isAntigravityMainResponse, readAntigravityContextUsage,
} from '../../services/provider-token-usage.service.js';

import {
  antigravityCompaction, buildAntigravityArgs, getAntigravityTranscriptPath,
} from './antigravity-compaction.provider.js';
import { releaseUnstartedAntigravityPost, settleAntigravityPost, stageAntigravityPost } from './antigravity-post-handoff.js';

type ActiveAntigravitySession = {
  child: ChildProcess;
  settled: Promise<void>;
  status: 'running' | 'aborted' | 'completed';
  startedAt: string;
};

const activeAntigravitySessions = new Map<string, ActiveAntigravitySession>();

function readNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isTerminalToolState(state: unknown): boolean {
  const upper = typeof state === 'string' ? state.toUpperCase() : '';
  return upper === 'DONE' || upper === 'ERROR' || upper === 'CANCELED' || upper === 'CANCELLED';
}

export function formatDeniedActionsError(
  deniedActions: unknown[],
  stderrText: string,
): string {
  const names = deniedActions
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return 'tool';
      }
      const record = item as AnyRecord;
      if (typeof record.display_name === 'string' && record.display_name.trim()) {
        return record.display_name.trim();
      }
      if (typeof record.action === 'string' && record.action.trim()) {
        return record.action.trim();
      }
      return 'tool';
    })
    .filter(Boolean);
  const uniqueNames = Array.from(new Set(names));
  const summary = uniqueNames.length > 0 ? uniqueNames.join(', ') : 'tool';
  const base = `Antigravity auto-denied permission (${summary}) in headless mode. Switch permission mode to "Bypass Permissions" (or allow the command in ~/.gemini/antigravity-cli/settings.json).`;
  const trimmedStderr = stderrText.trim();
  return trimmedStderr ? `${base}\n\n${trimmedStderr}` : base;
}

function sendMessage(ws: ProviderRuntimeWriter, data: unknown): void {
  try {
    if (ws.isWebSocketWriter) {
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Antigravity] Error sending message:', error);
  }
}

async function queryAntigravity(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    files,
    permissionMode = 'bypassPermissions',
    additionalDirectories,
  } = options;

  const providerSessionId = context.resolveProviderSessionId(sessionId);
  const resolvedModel = await context.resolveResumeModel(sessionId, model);
  const workingDirectory = cwd || projectPath || process.cwd();
  const promptWithFiles = appendFilesInputTag(command, files);
  const runId = ws.runId;
  const contextEpoch = sessionId ? contextCompactionsDb.epoch(sessionId) : 0;
  const transcriptPath = providerSessionId ? getAntigravityTranscriptPath(providerSessionId) : null;
  const startCursor = transcriptPath ? await compactionTranscriptCursor(transcriptPath) : null;
  const version = await antigravityCompaction.probe();
  let post: ContextCompaction | null = null;
  const usage: { latest: ContextUsageSample | null } = { latest: null };
  let matchedConversation = !providerSessionId;

  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  let terminalFailure: { message: string } | null = null as { message: string } | null;
  let errorSurfaced = false;
  let activeModel = resolvedModel;
  let activeStreamStepIndex: number | null = null;
  let streamedAnyResponseText = false;
  const emittedToolSteps = new Set<number>();
  const completedToolSteps = new Set<number>();

  const sessionKey = () => sessionId || capturedSessionId || null;
  const activeSid = () => capturedSessionId || sessionId || null;

  const flushActiveStream = () => {
    if (activeStreamStepIndex === null) {
      return;
    }
    activeStreamStepIndex = null;
    sendMessage(
      ws,
      createNormalizedMessage({
        kind: 'stream_end',
        sessionId: activeSid(),
        provider: 'antigravity',
      }),
    );
  };

  const reportFailure = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const runError = typeof code === 'string'
      ? new Error(`Antigravity process error (${code})`)
      : error instanceof Error ? error : new Error(String(error));
    console.error('[Antigravity] Error:', runError);
    if (!errorSurfaced) {
      sendMessage(ws, createNormalizedMessage({
        kind: 'error', content: runError.message, sessionId: activeSid(), provider: 'antigravity',
      }));
    }
    sendMessage(ws, createCompleteMessage({ provider: 'antigravity', sessionId: activeSid(), exitCode: 1 }));
    notifyRunFailed({
      userId: ws?.userId || null,
      provider: 'antigravity',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      error: runError,
    });
  };

  if (ws.isCurrentRun?.() === false) return;

  let child: ChildProcess | undefined;
  try {
    if (sessionId && runId) {
      post = await stageAntigravityPost(sessionId, providerSessionId, runId, workingDirectory);
    }
    if (ws.isCurrentRun?.() === false) {
      if (post) await releaseUnstartedAntigravityPost(post);
      return;
    }
    const args = buildAntigravityArgs({
      prompt: promptWithFiles, workingDirectory, resolvedModel, effort,
      permissionMode, providerSessionId, additionalDirectories,
    });
    child = spawn('agy', args, {
      cwd: workingDirectory,
      env: {
        ...process.env,
        CLOUDCLI_AGY_POST_FILE: post?.delivery?.path,
        CLOUDCLI_AGY_POST_RUN_ID: post?.delivery?.runId,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (post?.delivery && child.pid) {
      const registered = contextCompactionsDb.update(post, { delivery: { ...post.delivery, pid: child.pid } });
      if (!registered) throw new Error('COMPACT_POST_LEASE_CHANGED');
      post = registered;
    }
  } catch (error) {
    if (child?.pid) {
      const exit = new Promise<void>((resolve) => child!.once('close', resolve));
      child.on('error', () => {});
      child.stdout?.resume();
      child.stderr?.resume();
      child.kill('SIGKILL');
      await exit;
      if (post) await settleAntigravityPost(post, true).catch(() => {});
    } else if (post) {
      await releaseUnstartedAntigravityPost(post).catch(() => {});
    }
    reportFailure(error);
    return;
  }
  const runningChild = child;
  let settleRuntime!: () => void;
  const settled = new Promise<void>((resolve) => { settleRuntime = resolve; });
  const registerSession = (id: string | null) => {
    if (!id || activeAntigravitySessions.get(id)?.child === runningChild) {
      return;
    }
    activeAntigravitySessions.set(id, {
      child: runningChild,
      settled,
      status: 'running',
      startedAt: new Date().toISOString(),
    });
  };

  registerSession(sessionKey());

  const stderrChunks: string[] = [];
  runningChild.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  const rl = readline.createInterface({ input: runningChild.stdout! });

  const handleLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) {
      return;
    }
    let parsed: AnyRecord;
    try {
      parsed = JSON.parse(trimmed) as AnyRecord;
    } catch {
      return;
    }

    const eventType = parsed.event;

    if (eventType === 'init') {
      const convId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id : null;
      if (providerSessionId) matchedConversation = convId === providerSessionId;
      if (typeof parsed.init?.model === 'string' && parsed.init.model) {
        activeModel = parsed.init.model;
      }
      if (convId && !capturedSessionId) {
        capturedSessionId = convId;
        registerSession(sessionKey());

        if (typeof ws.setSessionId === 'function') {
          ws.setSessionId(capturedSessionId);
        }
        if (sessionId) {
          sessionsDb.updateSessionTranscriptPath(sessionId, getAntigravityTranscriptPath(capturedSessionId));
        }

        if (!providerSessionId && !sessionCreatedSent) {
          sessionCreatedSent = true;
          sendMessage(
            ws,
            createNormalizedMessage({
              kind: 'session_created',
              newSessionId: capturedSessionId,
              sessionId: capturedSessionId,
              provider: 'antigravity',
            }),
          );
        }
      }
      return;
    }

    if (eventType === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object') {
      const su = parsed.step_update as AnyRecord;
      const stepIndex = readNum(su.step_index);
      const stepType = su.step_type;
      const state = typeof su.state === 'string' ? su.state.toUpperCase() : '';

      if (stepType === 'agent_response') {
        const delta = typeof su.text_delta === 'string' ? su.text_delta : '';
        if (delta.length > 0) {
          streamedAnyResponseText = true;
          if (state === 'DONE' && activeStreamStepIndex !== stepIndex) {
            flushActiveStream();
            const normalized = context.normalizeMessage(
              {
                type: 'text',
                id: `agy-step-${activeSid() || 'live'}-${stepIndex}`,
                content: delta,
                model: activeModel,
              },
              activeSid(),
            );
            for (const msg of normalized) {
              sendMessage(ws, msg);
            }
          } else {
            if (activeStreamStepIndex !== null && activeStreamStepIndex !== stepIndex) {
              flushActiveStream();
            }
            activeStreamStepIndex = stepIndex;
            sendMessage(
              ws,
              createNormalizedMessage({
                kind: 'stream_delta',
                content: delta,
                sessionId: activeSid(),
                provider: 'antigravity',
              }),
            );
            if (state === 'DONE') {
              flushActiveStream();
            }
          }
        } else if (state === 'DONE' && activeStreamStepIndex === stepIndex) {
          flushActiveStream();
        }

        if (state === 'DONE' && matchedConversation && isAntigravityMainResponse(su)) {
          const next = antigravityContextUsage(su.usage ?? null, {
            model: activeModel ?? null, version, providerSessionId: activeSid(), contextEpoch,
          }, 'agy.stream', new Date().toISOString());
          if (next.used !== null) usage.latest = next;
        }
        return;
      }

      if (stepType === 'tool') {
        flushActiveStream();
        const toolInfo = (su.tool_info ?? {}) as AnyRecord;
        const toolId = `${activeSid() || 'live'}-${stepIndex}`;
        if (!emittedToolSteps.has(stepIndex)) {
          emittedToolSteps.add(stepIndex);
          const normalized = context.normalizeMessage(
            {
              type: 'tool_use',
              toolId,
              toolName: su.tool_name || toolInfo.name || 'tool',
              toolInput: toolInfo.parameters,
            },
            activeSid(),
          );
          for (const msg of normalized) {
            sendMessage(ws, msg);
          }
        }
        if (isTerminalToolState(state) && !completedToolSteps.has(stepIndex)) {
          completedToolSteps.add(stepIndex);
          const normalized = context.normalizeMessage(
            {
              type: 'tool_result',
              toolId,
              output: toolInfo.output,
              error: toolInfo.error,
              state,
            },
            activeSid(),
          );
          for (const msg of normalized) {
            sendMessage(ws, msg);
          }
        }
      }
      return;
    }

    if (eventType === 'result' && parsed.result && typeof parsed.result === 'object') {
      flushActiveStream();
      const res = parsed.result as AnyRecord;
      const convId = typeof res.conversation_id === 'string' ? res.conversation_id : null;
      if (convId && !capturedSessionId) {
        capturedSessionId = convId;
        if (typeof ws.setSessionId === 'function') {
          ws.setSessionId(capturedSessionId);
        }
      }
      if (sessionId && capturedSessionId) {
        sessionsDb.updateSessionTranscriptPath(sessionId, getAntigravityTranscriptPath(capturedSessionId));
      }

      const deniedActions = Array.isArray(res.denied_actions) ? res.denied_actions : [];
      const hasResponseText = typeof res.response === 'string' && res.response.trim().length > 0;

      if (res.status === 'ERROR') {
        const errMsg = typeof res.error === 'string' && res.error ? res.error : 'Antigravity run failed';
        terminalFailure = { message: errMsg };
        errorSurfaced = true;
        const normalized = context.normalizeMessage(
          { type: 'error', message: errMsg },
          activeSid(),
        );
        for (const msg of normalized) {
          sendMessage(ws, msg);
        }
      } else if (deniedActions.length > 0 && !hasResponseText && !streamedAnyResponseText) {
        const errMsg = formatDeniedActionsError(deniedActions, stderrChunks.join(''));
        terminalFailure = { message: errMsg };
        errorSurfaced = true;
        const normalized = context.normalizeMessage(
          { type: 'error', message: errMsg },
          activeSid(),
        );
        for (const msg of normalized) {
          sendMessage(ws, msg);
        }
      } else if (hasResponseText && !streamedAnyResponseText) {
        const normalized = context.normalizeMessage(
          {
            type: 'text',
            id: `agy-result-${activeSid() || 'live'}`,
            content: (res.response as string).trim(),
            model: activeModel,
          },
          activeSid(),
        );
        for (const msg of normalized) {
          sendMessage(ws, msg);
        }
      }


    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      rl.on('line', handleLine);
      runningChild.on('error', reject);
      runningChild.on('close', (code) => {
        rl.close();
        flushActiveStream();
        const key = sessionKey();
        const runSession = key ? activeAntigravitySessions.get(key) : undefined;
        const wasAborted = runSession?.status === 'aborted';

        if (!wasAborted && code !== 0 && !terminalFailure) {
          const stderrText = stderrChunks.join('').trim();
          terminalFailure = {
            message: stderrText || `Antigravity CLI exited with code ${code ?? 1}`,
          };
        }
        resolve();
      });
    });

    const key = sessionKey();
    const runSession = key ? activeAntigravitySessions.get(key) : undefined;
    const runAborted = runSession?.status === 'aborted';

    if (post) await settleAntigravityPost(post, true);
    if (!runAborted) {
      if (!terminalFailure && matchedConversation) {
        let sample = usage.latest;
        if (sample?.used == null && transcriptPath && startCursor) {
          const rows = await readCompactionTranscriptAfter(transcriptPath, startCursor);
          if (rows) sample = readAntigravityContextUsage(rows.map(({ entry }) => JSON.stringify(entry)).join('\n'), {
            model: activeModel ?? null, version, providerSessionId: activeSid(), contextEpoch, hasCompaction: false,
          }).sample;
        }
        sample ??= antigravityContextUsage(null, {
          model: activeModel ?? null, version, providerSessionId: activeSid(), contextEpoch,
        }, 'agy.stream', null);
        if (ws.isCurrentRun?.() !== false) {
          sendMessage(ws, createNormalizedMessage({
            kind: 'status', text: 'token_budget', contextUsage: sample,
            tokenBudget: { ...sample, ...antigravityLegacyBudget(sample, activeModel ?? null) },
            sessionId: activeSid(), provider: 'antigravity',
          }));
          if (sessionId && runId && sample.state === 'known') {
            await context.considerAutoCompaction?.(sessionId, runId, activeModel ?? null, sample);
          }
        }
      }
      if (terminalFailure && !errorSurfaced) {
        sendMessage(
          ws,
          createNormalizedMessage({
            kind: 'error',
            content: terminalFailure.message,
            sessionId: capturedSessionId || sessionId || null,
            provider: 'antigravity',
          }),
        );
      }
      sendMessage(
        ws,
        createCompleteMessage({
          provider: 'antigravity',
          sessionId: capturedSessionId || sessionId || null,
          actualSessionId: capturedSessionId || sessionId || null,
          exitCode: terminalFailure ? 1 : 0,
        }),
      );
      if (terminalFailure) {
        notifyRunFailed({
          userId: ws?.userId || null,
          provider: 'antigravity',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          error: new Error(terminalFailure.message),
        });
      } else {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'antigravity',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: 'completed',
        });
      }
    } else {
      notifyRunStopped({
        userId: ws?.userId || null,
        provider: 'antigravity',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: sessionSummary,
        stopReason: 'aborted',
      });
    }
  } catch (error) {
    if (post) {
      await (runningChild.pid ? settleAntigravityPost(post, false) : releaseUnstartedAntigravityPost(post)).catch(() => {});
    }
    reportFailure(error);
  } finally {
    const key = sessionKey();
    const current = key ? activeAntigravitySessions.get(key) : undefined;
    if (current?.child === runningChild && current.status !== 'aborted') current.status = 'completed';
    settleRuntime();
  }
}

async function abortAntigravitySession(sessionId: string): Promise<boolean> {
  const session = activeAntigravitySessions.get(sessionId);
  if (!session || session.status !== 'running') return false;
  session.status = 'aborted';
  const child = session.child;
  if (child.exitCode === null && child.signalCode === null) {
    const escalation = setTimeout(() => child.kill('SIGKILL'), 2_000);
    child.once('close', () => clearTimeout(escalation));
    child.kill('SIGTERM');
  }
  await session.settled;
  return true;
}

export const antigravityRuntime = {
  run: queryAntigravity,
  abort: abortAntigravitySession,
};

const cleanupTimer = setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, s] of activeAntigravitySessions.entries()) {
    if (s.status !== 'running' && new Date(s.startedAt).getTime() < cutoff) {
      activeAntigravitySessions.delete(id);
    }
  }
}, 5 * 60 * 1000);
cleanupTimer.unref?.();
