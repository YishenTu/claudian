import type { App } from 'obsidian';

import type { ProviderId } from '@/core/providers/types';
import type { ProjectReader } from '@/core/types';
import type { ResolvedDraftOptions } from '@/features/chat/session-messaging/sessionOptionResolution';
import type { ChatSessionRuntime } from '@/features/chat/sessions/ChatSessionRuntime';
import type { NavigationRequestCheck } from '@/features/chat/tabs/TabConversationNavigation';
import type { DraftSeed } from '@/features/chat/tabs/types';

/** A resume takes its context from the held runtime. Only fresh drafts can prefill input. */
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

/** The raw project a session belongs to, or its blank draft is seeded with. */
export function sessionProjectId(runtime: ChatSessionRuntime): string | undefined {
  return runtime.model.conversationController.context.projectId;
}

/**
 * What New starts from the session the user is in: a draft in that session's live, unarchived project, or a draft
 * with no project. Explicit seeds (a project row's New, Linked content) do not pass through here.
 */
export function inheritedDraftSeed(
  projects: Pick<ProjectReader, 'get'>,
  source: { readonly session: { readonly runtime: ChatSessionRuntime } } | null | undefined,
): DraftSeed {
  const project = source ? projects.get(sessionProjectId(source.session.runtime)) : null;
  return project && !project.isArchived ? { projectId: project.id } : {};
}
