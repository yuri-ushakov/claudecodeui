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

function buildPermissionArgs(permissionMode: string): string[] {
  switch (permissionMode) {
    case 'bypassPermissions':
      return ['--dangerously-skip-permissions'];
    case 'acceptEdits':
      return ['--mode', 'accept-edits'];
    case 'plan':
      return ['--mode', 'plan'];
    case 'auto':
    case 'default':
    default:
      return ['--mode', 'auto'];
  }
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
    permissionMode = 'auto',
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
  const stepTextBuffers = new Map<number, string>();
  let streamedAnyResponseText = false;

  const sessionKey = () => sessionId || capturedSessionId || null;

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

      if (stepType === 'agent_response') {
        if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          const prev = stepTextBuffers.get(stepIndex) ?? '';
          const next = prev + su.text_delta;
          stepTextBuffers.set(stepIndex, next);
          streamedAnyResponseText = true;
          const normalized = context.normalizeMessage(
            {
              type: 'text',
              id: `agy-step-${capturedSessionId || sessionId || 'live'}-${stepIndex}`,
              content: next,
              model: activeModel,
            },
            capturedSessionId || sessionId || null,
          );
          for (const msg of normalized) {
            sendMessage(ws, msg);
          }
        }

        const budget = buildTokenBudget(su.usage, activeModel);
        if (budget) {
          sendMessage(
            ws,
            createNormalizedMessage({
              kind: 'status',
              text: 'token_budget',
              tokenBudget: budget,
              sessionId: capturedSessionId || sessionId || null,
              provider: 'antigravity',
            }),
          );
        }
        return;
      }

      if (stepType === 'tool') {
        const toolInfo = (su.tool_info ?? {}) as AnyRecord;
        const normalized = context.normalizeMessage(
          {
            type: 'tool',
            toolId: `${capturedSessionId || sessionId || 'live'}-${stepIndex}`,
            toolName: su.tool_name || toolInfo.name || 'tool',
            toolInput: toolInfo.parameters,
            output: toolInfo.output,
            error: toolInfo.error,
            state: su.state,
          },
          capturedSessionId || sessionId || null,
        );
        for (const msg of normalized) {
          sendMessage(ws, msg);
        }
      }
      return;
    }

    if (eventType === 'result' && parsed.result && typeof parsed.result === 'object') {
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

      if (res.status === 'ERROR') {
        const errMsg = typeof res.error === 'string' && res.error ? res.error : 'Antigravity run failed';
        terminalFailure = { message: errMsg };
        errorSurfaced = true;
        const normalized = context.normalizeMessage(
          { type: 'error', message: errMsg },
          capturedSessionId || sessionId || null,
        );
        for (const msg of normalized) {
          sendMessage(ws, msg);
        }
      } else if (typeof res.response === 'string' && res.response.trim() && !streamedAnyResponseText) {
        const normalized = context.normalizeMessage(
          {
            type: 'text',
            id: `agy-result-${capturedSessionId || sessionId || 'live'}`,
            content: res.response.trim(),
            model: activeModel,
          },
          capturedSessionId || sessionId || null,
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
            sessionId: capturedSessionId || sessionId || null,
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
