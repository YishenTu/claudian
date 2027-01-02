import type { App } from 'obsidian';

import type { TabId } from '@/features/chat/ChatFeatureHost';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { DraftLifecycle } from '@/features/chat/tabs/DraftLifecycle';
import { type DraftRequest, linkedContentExists } from '@/features/chat/tabs/draftSeed';
import type { NavigationRequestCheck, TabConversationNavigation } from '@/features/chat/tabs/TabConversationNavigation';
import type { TabIdentity } from '@/features/chat/tabs/TabIdentity';
import { commitProvisionalTab } from '@/features/chat/tabs/TabLifecycle';
import type { AssembledTabRuntime, DraftSeed, TabMembershipView } from '@/features/chat/tabs/types';

/** Manager-owned operations the slot drives and revalidates after every await. */
export interface ViewerSlotHost {
  readonly app: Pick<App, 'vault'>;
  readonly membership: TabMembershipView;
  /** The manager's navigation queue; slot requests supersede and are superseded by its opens. */
  readonly navigation: TabConversationNavigation;
  readonly drafts: DraftLifecycle;
  createPreview(target: DraftRequest | { kind: 'conversation'; id: string }): Promise<AssembledTabRuntime | null>;
  switchToTab(tabId: TabId): Promise<void>;
  closeTab(tabId: TabId): Promise<boolean>;
  discardTab(tabId: TabId): Promise<boolean>;
  /** Rebinds a preview, leaving its unsent text with the session it showed. */
  rebind(tab: AssembledTabRuntime, conversationId: string, isCurrent: NavigationRequestCheck): Promise<AssembledTabRuntime | null>;
  /** Unloads a narrow tab to its identity; its session keeps running unattached. */
  unloadTab(tab: AssembledTabRuntime): Promise<void>;
  /** Closes a preview and then activates the narrow tab that takes over its session. */
  handOver(tabId: TabId, successorId: TabId): Promise<boolean>;
}

export interface ViewerSlotRequest {
  /** The tab whose command issued the request; the request lapses once it stops being live. */
  sourceTab?: AssembledTabRuntime | null;
  /** Further validity the request keeps through the destination's assembly and hydration. */
  isValid?: () => boolean;
}

/**
 * The wide layout's single replaceable preview. Tabs are a narrow-layout concept: entering wide
 * unloads every tab (the pool keeps each session; an unloaded blank tab holds its draft), wide
 * navigation only rebinds or replaces the preview, and leaving wide hands the shown session
 * back to its narrow tab or turns the preview into one.
 */
export class ViewerSlot {
  /** Counts layout requests. Entering waits for a running release, and only the newest request may act after it. */
  #layoutRevision = 0;

  constructor(private readonly host: ViewerSlotHost) {}

  /** Shows a session: its live owner elsewhere or a preview already showing it, otherwise the preview. */
  async show(conversationId: string, request: ViewerSlotRequest = {}): Promise<void> {
    const { isValid = () => true } = request;
    await this.host.navigation.enqueue(request.sourceTab ?? null, async (isCurrent) => {
      await this.#show(conversationId, () => isCurrent() && isValid());
    });
  }

