import { TFolder } from 'obsidian';

import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import type { SessionToolContextArgs, SessionToolContextResult } from '@/core/session-tools/sessionToolSpecs';
import type { ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { readCollaborationArtifacts } from '@/features/chat/conversation/CollaborationArtifacts';
import { throwIfAborted } from '@/utils/abort';

type ContextHost = Pick<ChatFeatureHost, 'app' | 'getConversationSummary' | 'loadCollaborationParticipants' | 'updateCollaboration'>;

/** The bound session is the only source of identity, even if the user switches tabs during a call. */
export async function runContextTool(
  host: ContextHost,
  caller: ConversationSummary,
  args: SessionToolContextArgs,
  signal: AbortSignal,
): Promise<SessionToolContextResult> {
  if (!caller.collaboration) throw new Error('This session is not in a collaboration.');

  throwIfAborted(signal, 'Session tool call was cancelled');
  if (args.action === 'participants') {
    const { participants, complete } = await host.loadCollaborationParticipants(caller.id);
    throwIfAborted(signal, 'Session tool call was cancelled');
    return complete ? { participants } : { participants, incomplete: true };
  }

  const { collaboration, parentSessionId } = caller;
  if (collaboration.phase !== 'ready') throw new Error('The collaboration orchestrator is unavailable.');
  const { orchestratorId } = collaboration;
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
  const folderPath = owner.collaboration?.taskFolderPath ?? null;
  if (args.action === 'artifacts') {
    if (!folderPath) return { folderPath, files: [], backlinks: [] };
    const artifacts = readCollaborationArtifacts(host.app, folderPath);
    if (!artifacts) throw new Error(`The registered task folder "${folderPath}" is missing from the vault.`);
    return artifacts;
  }
  return {
    sessionId: caller.id, role: collaboration.role, orchestratorId, title: owner.title, folderPath,
    ...(parentSessionId && { parentSessionId }),
  };
}
