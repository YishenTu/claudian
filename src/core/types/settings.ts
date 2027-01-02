/** The settings write is durable. Only a subsequent publication or refresh failed. */
export class SettingsPostCommitError extends Error {
  readonly committed = true;
  readonly phase = 'post-commit';

  constructor(readonly cause: unknown) {
    super('Settings were persisted, but post-commit publication failed.');
    this.name = 'SettingsPostCommitError';
  }
}

/** What an approval option decides, as documented scripting metadata; answers name the option's value. */
export type ApprovalDecision =
  | 'allow'
  | 'allow-always'
  | 'deny'
  | 'cancel';

/** Saved environment variable configuration. */
export interface EnvSnippet {
  id: string;
  name: string;
  description: string;
  envVars: string;
  scope?: EnvironmentScope;
  modelAliases?: Record<string, string>;   // Optional: display aliases for custom models
}

/** Source of a slash command. */
export type SlashCommandSource = 'builtin' | 'user' | 'plugin' | 'sdk';

/** Slash command configuration shared by the UI, storage, and runtime boundary. */
export interface SlashCommand {
  id: string;
  name: string;                // Command name used after / (e.g., "review-code")
  description?: string;        // Optional description shown in dropdown
  argumentHint?: string;       // Placeholder text for arguments (e.g., "[file] [focus]")
  allowedTools?: string[];     // Restrict tools when command is used
  model?: string;              // Optional provider-specific model override
  content: string;             // Prompt template with placeholders
  source?: SlashCommandSource; // Origin of the command (builtin, user, plugin, sdk)
  kind?: 'command' | 'skill';  // Explicit type — replaces id-prefix heuristic
  // Provider-owned command metadata that the UI preserves and round-trips.
  disableModelInvocation?: boolean;  // Disable model invocation for this skill
  userInvocable?: boolean;           // Whether user can invoke this skill directly
  context?: 'fork';                  // Subagent execution mode
  agent?: string;                    // Subagent type when context='fork'
  hooks?: Record<string, unknown>;   // Pass-through to SDK
}

/** Keyboard navigation settings for vim-style scrolling. */
export interface KeyboardNavigationSettings {
  scrollUpKey: string;         // Key to scroll up when focused on messages (default: 'w')
  scrollDownKey: string;       // Key to scroll down when focused on messages (default: 's')
  focusInputKey: string;       // Key to focus input (default: 'i', like vim insert mode)
}

export const CHAT_VIEW_PLACEMENTS = [
  'right-sidebar',
  'left-sidebar',
  'main-tab',
] as const;

/** Workspace location used when opening the Claudian chat view. */
export type ChatViewPlacement = typeof CHAT_VIEW_PLACEMENTS[number];

export const DUAL_PANE_SIDES = ['left', 'right'] as const;

/** Side of the chat occupied by the session manager in dual-pane mode. */
export type DualPaneSide = typeof DUAL_PANE_SIDES[number];

/**
 * Where the user left the floating zen panel: its bottom-center offset from the docked
 * spot, as fractions of the central workspace width and height (y grows upward).
 */
export interface ZenModePosition {
  readonly x: number;
  readonly y: number;
}

export type AutoScrollMode = 'off' | 'prompt' | 'always';
export type SessionManagerOrganization = 'list' | 'linked-content';
export type SessionManagerSort = 'last-updated' | 'created';
export type SessionAutoArchiveAfter = 'off' | '7d' | '14d' | '30d';

/** Scope for environment variable storage and snippets. */
export type EnvironmentScope = 'shared' | `provider:${string}`;

export interface EnvironmentScopeUpdate {
  scope: EnvironmentScope;
  envText: string;
}

/** Opaque device-keyed CLI paths for per-device configuration. */
export type HostnameCLIPaths = Record<string, string>;

/** Opaque provider-owned settings bags keyed by provider id. */
export type ProviderConfigMap = Partial<Record<string, Record<string, unknown>>>;

/** Provider-qualified selection, retained for migration from the previous new-chat preference. */
export interface StoredChatModelSelection {
  providerId: string;
  model: string;
}

/** Inline edit's own model; reasoning is omitted to follow the provider's saved effort. */
export interface StoredInlineEditModelSelection extends StoredChatModelSelection {
  reasoning?: string;
}

/** Per provider, `all` hides it from the combined usage panel; a list hides those limits wherever usage shows. */
export type HiddenAccountUsage = Readonly<Record<string, 'all' | readonly string[]>>;

