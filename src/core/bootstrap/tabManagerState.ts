import { isRecord } from '@/utils/plainData';

import { isProjectColor, type ProjectColor } from '../types/project';
import type { ProviderId } from '../types/provider';
import { isValidSessionMetadataId } from './storagePaths';

/** A named, foldable run of adjacent tabs. It only organizes the tab bar and never affects its sessions. */
export interface TabGroup {
  readonly id: string;
  readonly name: string;
  /** Shares the theme palette projects use. */
  readonly color: ProjectColor;
  /** The tab bar shows only the group's name in place of its tabs. */
  readonly collapsed: boolean;
}

/** Draft selections can predate profiles. A null id keeps such a draft unassociated. */
export interface DraftProfile {
  readonly id: string | null;
  readonly reasoning: string | null;
  readonly permissionMode: string | null;
}

function decodeDraftProfile(value: unknown): DraftProfile | undefined {
  if (!isRecord(value)) return;
  const { id, reasoning, permissionMode } = value;
  if ((id === null || isNonBlankString(id)) && (reasoning === null || isNonBlankString(reasoning))
    && (permissionMode === null || isNonBlankString(permissionMode))) return { id, reasoning, permissionMode };
}

/** Chat tab workspace state persisted per view across restarts. */
export interface AppTabManagerState {
  openTabs: Array<{
    tabId: string;
    conversationId: string | null;
    draftModel?: string;
    draftProfile?: DraftProfile;
    providerId?: ProviderId | null;
    /** User-chosen tab label; independent of the bound conversation's title. */
    label?: string;
    /** The active entry was the wide viewer's replaceable preview, not a retained tab. */
    preview?: true;
    /** The `tabGroups` entry the tab belongs to; members are adjacent. */
    groupId?: string;
  }>;
  /** Every group with at least one tab in `openTabs`. */
  tabGroups?: TabGroup[];
  activeTabId: string | null;
  expandedTitleTabIds?: string[];
}

/** Longest custom tab label, in Unicode code points. */
export const TAB_LABEL_MAX_LENGTH = 32;

/** Trims and bounds a user-entered tab label; null clears the label. */
export function normalizeTabLabel(value: string): string | null {
  const label = Array.from(value.trim()).slice(0, TAB_LABEL_MAX_LENGTH).join('').trim();
  return label.length > 0 ? label : null;
}

export const TAB_WORKSPACE_VIEW_STATE_KEY = 'tabWorkspace';
export const TAB_WORKSPACE_VIEW_STATE_VERSION = 1;
export type TabWorkspaceViewState = AppTabManagerState & {
  version: typeof TAB_WORKSPACE_VIEW_STATE_VERSION;
};

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function decodeTabGroups(data: unknown): Map<string, TabGroup> | null {
  if (!Array.isArray(data)) return null;
  const groups = new Map<string, TabGroup>();
  for (const group of data) {
    if (
      !isRecord(group)
      || !isNonBlankString(group.id)
      || groups.has(group.id)
      || typeof group.name !== 'string'
      || normalizeTabLabel(group.name) !== group.name
      || !isProjectColor(group.color)
      || typeof group.collapsed !== 'boolean'
    ) {
      return null;
    }
    groups.set(group.id, { id: group.id, name: group.name, color: group.color, collapsed: group.collapsed });
  }
  return groups;
}

export function decodeTabWorkspaceViewState(data: unknown): AppTabManagerState | null {
  if (
    !isRecord(data)
    || data.version !== TAB_WORKSPACE_VIEW_STATE_VERSION
    || !Array.isArray(data.openTabs)
    || (data.activeTabId !== null && !isNonBlankString(data.activeTabId))
  ) {
    return null;
  }

  const groups = decodeTabGroups('tabGroups' in data ? data.tabGroups : []);
  if (!groups) return null;
  const usedGroupIds = new Set<string>();

  const openTabs: AppTabManagerState['openTabs'] = [];
  const openTabIds = new Set<string>();
  for (const tab of data.openTabs) {
    if (
      !isRecord(tab)
      || !isNonBlankString(tab.tabId)
      || openTabIds.has(tab.tabId)
      || (
        tab.conversationId !== null
        && (
          !isNonBlankString(tab.conversationId)
          || !isValidSessionMetadataId(tab.conversationId)
        )
      )
      || (
        'draftModel' in tab
        && !isNonBlankString(tab.draftModel)
      )
      || (
        typeof tab.conversationId === 'string'
        && 'draftModel' in tab
      )
      || ('providerId' in tab && (
        (!isNonBlankString(tab.providerId) && tab.providerId !== null)
        || tab.conversationId !== null || !isNonBlankString(tab.draftModel)
      ))
      || ('label' in tab && (typeof tab.label !== 'string' || normalizeTabLabel(tab.label) !== tab.label))
      || ('preview' in tab && (tab.preview !== true || tab.tabId !== data.activeTabId))
      || ('groupId' in tab && (
        typeof tab.groupId !== 'string'
        || !groups.has(tab.groupId)
        || (usedGroupIds.has(tab.groupId) && openTabs.at(-1)?.groupId !== tab.groupId)
      ))
    ) {
      return null;
    }

    const draftProfile = tab.conversationId === null ? decodeDraftProfile(tab.draftProfile) : undefined;
    openTabs.push({
      ...(draftProfile ? { draftProfile } : {}),
      tabId: tab.tabId,
      conversationId: tab.conversationId,
      ...(typeof tab.draftModel === 'string' ? { draftModel: tab.draftModel } : {}),
      ...('providerId' in tab ? { providerId: tab.providerId as string | null } : {}),
      ...(typeof tab.label === 'string' ? { label: tab.label } : {}),
      ...(tab.preview === true ? { preview: true as const } : {}),
      ...(typeof tab.groupId === 'string' ? { groupId: tab.groupId } : {}),
    });
    if (typeof tab.groupId === 'string') usedGroupIds.add(tab.groupId);
    openTabIds.add(tab.tabId);
  }

  if (usedGroupIds.size !== groups.size) return null;
  if (data.activeTabId !== null && !openTabIds.has(data.activeTabId)) {
    return null;
  }
  if (openTabs.length > 0 && data.activeTabId === null) {
    return null;
  }

  const expandedTitleTabIds: string[] = [];
  if ('expandedTitleTabIds' in data) {
    if (!Array.isArray(data.expandedTitleTabIds)) return null;

    const seenExpandedTabIds = new Set<string>();
    for (const tabId of data.expandedTitleTabIds) {
      if (
        !isNonBlankString(tabId)
        || !openTabIds.has(tabId)
        || seenExpandedTabIds.has(tabId)
      ) {
        return null;
      }
      expandedTitleTabIds.push(tabId);
      seenExpandedTabIds.add(tabId);
    }
  }

  return {
    openTabs,
    ...(groups.size > 0 ? { tabGroups: [...groups.values()] } : {}),
    activeTabId: data.activeTabId,
    ...(expandedTitleTabIds.length > 0 ? { expandedTitleTabIds } : {}),
  };
}
