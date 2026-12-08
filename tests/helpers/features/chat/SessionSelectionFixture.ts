import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { testDate } from '@test/helpers/testClock';
import { within } from '@testing-library/dom';
import { Menu } from 'obsidian';

import type { ConversationMeta } from '@/core/types';
import { SessionBrowser } from '@/features/chat/session-manager/SessionBrowser';

export type MockMenu = {
  items: Array<{ title: string; icon: string; disabled: boolean; clickHandler: (() => void) | null }>;
};

export function lastMenu(): MockMenu {
  return (Menu as unknown as { instances: MockMenu[] }).instances.at(-1)!;
}

export function session(id: string, title: string, extra: Partial<ConversationMeta> = {}): ConversationMeta {
  return {
    id, providerId: 'claude', title,
    createdAt: testDate({ days: -3 }).getTime(), lastActivityAt: testDate({ days: -1 }).getTime(), ...extra,
  };
}

export function selectedCount(container: HTMLElement): number {
  return within(container).queryAllByText('Selected').length;
}

export const conversations = [
  session('alpha', 'Alpha session'),
  session('beta', 'Beta session'),
  session('gamma', 'Gamma session'),
  session('running', 'Running session'),
  session('pinned', 'Pinned session', { isPinned: true }),
  session('pinned-too', 'Second pinned session', { isPinned: true }),
];

export async function renderList() {
  const { plugin, lifecycle } = await createSessionBrowserHost({ conversations: structuredClone(conversations) });
  const onSetConversationsPinned = vi.spyOn(lifecycle, 'setPinned');
  const onSetConversationsArchived = vi.spyOn(lifecycle, 'archive');
  const controller = new SessionBrowser({
    plugin,
    getCurrentConversationId: () => null,
    getTitleGenerationService: () => null,
    onListChanged: () => undefined,
  });
  onTestFinished(() => controller.dispose());
  const container = document.createElement('div');
  document.body.append(container);
  const onSelectConversation = vi.fn().mockResolvedValue(undefined);
  const render = (): void => controller.renderHistoryDropdown(container, {
    onSelectConversation,
    onRerender: render,
    showMetadataPopover: true,
    sessionActionMode: 'active',
    getConversationStatus: id => ({
      openState: 'closed',
      isRunning: id === 'running',
    }),
  });
  render();
  const button = (name: string): HTMLElement => within(container).getByRole('button', {
    name: new RegExp(`^${name}`),
  });
  return {
    container, button, onSelectConversation, onSetConversationsArchived, onSetConversationsPinned,
  };
}
