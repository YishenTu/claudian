import { TFolder } from 'obsidian';

import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import type { SessionToolContextArgs, SessionToolContextResult, SessionToolParticipant } from '@/core/session-tools/sessionToolSpecs';
import type { ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { readCollaborationArtifacts } from '@/features/chat/conversation/CollaborationArtifacts';
import { throwIfAborted } from '@/utils/abort';

type ContextHost = Pick<ChatFeatureHost, 'app' | 'getConversationSummary' | 'loadConversationList' | 'updateCollaboration'>;

/** The bound session is the only source of identity, even if the user switches tabs during a call. */
export async function runContextTool(
  host: ContextHost,
  caller: ConversationSummary,
  args: SessionToolContextArgs,
  signal: AbortSignal,
): Promise<SessionToolContextResult> {
  if (!caller.collaborationRole) throw new Error('This session is not in a collaboration.');

  // The caller's owner was loaded with it. Only listing participants needs the rest of the vault.
  const sessions = args.action === 'participants' ? await host.loadConversationList() : [];
  throwIfAborted(signal, 'Session tool call was cancelled');
  const { orchestratorId, parentSessionId } = host.getConversationSummary(caller.id) ?? {};
  if (!orchestratorId) throw new Error('The collaboration orchestrator is unavailable.');

  if (args.action === 'participants') {
    const participants: SessionToolParticipant[] = [];
    for (const session of sessions) {
      if (!session.collaborationRole) continue;
      const member = host.getConversationSummary(session.id);
      if (member?.orchestratorId !== orchestratorId) continue;
      participants.push({
        sessionId: session.id, title: session.title, provider: session.providerId, role: session.collaborationRole,
        ...(member.parentSessionId && { parentSessionId: member.parentSessionId }),
        ...(session.id === caller.id && { self: true }),
        ...(session.isArchived && { archived: true }),
      });
    }
    return { participants };
  }

  if (args.action === 'set_folder') {
    const path = normalizeLinkedContentPath(args.path);
    const folder = path && host.app.vault.getAbstractFileByPath(path);
    if (!(folder instanceof TFolder)) throw new Error('Choose an existing folder inside the vault, using its vault-relative path.');
    await host.updateCollaboration(caller.id, { taskFolderPath: folder.path });
  } else if (args.action === 'rename') {
    await host.updateCollaboration(caller.id, { title: args.title });
  }

  const owner = host.getConversationSummary(orchestratorId);
  if (!owner) throw new Error('The collaboration orchestrator is unavailable.');
  const folderPath = owner.taskFolderPath ?? null;
  if (args.action === 'artifacts') {
    if (!folderPath) return { folderPath, files: [], backlinks: [] };
    const artifacts = readCollaborationArtifacts(host.app, folderPath);
    if (!artifacts) throw new Error(`The registered task folder "${folderPath}" is missing from the vault.`);
    return artifacts;
  }
  return {
    sessionId: caller.id, role: caller.collaborationRole, orchestratorId, title: owner.title, folderPath,
    ...(parentSessionId && { parentSessionId }),
  };
}
