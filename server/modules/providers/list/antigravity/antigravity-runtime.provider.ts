import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';

import { sessionsDb } from '@/modules/database/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  getAntigravityContextWindow,
  getAntigravityTranscriptPath,
} from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';
import { resolveProjectAdditionalDirectories } from '@/modules/providers/shared/project-additional-dirs.js';
import {
  appendFilesInputTag,
  createCompleteMessage,
  createNormalizedMessage,
} from '@/shared/index.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';

type ActiveAntigravitySession = {
  child: ChildProcess;
  status: 'running' | 'aborted' | 'completed';
  startedAt: string;
};

const activeAntigravitySessions = new Map<string, ActiveAntigravitySession>();

const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/;

function readNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function buildPermissionArgs(permissionMode: string): string[] {
  switch (permissionMode) {
    case 'acceptEdits':
      return ['--mode', 'accept-edits'];
    case 'plan':
      return ['--mode', 'plan'];
    case 'auto':
      return ['--mode', 'auto'];
    case 'bypassPermissions':
    case 'default':
    default:
      return ['--dangerously-skip-permissions'];
  }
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

function buildTokenBudget(usage: AnyRecord | null | undefined, model?: string | null) {
  if (!usage || typeof usage !== 'object') {
    return null;
  }
  const inputTokens = readNum(usage.input_tokens);
  const outputTokens = readNum(usage.output_tokens);
  const cacheReadTokens = readNum(usage.cache_read_tokens);
  const used = inputTokens + cacheReadTokens + outputTokens;
  if (used <= 0) {
    return null;
  }
  return {
    used,
    total: getAntigravityContextWindow(model),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    breakdown: {
      input: inputTokens + cacheReadTokens,
      output: outputTokens,
    },
  };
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

  const args: string[] = [
    '-p',
    promptWithFiles,
    '--output-format',
    'stream-json',
    '--print-timeout',
    '0s',
    ...buildPermissionArgs(permissionMode),
  ];

  if (resolvedModel) {
    args.push('--model', resolvedModel);
  }

  if (
    typeof effort === 'string'
    && effort !== 'default'
    && (!resolvedModel || !EFFORT_SUFFIX_RE.test(resolvedModel))
  ) {
    args.push('--effort', effort);
  }

  if (providerSessionId) {
    args.push('--resume', providerSessionId);
  }

  const extraDirs = resolveProjectAdditionalDirectories(workingDirectory, additionalDirectories);
  for (const dir of extraDirs) {
    args.push('--add-dir', dir);
  }
  // Antigravity executes commands in the last `--add-dir` directory: always end with workingDirectory.
  if (extraDirs.length > 0) {
    args.push('--add-dir', workingDirectory);
  }

  const child = spawn('agy', args, {
    cwd: workingDirectory,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const registerSession = (id: string | null) => {
    if (!id) {
      return;
    }
    activeAntigravitySessions.set(id, {
      child,
      status: 'running',
      startedAt: new Date().toISOString(),
    });
  };

  registerSession(sessionKey());

  const stderrChunks: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  const rl = readline.createInterface({ input: child.stdout! });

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

        const budget = buildTokenBudget(su.usage, activeModel);
        if (budget) {
          sendMessage(
            ws,
            createNormalizedMessage({
              kind: 'status',
              text: 'token_budget',
              tokenBudget: budget,
              sessionId: activeSid(),
              provider: 'antigravity',
            }),
          );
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

      const budget = buildTokenBudget(res.usage, activeModel);
      if (budget) {
        sendMessage(
          ws,
          createNormalizedMessage({
            kind: 'status',
            text: 'token_budget',
            tokenBudget: budget,
            sessionId: activeSid(),
            provider: 'antigravity',
          }),
        );
      }
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      rl.on('line', handleLine);
      child.on('error', reject);
      child.on('close', (code) => {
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

    if (!runAborted) {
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
    const runError = error instanceof Error ? error : new Error(String(error));
    console.error('[Antigravity] Error:', runError);
    if (!errorSurfaced) {
      sendMessage(
        ws,
        createNormalizedMessage({
          kind: 'error',
          content: runError.message,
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
        exitCode: 1,
      }),
    );
    notifyRunFailed({
      userId: ws?.userId || null,
      provider: 'antigravity',
      sessionId: sessionId || capturedSessionId || null,
      sessionName: sessionSummary,
      error: runError,
    });
  } finally {
    const key = sessionKey();
    if (key) {
      const s = activeAntigravitySessions.get(key);
      if (s) {
        s.status = s.status === 'aborted' ? 'aborted' : 'completed';
      }
    }
  }
}

function abortAntigravitySession(sessionId: string): boolean {
  const session = activeAntigravitySessions.get(sessionId);
  if (!session || session.status !== 'running') {
    return false;
  }
  session.status = 'aborted';
  try {
    session.child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (!session.child.killed) {
        try {
          session.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 3000);
    timer.unref?.();
  } catch (error) {
    console.warn(`[Antigravity] Failed to abort session ${sessionId}:`, error);
  }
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
