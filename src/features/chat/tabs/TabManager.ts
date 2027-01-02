import { randomUUID } from 'node:crypto';

import { Notice } from 'obsidian';

import { type AppTabManagerState, normalizeTabLabel, type TabGroup } from '@/core/bootstrap/tabManagerState';
import type { ProviderId } from '@/core/providers/types';
import type { ProjectColor } from '@/core/types';
import type { ChatFeatureHost, NewChatKind, TabId } from '@/features/chat/ChatFeatureHost';
import type { ResolvedDraftOptions } from '@/features/chat/session-messaging/sessionOptionResolution';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import { SessionAlreadyAttached, type SessionRevealOptions } from '@/features/chat/sessions/SessionRuntimePool';
import type { TabBarItem, TabManagerInterface, TabManagerViewHost } from '@/features/chat/tabs/ChatTab';
import { DraftLifecycle } from '@/features/chat/tabs/DraftLifecycle';
import { type DraftRequest, inheritedDraftSeed } from '@/features/chat/tabs/draftSeed';
import type { ForkTargetHost } from '@/features/chat/tabs/forking/ForkTarget';
import { TabActivation } from '@/features/chat/tabs/TabActivation';
import { TabClosePolicy, throwCollectedErrors } from '@/features/chat/tabs/TabClosePolicy';
import { TabCommandDiscovery } from '@/features/chat/tabs/TabCommandDiscovery';
import {
  type OpenConversationOptions,
  TabConversationNavigation,
  type TabPlacement,
} from '@/features/chat/tabs/TabConversationNavigation';
import {
  createTabIdentity,
  generateTabId,
  resolveBlankTabReselection,
  type TabIdentity,
} from '@/features/chat/tabs/TabIdentity';
import {
  activateTab,
  commitProvisionalTab,
  deactivateTab,
  destroyTab,
  drainTabForShutdownSnapshot,
  getTabTitle,
} from '@/features/chat/tabs/TabLifecycle';
import { TabMembership } from '@/features/chat/tabs/TabMembership';
import { onProviderAvailabilityChanged } from '@/features/chat/tabs/tabProviderLifecycle';
import { TabProviderPresence } from '@/features/chat/tabs/TabProviderPresence';
import { createTabRuntimeCallbacks, type TabRuntimeCallbackHost } from '@/features/chat/tabs/TabRuntimeCallbacks';
import { createTabRuntime } from '@/features/chat/tabs/TabRuntimeFactory';
import type {
  AssembledTabRuntime,
  DraftSeed,
  TabLayoutPolicy,
  TabManagerCallbacks,
} from '@/features/chat/tabs/types';
import { ViewerSlot } from '@/features/chat/tabs/ViewerSlot';
import { t } from '@/i18n/i18n';
import type { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

type CreateTabOptions = Omit<Extract<DraftRequest, { kind: 'new' }>, 'kind'> & { activate?: boolean };

type NewConversationRequest =
  | { kind: 'new-tab' }
  | { kind: 'new-chat'; chatKind: NewChatKind }
  | { kind: 'replace'; seed: DraftSeed }
  | { kind: 'command'; sourceTab?: AssembledTabRuntime; chatKind?: NewChatKind };

type AdmissionOptions = {
  activate?: boolean;
  lifecycleState?: Extract<AssembledTabRuntime['lifecycleState'], 'provisional' | 'open'>;
  draft?: DraftRequest;
  placement?: TabPlacement;
};

/** In the narrow layout a saved preview of a session that has a narrow tab returns to that tab. */
function returnPreviewToNarrowTab(state: AppTabManagerState): AppTabManagerState {
  const preview = state.openTabs.find(tab => tab.preview);
  const narrowTab = preview?.conversationId
    ? state.openTabs.find(tab => tab !== preview && tab.conversationId === preview.conversationId)
    : undefined;
  if (!narrowTab) return state;
  return { ...state, openTabs: state.openTabs.filter(tab => tab !== preview), activeTabId: narrowTab.tabId };
}

/** New groups rotate through the colors no tab state uses, so a fresh tint never reads as a status. */
const AUTOMATIC_GROUP_COLORS: readonly ProjectColor[] = ['blue', 'purple', 'pink', 'gray'];

/**
 * TabManager orchestrates tab admission, restoration, and shutdown. Per-tab state lives in
 * `membership`; activation, close policy, and runtime event translation have their own owners.
 */
export class TabManager implements TabManagerInterface {
  private plugin: ChatFeatureHost;
  private containerEl: HTMLElement;
  private view: TabManagerViewHost;

  /** The single owner of per-tab state; collaborators read it as a `TabMembershipView`. */
  private readonly membership = new TabMembership();
  private readonly drafts: DraftLifecycle;
  private callbacks: TabManagerCallbacks;
  private readonly commandDiscovery: TabCommandDiscovery;
  private readonly providerPresence: TabProviderPresence;
  private readonly activation: TabActivation;
  private readonly navigation: TabConversationNavigation;
  private readonly closePolicy: TabClosePolicy;
  private readonly runtimeCallbackHost: TabRuntimeCallbackHost;
  /** The view's single replaceable preview; the only creator of provisional tabs. */
  readonly viewerSlot: ViewerSlot;
  // Destruction can run directly or follow a separately joined view snapshot drain.
  private destructionPromise: Promise<void> | null = null;
  private shutdownDrainPromise: Promise<void> | null = null;

  constructor(
    plugin: ChatFeatureHost,
    containerEl: HTMLElement,
    view: TabManagerViewHost,
    callbacks: TabManagerCallbacks,
    private readonly mentionDataProvider: VaultMentionDataProvider,
    private readonly layoutPolicy: TabLayoutPolicy = { showsPreviews: () => false },
  ) {
    this.plugin = plugin;
    this.containerEl = containerEl;
    this.view = view;
    this.callbacks = callbacks;
    const { membership } = this;
    this.drafts = new DraftLifecycle(plugin, membership, callbacks);
    this.commandDiscovery = new TabCommandDiscovery(plugin, membership);
    const forkTargetHost: ForkTargetHost = {
      plugin,
      membership,
      createTab: conversationId => this.createTab(conversationId),
      showInViewer: async (conversationId, sourceTab, isValid) => {
        await this.viewerSlot.show(conversationId, { sourceTab, isValid });
        return membership.getAllTabs()
          .find(tab => tab.conversationId === conversationId && membership.isTabAlive(tab)) ?? null;
      },
      discardTab: tabId => this.discardTab(tabId),
      forkTarget: () => layoutPolicy.showsPreviews() ? 'viewer' : 'ask',
      rebind: (tab, id, isCurrent) => this.rebindTab(tab, id, isCurrent),
    };
    this.providerPresence = new TabProviderPresence(
      plugin,
      membership,
      providerId => membership.hasAdmittedProvider(providerId),
    );
    this.activation = new TabActivation({
      membership,
      callbacks,
      assembleRestored: identity => this.#assembleRestoredTab(identity),
      ensureWorkspaceServices: (tab, providerId) => (
        this.providerPresence.ensureWorkspaceServices(tab, providerId)
      ),
      revalidateSession: tab => {
        const { conversationId } = tab;
        if (!conversationId) return null;
        const attachment = plugin.sessionRuntimes.getAttachment(conversationId);
        return attachment?.runtime === tab.session.runtime ? plugin.sessionRuntimes.revalidate(conversationId, attachment) : null;
      },
    });
    this.navigation = new TabConversationNavigation({
      plugin,
      view,
      membership,
      switchToTab: tabId => this.switchToTab(tabId),
      createTab: (conversationId, activate, placement) => (
        this.#createTab(conversationId, undefined, { activate, placement, draft: { kind: 'new' } })
      ),
      discardTab: tabId => this.#discardSuperseded(tabId),
      rebind: (tab, id, isCurrent) => this.rebindTab(tab, id, isCurrent),
    });
    this.closePolicy = new TabClosePolicy({
      membership,
      switchToTab: tabId => this.switchToTab(tabId),
      createReplacement: () => this.createTab(null, undefined, { activate: false }),
      // The wide layout never falls back to a narrow tab: a closed preview gives way to a draft.
      createPreviewReplacement: () => (layoutPolicy.showsPreviews()
        ? this.#createTab(null, undefined, { activate: false, lifecycleState: 'provisional', draft: { kind: 'new' } })
        : Promise.resolve(null)),
      releaseMetadata: tabId => this.commandDiscovery.releaseTab(tabId),
      onTabClosed: tabId => {
        this.drafts.releaseCompact(tabId);
        this.callbacks.onTabClosed?.(tabId);
      },
    });
    this.runtimeCallbackHost = {
      membership,
      callbacks,
      commandDiscovery: this.commandDiscovery,
      providerPresence: this.providerPresence,
      forkTargetHost,
      openPicked: (id, sourceTab) => this.openConversation(id, {}, sourceTab),
      startNew: (sourceTab, chatKind) => this.createNewConversation({ kind: 'command', sourceTab, chatKind }),
    };
    this.viewerSlot = new ViewerSlot({
      app: plugin.app,
      membership,
      navigation: this.navigation,
      drafts: this.drafts,
      createPreview: target => target.kind === 'conversation'
        ? this.#createTab(target.id, undefined, { lifecycleState: 'provisional' })
        : this.#createTab(null, undefined, { lifecycleState: 'provisional', draft: target }),
      switchToTab: tabId => this.switchToTab(tabId),
      closeTab: tabId => this.closeTab(tabId),
      discardTab: tabId => this.#discardSuperseded(tabId),
      rebind: (tab, id, isCurrent) => this.rebindTab(tab, id, isCurrent, { keepSourceDrafts: true }),
      unloadTab: tab => this.#unloadTab(tab),
      handOver: (tabId, successorId) => this.closePolicy.handOver(tabId, successorId),
    });
  }

  // ============================================
  // Tab Lifecycle
  // ============================================

  /**
   * Creates a new tab.
   * @param conversationId Optional conversation to load into the tab.
   * @param tabId Optional caller-provided runtime tab ID.
   * @param options Controls whether the new tab becomes active immediately.
   * @returns The created runtime tab.
   */
  async createTab(
    conversationId?: string | null,
    tabId?: TabId,
    options: CreateTabOptions = {},
  ): Promise<AssembledTabRuntime | null> {
    const { activate, ...draft } = options;
    return this.#createTab(conversationId, tabId, { activate, draft: { kind: 'new', ...draft } });
  }

  /** A prefill always opens its own composer. A known conflict must not cancel pending navigation. */
  async openDraft(options: ResolvedDraftOptions): Promise<void> {
    if (this.layoutPolicy.showsPreviews()) this.drafts.assertFreshDraftAllowed();
    const shown = await this.navigation.enqueue(null, async isCurrent => {
      await this.view.reveal();
      if (!isCurrent()) return false;
      const draft: DraftRequest = { kind: 'fresh', options, isCurrent };
      const preview = this.layoutPolicy.showsPreviews();
      const tab = preview
        ? await this.viewerSlot.presentDraft(draft, isCurrent)
        : await this.#createTab(null, undefined, { draft });
      if (!tab) return false;
      if (!isCurrent() || this.getActiveTab() !== tab) {
        if (!preview && !tab.session.isUserClaimed && !tab.conversationId) await this.#discardSuperseded(tab.id);
        return false;
      }
      tab.composer.focus();
      return true;
    });
    if (!shown) throw new Error('Draft navigation was superseded');
  }

  async #createTab(
    conversationId: string | null | undefined,
    tabId: TabId | undefined,
    options: AdmissionOptions,
  ): Promise<AssembledTabRuntime | null> {
    if (this.membership.isDestroyed()) return null;

    const runtimeTabId = tabId ?? generateTabId();
    if (this.membership.holds(runtimeTabId)) {
      throw new Error(`Tab ID is already owned or reserved: ${runtimeTabId}`);
    }

    this.membership.reserve(runtimeTabId);
    const activationRequestRevision = options.activate !== false
      ? this.activation.reserveIntent(runtimeTabId)
      : null;
    try {
      return await this.#assembleReservedTab(
        conversationId,
        runtimeTabId,
        options,
        activationRequestRevision,
      );
    } finally {
      this.membership.endReservation(runtimeTabId);
    }
  }

  /** Assembles a runtime on a reserved ID: a new tab, or a restored identity being assembled. */
  async #assembleReservedTab(
    conversationId: string | null | undefined,
    runtimeTabId: TabId,
    options: AdmissionOptions,
    activationRequestRevision: number | null,
    restoredIdentity?: TabIdentity,
  ): Promise<AssembledTabRuntime | null> {
    const { membership } = this;
    if (membership.isDestroyed()) return null;

    const { activate = true, lifecycleState = 'open' } = options;
    let { draft } = options;

    const conversation = conversationId
      ? this.plugin.getConversationMetadata(conversationId)
      : undefined;
    if (conversationId && !conversation) {
      // The startup scan can retire a session after its tab was restored.
      if (!restoredIdentity || !membership.isTabAlive(restoredIdentity)) return null;
      restoredIdentity = this.#resetRestoredTab(restoredIdentity);
      draft = { kind: 'new' };
      new Notice(t('chat.sessionTools.sessionMissing'));
    }

    if (!conversation && draft?.kind === 'new') draft = this.drafts.withProfile(draft);
    const draftSessionKey = draft?.kind === 'resume' ? draft.sessionKey : undefined;
    const { draftModel, providerId } = draft?.kind === 'fresh'
      ? { draftModel: draft.options.choice?.model, providerId: draft.options.choice?.providerId }
      : draft?.kind === 'new' ? draft : {};
    let tab: AssembledTabRuntime | null = null;
    try {
      tab = await createTabRuntime({
        plugin: this.plugin,
        containerEl: this.containerEl,
        component: this.view,
        mentionDataProvider: this.mentionDataProvider,
        conversation: conversation ?? undefined,
        tabId: runtimeTabId,
        initialState: restoredIdentity,
        ...(typeof draftModel === 'string' ? { draftModel } : {}),
        ...(providerId !== undefined ? { providerId } : {}),
        lifecycleState,
        ...(draftSessionKey ? { draftSessionKey } : {}),
        revealSession: (isCurrent, options) => this.revealTab(runtimeTabId, isCurrent, options),
        ...createTabRuntimeCallbacks(this.runtimeCallbackHost, () => tab),
      });

      if (tab.id !== runtimeTabId) {
        throw new Error(
          `Tab runtime ID ${tab.id} does not match reserved ID ${runtimeTabId}`,
        );
      }

      // A held draft session owns its own selection and may have created its conversation.
      if (membership.isDestroyed() || (restoredIdentity && (
        !membership.isTabAlive(restoredIdentity)
        || (!this.drafts.compactRuntime(restoredIdentity.id) && (
          restoredIdentity.conversationId !== tab.conversationId
          || restoredIdentity.draftModel !== tab.draftModel
          || restoredIdentity.providerId !== tab.providerId
        ))
      ))) {
        const abandonedTab = tab;
        tab = null;
        throwCollectedErrors(
          await this.#discardUnpublished(abandonedTab, runtimeTabId),
          'Failed to roll back a tab assembled after manager destruction',
        );
        return null;
      }

      // A rename while the restored tab assembled lands on its identity, not the runtime's copy.
      if (restoredIdentity) tab.session.setLabel(restoredIdentity.label ?? null);
      this.commandDiscovery.registerTab(tab.id);
      this.drafts.prepare(tab, draft);
    } catch (error) {
      const rollbackErrors = await this.#discardUnpublished(tab, runtimeTabId);
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          'Tab runtime setup failed and rollback also encountered errors',
          { cause: error },
        );
      }
      if (error instanceof SessionAlreadyAttached) {
        await error.attachment.owner.reveal();
        return null;
      }
      throw error;
    }

    let rollbackActiveTabId = membership.getActiveTabId();
    membership.install(tab);
    // Placed before it is published, so it never moves back over a change the user makes while it loads.
    if (options.placement) {
      const { index, group } = options.placement;
      const others = membership.getTabIdentities().filter(identity => identity.id !== runtimeTabId);
      membership.move(runtimeTabId, others[index]?.id ?? null, group);
    }
    try {
      if (activate) {
        await this.activation.activateAdmitted(tab.id, activationRequestRevision, previousTabId => {
          rollbackActiveTabId = previousTabId;
        });
      }

      if (!membership.isTabAlive(tab)) return null;
    } catch (error) {
      const rollbackErrors = await this.#rollbackAdmittedTab(tab, rollbackActiveTabId);
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          'Tab admission failed and rollback also encountered errors',
          { cause: error },
        );
      }
      throw error;
    }

    membership.admit(tab.id);
    this.drafts.releaseCompact(tab.id);
    if (membership.getActiveTabId() === tab.id) membership.recordCommittedActivation(tab.id);
    this.#publishTabCreated(tab, restoredIdentity !== undefined);
    return tab;
  }

  #publishTabCreated(tab: Readonly<TabIdentity>, restored: boolean): void {
    this.providerPresence.startForTab(tab);
    try {
      this.callbacks.onTabCreated?.(tab, restored);
    } catch {
      // Admission is committed; an observer failure must not retract published membership.
    }
  }

  /** Destroys a runtime that never joined membership and releases its metadata; returns failures. */
  async #discardUnpublished(tab: AssembledTabRuntime | null, tabId: TabId): Promise<unknown[]> {
    const errors: unknown[] = [];
    try {
      if (tab) await destroyTab(tab);
    } catch (error) {
      errors.push(error);
    }
    this.commandDiscovery.releaseTab(tabId);
    return errors;
  }

  async #rollbackAdmittedTab(
    tab: AssembledTabRuntime,
    previousActiveTabId: TabId | null,
  ): Promise<unknown[]> {
    const { membership } = this;
    if (membership.getTab(tab.id) !== tab) {
      this.commandDiscovery.releaseTab(tab.id);
      return [];
    }

    membership.beginClose(tab.id);
    this.commandDiscovery.releaseTab(tab.id);
    const rollbackErrors = this.activation.rollbackAdmission(tab, previousActiveTabId);

    membership.remove(tab.id);
    try {
      await destroyTab(tab);
    } catch (error) {
      rollbackErrors.push(error);
    }
    return rollbackErrors;
  }

  /** Assembles a restored tab's runtime on its ID, holding the ID until assembly settles. */
  async #assembleRestoredTab(identity: TabIdentity): Promise<AssembledTabRuntime | null> {
    this.membership.reserve(identity.id);
    try {
      const held = this.drafts.compactRuntime(identity.id);
      return await this.#assembleReservedTab(identity.conversationId, identity.id, {
        activate: false,
        draft: held
          ? { kind: 'resume', sessionKey: held.sessionKey }
          : { kind: 'new', draftModel: identity.draftModel ?? undefined, draftProfile: identity.draftProfile, providerId: identity.providerId },
      }, null, identity);
    } finally {
      this.membership.endReservation(identity.id);
    }
  }

  /**
   * Switches to a different tab.
   * @param tabId The tab to switch to.
   */
  async switchToTab(tabId: TabId): Promise<void> {
    await this.activation.switchTo(tabId);
  }

  private async revealTab(tabId: TabId, isCurrent: () => boolean = () => true, options: SessionRevealOptions = {}): Promise<void> {
    const identity = this.membership.getIdentity(tabId);
    await this.view.reveal();
    if (!isCurrent()) return;
    // Navigation joins teardown so it can choose another owner after attachment release.
    // Duplicate-owner lookup during assembly must not join: it may itself be the close's successor.
    if (options.awaitClose && this.membership.isCloseClaimed(tabId)) await this.closePolicy.drain();
    if (!isCurrent() || !identity || !this.membership.isTabAlive(identity)) return;
    await this.switchToTab(tabId);
    if (options.awaitClose && this.membership.isCloseClaimed(tabId)) await this.closePolicy.drain();
  }

  /** Replaces presentation in place; the prior session stays independently owned by the pool. */
  private async rebindTab(
    source: AssembledTabRuntime,
    conversationId: string | null,
    isCurrent: () => boolean = () => this.membership.isTabAlive(source),
    options: { keepSourceDrafts?: boolean; seed?: DraftSeed } = {},
  ): Promise<AssembledTabRuntime | null> {
    const canProceed = () => isCurrent() && this.membership.isTabStateMutable(source);
    if (!canProceed()) return null;
    if (conversationId && source.conversationId === conversationId) return source;
    const keepSource = () => !options.keepSourceDrafts && this.drafts.needsFirstTurnOwner(source);
    const openSeparately = async () => {
      const created = await this.createTab(conversationId, undefined, { seed: options.seed });
      if (created && !isCurrent() && !created.session.isUserClaimed) {
        await this.#discardSuperseded(created.id);
        return null;
      }
      return created;
    };
    if (keepSource()) return openSeparately();
    const conversation = conversationId ? this.plugin.getConversationMetadata(conversationId) : null;
    if (conversationId && !conversation) return null;
    const draft = conversation ? undefined : this.drafts.withProfile({ kind: 'new', seed: options.seed });
    const identity = createTabIdentity(this.plugin.settings, conversation, {
      draftModel: draft?.draftModel, providerId: draft?.providerId, draftProfile: draft?.draftProfile,
      tabId: source.id, lifecycleState: source.lifecycleState === 'provisional' ? 'provisional' : 'open',
      ...(source.label ? { label: source.label } : {}),
    });
    let target: AssembledTabRuntime | null = null;
    try {
      target = await createTabRuntime({
        plugin: this.plugin, containerEl: this.containerEl, component: this.view,
        mentionDataProvider: this.mentionDataProvider, initialState: identity, tabId: source.id,
        conversation: conversation ?? undefined,
        revealSession: (isCurrent, options) => this.revealTab(source.id, isCurrent, options),
        ...createTabRuntimeCallbacks(this.runtimeCallbackHost, () => target),
      });
      await target.session.runtime.model.hydrate();
      if (!canProceed()) { await destroyTab(target); return null; }
      // The source can start a first send while history loads. Release the unpublished
      // attachment before opening the destination beside the draft that owns recovery.
      if (keepSource()) {
        await destroyTab(target);
        return canProceed() ? openSeparately() : null;
      }
      if (source.lifecycleState === 'open') target.session.commitAdmission();
      if (source.session.isUserClaimed) target.session.claimUserOwnership();
      target.session.setLabel(source.label ?? null);
      // A branch preview's prefilled prompt belongs to the source transcript; restore the user's own draft first.
      source.controllers.conversationController.cancelBranchDraft();
      // Unsent text stays with its conversation. A main draft moves along only when nothing could show it
      // again: compact keeps no way back to a never-sent blank session, and a deleted conversation has none.
      const carriesDraft = !options.keepSourceDrafts
        && !(source.conversationId && this.plugin.getConversationMetadata(source.conversationId));
      this.drafts.prepare(target, draft);
      const wasActive = this.membership.getActiveTabId() === source.id;
      if (wasActive) deactivateTab(source);
      this.membership.install(target);
      let undoCarry: (() => void) | null = null;
      try {
        // A side draft never moves: it was written for the source session's side chat.
        if (carriesDraft) undoCarry = target.controllers.drafts.takeMainFrom(source.controllers.drafts);
        this.commandDiscovery.invalidateTab(source.id);
        if (wasActive) await this.activation.activateAdmitted(target.id, null, () => undefined);
      } catch (error) {
        undoCarry?.();
        this.membership.install(source);
        if (wasActive) {
          activateTab(source);
          this.callbacks.onActiveTabChanged?.(source.id, source.id);
        }
        throw error;
      }
      if (!carriesDraft) this.drafts.leaveSession(source);
      this.drafts.releaseCompact(target.id);
      // Membership has committed. Cleanup or observer failures cannot retract the new binding.
      try { await destroyTab(source); } catch (error) {
        new Notice(error instanceof Error ? error.message : 'Failed to release the previous tab presentation');
      }
      this.providerPresence.startForTab(target);
      try { this.callbacks.onTabConversationChanged?.(target.id, conversationId); } catch { /* committed */ }
      return target;
    } catch (error) {
      if (target && this.membership.getTab(target.id) !== target) await destroyTab(target);
      if (error instanceof SessionAlreadyAttached) { await error.attachment.owner.reveal(); return null; }
      throw error;
    }
  }

  #discardSuperseded(tabId: TabId): Promise<boolean> {
    const tab = this.getTab(tabId);
    // A cancelled compact admission returns to the previous selection, not its nearest neighbour.
    if (tab?.lifecycleState === 'open' && this.membership.getActiveTabId() === tabId) {
      const previous = this.membership.getRetainedActiveTabId(tabId, true);
      if (previous) return this.closePolicy.handOver(tabId, previous);
    }
    return this.discardTab(tabId);
  }

  async waitForTabSwitchIdle(): Promise<void> {
    await this.activation.waitForIdle();
  }

  /**
   * Closes a tab.
   * @param tabId The tab to close.
   * @returns True if the tab was closed.
   */
  async closeTab(tabId: TabId): Promise<boolean> {
    return this.closePolicy.close(tabId);
  }

  /**
   * Discards a manager-owned tab even when it is the last blank draft.
   * A fresh draft is installed when needed to preserve the live-manager invariant.
   */
  async discardTab(tabId: TabId): Promise<boolean> {
    return this.closePolicy.discard(tabId);
  }

  // ============================================
  // Tab Queries
  // ============================================

  /** Gets the currently active tab. */
  getActiveTab(): AssembledTabRuntime | null {
    const activeTabId = this.membership.getActiveTabId();
    return activeTabId ? this.membership.getTab(activeTabId) : null;
  }

  /** Gets the active tab ID. */
  getActiveTabId(): TabId | null {
    return this.membership.getActiveTabId();
  }

  /** Gets a tab by ID. */
  getTab(tabId: TabId): AssembledTabRuntime | null {
    return this.membership.getTab(tabId);
  }

  /** Gets assembled runtimes; inactive restored identities are available separately. */
  getAllTabs(): AssembledTabRuntime[] {
    return this.membership.getAllTabs();
  }

  /** Ordered membership for navigation and persistence, including unassembled restored tabs. */
  getTabIdentities(): readonly Readonly<TabIdentity>[] {
    return this.membership.getTabIdentities();
  }

  /** True while the tab has any user-visible foreground or background work in progress. */
  isTabWorking(tabId: TabId): boolean {
    return this.#sessionOf(tabId)?.isWorking ?? false;
  }

  /**
   * The tab's session: its attached runtime, its held draft, else the pool's session for its
   * saved conversation.
   */
  #sessionOf(tabId: TabId): Pick<ChatSessionRuntime, 'isWorking' | 'statusAttention'> | null {
    const runtime = this.getTab(tabId)?.session.runtime ?? this.drafts.compactRuntime(tabId);
    if (runtime) return runtime;
    const conversationId = this.membership.getIdentity(tabId)?.conversationId;
    return conversationId ? this.plugin.sessionRuntimes.get(conversationId) : null;
  }

  /** Reconciles blank drafts after provider/model availability changes; inert once shutdown begins. */
  reconcileProviderAvailability(): void {
    const { membership } = this;
    if (membership.isDestroyed()) return;
    for (const identity of membership.getTabIdentities()) {
      if (identity.lifecycleState === 'closing') continue;
      const runtime = membership.getTab(identity.id);
      let changed: boolean;
      if (runtime) {
        changed = onProviderAvailabilityChanged(runtime, this.plugin);
      } else {
        // An unloaded tab's held draft session owns its draft and is what reattaches.
        const held = this.drafts.compactRuntime(identity.id);
        const profileId = held ? held.peekModel?.conversationController.context.profileId : identity.draftProfile?.id;
        const selection = resolveBlankTabReselection(held ?? identity, this.plugin, profileId ?? undefined);
        if (selection) {
          held?.selectDraft(selection.providerId, selection.draftModel);
          membership.selectDraft(identity.id, selection);
        }
        changed = selection !== null;
      }
      if (changed) {
        this.callbacks.onTabDraftChanged?.(identity.id, identity.draftModel);
        this.callbacks.onTabProviderChanged?.(identity.id, identity.providerId);
      }
      this.providerPresence.startForTab(identity);
    }
    // A draft held solely for New has no compact identity in the loop above.
    const wide = this.drafts.wideDraft;
    if (wide && !this.drafts.compactOwner(wide)) {
      const selection = resolveBlankTabReselection(wide, this.plugin, wide.peekModel?.conversationController.context.profileId);
      if (selection) wide.selectDraft(selection.providerId, selection.draftModel);
    }
  }

  async resetConversationTabs(conversationId: string): Promise<void> {
    const { membership } = this;
    const errors: unknown[] = [];
    for (const identity of membership.getTabIdentities()) {
      if (identity.conversationId !== conversationId || !membership.isTabStateMutable(identity)) continue;
      const runtime = membership.getTab(identity.id);
      try {
        if (runtime) {
          await this.rebindTab(runtime, null, () => membership.isTabStateMutable(runtime));
        } else {
          this.#resetRestoredTab(identity);
        }
      } catch (error) { errors.push(error); }
    }
    if (errors.length > 0) throw errors[0];
  }

  #resetRestoredTab(identity: TabIdentity): TabIdentity {
    const blank = createTabIdentity(this.plugin.settings, null, {
      ...this.drafts.withProfile({ kind: 'new' }),
      tabId: identity.id,
      lifecycleState: identity.lifecycleState,
      ...(identity.label ? { label: identity.label } : {}),
    });
    this.drafts.releaseCompact(identity.id);
    this.membership.replaceRestored(blank);
    this.providerPresence.startForTab(blank);
    this.callbacks.onTabConversationChanged?.(blank.id, null);
    this.callbacks.onTabDraftChanged?.(blank.id, blank.draftModel);
    return blank;
  }

  /** Gets the number of tabs. */
  getTabCount(): number {
    return this.membership.size;
  }

  /**
   * Captures every retained tab identity without runtime lifecycle state. Provisional previews
   * are never persisted; while one is active, the last active retained tab is saved.
   */
  getPersistedState(): AppTabManagerState {
    return this.membership.getPersistedState(id => this.drafts.compactRuntime(id));
  }

  /** Retain the same inactive identity as restoration, without navigating or attaching a transcript. */
  openBackgroundTab(conversationId: string): void {
    if (!this.canCreateTab()) throw new Error('Chat tabs are unavailable');
    const conversation = this.plugin.getConversationSummary(conversationId);
    if (!conversation || conversation.isArchived) throw new Error('The session does not exist or is archived');
    if (this.getTabIdentities().some(tab => tab.lifecycleState === 'open' && tab.conversationId === conversationId)) return;
    const identity = createTabIdentity(this.plugin.settings, conversation, { tabId: generateTabId() });
    this.membership.addRestored(identity);
    this.#publishTabCreated(identity, false);
  }

  /** Restores tab identities without provider execution, then activates exactly one final target. */
  async restoreState(savedState: AppTabManagerState): Promise<void> {
    const { membership } = this;
    const state = this.layoutPolicy.showsPreviews() ? savedState : returnPreviewToNarrowTab(savedState);
    const groups = new Map(state.tabGroups?.map(group => [group.id, group]));
    for (const tabState of state.openTabs) {
      const conversation = tabState.conversationId
        ? this.plugin.getConversationSummary(tabState.conversationId)
        : null;
      if (tabState.conversationId && !conversation) {
        continue;
      }
      if (membership.isDestroyed()) return;
      if (membership.holds(tabState.tabId)) continue;
      if (tabState.conversationId) {
        const owner = this.plugin.findConversationAcrossViews(tabState.conversationId);
        // Restore publishes cold identities synchronously, so concurrent panes see the first owner.
        // Unlike an explicit open, restoring a duplicate must not move focus to that pane.
        if (owner && owner.view.getTabManager() !== this) continue;
      }
      // A draft preview stays replaceable only where a viewer slot can replace it.
      const lifecycleState = tabState.preview && this.layoutPolicy.showsPreviews() ? 'provisional' : 'open';
      // Sync may have supplied an unresolved profile since the workspace was saved.
      const recovered = tabState.draftProfile?.id && !tabState.providerId
        ? this.drafts.withProfile({ kind: 'new' }, tabState.draftProfile.id) : undefined;
      const identity = createTabIdentity(this.plugin.settings, conversation, { ...tabState, ...recovered, lifecycleState });
      membership.addRestored(identity, groups.get(tabState.groupId ?? '') ?? null);
      this.providerPresence.startForTab(identity);
    }

    // The saved selection counts as the tab last worked in, so showing it again leaves its group folded.
    const selectedId = returnPreviewToNarrowTab(savedState).activeTabId;
    if (selectedId && membership.getIdentity(selectedId)?.lifecycleState === 'open') {
      membership.recordCommittedActivation(selectedId);
    }

    // The wide layout never shows narrow tabs: show the saved preview, else the active tab's session.
    if (this.layoutPolicy.showsPreviews()) {
      const selected = state.activeTabId ? membership.getIdentity(state.activeTabId) : null;
      if (selected?.lifecycleState === 'provisional') {
        await this.switchToTab(selected.id);
        if (this.getActiveTab()) return;
      }
      await this.viewerSlot.enter(selected?.lifecycleState === 'open' ? selected : null);
      return;
    }

    const memberIds = membership.getTabIdentities().map(identity => identity.id);
    const targetIds = new Set([
      ...(state.activeTabId && memberIds.includes(state.activeTabId) ? [state.activeTabId] : []),
      ...memberIds,
    ]);
    for (const targetId of targetIds) {
      if (membership.isDestroyed()) return;
      try {
        await this.switchToTab(targetId);
        if (this.getActiveTab()) return;
      } catch (error) {
        // Keep failed restored tabs retryable and continue restoring a usable workspace.
        // Once assembly succeeded, preserve the normal activation rollback/error contract.
        if (this.getTab(targetId)) throw error;
      }
    }

    await this.createTab();
  }

  /** Shows a tab's session the layout's way: the wide viewer for a narrow tab, otherwise the tab. */
  async focusTab(tabId: TabId): Promise<void> {
    const identity = this.membership.getIdentity(tabId);
    if (identity?.conversationId && identity.lifecycleState === 'open' && this.layoutPolicy.showsPreviews()) {
      await this.viewerSlot.show(identity.conversationId);
      return;
    }
    await this.switchToTab(tabId);
    if (this.membership.isCloseClaimed(tabId)) await this.closePolicy.drain();
  }

  /** Unloads an assembled narrow tab to its identity; its session keeps running unattached. */
  async #unloadTab(tab: AssembledTabRuntime): Promise<void> {
    const { membership } = this;
    if (membership.getTab(tab.id) !== tab || !membership.isTabAlive(tab) || tab.lifecycleState !== 'open') return;
    if (!tab.conversationId) this.drafts.holdCompact(tab.id, tab);
    if (membership.getActiveTabId() === tab.id) {
      deactivateTab(tab);
      membership.setActiveTabId(null);
    }
    membership.unload({
      id: tab.id,
      conversationId: tab.conversationId,
      draftModel: tab.draftModel,
      providerId: tab.providerId,
      lifecycleState: 'open',
      ...(tab.label ? { label: tab.label } : {}),
    });
    this.commandDiscovery.releaseTab(tab.id);
    await destroyTab(tab);
  }

  reconcileUnloadedSessions(): void {
    this.drafts.reconcile();
  }

  /** Checks if more tabs can be created. */
  canCreateTab(): boolean {
    return !this.membership.isDestroyed();
  }

  /** Owned, without an admitted close, and the manager is live: the tab may receive new work. */
  isTabLive(tabId: TabId): boolean {
    const identity = this.membership.getIdentity(tabId);
    return !!identity && this.membership.isTabAlive(identity);
  }

  /**
   * Sets or clears (null) the user's name for a tab; it stays with the tab, not its conversation.
   * Naming is user ownership, so a named preview is retained and its label persists.
   */
  setTabLabel(tabId: TabId, label: string | null): void {
    if (!this.isTabLive(tabId)) return;
    const normalized = label === null ? null : normalizeTabLabel(label);
    const runtime = this.getTab(tabId);
    if (runtime && normalized !== null) commitProvisionalTab(runtime);
    if (!this.membership.setLabel(tabId, normalized)) return;
    try {
      this.callbacks.onTabLabelChanged?.(tabId, normalized);
    } catch {
      // The label is committed; an observer failure must not roll it back.
    }
  }

  /**
   * Moves a tab before another tab, or to the end (null), into `group` or out of any group (null). Order and
   * groups persist with the tab identities; no tab reloads and the active tab stays active.
   */
  moveTab(tabId: TabId, beforeTabId: TabId | null, group: TabGroup | null): void {
    if (this.isTabLive(tabId) && this.membership.move(tabId, beforeTabId, group)) this.#publishOrder();
  }

  /** Starts a group around one tab and returns its ID; null when the tab is no longer live. */
  createTabGroup(tabId: TabId): string | null {
    if (!this.isTabLive(tabId)) return null;
    const ids = this.membership.getTabIdentities().map(identity => identity.id);
    const groups = this.membership.getGroups();
    const uses = (color: ProjectColor): number => groups.filter(group => group.color === color).length;
    const baseName = t('chat.tabNavigation.defaultGroupName');
    let name = baseName;
    for (let count = 2; groups.some(group => group.name === name); count++) name = `${baseName} ${count}`;
    const group: TabGroup = {
      id: randomUUID(),
      name,
      color: AUTOMATIC_GROUP_COLORS.reduce((best, color) => (uses(color) < uses(best) ? color : best)),
      collapsed: false,
    };
    this.moveTab(tabId, ids[ids.indexOf(tabId) + 1] ?? null, group);
    return group.id;
  }

  /** Changes a group; its name is normalized like a tab's, and a blank one keeps the current name. */
  updateTabGroup(groupId: string, { name, ...patch }: Partial<Omit<TabGroup, 'id'>>): void {
    const normalized = name === undefined ? null : normalizeTabLabel(name);
    const changes = normalized === null ? patch : { ...patch, name: normalized };
    if (!this.membership.isDestroyed() && this.membership.updateGroup(groupId, changes)) this.#publishOrder();
  }

  /** Makes a tab visible in the bar by unfolding the group that hides it. */
  unfoldTab(tabId: TabId): void {
    if (!this.membership.isDestroyed() && this.membership.unfold(tabId)) this.#publishOrder();
  }

  /** Moves a whole group before a tab, or to the end (null). */
  moveTabGroup(groupId: string, beforeTabId: TabId | null): void {
    if (!this.membership.isDestroyed() && this.membership.moveGroup(groupId, beforeTabId)) this.#publishOrder();
  }

  /** Dissolves a group; its tabs stay open in place. */
  ungroupTabs(groupId: string): void {
    if (!this.membership.isDestroyed() && this.membership.ungroup(groupId)) this.#publishOrder();
  }

  getTabGroup(tabId: TabId): TabGroup | null {
    return this.membership.getGroup(tabId);
  }

  #publishOrder(): void {
    try {
      this.callbacks.onTabOrderChanged?.();
    } catch {
      // The order is committed; an observer failure must not roll it back.
    }
  }

  // ============================================
  // Tab Bar Data
  // ============================================

  /** Gets data for rendering the tab bar. */
  getTabBarItems(): TabBarItem[] {
    const identities = this.membership.getTabIdentities();
    const activeTabId = this.membership.getActiveTabId();
    return identities.map((tab, index) => {
      const runtime = this.getTab(tab.id);
      const group = this.membership.getGroup(tab.id);
      return {
        id: tab.id,
        index: index + 1,
        title: getTabTitle(tab, this.plugin),
        ...(tab.label ? { label: tab.label } : {}),
        isActive: tab.id === activeTabId,
        isWorking: this.isTabWorking(tab.id),
        attention: this.#sessionOf(tab.id)?.statusAttention ?? null,
        canClose: identities.length > 1 || !!tab.conversationId || !!runtime?.state.messages.length,
        ...(group ? { group } : {}),
      };
    });
  }

  // ============================================
  // Conversation Management
  // ============================================

  /** History and /sessions share placement. Only a pick from the composer transfers its focus. */
  async openConversation(
    conversationId: string,
    options: OpenConversationOptions = {},
    sourceTab: AssembledTabRuntime | null = null,
  ): Promise<void> {
    const focus = this.navigation.captureComposerFocus('preserve', sourceTab);
    if (this.layoutPolicy.showsPreviews()) await this.viewerSlot.show(conversationId, { sourceTab });
    else await this.navigation.open(conversationId, options, sourceTab);
    const shown = this.getActiveTab();
    if (shown?.conversationId === conversationId) focus?.(shown);
  }

  /**
   * Explicit New controls focus the draft. Slash commands and the palette replacement command carry focus
   * from the source composer, leaving a focused note alone. Only compact New tab adds a tab.
   */
  async createNewConversation(request: NewConversationRequest = { kind: 'command' }): Promise<void> {
    const source = request.kind === 'command' && request.sourceTab ? request.sourceTab : this.getActiveTab();
    const focus = this.navigation.captureComposerFocus(request.kind === 'command' ? 'preserve' : 'request', source);
    const conversation = source?.session.runtime.model.conversationController;
    if (request.kind !== 'replace' && conversation?.context.phase === 'pending') {
      const isCurrent = this.navigation.beginRequest(source);
      if (!isCurrent || !await conversation.retryPendingContext() || !isCurrent() || source !== this.getActiveTab()) return;
    }
    const seed = request.kind === 'replace' ? request.seed
      : inheritedDraftSeed(this.plugin, conversation?.context.projectId, request.kind === 'new-tab' ? 'default' : request.chatKind);
    let draft: AssembledTabRuntime | null;
    if (this.layoutPolicy.showsPreviews()) {
      draft = await this.viewerSlot.startDraft(seed);
    } else if (request.kind === 'new-tab') {
      draft = await this.createTab(null, undefined, { seed });
    } else {
      if (!source) return;
      draft = await this.navigation.enqueue(source, isCurrent => this.rebindTab(source, null, isCurrent, { seed })) ?? null;
    }
    focus?.(draft);
  }

  invalidateProviderCommandCaches(providerIds?: ProviderId | ProviderId[]): void {
    this.commandDiscovery.invalidateProviders(providerIds);
  }

  invalidateProviderResources(
    providerIds: ProviderId | ProviderId[],
    generation: number,
  ): void {
    this.commandDiscovery.invalidateProviderResources(providerIds, generation);
  }

  // ============================================
  // Cleanup
  // ============================================

  /** Synchronously fences new work while preserving state for the shutdown snapshot. */
  beginShutdown(): void {
    this.membership.beginShutdown();
  }

  /** Seals the final identity snapshot so late runtime callbacks cannot mutate tab state. */
  sealShutdownSnapshot(): void {
    this.membership.sealIdentities(id => this.drafts.compactRuntime(id));
  }

  /** Joins navigation and draft promotion before capturing view identity. */
  async drainForShutdownSnapshot(): Promise<void> {
    this.beginShutdown();
    this.shutdownDrainPromise ??= this.#drainForShutdownSnapshotOnce();
    await this.shutdownDrainPromise;
  }

  async #drainForShutdownSnapshotOnce(): Promise<void> {
    const drainErrors = await this.#joinAdmittedWork();
    drainErrors.push(...await this.drafts.settleIdentities());
    this.#reconcileShutdownSnapshotOwner();
    const results = await Promise.all(
      this.getAllTabs().map(tab => drainTabForShutdownSnapshot(tab)),
    );
    drainErrors.push(...results.flatMap(result => (
      result.cleanupFailures.map(failure => failure.error)
    )));
    throwCollectedErrors(drainErrors, 'Failed to drain every tab for shutdown persistence');
  }

  /** Joins admitted closes, navigation, and tab switches; returns close failures. */
  async #joinAdmittedWork(): Promise<unknown[]> {
    const errors = await this.closePolicy.drain();
    await this.navigation.invalidateAndDrain();
    await this.waitForTabSwitchIdle();
    return errors;
  }

  #reconcileShutdownSnapshotOwner(): void {
    const { membership } = this;
    const activeTabId = membership.getActiveTabId();
    if (activeTabId === null) return;

    const activeTab = membership.getTab(activeTabId);
    const owner = activeTab && activeTab.lifecycleState !== 'closing'
      ? activeTab
      : this.getAllTabs().find(tab => tab.lifecycleState !== 'closing') ?? null;
    membership.setActiveTabId(owner?.id ?? null);
    if (owner) membership.recordCommittedActivation(owner.id);
  }

  /** Destroys all tabs and cleans up resources. */
  async destroy(): Promise<void> {
    this.destructionPromise ??= this.#destroyOnce();
    await this.destructionPromise;
  }

  async #destroyOnce(): Promise<void> {
    this.beginShutdown();
    this.sealShutdownSnapshot();
    const destroyErrors = await this.#joinAdmittedWork();
    try {
      await this.navigation.awaitFence();
    } catch (error) {
      destroyErrors.push(error);
    }
    // Destroyed tabs cannot recreate discovery metadata, so it is released once, before teardown.
    this.commandDiscovery.releaseAll();

    // Each tab drains background work and persists its final state during teardown.
    const teardownResults = await Promise.allSettled(this.getAllTabs().map(tab => destroyTab(tab)));
    for (const result of teardownResults) {
      if (result.status === 'rejected') destroyErrors.push(result.reason);
    }
    this.membership.clear();
    this.drafts.dispose();

    throwCollectedErrors(destroyErrors, 'Failed to destroy every tab cleanly');
  }
}
