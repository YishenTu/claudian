import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createProjectsFake } from '@test/helpers/features/chat/ProjectsFake';
import { App, TFile, TFolder } from 'obsidian';

import { DEFAULT_CLAUDIAN_SETTINGS } from '@/app/settings/defaultSettings';
import type { ProjectRecord } from '@/core/types';
import {
  type ChatContextPlacement, ChatContextPresenter, type ChatContextPresenterDeps,
} from '@/features/chat/chat-context/ChatContextPresenter';
import { LinkedContentController, LinkedContentPickerSource } from '@/features/chat/linked-content';

type ComposerContext = ChatContextPresenterDeps['conversation']['context'];

/** One chat's context row over its real linked content, outside any tab. Vault entries can be edited in place. */
export function createChatContextHarness(options: {
  entries?: ReadonlyArray<TFile | TFolder>;
  projects?: ProjectRecord[];
  context?: ComposerContext;
  placement?: ChatContextPlacement;
} = {}) {
  const entries = new Map((options.entries ?? []).map(entry => [entry.path, entry]));
  const app = new App();
  app.vault.getAbstractFileByPath = path => entries.get(path) ?? null;
  const filesOf = <T extends TFile | TFolder>(type: new () => T): T[] =>
    [...entries.values()].filter((entry): entry is T => entry instanceof type);
  const linkedContent = new LinkedContentController({
    app,
    isSupported: () => !context.chatRole,
    getExcludedTags: () => [],
  });
  const projects = createProjectsFake(options.projects ?? []);
  let context: ComposerContext = options.context ?? { projectId: undefined, phase: 'editable' };
  const footerEl = document.body.createDiv();
  const presenter = new ChatContextPresenter({
    plugin: {
      app, projects, settings: { ...DEFAULT_CLAUDIAN_SETTINGS },
      getConversationSummary: id => conversationRecord(id),
      get conversationLifecycle(): never { throw new Error('The presenter harness models drafts, which never move a session'); },
    },
    conversation: {
      get context() { return context; },
      async retryPendingContext() { return false; },
      selectProject(projectId) {
        if (context.phase === 'editable') context = { ...context, projectId: projectId ?? undefined };
      },
    },
    linkedContent,
    pickerSource: new LinkedContentPickerSource({
      getCachedVaultFiles: () => filesOf(TFile),
      getCachedVaultFolders: () => filesOf(TFolder),
    }),
    getConversationId: () => null,
    rowEl: footerEl.createDiv(),
    footerEl,
    onChanged: () => undefined,
  });
  presenter.setPlacement(options.placement ?? { kind: 'footer' });
  onTestFinished(() => {
    presenter.destroy();
    linkedContent.destroy();
    footerEl.remove();
  });
  return { app, entries, footerEl, linkedContent, presenter, projects };
}
