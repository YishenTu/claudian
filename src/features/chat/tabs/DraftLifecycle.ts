import type { ChatFeatureHost, TabId } from '@/features/chat/ChatFeatureHost';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { DraftSessionHold } from '@/features/chat/sessions/SessionRuntimePool';
import { type DraftRequest, linkedContentExists } from '@/features/chat/tabs/draftSeed';
import { ParkedDrafts } from '@/features/chat/tabs/ParkedDrafts';
import { generateTabId, type TabIdentity } from '@/features/chat/tabs/TabIdentity';
import type { TabMembership } from '@/features/chat/tabs/TabMembership';
import { refreshTabProviderUI } from '@/features/chat/tabs/tabProviderUI';
import type { AssembledTabRuntime, TabManagerCallbacks } from '@/features/chat/tabs/types';

/**
 * Owns one view's draft transfers. A compact identity and wide New can independently
 * refer to the same session. The pool keeps it alive until both holds are released.
 */
export class DraftLifecycle {
  readonly #parked = new ParkedDrafts();
  readonly #compact = new Map<TabId, DraftSessionHold>();
  #wide: DraftSessionHold | null = null;

  constructor(
    private readonly host: Pick<ChatFeatureHost, 'app' | 'sessionRuntimes' | 'projects'>,
    private readonly membership: TabMembership,
    private readonly callbacks: Pick<TabManagerCallbacks, 'onTabOrderChanged' | 'onTabConversationChanged'>,
  ) {}

  /** Stage the input before publication. Rollback can discard the target without consuming either store. */
  prepare(tab: AssembledTabRuntime, request?: DraftRequest, carryFrom?: AssembledTabRuntime): void {
    // The side draft belongs to the source session's side chat; `leaveSession` keeps it there.
    if (carryFrom) tab.controllers.drafts.restore('main', carryFrom.controllers.drafts.capture('main'), { merge: true });
    this.#parked.restoreInto(tab);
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
    if (linkedContentPath !== undefined) {
      if (!linkedContentExists(this.host.app, linkedContentPath)) throw new Error('Linked content is no longer available');
      tab.linkedContent.selectExplicit(linkedContentPath);
    }
    if (projectId !== undefined) tab.controllers.conversationController.seedDraftProject(projectId);
  }

  commit(tab: AssembledTabRuntime): void {
    this.#parked.commit(tab);
    tab.session.runtime.model.composer.commitRecovery();
    this.releaseCompact(tab.id);
  }

  park(tab: AssembledTabRuntime): void {
    this.#parked.park(tab);
  }

  /** A compact tab took its main draft to another session; the side draft waits with the side chat it was written for. */
  leaveSession(tab: AssembledTabRuntime): void {
    this.#parked.park(tab, ['side']);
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

  /** Only replace New's previous target after the incoming presentation commits. */
  leavePreview(tab: AssembledTabRuntime): void {
    this.park(tab);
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
      && this.#needsOwner(tab.session.runtime, tab))) {
      throw Object.assign(new Error('A wide draft already has unsent input.'), { code: 'draft-conflict' });
    }
  }

  needsFirstTurnOwner(tab: AssembledTabRuntime): boolean {
    return !tab.conversationId && this.#hasPendingInput(tab.session.runtime);
  }

  /** A first turn may have consumed the composer while preparing input it can still return. */
  #hasPendingInput(runtime: ChatSessionRuntime): boolean {
    return runtime.turns.isActive || !!runtime.peekModel?.hasPendingWork || !!runtime.peekModel?.composer.hasRecovery;
  }

  #needsOwner(runtime: ChatSessionRuntime, tab?: AssembledTabRuntime): boolean {
    return !runtime.conversationId && !this.compactOwner(runtime) && (
      (tab ? this.#parked.hasInput(tab) : this.#parked.hasParkedInput(runtime)) || this.#hasPendingInput(runtime)
    );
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