  /**
   * Replaces the preview with a blank draft. Linked content, project and chat mode are independent.
   * The project is validated when the draft creates its Conversation.
   */
  async startDraft(seed: DraftSeed = {}): Promise<AssembledTabRuntime | null> {
    this.#assertLinkedContentExists(seed.linkedContentPath);

    // New only needs the source for its seed. Superseding a pending preview can itself close that source.
    return await this.host.navigation.enqueue(null, isCurrent => this.#startDraft(isCurrent, seed)) ?? null;
  }

  /**
   * Enters the wide layout: unloads every narrow tab, then shows the
   * selected tab's session in the preview (a blank tab's held draft, or a new one it adopts).
   * Without an explicit `selected`, the selection is read after any in-flight release settles. A
   * newer enter or release replaces a request still waiting for that.
   * A new session selection can supersede entry. A resize back to compact lets an entry already
   * unloading tabs finish so release can hand the same session and focus back to its owner.
   */
  async enter(selected?: Readonly<TabIdentity> | null): Promise<void> {
    const revision = ++this.#layoutRevision;
    await this.host.navigation.awaitFence().catch(() => undefined);
    if (revision !== this.#layoutRevision) return;
    const target = selected === undefined ? this.#activeIdentity() : selected;
    if (target?.lifecycleState === 'provisional') return;
    const selection = target ? { id: target.id, conversationId: target.conversationId } : null;
    await this.host.navigation.enqueue(null, async (isCurrent) => {
      const { membership, drafts } = this.host;
      const restoreFocus = this.host.navigation.captureComposerFocus('resize');
      for (const tab of membership.getAllTabs()) {
        if (tab.lifecycleState !== 'open' || !membership.isTabAlive(tab)) continue;
        await this.host.unloadTab(tab);
      }
      if (!isCurrent()) return;
      if (selection?.conversationId) {
        await this.#show(selection.conversationId, isCurrent);
      } else {
        const saved = selection ? membership.getIdentity(selection.id) : null;
        const held = saved && drafts.compactRuntime(saved.id);
        const request: DraftRequest = held
          ? { kind: 'resume', sessionKey: held.sessionKey }
          : { kind: 'new', draftModel: saved?.draftModel ?? undefined, draftProfile: saved?.draftProfile, providerId: saved?.providerId };
        const draft = await this.presentDraft(request, isCurrent);
        if (saved && draft && !held && membership.isTabAlive(saved) && !membership.getTab(saved.id)) {
          drafts.holdCompact(saved.id, draft);
        }
      }
      if (isCurrent()) restoreFocus?.(this.#activePreview());
    }, 'finish');
  }

  /**
   * Leaves the wide layout: the shown session returns to its narrow tab, or the preview becomes
   * one; other previews close, and the view always ends with a live tab. Overlapping calls share
   * one cleanup, which fences navigation.
   */
  async release(): Promise<void> {
    if (this.host.membership.isDestroyed()) return;
    this.#layoutRevision += 1;
    await this.host.navigation.fence(async () => {
      const { membership, drafts } = this.host;
      drafts.retireWideDraft();
      const active = this.#activePreview();
      const narrowTab = active ? drafts.compactOwner(active.session.runtime) : null;
      if (active && narrowTab) {
        const restoreFocus = this.host.navigation.captureComposerFocus('resize', active);
        await this.host.handOver(active.id, narrowTab.id);
        restoreFocus?.(membership.getTab(narrowTab.id));
      } else if (active) {
        commitProvisionalTab(active);
      }
      await this.#closePreviews(null);
      if (membership.isDestroyed() || this.#hasLivePresentation()) return;
      // An interrupted entry may have unloaded the active tab before showing anything.
      const fallback = membership.getActiveTabId()
        ?? membership.getRetainedActiveTabId()
        ?? membership.getTabIdentities()[0]?.id;
      if (fallback) await this.host.switchToTab(fallback);
    });
  }

  async #show(conversationId: string, isCurrent: NavigationRequestCheck): Promise<void> {
    const { host } = this;
    const { membership } = host;
    if (await host.navigation.focusOwner(conversationId, isCurrent, { previewsOnly: true }) || !isCurrent()) return;

    const preview = this.#livePreviews()[0];
    if (preview) {
      const switched = await host.rebind(preview, conversationId, isCurrent);
      if (switched && membership.isTabAlive(switched)) {
        await host.switchToTab(switched.id);
        return;
      }
      if (!isCurrent()) return;
    }

    // Selections never rebind a narrow tab: when no preview can show the session, create one.
    const createdTab = await host.createPreview({ kind: 'conversation', id: conversationId });
    if (!isCurrent() && createdTab) await this.#discardUnowned(createdTab, conversationId);
  }

  /** Interactive New may resume a matching draft and refresh the active note link. */
  async #startDraft(isCurrent: NavigationRequestCheck, seed: DraftSeed): Promise<AssembledTabRuntime | null> {
    const { linkedContentPath, projectId, taskFolderPath } = seed;
    this.#assertLinkedContentExists(linkedContentPath);
    const matchesSeed = (runtime: ChatSessionRuntime): boolean => {
      const { conversationController, linkedContentController } = runtime.model;
      const context = conversationController.context;
      if (context.projectId !== projectId || context.chatRole !== seed.chatRole
        || context.taskFolderPath !== taskFolderPath) return false;
      if (linkedContentPath === undefined) return taskFolderPath === undefined || context.phase === 'editable';
      // An Experimental Chat started from a note inserts a mention, not a persistent link.
      if (seed.chatRole || context.phase !== 'editable') return false;
      const link = linkedContentController.getSnapshot();
      return link.mode === 'explicit-draft' && link.path === linkedContentPath;
    };
    const active = this.#activePreview();
    // The shown blank draft already is the new session.
    if (active && !active.conversationId && matchesSeed(active.session.runtime)) {
      if (linkedContentPath === undefined) active.linkedContent.reopenAutoDraft();
      return active;
    }
    const held = this.host.drafts.wideDraft;
    const request: DraftRequest = held && matchesSeed(held)
      ? { kind: 'resume', sessionKey: held.sessionKey, relink: linkedContentPath === undefined ? 'active-note' : undefined }
      : { kind: 'new', seed };
    return this.presentDraft(request, isCurrent);
  }

  /** Runs inside the navigation queue. An interrupted resume keeps its hold until its successor is admitted. */
  async presentDraft(request: DraftRequest, isCurrent: NavigationRequestCheck): Promise<AssembledTabRuntime | null> {
    const { drafts, membership } = this.host;
    const tab = await this.host.createPreview(request);
    if (!tab) throw new Error('Failed to create a provisional chat tab');
    const previous = this.#livePreviews().filter(preview => preview !== tab);
    if (!isCurrent() || membership.getActiveTabId() !== tab.id) {
      if (!membership.isTabAlive(tab)) return null;
      if (!tab.session.isUserClaimed && !tab.conversationId) {
        await this.#rollbackDraft(tab, previous[0]);
        return null;
      }
    } else {
      try {
        if (request.kind === 'resume' && request.relink) tab.linkedContent.reopenAutoDraft();
      } catch (error) {
        await this.#rollbackDraft(tab, previous[0]);
        throw error;
      }
    }
    drafts.resumePreview(tab);
    for (const preview of previous) drafts.leaveSession(preview);
    await this.#closePreviews(tab.id);
    return tab;
  }

  async #rollbackDraft(tab: AssembledTabRuntime, previous?: AssembledTabRuntime): Promise<void> {
    // Closing an active preview would create a second blank replacement.
    if (previous) {
      await this.host.handOver(tab.id, previous.id);
    } else {
      await this.host.discardTab(tab.id);
    }
  }

  #hasLivePresentation(): boolean {
    const { membership } = this.host;
    const activeId = membership.getActiveTabId();
    const active = activeId ? membership.getTab(activeId) : null;
    return !!active && membership.isTabAlive(active);
  }

