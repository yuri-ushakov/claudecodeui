import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';

import { contextCompactionsDb, getConnection, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError, compactionPostStatus, createNormalizedMessage } from '@/shared/index.js';
import type {
  CompactionExecution, CompactionRequest, ContextCompactionAdapter, ContextCompaction, ContextUsageSample, LLMProvider, ProviderRuntimeWriter, SessionCompactionMetadata,
} from '@/shared/index.js';

import { providerRegistry } from '../provider.registry.js';

import { sessionHistoryCache } from './session-history-cache.service.js';
import { compactionThreshold, providerTokenUsageService } from './provider-token-usage.service.js';
import { providerRuntimeService } from './provider-runtime.service.js';
import { readProjectCompactionPolicy, runProjectCompactionHook } from './project-compaction-policy.service.js';

const BACKOFF = 120_000;
const RECOVERY_TAIL = 2 * 1024 * 1024;
const POST_RETRY = [5_000, 30_000];
const RESOLVABLE_UNCERTAINTY = new Set(['COMPACT_RESTART_UNCERTAIN', 'COMPACT_PRE_UNCERTAIN', 'COMPACT_POST_UNCERTAIN']);
const controllers = new Map<string, { controller: AbortController; settled: Promise<void> }>();
let shuttingDown = false;

type Session = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

function lookup(sessionId: string): Session | undefined | null {
  return sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
}

async function eligibility(session: Session) {
  const adapter = providerRegistry.listProviders().find(({ id }) => id === session.provider)?.compaction;
  const { policy, reason } = await readProjectCompactionPolicy(session.project_path);
  // Claude ran native /compact before project opt-in existed. Keep that command under the same lease.
  const root = policy?.root ?? (adapter?.hookOwner === 'native' && session.project_path
    ? await realpath(session.project_path).catch(() => null) : null);
  if (!root || !adapter) return { adapter, policy, root, reason: reason ?? 'COMPACT_UNSUPPORTED' };
  if (!session.provider_session_id) return { adapter, policy, root, reason: 'COMPACT_NO_NATIVE_SESSION' };
  if (session.isArchived || projectsDb.getProjectPath(root)?.isArchived) {
    return { adapter, policy, root, reason: 'COMPACT_SESSION_ARCHIVED' };
  }
  const version = await adapter.probe();
  if (!version) return { adapter, policy, root, reason: 'COMPACT_CLI_UNVERIFIED' };
  if (policy?.hooks && !await adapter.supportsPost(root, session.provider_session_id)) {
    return { adapter, policy, root, reason: 'COMPACT_POST_TRANSPORT_UNAVAILABLE' };
  }
  return { adapter, policy, root, reason: null, version };
}

function requestRow(
  session: Session,
  target: ContextCompaction['target'],
  hasHooks: boolean,
  sourceTurn: string | null,
  exclusivePost = false,
): ContextCompaction {
  return {
    id: randomUUID(), nonce: randomUUID(), appSessionId: session.session_id,
    provider: session.provider as LLMProvider, target,
    epoch: contextCompactionsDb.epoch(session.session_id), trigger: sourceTurn ? 'auto' : 'manual', sourceTurn,
    phase: 'requested', sequence: 0, nativeCursor: null, boundary: null,
    code: null, hasHooks, exclusivePost, streamConfirmed: false, postAttempts: 0, postPayload: null,
    delivery: null, retryAt: 0, rearmed: false, updatedAt: Date.now(),
  };
}

function sameSegment(operation: ContextCompaction, session: Session | null | undefined): boolean {
  return session?.provider_session_id === operation.target.nativeId && session?.provider === operation.provider;
}

function statusEvent(operation: ContextCompaction) {
  const nativeId = operation.boundary?.nativeMessageId;
  return createNormalizedMessage({
    id: nativeId ? `${nativeId}_compact` : operation.id,
    kind: 'text', role: 'assistant',
    content: operation.boundary ? 'Compacted'
      : operation.code ? 'Compaction stopped' : 'Compacting conversation…',
    sessionId: operation.appSessionId, provider: operation.provider,
    compact: {
      id: nativeId ?? operation.id, operationId: operation.id, trigger: operation.trigger,
      source: operation.boundary ? operation.boundary.source ?? 'agy.transcript' : 'cloudcli',
      phase: operation.boundary ? 'done'
        : ['failed', 'uncertain', 'cancelled'].includes(operation.phase) ? 'failed' : 'running',
      postHookStatus: compactionPostStatus(operation), error: operation.code,
    },
  });
}

