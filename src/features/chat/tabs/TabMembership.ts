import type { AppTabManagerState, TabGroup } from '@/core/bootstrap/tabManagerState';
import type { ProviderId } from '@/core/providers/types';
import type { TabId } from '@/features/chat/ChatFeatureHost';
import type { SessionIdentity } from '@/features/chat/sessions/ChatSessionRuntime';
import type { BlankTabSelection, TabIdentity } from '@/features/chat/tabs/TabIdentity';
import type { AssembledTabRuntime, TabMembershipView } from '@/features/chat/tabs/types';

type HeldDraft = (id: TabId) => SessionIdentity | undefined;

/** A restored tab not yet assembled, or an assembled runtime. */
export type TabMember =
  | { readonly kind: 'restored'; readonly identity: TabIdentity }
  | { readonly kind: 'assembled'; readonly runtime: AssembledTabRuntime };

/** The member's identity: the restored record itself, or the runtime's session-backed view. */
export function memberIdentity(member: TabMember): Readonly<TabIdentity> {
  return member.kind === 'restored' ? member.identity : member.runtime;
}

// A restored member remains admitted during assembly. A close claim is reversible
// and can overlap both a reservation and admission until teardown finishes.
type TabRecord = { closeClaimed: boolean; groupId?: string } & (
  | { phase: 'reserved'; member: null }
  | { phase: 'uncommitted'; member: TabMember; reserved: boolean }
  | { phase: 'admitted'; member: TabMember; reserved: boolean; activation: number | null }
);

/**
 * One record per tab: membership, admission, close claims, assembly reservations, and committed
 * activation history, plus tab groups and the optimistic active tab. Only TabManager and the owners it composes
 * (activation, close policy) mutate it; collaborators read it through `TabMembershipView`.
 */
export class TabMembership implements TabMembershipView {
  readonly #records = new Map<TabId, TabRecord>();
  /** Groups with at least one member. Members are always adjacent in membership order. */
  readonly #groups = new Map<string, TabGroup>();
  #activeTabId: TabId | null = null;
  #activationClock = 0;
  /**
   * `live` admits work; `draining` fences new work while identity reports still reach the shutdown
   * snapshot; `sealed` freezes identities once that snapshot is final.
   */
  #shutdown: 'live' | 'draining' | 'sealed' = 'live';

  // ============================================
  // Reads
  // ============================================

  isDestroyed(): boolean {
    return this.#shutdown !== 'live';
  }

  /** Shutdown has begun but the final identity snapshot is not sealed yet. */
  isShutdownSnapshotOpen(): boolean {
    return this.#shutdown === 'draining';
  }

  /** The optimistic active tab; committed activation history is recorded separately. */
  getActiveTabId(): TabId | null {
    return this.#activeTabId;
  }

  getMember(tabId: TabId): TabMember | null {
    return this.#records.get(tabId)?.member ?? null;
  }

  getIdentity(tabId: TabId): Readonly<TabIdentity> | null {
    const member = this.getMember(tabId);
    return member ? memberIdentity(member) : null;
  }

  getTab(tabId: TabId): AssembledTabRuntime | null {
    const member = this.getMember(tabId);
    return member?.kind === 'assembled' ? member.runtime : null;
  }

  getAllTabs(): AssembledTabRuntime[] {
    return this.#members().flatMap(member => (member.kind === 'assembled' ? [member.runtime] : []));
  }

  getTabIdentities(): readonly Readonly<TabIdentity>[] {
    return this.#members().map(memberIdentity);
  }

  get size(): number {
    return this.#members().length;
  }

  /** Owned or reserved: the ID cannot be taken by another tab. */
  holds(tabId: TabId): boolean {
    return this.#records.has(tabId);
  }

  isTabAlive(tab: Readonly<TabIdentity>): boolean {
    return !this.isDestroyed() && this.isAvailableToAdmittedClose(tab);
  }

  isTabStateMutable(tab: Readonly<TabIdentity>): boolean {
    return !this.isDestroyed() && this.isOwned(tab);
  }

  isCloseClaimed(tabId: TabId): boolean {
    return this.#records.get(tabId)?.closeClaimed ?? false;
  }

  /** Owned and not closing, even while a close is claimed or the manager shuts down. */
  isOwned(tab: Readonly<TabIdentity>): boolean {
    return tab.lifecycleState !== 'closing' && this.getIdentity(tab.id) === tab;
  }

  /** Owned and not claimed by a close; ignores shutdown so a close admitted before it can finish. */
  isAvailableToAdmittedClose(tab: Readonly<TabIdentity>): boolean {
    return !this.isCloseClaimed(tab.id) && this.isOwned(tab);
  }

