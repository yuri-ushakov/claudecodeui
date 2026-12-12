import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import WorkspaceTabs from '@/modules/project-workspace/WorkspaceTabs';

vi.mock('@/modules/plugins', () => ({
  PluginIcon: () => null,
  usePlugins: () => ({
    plugins: [
      { name: 'web-terminal', enabled: true, displayName: 'Integrated Terminal', tabOrder: 2 },
      { name: 'hq-schedules', enabled: true, displayName: 'Расписания', tabOrder: 1 },
    ],
  }),
}));

test('manifest slots survive localization and private plugins keep their own labels', async () => {
  const previous = i18n.language;
  await i18n.changeLanguage('ko');
  try {
    const view = render(<WorkspaceTabs activeTab="chat" setActiveTab={() => {}}
      shouldShowTasksTab={false} shouldShowBrowserTab={false} />);
    const tabs = view.getAllByRole('tab');
    assert.deepEqual(tabs.slice(1, 3).map((tab) => tab.getAttribute('aria-label')), ['Расписания', '터미널']);
  } finally {
    await i18n.changeLanguage(previous);
  }
});
