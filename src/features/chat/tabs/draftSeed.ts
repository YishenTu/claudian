import type { App } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, ProjectReader } from '@/core/types';
import type { NewChatKind } from '@/features/chat/ChatFeatureHost';
import type { ResolvedDraftOptions } from '@/features/chat/session-messaging/sessionOptionResolution';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { NavigationRequestCheck } from '@/features/chat/tabs/TabConversationNavigation';
import type { DraftSeed } from '@/features/chat/tabs/types';

/**
 * A resume keeps its held runtime. New without a seed uses the default kind. A seed without a role asks for
 * Quick Chat. New for a note can prefill a mention, and a fresh draft can supply text.
 */
export type DraftRequest =
  | { kind: 'new'; seed?: DraftSeed; draftModel?: string; providerId?: ProviderId | null }
  | { kind: 'fresh'; options: ResolvedDraftOptions; isCurrent: NavigationRequestCheck }
  | { kind: 'resume'; sessionKey: string; relink?: 'active-note' };

/** Whether Linked content still exists; vaults without path lookup accept every path. */
export function linkedContentExists(app: Pick<App, 'vault'>, contentPath: string): boolean {
  const { vault } = app;
  return typeof vault.getAbstractFileByPath !== 'function'
    || vault.getAbstractFileByPath(contentPath) !== null;
}

/** The kind of chat New starts. Automation and delegation choose their own and never read this. */
export function defaultChatSeed(settings: Pick<ClaudianSettings, 'enableExperimentalChat'>): Pick<DraftSeed, 'chatRole'> {
  return settings.enableExperimentalChat ? { chatRole: 'orchestrator' } : {};
}

type DraftSource = { readonly session: { readonly runtime: ChatSessionRuntime } } | null | undefined;

/** Both kinds keep the current live project. Only the default kind follows the experiment setting. */
export function inheritedDraftSeed(
  host: { readonly settings: Pick<ClaudianSettings, 'enableExperimentalChat'>; readonly projects: Pick<ProjectReader, 'get'> },
  source: DraftSource,
  kind: NewChatKind = 'default',
): DraftSeed {
  const project = source ? host.projects.get(source.session.runtime.model.conversationController.context.projectId) : null;
  const seed = project && !project.isArchived ? { projectId: project.id } : {};
  return kind === 'quick' ? seed : { ...seed, ...defaultChatSeed(host.settings) };
}
