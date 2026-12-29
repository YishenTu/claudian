import type { App } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, ProjectReader } from '@/core/types';
import type { NewChatKind } from '@/features/chat/ChatFeatureHost';
import type { ResolvedDraftOptions } from '@/features/chat/session-messaging/sessionOptionResolution';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { NavigationRequestCheck } from '@/features/chat/tabs/TabConversationNavigation';
import type { DraftSeed } from '@/features/chat/tabs/types';

/**
 * A resume takes its context from the held runtime. Only fresh drafts can prefill input. A new draft without a seed is
 * the blank chat a view falls back to, and is the default kind; a seed without a role asks for a Quick Chat.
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