function uncertain(operation: ContextCompaction, code: string, writerExited = false) {
  return contextCompactionsDb.update(operation, {
    phase: 'uncertain', code, retryAt: Date.now() + BACKOFF,
    writerPid: writerExited ? undefined : operation.writerPid,
    nativeWriterPid: writerExited ? undefined : operation.nativeWriterPid,
  });
}

function needsRecovery(operation: ContextCompaction | null): boolean {
  return operation?.code === 'COMPACT_RESTART_UNCERTAIN'
    || (operation?.phase === 'post_pending' && operation.postAttempts >= 3)
    || (operation?.phase === 'post_ready' && operation.code === 'COMPACT_POST_UNCERTAIN');
}

function currentWriter(appId: string): boolean {
  return chatRunRegistry.getRun(appId)?.status === 'running'
    || providerRuntimeService.hasBackgroundWork(appId)
    || providerRuntimeService.getPendingApprovalsForSession(appId).length > 0;
}

function unchanged(operation: ContextCompaction): boolean {
  const latest = contextCompactionsDb.latest(operation.appSessionId);
  return latest?.id === operation.id && latest.sequence === operation.sequence;
}

async function recoveryIdle(operation: ContextCompaction): Promise<boolean> {
  return !currentWriter(operation.appSessionId)
    && await providerRegistry.resolveProvider(operation.provider).compaction?.hasLiveWriter(operation) === false
    && !currentWriter(operation.appSessionId) && unchanged(operation);
}

// Record the PID immediately after spawn. If persistence fails, the process runner stops its own child.
function recordWriter(operation: ContextCompaction, pid: number): ContextCompaction {
  const persisted = contextCompactionsDb.update(operation, { writerPid: pid });
  if (!persisted) throw new Error('COMPACT_LEASE_CHANGED');
  return persisted;
}

