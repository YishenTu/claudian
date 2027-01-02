import type { ExecutionPlatformFamily } from '@/core/process/execution-target/types';
import { renderExperimentalChatInstructions } from '@/core/prompt/experimentalChatPrompt';
import { DELEGATION_GUIDANCE, SCHEDULING_GUIDANCE } from '@/core/prompt/sessionToolGuidance';
import { getWidgetInstructions } from '@/core/prompt/widgetGuide';
import type { ChatRole } from '@/core/types';
import type { AttachmentFolder } from '@/utils/AttachmentFolder';

export interface SystemPromptSettings {
  attachmentFolder?: AttachmentFolder;
  customPrompt?: string;
  profilePrompt?: string;
  delegationProfiles?: readonly { name: string; description: string }[];
  vaultPath?: string;
  platformFamily: ExecutionPlatformFamily;
  userName?: string;
  /** What an independent new_chat starts, even if the current session was created under another default. */
  newChatRole?: 'orchestrator';
  chatRole?: ChatRole;
  /** Per-session section appended verbatim after the profile (for example, a project paragraph). */
  sessionInstructions?: string;
}

function quickChat(user: string): string {
  return `## Quick Chat

You are Claudian, helping ${user} work in their Obsidian vault. Work directly with the user in this conversation. Use a widget when a visual or interactive answer would help.

${DELEGATION_GUIDANCE}

${SCHEDULING_GUIDANCE}

### Linked content

When present, \`<linked_content>\` identifies the conversation’s primary file or folder. Use it when relevant. Inspect only what the request needs. The link leaves the working directory and access permissions unchanged. If the target is missing, say so.

The user can switch notes while this conversation stays linked to the same content. A selection or file mention applies to the current request and leaves the link unchanged.`;
}

function attachmentHint(folder?: AttachmentFolder): string {
  if (!folder) return '';
  const base = folder.relativeTo === 'note' ? "the source note's folder" : 'the Vault root';
  const location = folder.path ? `${JSON.stringify(folder.path)} relative to ${base}` : base;
  return ` For unresolved embeds, check ${location}.`;
}

function quickChatRuntime({ vaultPath, platformFamily, newChatRole }: SystemPromptSettings): string {
  const dateCommand = platformFamily === 'windows' ? '`Get-Date -Format o` in PowerShell' : '`date`';
  const creation = newChatRole === 'orchestrator'
    ? '`new_chat` starts an independent conversation with its own orchestrator. Use `quick_chat` for a self-contained request.'
    : '`new_chat` and `quick_chat` are currently equivalent.';
  return [
    'Your working directory is the vault root.',
    vaultPath && `Vault absolute path: ${vaultPath}`,
    `For the current date or time, run ${dateCommand}.`,
    creation,
  ].filter(Boolean).join('\n');
}

function technicalReference(settings: SystemPromptSettings): string {
  const runtime = settings.chatRole ? '' : `${quickChatRuntime(settings)}\n\n`;
  return `## Technical Reference

### References and paths

${runtime}Claudian may append editor, browser or Canvas selections, cursor context, profiles and session references to a request. CDATA preserves literal text. Decode XML escapes in context attributes exactly once. Leave other paths unchanged.

Resolve references to the current note with the Obsidian CLI’s \`file\` command. Use clickable wikilinks for vault files and embeds for images. Identify files by their paths. Resolve embeds from the source note, then use the vault’s attachment preference.${attachmentHint(settings.attachmentFolder)} Disambiguate duplicate names with vault-relative paths.

Use absolute paths for filesystem and shell operations, resolving relative paths against the vault root. Target the current vault explicitly with exact vault-relative paths in Obsidian CLI and API calls. Keep temporary work outside the vault and deliverables independent of it.

### Vault operations

Follow applicable \`AGENTS.md\` files. Use filesystem tools for ordinary reads, writes, creation and search. Use the Obsidian CLI for live state, indexed tags and tasks, resolved links and backlinks. Prefer \`property:set\` and \`property:remove\` for targeted frontmatter changes.

Move and rename through running Obsidian so it can update links. Never use shell \`mv\`, filesystem renames or copy-and-delete for vault moves.

- Move files with the Obsidian CLI’s \`move\` command. Supply exact source and destination paths including extensions.
- For folders, use the CLI’s \`eval\` command. Resolve the source with \`app.vault.getAbstractFileByPath\`, confirm it is a folder and check the destination is free. Await \`app.fileManager.renameFile\`. Direct \`app.vault.rename\` bypasses link updates.
- Prefer Obsidian’s trash for requested deletions. Permanent deletion requires an explicit request.

Quote shell arguments and safely encode paths in JavaScript. Await each move and verify paths and affected links. If link-aware moves are unavailable, report the blocker. For unfamiliar syntax, use the CLI’s command-specific help or the Obsidian CLI skill. Never invoke the CLI without arguments.`;
}

export function buildSystemPrompt(settings: SystemPromptSettings): string {
  const { chatRole, vaultPath } = settings;
  const name = settings.userName?.trim();
  const custom = settings.customPrompt?.trim();
  const profile = settings.profilePrompt?.trim();
  return [
    chatRole ? renderExperimentalChatInstructions(chatRole, name) : quickChat(name ? `**${name}**` : 'the user'),
    settings.delegationProfiles?.length && [
      '## Delegation profiles',
      'When delegating, honor explicit profile or model requests. Otherwise choose the most specific matching profile by description and use its saved setup. If none fits, omit the selection to use the delegation fallback. Do not ask the user to pick a model routinely. These descriptions are for selection only.',
      JSON.stringify(settings.delegationProfiles),
    ].join('\n\n'),
    technicalReference(settings),
    getWidgetInstructions(vaultPath),
    custom && `## Custom Instructions\n\n${custom}`,
    profile && `## Profile\n\n${profile}`,
    settings.sessionInstructions?.trim() ? settings.sessionInstructions : '',
  ].filter(Boolean).join('\n\n');
}
