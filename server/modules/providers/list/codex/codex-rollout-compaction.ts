import { createHash } from 'node:crypto';

import type { AnyRecord, ContextCompaction } from '@/shared/index.js';
import { compactionPostStatus, createNormalizedMessage } from '@/shared/utils.js';

/** Codex's history and runtime collapse the legacy event and disk marker into one boundary. */
export function createCodexCompactionReader() {
  let previous: { type: string; paired: boolean } | null = null;
  return (entry: AnyRecord): string | null => {
    const event = entry.type === 'event_msg' ? entry.payload?.type : null;
    if (entry.type === 'turn_context' || ['task_started', 'task_complete', 'user_message'].includes(event)) previous = null;
    const type = entry.type === 'compacted' ? 'compacted' : event === 'context_compacted' ? 'legacy' : null;
    if (!type) return null;
    if (previous && previous.type !== type && !previous.paired) {
      previous.paired = true;
      return null;
    }
    previous = { type, paired: false };
    return createHash('sha256').update(JSON.stringify(entry)).digest('hex');
  };
}

/** Codex history and runtime project the same boundary and optional managed delivery status. */
export function codexCompactMessage(
  sessionId: string | null, key: string, timestamp: string, operation?: ContextCompaction,
) {
  const id = operation?.id ?? `codex-compact-${key}`;
  return createNormalizedMessage({
    id, kind: 'text', role: 'assistant', content: 'Context compacted', sessionId, timestamp, provider: 'codex',
    compact: {
      id, phase: 'done', trigger: operation?.trigger ?? 'auto', source: 'codex.rollout',
      ...(operation ? { postHookStatus: compactionPostStatus(operation), error: operation.code } : {}),
    },
  });
}
