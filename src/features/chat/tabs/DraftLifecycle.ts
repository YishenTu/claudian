import { TFolder } from 'obsidian';

import { resolveProfile } from '@/core/providers/ProfileResolution';
import type { ChatFeatureHost, TabId } from '@/features/chat/ChatFeatureHost';
import { formatComposerVaultMention } from '@/features/chat/composer/composerWikilinks';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { DraftSessionHold } from '@/features/chat/sessions/SessionRuntimePool';
import { type DraftRequest, linkedContentExists } from '@/features/chat/tabs/draftSeed';
import { generateTabId, type TabIdentity } from '@/features/chat/tabs/TabIdentity';
import type { TabMembership } from '@/features/chat/tabs/TabMembership';
import { refreshTabProviderUI } from '@/features/chat/tabs/tabProviderUI';
import type { AssembledTabRuntime, TabManagerCallbacks } from '@/features/chat/tabs/types';
import { defaultChatSeed } from '@/features/chat/utils/chatCreation';

/**
 * Seeds new drafts and keeps this view's blank sessions reachable; each session owns its unsent input. A compact
 * identity and wide New can independently refer to the same session. The pool keeps it alive until both holds
 * are released.
 */
export class DraftLifecycle {
  readonly #compact = new Map<TabId, DraftSessionHold>();
  #wide: DraftSessionHold | null = null;

  constructor(
    private readonly host: Pick<ChatFeatureHost, 'app' | 'profiles' | 'settings' | 'sessionRuntimes' | 'projects'>,
    private readonly membership: TabMembership,
    private readonly callbacks: Pick<TabManagerCallbacks, 'onTabOrderChanged' | 'onTabConversationChanged'>,
  ) {}

  /** Resolve before runtime assembly so the provider also owns the draft's commands and task results. */
  withProfile(request: Extract<DraftRequest, { kind: 'new' }>, id = this.host.settings.newChatProfileId): Extract<DraftRequest, { kind: 'new' }> {
    if (!id || request.draftModel || request.draftProfile) return request;
    const profile = this.host.profiles.get(id);
    const result = profile && resolveProfile(this.host.settings, profile);
    if (result?.status !== 'available') {
      return { ...request, providerId: null, draftModel: profile?.model, draftProfile: { id, reasoning: null, permissionMode: null } };
    }
    const { model, providerId, reasoning, permissionMode } = result.setup;
    return { ...request, draftModel: model, providerId, draftProfile: { id, reasoning, permissionMode } };
  }

  /** Applies a request's seed before publication. */
  prepare(tab: AssembledTabRuntime, request?: DraftRequest): void {
    if (!request || request.kind === 'resume' || tab.conversationId) return;
    const { linkedContentPath, projectId } = request.kind === 'fresh' ? request.options : request.seed ?? {};
    if (request.kind === 'fresh') {
      if (!request.isCurrent()) throw new Error('Draft navigation was superseded');
      if (tab.lifecycleState === 'provisional') this.assertFreshDraftAllowed();
      if (projectId && this.host.projects.get(projectId)?.isArchived !== false) {
        throw new Error('The draft project is no longer available');
      }
      const { choice, text } = request.options;
      if (choice && 'id' in choice) {
        tab.session.runtime.selectDraftProfile(choice);
        refreshTabProviderUI(tab);
      } else if (choice?.reasoning) {
        tab.session.runtime.draftSelections?.merge(choice.providerId, {
          selectedModel: choice.model, selectedReasoning: choice.reasoning,
        });
        refreshTabProviderUI(tab);
      }
      if (text) tab.controllers.drafts.restore('main', { content: text });
    }
    if (request.kind === 'new' && request.draftProfile) {
      const { providerId, draftModel, draftProfile } = request;
      if (providerId && draftModel) tab.session.runtime.selectDraftProfile({ ...draftProfile, model: draftModel, providerId });
      else tab.session.runtime.selectDraft(null, draftModel ?? null, draftProfile.id);
      refreshTabProviderUI(tab);
    }
    const { conversationController, drafts } = tab.controllers;
    if (projectId !== undefined) conversationController.seedDraftProject(projectId);
    if (request.kind === 'new' && (request.seed ?? defaultChatSeed(this.host.settings)).chatRole) {
      conversationController.seedExperimentalChat(request.seed?.taskFolderPath);
    }
    if (linkedContentPath !== undefined) {
      const { vault } = this.host.app;
      if (!linkedContentExists(this.host.app, linkedContentPath)) throw new Error('Linked content is no longer available');
      // An Experimental Chat has no Linked content; the user edits or sends the reference like any other mention.
      if (conversationController.context.chatRole) {
        drafts.restore('main', { content: formatComposerVaultMention(linkedContentPath, vault.getAbstractFileByPath(linkedContentPath) instanceof TFolder) });
      } else tab.linkedContent.selectExplicit(linkedContentPath);
    }
  }

