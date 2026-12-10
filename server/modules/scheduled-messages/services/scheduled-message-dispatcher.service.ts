import { scheduledMessagesDb, sessionDraftsDb } from '@/modules/database/index.js';
import { contextCompactionService } from '@/modules/providers/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { readQueuedChatMessage } from '@/shared/utils.js';

import { announceScheduledMessagesChanged } from './scheduled-messages.service.js';

const POLL_INTERVAL_MS = 5_000;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let removeSlotSource: (() => void) | null = null;

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function sendQueued(sessionId: string, runtime: ProviderRuntimeGateway): Promise<number> {
  const candidate = sessionDraftsDb.listQueuedMessages(sessionId)[0];
  if (!candidate || chatRunRegistry.isProcessing(sessionId)) return 0;
  const message = readQueuedChatMessage(candidate.queuedMessage);
  if (!message) {
    sessionDraftsDb.claimQueuedMessage(candidate);
    sessionDraftsDb.deleteEmptyDraft(candidate.userId, sessionId);
    return 0;
  }
  const result = await runDetachedChatTurn({
    sessionId, userId: candidate.userId, content: message.content,
    options: { ...message.options, attachments: message.attachments },
    turnSource: 'queued',
    onAdmitted: () => sessionDraftsDb.claimQueuedMessage(candidate),
  }, { runtime });
  if (result.deferred) return 0;
  if (!result.started) sessionDraftsDb.claimQueuedMessage(candidate);
  sessionDraftsDb.deleteEmptyDraft(candidate.userId, sessionId);
  return 1;
}

async function sendScheduled(sessionId: string, now: Date, runtime: ProviderRuntimeGateway): Promise<number> {
  const row = scheduledMessagesDb.nextDue(sessionId, now);
  if (!row || chatRunRegistry.blocksCompactionTurn(sessionId)
    || (chatRunRegistry.getRun(sessionId)?.status === 'running' && chatRunRegistry.blocksInterruption(sessionId))) return 0;
  let reason: string | null = null;
  try {
    const result = await runDetachedChatTurn({
      sessionId, userId: row.user_id, content: row.content, options: readOptions(row.options),
      interruptActiveRun: true,
      onAdmitted: () => {
        if (!scheduledMessagesDb.markSent(row.id)) return false;
        announceScheduledMessagesChanged(sessionId);
        return true;
      },
    }, { runtime });
    if (result.deferred) return 0;
    reason = result.error ?? (result.started ? null : 'The session was unavailable when this was due.');
  } catch (error) {
    reason = error instanceof Error ? error.message : 'The scheduled turn failed.';
  }
  if (reason) {
    scheduledMessagesDb.markFailed(row.id, reason);
    announceScheduledMessagesChanged(sessionId);
  }
  return 1;
}

async function sendWaiting(
  sessionId: string, runtime: ProviderRuntimeGateway, isCurrent: () => boolean, now?: Date,
): Promise<number> {
  let sent = 0;
  while (isCurrent() && !chatRunRegistry.blocksCompactionTurn(sessionId)) {
    const queued = await sendQueued(sessionId, runtime);
    if (queued) {
      sent += queued;
      continue;
    }
    // A queued turn under an active lease keeps priority over due messages.
    if (!isCurrent() || sessionDraftsDb.listQueuedMessages(sessionId).length > 0) break;
    const scheduled = await sendScheduled(sessionId, now ?? new Date(), runtime);
    if (!scheduled) break;
    sent += scheduled;
  }
  return sent;
}

/** Drives the due-message source through the same keyed arbiter as the production poll. */
export async function dispatchDueScheduledMessages(runtime: ProviderRuntimeGateway, now?: Date): Promise<number> {
  const counts = await Promise.all(scheduledMessagesDb.dueSessionIds(now ?? new Date()).map((id) =>
    chatRunRegistry.requestSlotPass(id, (sessionId, isCurrent) => sendWaiting(sessionId, runtime, isCurrent, now), contextCompactionService.dispatch)));
  return counts.reduce((sum, count) => sum + count, 0);
}

/** Drives the queued-message source for focused tests and a given session. */
export async function dispatchQueuedMessages(runtime: ProviderRuntimeGateway, sessionId?: string): Promise<number> {
  const counts = await Promise.all(sessionDraftsDb.listQueuedMessages(sessionId).map(({ sessionId: id }) =>
    chatRunRegistry.requestSlotPass(id, (appId) => sendQueued(appId, runtime), contextCompactionService.dispatch)));
  return counts.reduce((sum, count) => sum + count, 0);
}

/** Poll admissions and settled-run admissions both reserve through chatRunRegistry. */
export async function runDispatchPass(runtime: ProviderRuntimeGateway): Promise<void> {
  const now = new Date();
  const ids = new Set([
    ...contextCompactionService.pendingSessionIds(),
    ...sessionDraftsDb.listQueuedMessages().map(({ sessionId }) => sessionId),
    ...scheduledMessagesDb.dueSessionIds(now),
  ]);
  await Promise.all([...ids].map((id) =>
    chatRunRegistry.requestSlotPass(id, (sessionId, isCurrent) => sendWaiting(sessionId, runtime, isCurrent), contextCompactionService.dispatch)));
}

/** Installs queued/scheduled candidates and starts the five-second catch-up poll. */
export function initializeScheduledMessageDispatcher(runtime: ProviderRuntimeGateway): void {
  if (pollTimer) return;
  const poll = () => {
    void runDispatchPass(runtime).catch(() => console.error('[ScheduledMessages] Poll failed'));
  };
  removeSlotSource = chatRunRegistry.installSlotSource(
    contextCompactionService.dispatch,
    (sessionId, isCurrent) => sendWaiting(sessionId, runtime, isCurrent),
    (sessionId) => sessionDraftsDb.listQueuedMessages(sessionId).length > 0
      || !!scheduledMessagesDb.nextDue(sessionId, new Date()),
  );
  pollTimer = setInterval(poll, POLL_INTERVAL_MS);
  pollTimer.unref();
  poll();
}

/** Removes the candidate source and timer during shutdown or isolated tests. */
export function closeScheduledMessageDispatcher(): void {
  removeSlotSource?.();
  removeSlotSource = null;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}
