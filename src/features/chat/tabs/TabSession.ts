import type { ProviderId } from '@/core/providers/types';
import type { ChatSessionRuntime, SessionIdentity } from '@/features/chat/sessions/ChatSessionRuntime';
import type { TabLifecycleState } from '@/features/chat/tabs/ChatTab';
import type { TabIdentity } from '@/features/chat/tabs/TabIdentity';

/** The identity fields a tab owns; conversation, provider, and draft model belong to its session. */
export type TabPresentationIdentity = Pick<TabIdentity, 'id' | 'lifecycleState' | 'label'>;

/** A tab's presentation identity and projections of its independently owned session. */
export class TabSession {
  // Retention is a user choice. Sealing only freezes the identity reported at shutdown.
  private userClaimed = false;
  private sealedIdentity: SessionIdentity | null = null;

  constructor(
    private readonly identity: TabPresentationIdentity,
    readonly runtime: ChatSessionRuntime,
  ) {}

  get id(): string { return this.identity.id; }
  get lifecycleState(): TabLifecycleState { return this.identity.lifecycleState; }
  get label(): string | null { return this.identity.label ?? null; }
  get isUserClaimed(): boolean { return this.userClaimed; }
  get providerId(): ProviderId | null { return (this.sealedIdentity ?? this.runtime).providerId; }
  get conversationId(): string | null { return (this.sealedIdentity ?? this.runtime).conversationId; }
  get draftModel(): string | null { return (this.sealedIdentity ?? this.runtime).draftModel; }
  get draftProfile() { return (this.sealedIdentity ?? this.runtime).draftProfile; }
  get canNavigateConversation(): boolean { return this.runtime.canNavigateConversation; }
  get hasMainBackgroundWork(): boolean { return this.runtime.hasMainBackgroundWork; }

  selectDraft(providerId: ProviderId | null, model: string | null): void {
    this.runtime.selectDraft(providerId, model);
  }

  /** Freezes the session identity this tab reports into the view's final shutdown snapshot. */
  sealIdentity(): void {
    const { conversationId, providerId, draftModel, draftProfile } = this;
    this.sealedIdentity = { conversationId, providerId, draftModel, draftProfile };
  }
  /** Labels and retention belong to the tab, never the conversation it displays. */
  setLabel(label: string | null): boolean {
    if (this.label === label) return false;
    if (label === null) delete this.identity.label;
    else this.identity.label = label;
    return true;
  }
  commitAdmission(): void {
    if (this.lifecycleState === 'provisional') this.identity.lifecycleState = 'open';
  }
  beginClose(): void { this.identity.lifecycleState = 'closing'; }
  claimUserOwnership(): void { this.userClaimed = true; }
}