async function advance(operation: ContextCompaction, signal: AbortSignal, writer: ProviderRuntimeWriter): Promise<ContextCompaction | null> {
  const session = sessionsDb.getSessionById(operation.appSessionId);
  if (!session || !sameSegment(operation, session)) {
    return contextCompactionsDb.update(operation, { phase: 'cancelled', code: 'COMPACT_SEGMENT_CHANGED' });
  }
  const { adapter, policy, reason, root } = await eligibility(session);
  if (!adapter || reason || root !== operation.target.cwd || !!policy?.hooks !== operation.hasHooks) {
    const code = reason ?? 'COMPACT_POLICY_CHANGED';
    return contextCompactionsDb.update(operation, operation.boundary
      ? { phase: 'post_pending', code, retryAt: Date.now() + 30_000 }
      : { phase: 'failed', code });
  }
  if (operation.phase === 'requested' && adapter.readyToCompact) {
    if (!operation.target.transcriptPath) {
      const transcriptPath = session.jsonl_path ?? await adapter.transcriptPath(operation.target.nativeId, root);
      if (!transcriptPath) return contextCompactionsDb.update(operation, { phase: 'failed', code: 'COMPACT_TRANSCRIPT_UNAVAILABLE' });
      operation = { ...operation, target: { ...operation.target, transcriptPath } };
    }
    if (!await adapter.readyToCompact(operation)) {
      return contextCompactionsDb.update(operation, { phase: 'failed', code: 'COMPACT_NATIVE_BUSY' });
    }
  }
  if (operation.phase === 'requested' && adapter.hookOwner === 'native') {
    const next = contextCompactionsDb.update(operation, { phase: 'pre_done' });
    if (!next) return null;
    operation = next;
  }
  if (operation.phase === 'requested' && policy) {
    if (signal.aborted) return contextCompactionsDb.update(operation, { phase: 'cancelled', code: 'COMPACT_CANCELLED' });
    const intent = contextCompactionsDb.update(operation, { code: 'COMPACT_PRE_RUNNING' });
    if (!intent) return null;
    let running = intent;
    const result = await runProjectCompactionHook(policy, 'preCompact', intent, signal, undefined, (pid) => {
      running = recordWriter(intent, pid);
    });
    if (signal.aborted || result.code === 'COMPACT_HOOK_TIMEOUT') {
      return uncertain(running, 'COMPACT_PRE_UNCERTAIN', true);
    }
    if (result.code) {
      return contextCompactionsDb.update(running, { phase: 'failed', code: result.code, writerPid: undefined });
    }
    const preDone = contextCompactionsDb.update(running, { phase: 'pre_done', code: null, writerPid: undefined });
    if (!preDone) return null;
    operation = preDone;
  }

  if (operation.phase === 'pre_done') {
    if (signal.aborted) return contextCompactionsDb.update(operation, { phase: 'cancelled', code: 'COMPACT_CANCELLED' });
    const target = {
      ...operation.target,
      transcriptPath: session.jsonl_path ?? (operation.target.transcriptPath || await adapter.transcriptPath(operation.target.nativeId, root)),
      model: operation.trigger === 'manual' ? session.model : operation.target.model,
      effort: session.effort,
      permissionMode: session.permission_mode,
    };
    const nativeCursor = await adapter.cursor(target.transcriptPath);
    if (!nativeCursor) {
      return contextCompactionsDb.update(operation, { phase: 'failed', code: 'COMPACT_TRANSCRIPT_UNAVAILABLE' });
    }
    if (signal.aborted) return contextCompactionsDb.update(operation, { phase: 'cancelled', code: 'COMPACT_CANCELLED' });
    const intent = contextCompactionsDb.update(operation, { phase: 'executing', nativeCursor, target });
    if (!intent) return null;
    let running = intent;
    const onSpawn = (pid: number) => {
      const persisted = adapter.runManaged
        ? contextCompactionsDb.update(running, { nativeWriterPid: pid })
        : recordWriter(running, pid);
      if (!persisted) throw new Error('COMPACT_LEASE_CHANGED');
      running = persisted;
    };
    let final: ContextCompaction | null = null;
    const confirm = async (
      execution: CompactionExecution, inject?: (text: string) => Promise<void>,
    ) => {
      if (execution.effectStarted === false
        || execution.code === 'COMPACT_CLI_UNVERIFIED' || execution.code === 'COMPACT_HOOKS_UNVERIFIED'
        || execution.code === 'COMPACT_NATIVE_BUSY') {
        final = contextCompactionsDb.update(running, {
          phase: execution.code === 'COMPACT_CANCELLED' ? 'cancelled' : 'failed',
          code: execution.code, writerPid: undefined, nativeWriterPid: undefined,
        });
        return;
      }
      if (!execution.streamConfirmed) {
        const code = adapter.runManaged ? 'COMPACT_RESTART_UNCERTAIN' : execution.code ?? 'COMPACT_UNCERTAIN';
        final = uncertain(running, code, Boolean(adapter.runManaged));
        return;
      }
      const streamed = contextCompactionsDb.update(running, { streamConfirmed: true });
      if (!streamed) return;
      const boundary = await adapter.boundary(streamed.target, nativeCursor);
      if (!boundary || (execution.boundaryKey && execution.boundaryKey !== boundary.key)) {
        final = uncertain(streamed, 'COMPACT_UNCERTAIN');
        return;
      }
      const confirmed = contextCompactionsDb.update(streamed, { phase: 'compact_confirmed', boundary });
      if (!confirmed) return;
      sessionHistoryCache.invalidate(confirmed.appSessionId);
      if (adapter.hookOwner === 'native') {
        final = contextCompactionsDb.update(confirmed, {
          phase: !confirmed.hasHooks ? 'completed' : 'post_ready',
          code: confirmed.hasHooks && !execution.nativePostReady ? 'COMPACT_POST_UNCERTAIN' : null,
          writerPid: undefined, nativeWriterPid: undefined,
        });
        return;
      }
      if (confirmed.hasHooks) writer.send(statusEvent(confirmed));
      if (policy) final = await advancePost(confirmed, adapter, policy, signal, inject);
    };
    if (adapter.runManaged) {
      try {
        await adapter.runManaged(intent, signal, writer, onSpawn, confirm);
      } finally {
        // Keep the PID while confirmation and any inline post delivery still own the writer.
        const latest = contextCompactionsDb.latest(intent.appSessionId);
        if (latest?.id === intent.id && latest.nativeWriterPid) {
          const released = contextCompactionsDb.update(latest, { nativeWriterPid: undefined });
          if (released && released.phase !== 'executing') final = released;
        }
      }
    } else if (adapter.run) await confirm(await adapter.run(intent.target, signal, onSpawn));
    return final;
  }
  return policy ? advancePost(operation, adapter, policy, signal) : null;
}

