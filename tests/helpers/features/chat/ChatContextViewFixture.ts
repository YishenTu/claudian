import { createHarness as createExecutionHarness } from '@test/helpers/ChatExecutionHarness';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { createClaudianView } from '@test/helpers/features/chat/ClaudianViewHarness';
import { conversationRecord } from '@test/helpers/features/chat/ConversationFixture';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { createSessionBrowserHost } from '@test/helpers/features/chat/SessionBrowserTestHarness';
import { createFile, createFolder } from '@test/helpers/vaultEntries';
import type { TFile, TFolder } from 'obsidian';

import { ChatModelSelectionCoordinator } from '@/app/settings/ChatModelSelectionCoordinator';
import type { ChatMembership, ClaudianSettings, Conversation, ConversationMeta } from '@/core/types';
import type { ChatViewHost } from '@/features/chat/ChatFeatureHost';
import type { ClaudianView } from '@/features/chat/ClaudianView';
import { SessionMessagingService } from '@/features/chat/session-messaging/SessionMessagingService';
import type { TabManager } from '@/features/chat/tabs/TabManager';
import { ChatViewPublisher } from '@/features/chat/workspace/ChatViewPublisher';

export const WIDE = 720;
export const NARROW = 380;

export type ContextChat = Conversation & ConversationMeta;

export function chat(id: string, overrides: Partial<Conversation> = {}): ContextChat {
  return { ...conversationRecord(id, overrides) };
}

export function member(orchestratorId: string, role: 'orchestrator' | 'worker', taskFolderPath?: string): ChatMembership {
  return { phase: 'ready', role, orchestratorId, ...(taskFolderPath ? { taskFolderPath } : {}) };
}

/** Files by path; every parent folder is created with its children, as the vault tree has them. */
export function vaultTree(paths: readonly string[]): Array<TFile | TFolder> {
  const folders = new Map<string, TFolder>();
  const entries: Array<TFile | TFolder> = [];
  const folderAt = (path: string): TFolder => {
    let folder = folders.get(path);
    if (!folder) {
      folder = createFolder(path);
      folder.children = [];
      folders.set(path, folder);
      entries.push(folder);
      const parent = path.split('/').slice(0, -1).join('/');
      if (parent) folderAt(parent).children.push(folder);
    }
    return folder;
  };
  for (const path of paths) {
    const file = createFile(path);
    const parent = path.split('/').slice(0, -1).join('/');
    if (parent) folderAt(parent).children.push(file);
    entries.push(file);
  }
  return entries;
}

/** A real view over the real tab, settings, publication and lifecycle owners. */
export async function openContextView(options: {
  width?: number;
  settings?: Partial<ClaudianSettings>;
  chats?: ContextChat[];
  files?: readonly string[];
  /** The note open in the editor; `openNote` changes it. */
  activeFile?: string;
  /** The vault's resolved links: source path to linked paths. */
  links?: Record<string, readonly string[]>;
} = {}) {
  const chats = options.chats ?? [];
  const views: ClaudianView[] = [];
  const publisher = new ChatViewPublisher({
    views: { getAllViews: () => views as unknown as ChatViewHost[] },
    zenMode: { reconcile() {} }, appearance: { reconcile() {} }, inactiveSessions: { request() {} },
    hasLoadedAllSessionMetadata: () => true,
  });
  const fixture = await createFeatureHostFixture({
    settings: { restoreTabsOnStartup: true, enableAutoTitleGeneration: false, expandedProjectIds: ['launch'], ...options.settings },
    afterPublish: (settings, previous) => publisher.publishSettings(settings, previous),
  });
  const find = (id: string) => chats.find(record => record.id === id) ?? null;
  const projects = createProjectsFake([
    projectRecord({ id: 'launch', name: 'Launch', color: 'green' }), projectRecord({ id: 'ops', name: 'Ops' }),
  ]);
  const { plugin, store } = await createSessionBrowserHost({
    onSessionStatusChanged: () => publisher.notifySessionStatusChanged(),
    store: {
      setConversationsPlacement: vi.fn(async (ids, placement) => {
        for (const id of ids) {
          const record = find(id);
          if (record) Object.assign(record, placement, 'projectId' in placement ? { projectId: placement.projectId ?? undefined } : {});
        }
        publisher.notifyConversationListChanged();
      }),
    },
    host: {
      fixture,
      projects,
      chatModelSelection: new ChatModelSelectionCoordinator(fixture.coordinator),
      executionPersistence: createExecutionHarness().repository,
      getConversationList: () => chats,
      getConversationById: async id => find(id),
      getConversationMetadata: find,
      getConversationSummary: find,
      ensureConversationMetadataLoaded: async () => undefined,
      updateConversation: async (id, updates) => { Object.assign(find(id)!, updates); },
      registerZenModeSource: () => () => undefined,
      getAllViews: () => views as unknown as ChatViewHost[],
    },
  });
  const messaging = new SessionMessagingService({ getHost: () => plugin, getActiveConversationId: () => null, refreshModelControls: () => undefined });
  plugin.bindSessionTools = id => messaging.bindSessionTools(id);
  const entries = vaultTree(options.files ?? []);
  plugin.app.vault.getAllLoadedFiles = () => entries;
  plugin.app.metadataCache.resolvedLinks = Object.fromEntries(Object.entries(options.links ?? {})
    .map(([source, targets]) => [source, Object.fromEntries(targets.map(target => [target, 1]))]));

  plugin.app.workspace.iterateRootLeaves = () => undefined;
  const fileAt = (path: string | undefined) => entries.find((entry): entry is TFile => entry.path === path && !('children' in entry)) ?? null;
  let activeFile = fileAt(options.activeFile);
  plugin.app.workspace.getActiveFile = () => activeFile;

  const contentEl = document.body.createDiv();
  const setWidth = (width: number): DOMRect => {
    const contentRect = new DOMRect(0, 0, width, 0);
    contentEl.getBoundingClientRect = () => contentRect;
    return contentRect;
  };
  setWidth(options.width ?? NARROW);
  const view = await createClaudianView({ host: plugin, contentEl });
  view.load();
  views.push(view);
  await view.onOpen();
  await view.setState({}, { history: false });
  const manager = view.getTabManager() as TabManager;
  onTestFinished(async () => {
    await view.onClose();
    view.unload();
    messaging.dispose();
  });

  const context = () => manager.getActiveTab()!.controllers.conversationController.context;
  return {
    view, manager, plugin, fixture, store, projects, chats, contentEl, context, publisher, entries,
    panel: () => contentEl.querySelector<HTMLElement>('.claudian-chat-panel')!,
    sidebar: () => contentEl.querySelector<HTMLElement>('.claudian-session-sidebar')!,
    welcome: () => manager.getActiveTab()!.dom.welcomeEl!,
    openNote: (path: string | undefined) => {
      activeFile = fileAt(path);
      plugin.app.workspace.trigger('file-open', activeFile);
    },
    open: async (id: string) => {
      await view.openSession(id);
    },
    resize: async (width: number) => {
      const contentRect = setWidth(width);
      const settled = vi.spyOn(manager.viewerSlot, contentEl.classList.contains('claudian-wide-session-layout') ? 'release' : 'enter');
      triggerResize(contentEl, { contentRect, borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] });
      await settled.mock.results[0]?.value;
      settled.mockRestore();
      // The layout publishes compact in the continuation of the viewer's release.
      await Promise.resolve();
    },
  };
}