  hasAdmittedProvider(providerId: ProviderId): boolean {
    return [...this.#records.values()].some(record => {
      if (record.phase !== 'admitted') return false;
      const identity = memberIdentity(record.member);
      return identity.providerId === providerId && identity.lifecycleState !== 'closing';
    });
  }

  // ============================================
  // Membership transitions
  // ============================================

  /** Fences new work; a later call leaves an already-begun shutdown unchanged. */
  beginShutdown(): void {
    if (this.#shutdown === 'live') this.#shutdown = 'draining';
  }

  setActiveTabId(tabId: TabId | null): void {
    // A layout change clears the active tab on the way to the next one.
    const previous = this.#activeTabId ?? this.getRetainedActiveTabId();
    this.#activeTabId = tabId;
    // Opening a folded tab reveals it; returning to the tab last worked in does not.
    if (tabId !== null && tabId !== previous) this.unfold(tabId);
  }

  /** Holds `tabId` for an assembly: a new ID, or the restored tab being assembled. */
  reserve(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (!record) this.#records.set(tabId, { phase: 'reserved', member: null, closeClaimed: false });
    else if (record.phase !== 'reserved') record.reserved = true;
  }

  endReservation(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (record?.phase === 'reserved') this.#records.delete(tabId);
    else if (record) record.reserved = false;
  }

  /** Appends an admitted restored tab; a saved group's tabs are adjacent, so they arrive one after another. */
  addRestored(identity: TabIdentity, group: TabGroup | null = null): void {
    this.#records.set(identity.id, {
      phase: 'admitted', member: { kind: 'restored', identity }, closeClaimed: false, reserved: false, activation: null,
      groupId: group?.id,
    });
    if (group) this.#groups.set(group.id, group);
  }

  /** Unloads an assembled tab to its restored identity, keeping position and activation history. */
  unload(identity: TabIdentity): void {
    const record = this.#records.get(identity.id);
    if (record?.member?.kind === 'assembled') record.member = { kind: 'restored', identity };
  }

  /** Replaces a restored tab's identity in place, invalidating assemblies of the old one. */
  replaceRestored(identity: TabIdentity): void {
    const record = this.#records.get(identity.id);
    if (record?.member?.kind === 'restored') record.member = { kind: 'restored', identity };
  }

  /**
   * Installs an assembled runtime on its reserved ID. A restored tab keeps its position; a new
   * tab joins membership order when its assembly completes.
   */
  install(runtime: AssembledTabRuntime): void {
    const record = this.#records.get(runtime.id);
    if (!record) throw new Error(`Tab ID is not reserved: ${runtime.id}`);
    const member: TabMember = { kind: 'assembled', runtime };
    if (record.phase === 'reserved') {
      this.#records.delete(runtime.id);
      this.#records.set(runtime.id, { phase: 'uncommitted', member, reserved: true, closeClaimed: record.closeClaimed });
    } else {
      record.member = member;
    }
  }

  admit(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (record?.phase === 'uncommitted') {
      this.#records.set(tabId, { ...record, phase: 'admitted', activation: null });
    }
  }

  claimClose(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (record) record.closeClaimed = true;
  }

  releaseCloseClaim(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (record) record.closeClaimed = false;
  }

  /** The irreversible start of teardown: the tab leaves persistence and activation history. */
  beginClose(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (!record?.member) return;
    if (record.member.kind === 'assembled') record.member.runtime.session.beginClose();
    else record.member.identity.lifecycleState = 'closing';
    const { member, reserved, closeClaimed } = record;
    this.#records.set(tabId, { phase: 'uncommitted', member, reserved, closeClaimed });
    this.#dropEmptyGroups();
  }

  /** Drops the tab; a reserved ID stays held until its assembly settles. */
  remove(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (!record || record.phase === 'reserved') return;
    if (record.reserved) {
      this.#records.set(tabId, { phase: 'reserved', member: null, closeClaimed: record.closeClaimed });
    } else {
      this.#records.delete(tabId);
    }
  }

  /** Applies a blank-draft reselection; sealed identities no longer change. */
  selectDraft(tabId: TabId, selection: BlankTabSelection): void {
    const member = this.getMember(tabId);
    if (member?.kind === 'assembled') {
      member.runtime.session.selectDraft(selection.providerId, selection.draftModel);
    } else if (member && this.#shutdown !== 'sealed') {
      if (member.identity.providerId !== selection.providerId) delete member.identity.draftProfile;
      member.identity.providerId = selection.providerId;
      member.identity.draftModel = selection.draftModel;
    }
  }

  /** Returns whether the label changed; null clears it. */
  setLabel(tabId: TabId, label: string | null): boolean {
    const member = this.getMember(tabId);
    if (!member) return false;
    if (member.kind === 'assembled') return member.runtime.session.setLabel(label);
    if ((member.identity.label ?? null) === label) return false;
    if (label === null) delete member.identity.label;
    else member.identity.label = label;
    return true;
  }

  /**
   * Moves a tab before another member, or to the end (null), into `group` or out of any group (null). Records are
   * kept, so admission, activation history and the runtime are untouched. Groups stay adjacent: a member lands
   * within its group's run, and other tabs land after a run they would split. A group without members yet starts
   * with this tab. Returns whether order or membership changed.
   */
  move(tabId: TabId, beforeTabId: TabId | null, group: TabGroup | null): boolean {
    const record = this.#records.get(tabId);
    if (!record?.member || tabId === beforeTabId) return false;
    const before = this.#memberIds();
    const ids = before.filter(id => id !== tabId);
    let index = beforeTabId === null ? ids.length : ids.indexOf(beforeTabId);
    if (index < 0) return false;

    const first = group ? ids.findIndex(id => this.#records.get(id)?.groupId === group.id) : -1;
    index = first >= 0 ? Math.min(Math.max(index, first), this.#runEnd(ids, first)) : this.#pastSplitRun(ids, index);
    ids.splice(index, 0, tabId);

    const regrouped = record.groupId !== group?.id;
    if (!regrouped && ids.every((id, at) => id === before[at])) return false;
    if (group && !this.#groups.has(group.id)) this.#groups.set(group.id, group);
    record.groupId = group?.id;
    this.#reorder(ids);
    this.#dropEmptyGroups();
    return true;
  }

  getGroup(tabId: TabId): TabGroup | null {
    const groupId = this.#records.get(tabId)?.groupId;
    return groupId === undefined ? null : this.#groups.get(groupId) ?? null;
  }

  getGroups(): readonly TabGroup[] {
    return [...this.#groups.values()];
  }

  /** Returns whether the group changed. */
  updateGroup(groupId: string, patch: Partial<Omit<TabGroup, 'id'>>): boolean {
    const group = this.#groups.get(groupId);
    if (!group) return false;
    const updated = { ...group, ...patch };
    if (updated.name === group.name && updated.color === group.color && updated.collapsed === group.collapsed) return false;
    this.#groups.set(groupId, updated);
    return true;
  }

  /** Unfolds the group hiding a tab, if any. Returns whether the group changed. */
  unfold(tabId: TabId): boolean {
    const group = this.getGroup(tabId);
    return !!group && this.updateGroup(group.id, { collapsed: false });
  }

  /** Moves a whole group before a tab, or to the end (null), never into another group. */
  moveGroup(groupId: string, beforeTabId: TabId | null): boolean {
    const before = this.#memberIds();
    const members = before.filter(id => this.#records.get(id)?.groupId === groupId);
    const ids = before.filter(id => !members.includes(id));
    const index = beforeTabId === null ? ids.length : ids.indexOf(beforeTabId);
    if (index < 0 || members.length === 0) return false;
    ids.splice(this.#pastSplitRun(ids, index), 0, ...members);
    if (ids.every((id, at) => id === before[at])) return false;
    this.#reorder(ids);
    return true;
  }

  /** Dissolves a group, leaving its tabs where they are. */
  ungroup(groupId: string): boolean {
    if (!this.#groups.delete(groupId)) return false;
    for (const record of this.#records.values()) if (record.groupId === groupId) delete record.groupId;
    return true;
  }

  /** `index`, or the end of the group run that inserting there would split. */
  #pastSplitRun(ids: readonly TabId[], index: number): number {
    const groupId = this.#records.get(ids[index])?.groupId;
    const splits = groupId !== undefined && index > 0 && this.#records.get(ids[index - 1])?.groupId === groupId;
    return splits ? this.#runEnd(ids, index) : index;
  }

  /** The index after the last member of the group run that `ids[index]` belongs to. */
  #runEnd(ids: readonly TabId[], index: number): number {
    const groupId = this.#records.get(ids[index])?.groupId;
    let end = index;
    while (end < ids.length && this.#records.get(ids[end])?.groupId === groupId) end++;
    return end;
  }

  #memberIds(): TabId[] {
    return [...this.#records].flatMap(([id, record]) => (record.member ? [id] : []));
  }

  /** Applies a new member order; reserved IDs without a member keep their places. */
  #reorder(ids: readonly TabId[]): void {
    const order = ids[Symbol.iterator]();
    const entries = [...this.#records].map(([id, record]): [TabId, TabRecord] => {
      const next = record.member ? order.next().value as TabId : id;
      return [next, this.#records.get(next)!];
    });
    this.#records.clear();
    for (const [id, record] of entries) this.#records.set(id, record);
  }

  #dropEmptyGroups(): void {
    const used = new Set([...this.#records.values()].map(record => record.groupId));
    for (const groupId of this.#groups.keys()) if (!used.has(groupId)) this.#groups.delete(groupId);
  }

  /** Seals every identity for the final shutdown snapshot. */
  sealIdentities(heldDraft: HeldDraft): void {
    if (this.#shutdown === 'sealed') return;
    this.#shutdown = 'sealed';
    for (const member of this.#members()) {
      if (member.kind === 'assembled') {
        member.runtime.session.sealIdentity();
      } else if (!member.identity.conversationId) {
        const draft = heldDraft(member.identity.id);
        if (!draft) continue;
        const { providerId, draftModel, draftProfile } = draft;
        Object.assign(member.identity, { providerId, draftModel, draftProfile });
      }
    }
  }

  clear(): void {
    this.#records.clear();
    this.#groups.clear();
    this.#activeTabId = null;
  }

  // ============================================
  // Committed activation history
  // ============================================

  /** Records a committed activation of an admitted tab, making it the most recent. */
  recordCommittedActivation(tabId: TabId): void {
    const record = this.#records.get(tabId);
    if (record?.phase === 'admitted') record.activation = ++this.#activationClock;
  }

  /** The most recently activated retained tab, so a shown preview never displaces it. */
  getRetainedActiveTabId(excludedTabId: TabId | null = null, requireLive = false): TabId | null {
    let latest: { tabId: TabId; activation: number } | null = null;
    for (const [tabId, record] of this.#records) {
      if (
        tabId === excludedTabId
        || record.phase !== 'admitted'
        || record.activation === null
        || !this.#isRetained(record.member)
        || (requireLive && !this.isTabAlive(memberIdentity(record.member)))
      ) continue;
      if (!latest || record.activation > latest.activation) latest = { tabId, activation: record.activation };
    }
    return latest?.tabId ?? null;
  }

  /**
   * Every retained tab identity without runtime lifecycle state. A preview persists only while
   * active, so the wide viewer's selection (a session or a new draft) survives reload.
   */
  getPersistedState(heldDraft: HeldDraft): AppTabManagerState {
    const activePreviewId = this.#activePreviewId();
    const openTabs: AppTabManagerState['openTabs'] = [];
    for (const [tabId, record] of this.#records) {
      const isActivePreview = tabId === activePreviewId;
      if (record.phase !== 'admitted' || (!isActivePreview && !this.#isRetained(record.member))) continue;
      const tab = memberIdentity(record.member);
      // Mounted tabs own their sealed shutdown snapshot. A parked draft may still be edited in the wide viewer.
      const draft = tab.conversationId !== null ? undefined
        : record.member.kind === 'assembled' ? record.member.runtime.session
        : this.#shutdown === 'sealed' ? tab : heldDraft(tabId) ?? tab;
      const draftProfile = draft?.draftProfile;
      openTabs.push({
        tabId: tab.id,
        conversationId: tab.conversationId,
        ...(draft?.draftModel && { draftModel: draft.draftModel, providerId: draft.providerId }),
        ...(draftProfile && { draftProfile }),
        ...(tab.label ? { label: tab.label } : {}),
        ...(isActivePreview ? { preview: true as const } : {}),
        ...(record.groupId === undefined ? {} : { groupId: record.groupId }),
      });
    }
    const tabGroups = this.getGroups().filter(group => openTabs.some(tab => tab.groupId === group.id));
    return {
      openTabs,
      ...(tabGroups.length > 0 ? { tabGroups } : {}),
      activeTabId: activePreviewId ?? this.getRetainedActiveTabId(),
    };
  }

  /** The most recently activated admitted tab, when it is a provisional preview. */
  #activePreviewId(): TabId | null {
    let latest: { tabId: TabId; activation: number; member: TabMember } | null = null;
    for (const [tabId, record] of this.#records) {
      if (record.phase !== 'admitted' || record.activation === null) continue;
      if (!latest || record.activation > latest.activation) {
        latest = { tabId, member: record.member, activation: record.activation };
      }
    }
    return latest && !this.#isRetained(latest.member) ? latest.tabId : null;
  }

  #isRetained(member: TabMember): boolean {
    return memberIdentity(member).lifecycleState !== 'provisional';
  }

  #members(): TabMember[] {
    return [...this.#records.values()].flatMap(record => (record.member ? [record.member] : []));
  }
}
