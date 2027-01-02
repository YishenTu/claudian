import type { App } from 'obsidian';

import type { DraftProfile } from '@/core/bootstrap/tabManagerState';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, ProjectReader } from '@/core/types';
import type { NewChatKind } from '@/features/chat/ChatFeatureHost';
import type { ResolvedDraftOptions } from '@/features/chat/session-messaging/sessionOptionResolution';
import type { NavigationRequestCheck } from '@/features/chat/tabs/TabConversationNavigation';
import type { DraftSeed } from '@/features/chat/tabs/types';
import { defaultChatSeed } from '@/features/chat/utils/chatCreation';

/**
 * A resume keeps its held runtime. New without a seed uses the default kind. A seed without a role asks for
 * Quick Chat. New for a note can prefill a mention, and a fresh draft can supply text.
 */
export type DraftRequest =
  | { kind: 'new'; seed?: DraftSeed; draftModel?: string; draftProfile?: DraftProfile; providerId?: ProviderId | null }
  | { kind: 'fresh'; options: ResolvedDraftOptions; isCurrent: NavigationRequestCheck }
  | { kind: 'resume'; sessionKey: string; relink?: 'active-note' };

/** Whether Linked content still exists; vaults without path lookup accept every path. */
export function linkedContentExists(app: Pick<App, 'vault'>, contentPath: string): boolean {
  const { vault } = app;
  return typeof vault.getAbstractFileByPath !== 'function'
    || vault.getAbstractFileByPath(contentPath) !== null;
}

/** Both kinds keep the current live project. Only the default kind follows the experiment setting. */
export function inheritedDraftSeed(
  host: { readonly settings: Pick<ClaudianSettings, 'enableExperimentalChat'>; readonly projects: Pick<ProjectReader, 'get'> },
  projectId: string | undefined,
  kind: NewChatKind = 'default',
): DraftSeed {
  const project = host.projects.get(projectId);
  const seed = project && !project.isArchived ? { projectId: project.id } : {};
  return kind === 'quick' ? seed : { ...seed, ...defaultChatSeed(host.settings) };
}
