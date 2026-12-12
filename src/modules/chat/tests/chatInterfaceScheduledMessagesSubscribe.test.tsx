import assert from 'node:assert/strict';

import { act, render, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import { api } from '@/shared/api';
import type { LLMProvider, Project, ProjectSession, ServerEvent } from '@/shared/types';

/**
 * The scheduled-message banner follows the server's `scheduled_messages_changed`
 * frames only because ChatInterface hands the websocket context's `subscribe`
 * to useScheduledMessages (#1546). The hook takes it as an optional second
 * argument, so a call that drops it still type-checks and the hook's own tests
 * still pass, while the banner silently goes back to stale-until-reload. This
 * renders ChatInterface with everything else stubbed to catch exactly that.
 */

const harness = vi.hoisted(() => ({
  sessionId: 'session-a',
  isProcessing: false,
  schedule: vi.fn(async () => true),
  onSwitch: undefined as ((provider: LLMProvider, model: string) => Promise<void>) | undefined,
  onSchedule: undefined as ((date: Date) => Promise<void>) | undefined,
  // The websocket context's own function; ChatInterface must pass this one on, not a stand-in.
  subscribe: (_listener: (event: ServerEvent) => void) => () => {},
  useScheduledMessages: vi.fn((_sessionId: string | null, _subscribe?: unknown) => ({
    scheduledMessages: [],
    schedule: harness.schedule,
    cancel: async () => false,
  })),
}));

vi.mock('@/modules/chat/composer/useScheduledMessages', () => ({
  useScheduledMessages: harness.useScheduledMessages,
}));
vi.mock('@/shared/selectedProvider', () => ({ writeSelectedProvider: vi.fn() }));
vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ subscribe: harness.subscribe }),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useProcessingSessions: () => new Map(),
  useSessionProtectionActions: () => ({
    markSessionProcessing: () => {},
    markSessionIdle: () => {},
    markSessionBackground: () => {},
    getSessionActivity: () => null,
  }),
}));
vi.mock('@/modules/task-master', () => ({
  useTasksSettings: () => ({ tasksEnabled: false, isTaskMasterInstalled: false }),
}));
vi.mock('@/modules/command-palette', () => ({ usePaletteOpsRegister: () => {} }));
vi.mock('@/modules/chat/hooks/useChatProviderState', () => ({
  useChatProviderState: () => ({ provider: 'claude', setProvider: () => {}, pendingPermissionRequests: [] }),
}));
vi.mock('@/modules/chat/hooks/useChatSessionState', () => ({
  useChatSessionState: () => ({
    chatMessages: [],
    currentSessionId: harness.sessionId,
    isProcessing: harness.isProcessing,
    setTokenBudget: () => {},
    setCurrentSessionId: () => {},
    requestLatestMessages: async () => {},
  }),
}));
vi.mock('@/modules/chat/hooks/useChatRealtimeHandlers', () => ({ useChatRealtimeHandlers: () => {} }));
vi.mock('@/modules/chat/hooks/useChatComposerState', () => ({
  useChatComposerState: () => ({ input: 'for the routed chat', setInput: () => {}, textareaRef: { current: null },
    submitDraftAction: (action: (text: string) => Promise<boolean>) => action('for the routed chat'),
  }),
}));
vi.mock('@/modules/chat/hooks/useSessionStore', () => ({ useSessionStore: () => ({}) }));
vi.mock('@/modules/chat/transcript/ChatMessagesPane', () => ({ default: () => null }));
vi.mock('@/modules/chat/composer/ChatComposer', () => ({
  default: ({ compaction, onScheduleMessage, onSwitchProvider }: {
    compaction?: { operation?: { phase: string } };
    onSwitchProvider: typeof harness.onSwitch;
    onScheduleMessage: (date: Date) => Promise<void>;
  }) => {
    harness.onSwitch = onSwitchProvider;
    harness.onSchedule = onScheduleMessage;
    return <span>{compaction?.operation?.phase}</span>;
  },
}));
vi.mock('@/modules/chat/modals/CommandResultModal', () => ({ default: () => null }));