/**
 * Application settings stored in .claudian/claudian-settings.json.
 *
 * Provider-specific fields (model, effortLevel, serviceTier, etc.) use
 * `string` here.  The active provider casts internally when it needs
 * narrower types.
 */
export interface ClaudianSettings {
  // User preferences
  userName: string;

  // Security (provider interprets values)
  permissionMode: string;

  // Model & thinking (provider interprets values)
  model: string;
  effortLevel: string;
  serviceTier: string;
  enableAutoTitleGeneration: boolean;
  titleGenerationLocale: string;
  titleGenerationModel: string;
  /** New chat tabs start with their title shown instead of a number; open tabs keep their display. */
  showTabTitlesByDefault: boolean;
  /** Chat text size as a percentage of the note font size. */
  chatFontScale: number;
  colorBlindFriendlyColors: boolean;

  // Content settings
  excludedTags: string[];
  systemPrompt: string;

  // Environment
  sharedEnvironmentVariables: string;
  envSnippets: EnvSnippet[];

  // UI settings
  keyboardNavigation: KeyboardNavigationSettings;
  requireCommandOrControlEnterToSend: boolean;

  // Internationalization
  locale: string;

  // Provider-owned settings
  providerConfigs: ProviderConfigMap;

  // Provider selection
  settingsProvider: string;  // ProviderId — which provider's model/effort is projected to top-level fields
  lastSelectedChatModel: StoredChatModelSelection | null;
  /** Null starts inline edits from the active chat selection. */
  inlineEditModel: StoredInlineEditModelSelection | null;
  savedProviderModel: Partial<Record<string, string>>;
  savedProviderEffort: Partial<Record<string, string>>;
  savedProviderServiceTier: Partial<Record<string, string>>;
  savedProviderPermissionMode: Partial<Record<string, string>>;

  // UI preferences
  autoScrollMode: AutoScrollMode;
  /** False shows a plain thinking status instead of rotating flavor texts while waiting. */
  enableFlavorTexts: boolean;
  /** Fence languages dispatched to registered plugin code block processors in chat. */
  pluginRenderedFenceLanguages: string[];
  chatViewPlacement: ChatViewPlacement;
  enableZenMode: boolean;
  /** Null keeps the zen panel docked. */
  zenModePosition: ZenModePosition | null;
  /** Null keeps the stylesheet's default zen history height. */
  zenModeHistoryHeight: number | null;
  enableDualPane: boolean;
  dualPaneSide: DualPaneSide;
  /** Show the current conversation title above a single-pane transcript. */
  showChatTitle: boolean;
  /** Allows starting new Experimental Chat drafts. Existing conversations keep their role. */
  enableExperimentalChat: boolean;
  /** Preferred parent for new task folders. Empty uses the default parent. */
  taskFolderLocation: string;
  /** Lets other plugins send prompts, answer interactions, prefill drafts, and create or open sessions through the plugin API. */
  allowPluginAPIActions: boolean;
  /**
   * Vault-wide record that Sync unified Claude skills into `.agents/skills`. The
   * `.claude/skills` link itself is per device and always read from disk.
   */
  skillsSynced: boolean;
  sessionManagerOrganization?: SessionManagerOrganization;
  /** Keep the original list preference intact while trying task grouping. */
  experimentalChatOrganization?: SessionManagerOrganization;
  sessionManagerSort?: SessionManagerSort;
  /**
   * Project ids in the user's dragged order; pinned projects still come first. Projects missing from it lead,
   * newest first.
   */
  projectOrder?: string[];
  /** Profile ids in the user's dragged order. Profiles missing from it follow, by name. */
  profileOrder?: string[];
  /** Absent before migration. Null means deletion is awaiting an approval-safe replacement. */
  newChatProfileId?: string | null;
  /** Omitted means follow the new-chat preference, including later changes. */
  delegationFallbackProfileId?: string;
  /** Project folders expanded in the session sidebar and compact history. */
  expandedProjectIds?: string[];
  pinnedLinkedContentPaths?: string[];
  sessionAutoArchiveAfter?: SessionAutoArchiveAfter;
  /** Plan usage the user chose not to see; anything new a provider reports shows until hidden. */
  hiddenAccountUsage: HiddenAccountUsage;
  /** Whether auto-archive also applies to sessions in a project; off keeps project sessions. */
  sessionAutoArchiveProjectSessions?: boolean;

  // Provider command visibility
  hiddenCommands: string[];

  // Allow provider-specific extension fields
  [key: string]: unknown;
}