  #activeIdentity(): Readonly<TabIdentity> | null {
    const { membership } = this.host;
    const activeId = membership.getActiveTabId();
    return activeId ? membership.getIdentity(activeId) : null;
  }

  #activePreview(): AssembledTabRuntime | null {
    const { membership } = this.host;
    const activeId = membership.getActiveTabId();
    const active = activeId ? membership.getTab(activeId) : null;
    return active && membership.isTabAlive(active) && active.lifecycleState === 'provisional' ? active : null;
  }

  #livePreviews(): AssembledTabRuntime[] {
    const { membership } = this.host;
    return membership.getAllTabs()
      .filter(tab => membership.isTabAlive(tab) && tab.lifecycleState === 'provisional');
  }

  async #closePreviews(keptTabId: TabId | null): Promise<void> {
    const { membership } = this.host;
    const previewIds = membership.getAllTabs()
      .filter(tab => tab.lifecycleState === 'provisional' && tab.id !== keptTabId)
      .map(tab => tab.id);
    for (const tabId of previewIds) {
      const tab = membership.getTab(tabId);
      if (!tab || !membership.isTabAlive(tab) || tab.lifecycleState !== 'provisional') continue;
      if (await this.host.closeTab(tabId)) continue;
      const refused = membership.getTab(tabId);
      if (refused && membership.isTabAlive(refused)) commitProvisionalTab(refused);
    }
  }

  /** Removes a preview a superseded request created, unless the user already claimed it. */
  async #discardUnowned(tab: AssembledTabRuntime, conversationId: string | null): Promise<void> {
    if (
      this.host.membership.getTab(tab.id) === tab
      && tab.conversationId === conversationId
      && !tab.session.isUserClaimed
    ) {
      await this.host.discardTab(tab.id);
    }
  }

  #assertLinkedContentExists(contentPath: string | undefined): void {
    if (contentPath !== undefined && !linkedContentExists(this.host.app, contentPath)) {
      throw new Error('Linked content is no longer available');
    }
  }
}