const { default: ChatInterface } = await import('@/modules/chat/ChatInterface');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/work/repo', path: '/work/repo' };
const session: ProjectSession = { id: harness.sessionId, provider: 'claude' };

test('ChatInterface gives useScheduledMessages the websocket subscribe, so the banner stays live', () => {
  render(
    <ChatInterface
      isActive
      selectedProject={project}
      selectedSession={session}
      ws={null}
      sendMessage={() => {}}
    />,
  );

  const calls = harness.useScheduledMessages.mock.calls;
  assert.ok(calls.length > 0, 'ChatInterface no longer reads the scheduled list through useScheduledMessages');
  for (const [sessionId, subscribe] of calls) {
    assert.equal(sessionId, harness.sessionId);
    assert.equal(
      subscribe,
      harness.subscribe,
      'useScheduledMessages must get the websocket context\'s subscribe, or scheduled_messages_changed is never heard',
    );
  }
});

test('ChatInterface loads post status for a processing session and refreshes when it settles', async () => {
  const details = vi.spyOn(api, 'sessionDetails').mockImplementation(async (id) => new Response(JSON.stringify({
    data: { compaction: { operation: { phase: harness.isProcessing
      ? id === session.id ? 'post_pending' : 'post_ready' : 'completed' } } },
  })));
  const chat = (selectedSession: ProjectSession) => (
    <ChatInterface isActive selectedProject={project} selectedSession={selectedSession} ws={null} sendMessage={() => {}} />
  );
  harness.isProcessing = true;
  const view = render(chat(session));
  try {
    await view.findByText('post_pending');
    const otherSession = { ...session, id: 'session-b' };
    view.rerender(chat(otherSession));
    await view.findByText('post_ready');
    harness.isProcessing = false;
    view.rerender(chat(otherSession));
    await view.findByText('completed');
    await waitFor(() => assert.deepEqual(details.mock.calls.map(([id]) => id), [session.id, otherSession.id, otherSession.id]));
  } finally {
    view.unmount();
    harness.isProcessing = false;
    details.mockRestore();
  }
});

test('scheduling during a route switch cannot use the previous chat', async () => {
  harness.schedule.mockClear();
  const { rerender } = render(<ChatInterface isActive selectedProject={project}
    selectedSession={session} routeSessionId="session-b" ws={null} sendMessage={() => {}} />);
  assert.equal(harness.useScheduledMessages.mock.calls.at(-1)?.[0], null);
  await act(async () => { await harness.onSchedule!(new Date('2030-01-01')); });
  assert.equal(harness.schedule.mock.calls.length, 0);
  rerender(<ChatInterface isActive selectedProject={project}
    selectedSession={{ ...session, id: 'session-b' }} routeSessionId="session-b" ws={null} sendMessage={() => {}} />);
  await act(async () => { await harness.onSchedule!(new Date('2030-01-01')); });
  assert.equal(harness.schedule.mock.calls.length, 1);
  assert.equal(harness.useScheduledMessages.mock.calls.at(-1)?.[0], 'session-b');
});

test('switching provider waits for the routed session and targets its id', async () => {
  const switchProvider = vi.spyOn(api, 'switchSessionProvider').mockImplementation(async () => new Response('{}'));
  const chat = (selectedSession: ProjectSession) => (
    <ChatInterface isActive selectedProject={project} selectedSession={selectedSession}
      routeSessionId="session-b" ws={null} sendMessage={() => {}} />
  );
  const view = render(chat(session));
  try {
    await act(async () => { await harness.onSwitch?.('codex', 'gpt-6.1-sol'); });
    assert.equal(switchProvider.mock.calls.length, 0);
    view.rerender(chat({ ...session, id: 'session-b' }));
    await act(async () => { await harness.onSwitch!('codex', 'gpt-6.1-sol'); });
    assert.deepEqual(switchProvider.mock.calls, [['session-b', { provider: 'codex', model: 'gpt-6.1-sol' }]]);
  } finally {
    view.unmount();
    switchProvider.mockRestore();
    localStorage.removeItem('permissionMode-session-b');
  }
});
