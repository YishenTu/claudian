import { TFolder } from 'obsidian';

import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import type { SessionToolContextArgs, SessionToolContextResult } from '@/core/session-tools/sessionToolSpecs';
import type { ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { readChatArtifacts } from '@/features/chat/conversation/ChatArtifacts';
import { throwIfAborted } from '@/utils/abort';

type ContextHost = Pick<ChatFeatureHost, 'app' | 'getConversationSummary' | 'loadChatParticipants' | 'updateChatContext'>;

function resolveTaskFolderPath(host: ContextHost, input: string): string {
  const path = normalizeLinkedContentPath(input);
  const folder = path && host.app.vault.getAbstractFileByPath(path);
  if (!(folder instanceof TFolder)) throw new Error('Choose an existing folder inside the vault, using its vault-relative path.');
  return folder.path;
}

/** The bound session is the only source of identity, even if the user switches tabs during a call. */
export async function runContextTool(
  host: ContextHost,
  caller: ConversationSummary,
  args: SessionToolContextArgs,
  signal: AbortSignal,
): Promise<SessionToolContextResult> {
  if (!caller.chatMembership) throw new Error('This tool requires an orchestrator or worker session.');

  throwIfAborted(signal, 'Session tool call was cancelled');
  if (args.action === 'participants') {
    const path = args.path === undefined ? undefined : resolveTaskFolderPath(host, args.path);
    const result = await host.loadChatParticipants(caller.id, path);
    throwIfAborted(signal, 'Session tool call was cancelled');
    return result;
  }

  const { chatMembership, parentSessionId } = caller;
  if (chatMembership.phase !== 'ready') throw new Error('The chat’s orchestrator is unavailable.');
  const { orchestratorId } = chatMembership;
  if (args.action === 'set_folder') {
    await host.updateChatContext(caller.id, { taskFolderPath: resolveTaskFolderPath(host, args.path) });
  } else if (args.action === 'rename') {
    await host.updateChatContext(caller.id, { title: args.title });
  }

  const owner = host.getConversationSummary(orchestratorId);
  if (!owner) throw new Error('The chat’s orchestrator is unavailable.');
  const folderPath = owner.chatMembership?.taskFolderPath ?? null;
  if (args.action === 'artifacts') {
    if (!folderPath) return { folderPath, files: [], backlinks: [] };
    const artifacts = readChatArtifacts(host.app, folderPath);
    if (!artifacts) throw new Error(`The registered task folder "${folderPath}" is missing from the vault.`);
    return artifacts;
  }
  return {
    sessionId: caller.id, role: chatMembership.role, orchestratorId, title: owner.title, folderPath,
    ...(parentSessionId && { parentSessionId }),
  };
}
