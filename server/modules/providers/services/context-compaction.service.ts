import { randomUUID } from 'node:crypto';

import { contextCompactionsDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type {
  CompactionRequest, ContextCompaction, ContextUsageSample, LLMProvider, SessionCompactionMetadata,
} from '@/shared/index.js';
import { AppError, createNormalizedMessage } from '@/shared/utils.js';

import { providerRegistry } from '../provider.registry.js';

import { compactionThreshold } from './provider-token-usage.service.js';
import { providerRuntimeService } from './provider-runtime.service.js';
import { readProjectCompactionPolicy, runProjectCompactionHook } from './project-compaction-policy.service.js';

const BACKOFF = 120_000;
const RECOVERY_TAIL = 2 * 1024 * 1024;
const POST_RETRY = [5_000, 30_000];
const controllers = new Map<string, { controller: AbortController; settled: Promise<void> }>();
let shuttingDown = false;

type Session = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

function lookup(sessionId: string): Session | undefined | null {
  return sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
}

async function eligibility(session: Session) {
  const adapter = providerRegistry.listProviders().find(({ id }) => id === session.provider)?.compaction;
  const { policy, reason } = await readProjectCompactionPolicy(session.project_path);
  if (!policy || !adapter) return { adapter, policy, reason: reason ?? 'COMPACT_UNSUPPORTED' };
  if (!session.provider_session_id) return { adapter, policy, reason: 'COMPACT_NO_NATIVE_SESSION' };
  if (session.isArchived || projectsDb.getProjectPath(policy.root)?.isArchived) {
    return { adapter, policy, reason: 'COMPACT_SESSION_ARCHIVED' };
  }
  if (!await adapter.probe()) return { adapter, policy, reason: 'COMPACT_CLI_UNVERIFIED' };
  if (policy.hooks && !await adapter.supportsPost(policy.root)) {
    return { adapter, policy, reason: 'COMPACT_POST_TRANSPORT_UNAVAILABLE' };
  }
  return { adapter, policy, reason: null };
}

function requestRow(
  session: Session,
  target: ContextCompaction['target'],
  hasHooks: boolean,
  sourceTurn: string | null,
): ContextCompaction {
  return {
    id: randomUUID(), nonce: randomUUID(), appSessionId: session.session_id,
    provider: session.provider as LLMProvider, target,
    epoch: contextCompactionsDb.epoch(session.session_id), trigger: sourceTurn ? 'auto' : 'manual', sourceTurn,
    phase: 'requested', sequence: 0, nativeCursor: null, boundary: null,
    code: null, hasHooks, streamConfirmed: false, postAttempts: 0, postPayload: null,
    delivery: null, retryAt: 0, rearmed: false, updatedAt: Date.now(),
  };
}

function sameSegment(operation: ContextCompaction, session: Session | null | undefined): boolean {
  return session?.provider_session_id === operation.target.nativeId && session?.provider === operation.provider;
}

function postStatus(operation: ContextCompaction): string {
  if (!operation.hasHooks) return 'skipped';
  if (operation.phase === 'completed') return 'delivered';
  if (operation.delivery) return 'awaiting_receipt';
  return operation.postPayload ? 'ready' : operation.boundary ? 'pending' : 'waiting';
}

function statusEvent(operation: ContextCompaction) {
  return createNormalizedMessage({
    id: operation.id,
    kind: 'text', role: 'assistant',
    content: operation.boundary ? 'Compacted'
      : operation.code ? 'Compaction stopped' : 'Compacting conversation…',
    sessionId: operation.appSessionId, provider: operation.provider,
    compact: {
      id: operation.id, trigger: operation.trigger, source: operation.boundary ? 'agy.transcript' : 'cloudcli',
      phase: operation.boundary ? 'done'
        : ['failed', 'uncertain', 'cancelled'].includes(operation.phase) ? 'failed' : 'running',
      postHookStatus: postStatus(operation), error: operation.code,
    },
  });
}

function uncertain(operation: ContextCompaction, code: string) {
  return contextCompactionsDb.update(operation, { phase: 'uncertain', code, retryAt: Date.now() + BACKOFF });
}

async function advance(operation: ContextCompaction, signal: AbortSignal): Promise<ContextCompaction | null> {
  const session = sessionsDb.getSessionById(operation.appSessionId);
  if (!session || !sameSegment(operation, session)) {
    return contextCompactionsDb.update(operation, { phase: 'cancelled', code: 'COMPACT_SEGMENT_CHANGED' });
  }
  const { adapter, policy, reason } = await eligibility(session);
  if (!adapter || !policy || reason || policy.root !== operation.target.cwd || !!policy.hooks !== operation.hasHooks) {
    const code = reason ?? 'COMPACT_POLICY_CHANGED';
    return contextCompactionsDb.update(operation, operation.boundary
      ? { phase: 'post_pending', code, retryAt: Date.now() + 30_000 }
      : { phase: 'failed', code });
  }
  if (operation.phase === 'requested') {
    if (signal.aborted) return contextCompactionsDb.update(operation, { phase: 'cancelled' });
    const intent = contextCompactionsDb.update(operation, { code: 'COMPACT_PRE_RUNNING' });
    if (!intent) return null;
    const result = await runProjectCompactionHook(policy, 'preCompact', intent, signal);
    if (result.code || signal.aborted) {
      return contextCompactionsDb.update(intent, {
        phase: signal.aborted ? 'cancelled' : 'failed', code: result.code ?? 'COMPACT_CANCELLED',
        retryAt: result.code === 'COMPACT_HOOK_TIMEOUT' ? Date.now() + BACKOFF : 0,
      });
    }
    const preDone = contextCompactionsDb.update(intent, { phase: 'pre_done', code: null });
    if (!preDone) return null;
    operation = preDone;
  }

  if (operation.phase === 'pre_done') {
    if (signal.aborted) return contextCompactionsDb.update(operation, { phase: 'cancelled' });
    const target = {
      ...operation.target,
      transcriptPath: session.jsonl_path ?? adapter.transcriptPath(operation.target.nativeId),
      model: operation.trigger === 'manual' ? session.model : operation.target.model,
      effort: session.effort,
      permissionMode: session.permission_mode,
    };
    const nativeCursor = await adapter.cursor(target.transcriptPath);
    if (!nativeCursor) {
      return contextCompactionsDb.update(operation, { phase: 'failed', code: 'COMPACT_TRANSCRIPT_UNAVAILABLE' });
    }
    if (signal.aborted) return contextCompactionsDb.update(operation, { phase: 'cancelled' });
    const intent = contextCompactionsDb.update(operation, { phase: 'executing', nativeCursor, target });
    if (!intent) return null;
    const execution = await adapter.run(intent.target, signal);
    if (execution.code === 'COMPACT_CLI_UNVERIFIED') {
      return contextCompactionsDb.update(intent, { phase: 'failed', code: execution.code });
    }
    if (!execution.streamConfirmed) return uncertain(intent, execution.code ?? 'COMPACT_UNCERTAIN');
    const streamed = contextCompactionsDb.update(intent, { streamConfirmed: true });
    if (!streamed) return null;
    const boundary = await adapter.boundary(streamed.target, nativeCursor);
    if (!boundary) return uncertain(streamed, 'COMPACT_UNCERTAIN');
    const confirmed = contextCompactionsDb.update(streamed, { phase: 'compact_confirmed', boundary });
    if (!confirmed) return null;
    operation = confirmed;
  }

  if (operation.phase === 'compact_confirmed') {
    if (!operation.hasHooks) return contextCompactionsDb.update(operation, { phase: 'completed' });
    const pending = contextCompactionsDb.update(operation, { phase: 'post_pending' });
    if (!pending) return null;
    operation = pending;
  }

  if (operation.phase === 'post_pending' && !signal.aborted && operation.postAttempts < 3) {
    const intent = contextCompactionsDb.update(operation, {
      postAttempts: operation.postAttempts + 1, code: 'COMPACT_POST_RUNNING',
    });
    if (!intent) return null;
    const { code, payload } = await runProjectCompactionHook(policy, 'sessionStartCompact', intent, signal);
    if (payload) return contextCompactionsDb.update(intent, { phase: 'post_ready', postPayload: payload, code: null });
    return contextCompactionsDb.update(intent, {
      code, retryAt: Date.now() + (POST_RETRY[intent.postAttempts - 1] ?? 0),
    });
  }
  return operation;
}

/** Owns durable compaction phases. Providers supplies native evidence, WebSocket owns the slot. */
export const contextCompactionService = {
  async request(sessionId: string, { requestId }: CompactionRequest) {
    if (shuttingDown) throw new AppError('Server is shutting down.', { code: 'COMPACT_UNAVAILABLE', statusCode: 503 });
    const session = lookup(sessionId);
    if (!session) throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    const appId = session.session_id;
    const replay = contextCompactionsDb.byRequest(appId, requestId);
    if (replay) return { sessionId: appId, requestId, compactionId: replay.id, phase: replay.phase };
    const check = await eligibility(session);
    const latest = contextCompactionsDb.latest(appId);
    const active = contextCompactionsDb.active(appId);
    if (!active && latest && sameSegment(latest, session)
      && (latest.retryAt > Date.now() || latest.code === 'COMPACT_RESTART_UNCERTAIN' || latest.code === 'COMPACT_PRE_UNCERTAIN')) {
      throw new AppError('Compaction is waiting for reconciliation.', { code: 'COMPACT_BACKOFF', statusCode: 409 });
    }
    const current = sessionsDb.getSessionById(appId);
    if (!check.policy || !check.adapter || check.reason || !session.provider_session_id
      || !current || current.provider !== session.provider || current.project_path !== session.project_path
      || current.provider_session_id !== session.provider_session_id || current.isArchived) {
      throw new AppError('Compaction is unavailable for this session.', {
        code: 'COMPACT_UNSUPPORTED', statusCode: 409,
      });
    }
    const target = {
      cwd: check.policy.root, nativeId: session.provider_session_id,
      transcriptPath: session.jsonl_path ?? check.adapter.transcriptPath(session.provider_session_id),
      model: current.model, effort: current.effort, permissionMode: current.permission_mode,
    };
    const accepted = contextCompactionsDb.accept(requestRow(session, target, !!check.policy.hooks, null), requestId)!;
    void chatRunRegistry.requestSlotPass(appId, undefined, this.dispatch);
    return { sessionId: appId, requestId, compactionId: accepted.id, phase: accepted.phase };
  },

  async metadata(appSessionId: string): Promise<SessionCompactionMetadata> {
    const session = sessionsDb.getSessionById(appSessionId);
    if (!session) throw new AppError('Session was not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    const { adapter, policy, reason } = await eligibility(session);
    const latest = contextCompactionsDb.latest(appSessionId);
    const operation = latest && sameSegment(latest, session) ? latest : null;
    const waiting = operation && (operation.retryAt > Date.now()
      || operation.code === 'COMPACT_RESTART_UNCERTAIN' || operation.code === 'COMPACT_PRE_UNCERTAIN'
      || operation.code === 'COMPACT_POST_UNCERTAIN');
    const version = policy && adapter ? await adapter.probe() : null;
    const window = version && adapter ? adapter.verifiedWindow(version, session.model) : null;
    return {
      optedIn: !!policy,
      available: reason === null && !waiting,
      reason: reason ?? (operation?.phase === 'uncertain' || waiting ? operation?.code ?? null : null),
      mode: reason === null ? adapter!.mode : 'unavailable',
      acceptsArguments: false,
      autoThreshold: policy ? compactionThreshold(policy.configured, window) : null,
      operation: operation ? { id: operation.id, phase: operation.phase, code: operation.code, postStatus: postStatus(operation) } : null,
    };
  },

  async considerAuto(appId: string, runId: string, model: string | null, usage: ContextUsageSample): Promise<void> {
    if (usage.state !== 'known' || usage.used === null) return;
    const session = sessionsDb.getSessionById(appId);
    if (!session?.provider_session_id || session.provider_session_id !== usage.providerSessionId
      || (session.model && session.model !== model)) return;
    const { adapter, policy, reason } = await eligibility(session);
    const run = chatRunRegistry.getRun(appId);
    const current = sessionsDb.getSessionById(appId);
    if (!adapter || !policy || reason || run?.id !== runId || run.status !== 'running'
      || !usage.sampledAt || !(Date.parse(usage.sampledAt) >= run.startedAt)
      || current?.model !== session.model || current?.provider_session_id !== session.provider_session_id
      || current.project_path !== session.project_path || current.isArchived
      || usage.contextEpoch !== contextCompactionsDb.epoch(appId) || contextCompactionsDb.active(appId)) return;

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
      transcriptPath: session.jsonl_path ?? adapter.transcriptPath(session.provider_session_id),
      model, effort: session.effort, permissionMode: session.permission_mode,
    }, !!policy.hooks, runId));
  },

  cancel(appId: string, operationId: string): boolean {
    const operation = contextCompactionsDb.active(appId);
    if (operation?.id !== operationId) return false;
    const active = controllers.get(operation.id);
    if (active) active.controller.abort();
    else if (operation.phase === 'requested' || operation.phase === 'pre_done') {
      contextCompactionsDb.update(operation, { phase: 'cancelled' });
      void chatRunRegistry.requestSlotPass(appId, undefined, this.dispatch);
    } else return false;
    return true;
  },

  async dispatch(appId: string): Promise<boolean> {
    if (shuttingDown) return true;
    const operation = contextCompactionsDb.active(appId);
    if (!operation) return chatRunRegistry.blocksCompactionTurn(appId);
    if (operation.phase === 'post_ready') {
      if (operation.delivery && chatRunRegistry.getRun(appId)?.status !== 'running') {
        await providerRegistry.resolveProvider(operation.provider).compaction?.recoverPost(operation);
      }
      return chatRunRegistry.blocksCompactionTurn(appId);
    }
    if (operation.retryAt > Date.now() || operation.postAttempts >= 3
      || providerRuntimeService.hasBackgroundWork(appId)
      || providerRuntimeService.getPendingApprovalsForSession(appId).length > 0) return true;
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
      terminal = await advance(operation, controller.signal);
    } catch {
      const current = contextCompactionsDb.active(appId);
      if (current?.id === operation.id) {
        terminal = current.boundary
          ? contextCompactionsDb.update(current, { phase: 'post_pending', code: 'COMPACT_POST_FAILED', retryAt: Date.now() + 30_000 })
          : uncertain(current, 'COMPACT_UNCERTAIN');
      }
    } finally {
      controllers.delete(operation.id);
      settle();
      if (terminal) slot.writer.send(statusEvent(terminal));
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
        const boundary = operation.streamConfirmed && operation.nativeCursor && adapter
          ? await adapter.boundary(operation.target, operation.nativeCursor, RECOVERY_TAIL) : null;
        if (boundary) contextCompactionsDb.update(operation, { phase: 'compact_confirmed', boundary });
        else uncertain(operation, operation.streamConfirmed ? 'COMPACT_UNCERTAIN' : 'COMPACT_RESTART_UNCERTAIN');
      } else if (operation.phase === 'post_ready' && operation.delivery) {
        await adapter?.recoverPost(operation);
      } else if (operation.phase === 'requested' && operation.code === 'COMPACT_PRE_RUNNING') {
        uncertain(operation, 'COMPACT_PRE_UNCERTAIN');
      } else if (operation.phase === 'post_pending' && operation.code === 'COMPACT_POST_RUNNING') {
        contextCompactionsDb.update(operation, { code: 'COMPACT_POST_INTERRUPTED', retryAt: Date.now() + 30_000 });
      }
    }
  },
};