async function advancePost(
  operation: ContextCompaction,
  adapter: ContextCompactionAdapter,
  policy: NonNullable<Awaited<ReturnType<typeof readProjectCompactionPolicy>>['policy']>,
  signal: AbortSignal,
  inject?: (text: string) => Promise<void>,
): Promise<ContextCompaction | null> {

  if (operation.phase === 'compact_confirmed') {
    if (!operation.hasHooks) return contextCompactionsDb.update(operation, { phase: 'completed', writerPid: undefined, nativeWriterPid: undefined });
    if (adapter.hookOwner === 'native') {
      return contextCompactionsDb.update(operation, { phase: 'post_ready', code: 'COMPACT_POST_UNCERTAIN' });
    }
    const pending = contextCompactionsDb.update(operation, { phase: 'post_pending' });
    if (!pending) return null;
    operation = pending;
  }

  if (operation.phase === 'post_pending' && !signal.aborted && operation.postAttempts < 3) {
    const intent = contextCompactionsDb.update(operation, {
      postAttempts: operation.postAttempts + 1, code: 'COMPACT_POST_RUNNING',
    });
    if (!intent) return null;
    let running = intent;
    const { code, payload } = await runProjectCompactionHook(policy, 'sessionStartCompact', intent, signal, undefined, (pid) => {
      running = recordWriter(intent, pid);
    });
    if (payload) {
      const ready = contextCompactionsDb.update(running, { phase: 'post_ready', postPayload: payload, code: null, writerPid: undefined });
      return ready && adapter.injectPost ? deliverPost(ready, adapter, signal, inject) : ready;
    }
    if (signal.aborted || code === 'COMPACT_HOOK_TIMEOUT') {
      return contextCompactionsDb.update(running, { phase: 'post_ready', code: 'COMPACT_POST_UNCERTAIN', writerPid: undefined });
    }
    return contextCompactionsDb.update(running, {
      code, retryAt: Date.now() + (POST_RETRY[intent.postAttempts - 1] ?? 0), writerPid: undefined,
    });
  }
  return operation;
}

// The payload and nonce are durable before the RPC. An ambiguous receipt must fence the slot.
async function deliverPost(
  operation: ContextCompaction, adapter: ContextCompactionAdapter,
  signal: AbortSignal, inject?: (text: string) => Promise<void>,
): Promise<ContextCompaction | null> {
  if (!operation.boundary || !operation.postPayload || !adapter.injectPost || signal.aborted) return operation;
  const delivery = { runId: operation.id, cursor: operation.boundary.cursor, path: operation.target.transcriptPath };
  let intent = contextCompactionsDb.update(operation, { delivery, deliveryAttempts: (operation.deliveryAttempts ?? 0) + 1 });
  if (!intent) return null;
  const text = `[cloudcli:post-compact:${intent.id}:${intent.nonce}]\n${intent.postPayload}`;
  try {
    if (inject) await inject(text);
    else await adapter.injectPost(intent, text, signal, (pid) => { const next = contextCompactionsDb.update(intent!, { nativeWriterPid: pid });
      if (!next) throw new Error('COMPACT_LEASE_CHANGED');
      intent = next; });
  } catch {
    // The transcript is authoritative even if the RPC reply was lost.
  }
  return settlePostReceipt(intent!, adapter);
}

async function settlePostReceipt(
  operation: ContextCompaction, adapter: ContextCompactionAdapter, writerExited = false,
): Promise<ContextCompaction | null> {
  const receipt = await adapter.postReceipt?.(operation);
  if (receipt === 'absent' && writerExited && (operation.deliveryAttempts ?? 0) < 2) {
    return contextCompactionsDb.update(operation, { delivery: null, code: null, writerPid: undefined, nativeWriterPid: undefined });
  }
  if (receipt === 'present') sessionHistoryCache.invalidate(operation.appSessionId);
  if (receipt !== 'present' && operation.code === 'COMPACT_POST_UNCERTAIN') return operation;
  return contextCompactionsDb.update(operation, receipt === 'present'
    ? { phase: 'completed', code: null, postPayload: null, delivery: null, writerPid: undefined, nativeWriterPid: undefined }
    : { code: 'COMPACT_POST_UNCERTAIN' });
}

