import type { ProviderExecutionConfiguration, ProviderSystemInstructions } from '@/core/execution';
import type { ExecutionWorkspace } from '@/core/process/execution-target/types';
import { buildSystemPrompt } from '@/core/prompt/mainAgent';
import type { ClaudianSettings } from '@/core/types';
import type { SessionInstructions } from '@/features/chat/execution/SessionInstructions';
import { defaultChatSeed } from '@/features/chat/utils/chatCreation';
import type { FeatureHost } from '@/features/FeatureHost';

/** The host Vault root used for local filesystem operations and session configuration. */
export function getChatWorkingDirectory(host: Pick<FeatureHost, 'providerHost'>): string {
  return host.providerHost.workingDirectory ?? '.';
}

/**
 * The Main Agent prompt a chat destination sends, resolved by the shared core builder from current settings,
 * the execution platform and Vault path, and the session's own instructions (for example, a project paragraph).
 */
export function resolveChatSystemInstructions(
  settings: Pick<ClaudianSettings, 'mediaFolder' | 'systemPrompt' | 'userName' | 'enableWidgets' | 'enableExperimentalChat'>,
  workspace: ExecutionWorkspace,
  sections?: SessionInstructions,
): ProviderSystemInstructions {
  return {
    kind: 'main-agent',
    instructions: buildSystemPrompt({
      customPrompt: settings.systemPrompt,
      mediaFolder: settings.mediaFolder,
      userName: settings.userName,
      vaultPath: workspace.workingDirectory,
      platformFamily: workspace.platformFamily,
      ...sections,
      newChatRole: defaultChatSeed(settings).chatRole,
      widgets: settings.enableWidgets !== false,
    }),
  };
}

/** Settings come from the destination that displays and submits them. */
export function buildChatExecutionConfiguration(
  settings: Pick<ProviderExecutionConfiguration, 'model' | 'reasoning' | 'permissionMode' | 'serviceTier'>,
  systemInstructions: ProviderSystemInstructions,
): ProviderExecutionConfiguration {
  return {
    model: settings.model,
    reasoning: settings.reasoning,
    permissionMode: settings.permissionMode,
    serviceTier: settings.serviceTier,
    systemInstructions,
  };
}