  compactRuntime(tabId: TabId): ChatSessionRuntime | undefined {
    return this.#compact.get(tabId)?.runtime;
  }

  /** An unloaded blank tab must keep its session even before any text has been entered. */
  holdCompact(tabId: TabId, tab: AssembledTabRuntime): void {
    const hold = this.host.sessionRuntimes.holdDraft(tab.session.runtime);
    this.releaseCompact(tabId);
    this.#compact.set(tabId, hold);
  }

  releaseCompact(tabId: TabId): void {
    this.#compact.get(tabId)?.release();
    this.#compact.delete(tabId);
  }

  /** New can resume this session until its first conversation has been created. */
  get wideDraft(): ChatSessionRuntime | undefined {
    if (this.#wide?.runtime.conversationId) this.retireWideDraft();
    return this.#wide?.runtime;
  }

  /** Once the presentation replacing `tab` commits, a blank session it showed becomes New's target. */
  leaveSession(tab: AssembledTabRuntime): void {
    if (tab.conversationId || this.#wide?.runtime === tab.session.runtime) return;
    this.retireWideDraft();
    this.#wide = this.host.sessionRuntimes.holdDraft(tab.session.runtime);
  }

  resumePreview(tab: AssembledTabRuntime): void {
    if (this.#wide?.runtime !== tab.session.runtime) return;
    this.#wide.release();
    this.#wide = null;
  }

  /** A companion must never displace an independent draft, even if New could recover it later. */
  assertFreshDraftAllowed(): void {
    const held = this.wideDraft;
    if ((held && this.#needsOwner(held)) || this.membership.getAllTabs().some(tab =>
      tab.lifecycleState === 'provisional' && this.membership.isTabAlive(tab)
      && this.#needsOwner(tab.session.runtime))) {
      throw Object.assign(new Error('A wide draft already has unsent input.'), { code: 'draft-conflict' });
    }
  }

  needsFirstTurnOwner(tab: AssembledTabRuntime): boolean {
    return !tab.conversationId && this.#hasPendingInput(tab.session.runtime);
  }

  /** A first turn may have consumed the composer while preparing input it can still return. */
  #hasPendingInput(runtime: ChatSessionRuntime): boolean {
    return runtime.turns.isActive || !!runtime.peekModel?.hasPendingWork;
  }

  #needsOwner(runtime: ChatSessionRuntime): boolean {
    return !runtime.conversationId && !this.compactOwner(runtime)
      && (!runtime.drafts.isEmpty || this.#hasPendingInput(runtime));
  }

  /** A held draft may already have promoted before its compact identity is reconciled. */
  compactOwner(runtime: ChatSessionRuntime): Readonly<TabIdentity> | undefined {
    return this.membership.getTabIdentities().find(tab =>
      tab.lifecycleState === 'open' && this.membership.isTabAlive(tab) && (
        this.compactRuntime(tab.id) === runtime
        || (!!runtime.conversationId && tab.conversationId === runtime.conversationId)
      ));
  }

  /** Move the hold itself to a lazy tab. No activation, runtime construction or new conversation. */
  retireWideDraft(): void {
    const hold = this.#wide;
    if (!hold) return;
    this.#wide = null;
    if (!this.#needsOwner(hold.runtime)) {
      hold.release();
      return;
    }
    const id = generateTabId();
    const { draftModel, providerId } = hold.runtime;
    this.#compact.set(id, hold);
    this.membership.addRestored({ id, draftModel, providerId, conversationId: null, lifecycleState: 'open' });
    try { this.callbacks.onTabOrderChanged?.(); } catch { /* membership is committed */ }
  }

  /** Unloaded drafts may acquire conversation identities while their compact tabs are absent. */
  reconcile(): void {
    for (const [tabId, hold] of this.#compact) {
      const identity = this.membership.getIdentity(tabId);
      const conversationId = hold.runtime.conversationId;
      if (!identity || this.membership.getTab(tabId) || !conversationId || identity.conversationId === conversationId) continue;
      this.membership.replaceRestored({ ...identity, conversationId, draftModel: null, providerId: hold.runtime.providerId });
      try { this.callbacks.onTabConversationChanged?.(tabId, conversationId); } catch { /* committed */ }
    }
  }

  async settleIdentities(): Promise<unknown[]> {
    const results = await Promise.allSettled(
      [...this.#compact.values()].map(hold => hold.runtime.awaitIdentitySettlement()),
    );
    this.reconcile();
    const errors: unknown[] = [];
    for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
    return errors;
  }

  dispose(): void {
    this.#wide?.release();
    this.#wide = null;
    for (const hold of this.#compact.values()) hold.release();
    this.#compact.clear();
  }
}