/** Owns durable compaction phases. Providers supplies native evidence, WebSocket owns the slot. */
export const contextCompactionService = {
  async request(sessionId: string, { requestId, focus }: CompactionRequest) {
    if (shuttingDown) throw new AppError('Server is shutting down.', { code: 'COMPACT_UNAVAILABLE', statusCode: 503 });
    const session = lookup(sessionId);
    if (!session) throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    const appId = session.session_id;
    const replay = contextCompactionsDb.byRequest(appId, requestId);
    if (replay) return { sessionId: appId, requestId, compactionId: replay.id, phase: replay.phase };
    const check = await eligibility(session);
    const transcriptPath = !check.reason && session.provider_session_id && check.adapter && check.root
      ? session.jsonl_path ?? await check.adapter.transcriptPath(session.provider_session_id, check.root) : '';
    const latest = contextCompactionsDb.latest(appId);
    const active = contextCompactionsDb.active(appId);
    if (!active && latest && sameSegment(latest, session)
      && (latest.retryAt > Date.now() || latest.code === 'COMPACT_RESTART_UNCERTAIN' || latest.code === 'COMPACT_PRE_UNCERTAIN')) {
      throw new AppError('Compaction is waiting for reconciliation.', { code: 'COMPACT_BACKOFF', statusCode: 409 });
    }
    const current = sessionsDb.getSessionById(appId);
    if (!check.root || !check.adapter || check.reason || !session.provider_session_id
      || !current || current.provider !== session.provider || current.project_path !== session.project_path
      || current.provider_session_id !== session.provider_session_id || current.isArchived) {
      throw new AppError('Compaction is unavailable for this session.', {
        code: 'COMPACT_UNSUPPORTED', statusCode: 409,
      });
    }
    if (focus && !check.adapter.acceptsArguments) {
      throw new AppError('This provider accepts only /compact without arguments.', { code: 'INVALID_COMPACTION_REQUEST', statusCode: 400 });
    }
    const target = {
      ...(focus ? { focus } : {}),
      cwd: check.root, nativeId: session.provider_session_id,
      transcriptPath: current.jsonl_path ?? transcriptPath,
      model: current.model, effort: current.effort, permissionMode: current.permission_mode,
    };
    const accepted = contextCompactionsDb.accept(requestRow(session, target, !!check.policy?.hooks, null, !!check.adapter.injectPost), requestId)!;
    void chatRunRegistry.requestSlotPass(appId, undefined, this.dispatch);
    return { sessionId: appId, requestId, compactionId: accepted.id, phase: accepted.phase };
  },

  async metadata(appSessionId: string): Promise<SessionCompactionMetadata> {
    const session = sessionsDb.getSessionById(appSessionId);
    if (!session) throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    const { adapter, policy, reason, version } = await eligibility(session);
    const latest = contextCompactionsDb.latest(appSessionId);
    const operation = latest && sameSegment(latest, session) ? latest : null;
    const waiting = operation && (operation.retryAt > Date.now() || needsRecovery(operation)
      || operation.code === 'COMPACT_PRE_UNCERTAIN');
    let window = version && adapter ? adapter.verifiedWindow(version, session.model) : null;
    if (policy && reason === null && adapter?.verifiedAutoWindow && session.provider_session_id) {
      const sample = await providerTokenUsageService.readCurrentCodexContextUsage(
        appSessionId, session.provider_session_id, 0, session.model ?? undefined,
      );
      window = await adapter.verifiedAutoWindow(session.model, sample?.window ?? null);
    }
    const autoThreshold = policy ? compactionThreshold(policy.configured, window) : null;
    const blocked = reason ?? (waiting ? operation?.code ?? 'COMPACT_RECOVERY_REQUIRED' : null);
    const autoReason = blocked ?? (autoThreshold === null ? 'MODEL_WINDOW_UNVERIFIED' : null);
    return {
      optedIn: !!policy,
      available: reason === null && !waiting,
      reason: blocked ?? (operation?.phase === 'uncertain' ? operation.code : null),
      mode: reason === null ? adapter!.mode : 'unavailable',
      acceptsArguments: adapter?.acceptsArguments ?? false,
      autoAvailable: autoReason === null,
      autoReason,
      autoThreshold,
      ...(policy ? { configuredThreshold: policy.configured } : {}),
      operation: operation
        ? { id: operation.id, phase: operation.phase, code: operation.code, postStatus: compactionPostStatus(operation) }
        : null,
    };
  },

  /** Chat and Agent reserve a non-interruptible foreground lease for opted-in native compaction. */
  async protectsNativeTurn(provider: LLMProvider, projectPath: string | null): Promise<boolean> {
    const adapter = providerRegistry.listProviders().find(({ id }) => id === provider)?.compaction;
    return adapter?.autoOwner === 'native' && !!(await readProjectCompactionPolicy(projectPath)).policy;
  },

  /** Authenticated recovery for the exact journal row the operator inspected. */
  async resolve(sessionId: string, operationId: string, action: 'retry-post' | 'resolve-uncertain') {
    const session = lookup(sessionId);
    if (!session) throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    const appId = session.session_id;
    const operation = contextCompactionsDb.latest(appId);
    const matches = operation?.id === operationId && sameSegment(operation, session) && (action === 'retry-post'
      ? operation.phase === 'post_pending' && operation.postAttempts >= 3
      : operation.code !== null && RESOLVABLE_UNCERTAINTY.has(operation.code));
    const unavailable = () => new AppError('Compaction recovery is unavailable.', {
      code: 'COMPACT_RECOVERY_UNAVAILABLE', statusCode: 409,
    });
    if (shuttingDown || !matches || !await recoveryIdle(operation)) throw unavailable();
    const boundary = action === 'resolve-uncertain' && operation.code === 'COMPACT_RESTART_UNCERTAIN'
      && operation.streamConfirmed && operation.nativeCursor
      ? await providerRegistry.resolveProvider(operation.provider).compaction
        ?.boundary(operation.target, operation.nativeCursor, RECOVERY_TAIL)
      : null;
    if (shuttingDown || !await recoveryIdle(operation)
      || !sameSegment(operation, sessionsDb.getSessionById(appId))) {
      throw unavailable();
    }
    const updated = contextCompactionsDb.update(operation, {
      retryAt: 0, writerPid: undefined, nativeWriterPid: undefined,
      ...(action === 'retry-post' ? { postAttempts: 0, code: null }
        : boundary ? { phase: 'compact_confirmed', boundary, code: null }
          : operation.code === 'COMPACT_POST_UNCERTAIN'
            ? { phase: 'completed', postPayload: null, delivery: null, code: 'COMPACT_UNCERTAINTY_ACKNOWLEDGED' }
            : { code: 'COMPACT_UNCERTAINTY_ACKNOWLEDGED' }),
    });
    if (!updated) throw unavailable();
    void chatRunRegistry.requestSlotPass(appId, undefined, this.dispatch);
    return { sessionId: appId, compactionId: updated.id, phase: updated.phase, code: updated.code };
  },

  /** Sessions can leave a fenced segment once its writer is gone. The returned check must run with the mutation. */
  async prepareSessionMutation(appId: string, allowRecovery: boolean, message: string): Promise<() => void> {
    const busy = () => new AppError(message, { code: 'SESSION_BUSY', statusCode: 409 });
    if (currentWriter(appId)) throw busy();
    const operation = chatRunRegistry.blocksInterruption(appId) ? contextCompactionsDb.latest(appId) : null;
    if (operation && (!allowRecovery || !needsRecovery(operation) || !await recoveryIdle(operation))) throw busy();
    return () => {
      if (currentWriter(appId)) throw busy();
      if (operation) {
        if (!unchanged(operation) || !contextCompactionsDb.update(operation, {
          phase: operation.phase === 'uncertain' ? 'uncertain' : 'cancelled',
          code: 'COMPACT_CONTEXT_DISCARDED', postPayload: null, delivery: null, retryAt: 0,
          writerPid: undefined, nativeWriterPid: undefined,
        })) throw busy();
      } else if (chatRunRegistry.blocksInterruption(appId)) {
        throw busy();
      }
    };
  },

  /** Commits the session mutation and compaction cancellation before another slot can be granted. */
  async mutateIdleSession<T>(appId: string, allowRecovery: boolean, message: string, mutate: () => T): Promise<T> {
    const check = await this.prepareSessionMutation(appId, allowRecovery, message);
    return getConnection().transaction(() => {
      check();
      return mutate();
    })();
  },

  async considerAuto(appId: string, runId: string, model: string | null, usage: ContextUsageSample): Promise<void> {
    if (usage.state !== 'known' || usage.used === null) return;
    const session = sessionsDb.getSessionById(appId);
    if (!session?.provider_session_id || session.provider_session_id !== usage.providerSessionId
      || (session.model && session.model !== model)) return;
    const { adapter, policy, reason, version } = await eligibility(session);
    if (!adapter || adapter.autoOwner === 'native' || !policy || reason || !version) return;
    const transcriptPath = session.jsonl_path ?? await adapter.transcriptPath(session.provider_session_id, policy.root);
    const run = chatRunRegistry.getRun(appId);
    const current = sessionsDb.getSessionById(appId);
    if (run?.id !== runId || run.status !== 'running'
      || !usage.sampledAt || !(Date.parse(usage.sampledAt) >= run.startedAt)
      || current?.model !== session.model || current?.provider_session_id !== session.provider_session_id
      || current.project_path !== session.project_path || current.isArchived
      || usage.contextEpoch !== contextCompactionsDb.epoch(appId) || contextCompactionsDb.active(appId)
      || usage.window !== adapter.verifiedWindow(version, model)) return;
    const threshold = compactionThreshold(policy.configured, usage.window);
    if (threshold === null) return;
    const previous = contextCompactionsDb.latest(appId);
    if (previous && sameSegment(previous, session)) {
      if (previous.retryAt > Date.now()
        || previous.code === 'COMPACT_RESTART_UNCERTAIN' || previous.code === 'COMPACT_PRE_UNCERTAIN') return;
      if (previous.target.model === model && !previous.rearmed) {
        if (usage.used <= 0.80 * threshold) contextCompactionsDb.update(previous, { rearmed: true });
        return;
      }
    }
    if (usage.used >= threshold) contextCompactionsDb.accept(requestRow(session, {
      cwd: policy.root, nativeId: session.provider_session_id,
      transcriptPath,
      model, effort: session.effort, permissionMode: session.permission_mode,
    }, !!policy.hooks, runId));
  },

  cancel(appId: string, operationId: string): boolean {
    const operation = contextCompactionsDb.active(appId);
    if (operation?.id !== operationId) return false;
    const active = controllers.get(operation.id);
    if (active) active.controller.abort();
    else if (operation.phase === 'requested' || operation.phase === 'pre_done') {
      contextCompactionsDb.update(operation, { phase: 'cancelled', code: 'COMPACT_CANCELLED' });
      void chatRunRegistry.requestSlotPass(appId, undefined, this.dispatch);
    } else return false;
    return true;
  },

  async dispatch(appId: string): Promise<boolean> {
    if (shuttingDown) return true;
    const operation = contextCompactionsDb.active(appId);
    if (!operation) return chatRunRegistry.blocksCompactionTurn(appId);
    const adapter = providerRegistry.resolveProvider(operation.provider).compaction;
    const deliver = operation.phase === 'post_ready' && adapter?.injectPost && !operation.delivery
      && operation.code !== 'COMPACT_POST_UNCERTAIN';
    if (operation.phase === 'post_ready' && !deliver) {
      if (operation.delivery && chatRunRegistry.getRun(appId)?.status !== 'running') {
        if (adapter?.postReceipt && !await adapter.hasLiveWriter(operation)) await settlePostReceipt(operation, adapter, true);
        else await adapter?.recoverPost?.(operation);
      }
      return chatRunRegistry.blocksCompactionTurn(appId);
    }
    if (operation.retryAt > Date.now() || (operation.phase === 'post_pending' && operation.postAttempts >= 3)
      || providerRuntimeService.hasBackgroundWork(appId)
      || providerRuntimeService.getPendingApprovalsForSession(appId).length > 0) return true;
    if ((operation.writerPid || operation.nativeWriterPid) && (await adapter?.hasLiveWriter(operation)
      || !unchanged(operation))) return true;
    const slot = chatRunRegistry.startRun({
      appSessionId: appId, provider: operation.provider, providerSessionId: operation.target.nativeId,
      connection: null, userId: null, compactionId: operation.id,
    });
    if (!slot) return true;
    const controller = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    controllers.set(operation.id, { controller, settled });
    slot.writer.send(statusEvent(operation));
    let terminal: ContextCompaction | null = null;
    try {
      terminal = operation.phase === 'post_ready'
        ? await deliverPost(operation, providerRegistry.resolveProvider(operation.provider).compaction!, controller.signal)
        : await advance(operation, controller.signal, slot.writer);
    } catch {
      const current = contextCompactionsDb.active(appId);
      if (current?.id === operation.id) {
        if (current.code === 'COMPACT_PRE_RUNNING') {
          terminal = uncertain(current, 'COMPACT_PRE_UNCERTAIN');
        } else if (current.code === 'COMPACT_POST_RUNNING' || current.delivery) {
          terminal = contextCompactionsDb.update(current, { phase: 'post_ready', code: 'COMPACT_POST_UNCERTAIN' });
        } else {
          terminal = uncertain(current, adapter?.runManaged ? 'COMPACT_RESTART_UNCERTAIN' : 'COMPACT_UNCERTAIN');
        }
      }
    } finally {
      controllers.delete(operation.id);
      settle();
      if (terminal) {
        if (terminal.boundary && adapter?.runManaged) {
          const usage = await providerTokenUsageService.readCurrentCodexContextUsage(
            appId, terminal.target.nativeId, 0, terminal.target.model ?? undefined,
          ).catch(() => null);
          if (usage) slot.writer.send(createNormalizedMessage({
            kind: 'status', text: 'token_budget', contextUsage: usage, sessionId: appId, provider: terminal.provider,
          }));
        }
        slot.writer.send(statusEvent(terminal));
      }
      chatRunRegistry.completeRunIfCurrent(slot, { exitCode: terminal?.boundary ? 0 : 1 });
    }
    return chatRunRegistry.blocksCompactionTurn(appId);
  },

  pendingSessionIds(): string[] {
    return contextCompactionsDb.pending().map(({ appSessionId }) => appSessionId);
  },

  /** On graceful shutdown, drain owned hooks and compact children before closing the process. */
  async shutdown(): Promise<void> {
    shuttingDown = true;
    await Promise.all([...controllers.values()].map(({ controller, settled }) => {
      controller.abort();
      return settled;
    }));
  },

  /** Runs before the server accepts new turns. A missing native receipt never retries compact. */
  async recover(): Promise<void> {
    for (const operation of contextCompactionsDb.pending()) {
      const adapter = providerRegistry.resolveProvider(operation.provider).compaction;
      if (operation.phase === 'executing') {
        const writerAlive = await adapter?.hasLiveWriter(operation);
        const boundary = !writerAlive && operation.streamConfirmed && operation.nativeCursor && adapter
          ? await adapter.boundary(operation.target, operation.nativeCursor, RECOVERY_TAIL) : null;
        if (boundary) {
          contextCompactionsDb.update(operation, {
            phase: 'compact_confirmed', boundary, writerPid: undefined, nativeWriterPid: undefined,
          });
        } else {
          uncertain(operation, writerAlive || !operation.streamConfirmed
            ? 'COMPACT_RESTART_UNCERTAIN' : 'COMPACT_UNCERTAIN', !writerAlive);
        }
      } else if (operation.phase === 'post_ready' && operation.delivery) {
        if (adapter?.postReceipt && !await adapter.hasLiveWriter(operation)) await settlePostReceipt(operation, adapter, true);
        else await adapter?.recoverPost?.(operation);
      } else if (operation.phase === 'requested' && operation.code === 'COMPACT_PRE_RUNNING') {
        uncertain(operation, 'COMPACT_PRE_UNCERTAIN');
      } else if (operation.phase === 'post_pending' && operation.code === 'COMPACT_POST_RUNNING') {
        contextCompactionsDb.update(operation, { phase: 'post_ready', code: 'COMPACT_POST_UNCERTAIN' });
      }
    }
  },
};
