import { TFolder } from 'obsidian';

import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { SessionToolContextArgs, SessionToolContextResult } from '@/core/session-tools/sessionToolSpecs';
import type { ConversationSummary } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { readChatArtifacts } from '@/features/chat/conversation/ChatArtifacts';
import { defaultChatSeed } from '@/features/chat/utils/chatCreation';
import { throwIfAborted } from '@/utils/abort';

type ContextHost = Pick<ChatFeatureHost,
  'app' | 'getConversationSummary' | 'loadChatParticipants' | 'updateChatContext' | 'projects' | 'settings' | 'providerHost'
>;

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
  const { chatMembership, parentSessionId } = caller;
  if (!chatMembership && args.action !== 'get') throw new Error('This action requires an orchestrator or worker session.');

  throwIfAborted(signal, 'Session tool call was cancelled');
  if (args.action === 'participants') {
    const path = args.path === undefined ? undefined : resolveTaskFolderPath(host, args.path);
    const result = await host.loadChatParticipants(caller.id, path);
    throwIfAborted(signal, 'Session tool call was cancelled');
    return result;
  }

  if (chatMembership?.phase === 'pending') throw new Error('The chat’s orchestrator is unavailable.');
  if (args.action === 'artifacts') {
    const folderPath = chatMembership?.taskFolderPath ?? null;
    if (!folderPath) return { folderPath, files: [], backlinks: [] };
    const artifacts = readChatArtifacts(host.app, folderPath);
    if (!artifacts) throw new Error(`The registered task folder "${folderPath}" is missing from the vault.`);
    return artifacts;
  }

  // Match the provider's filesystem view, including Windows vaults accessed through WSL.
  const root = host.providerHost.workingDirectory;
  const workspace = root ? await ProviderRegistry.resolveExecutionWorkspace(host.providerHost, caller.providerId, root) : null;
  throwIfAborted(signal, 'Session tool call was cancelled');
  if (args.action === 'set_folder') {
    await host.updateChatContext(caller.id, { taskFolderPath: resolveTaskFolderPath(host, args.path) });
  } else if (args.action === 'rename') {
    await host.updateChatContext(caller.id, { title: args.title });
  }

  const owner = host.getConversationSummary(chatMembership?.orchestratorId ?? caller.id);
  if (!owner) throw new Error('The chat is unavailable.');
  const project = host.projects.get(owner.projectId);
  const context = {
    sessionId: caller.id,
    title: owner.title,
    vaultPath: workspace?.workingDirectory ?? null,
    project: project ? { id: project.id, name: project.name, memoryPath: project.memoryPath } : null,
    newChatDefault: defaultChatSeed(host.settings).chatRole ?? 'quick_chat' as const,
    ...(parentSessionId && { parentSessionId }),
  };
  if (!chatMembership) {
    return { ...context, role: 'quick_chat', orchestratorId: null, folderPath: null, notePath: null };
  }
  const folderPath = owner.chatMembership?.taskFolderPath ?? null;
  return {
    ...context, role: chatMembership.role, orchestratorId: chatMembership.orchestratorId,
    folderPath, notePath: folderPath ? `${folderPath}/Task.md` : null,
  };
}
