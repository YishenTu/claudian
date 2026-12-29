import type {
  ChatRewindMode,
  ProviderExecutionBackend,
  ProviderExecutionTransitionScope,
} from '../execution';
import type { ExecutionWorkspace } from '../process/execution-target/types';
import type {
  AskUserAnswers,
  Conversation,
  ConversationMetadataSnapshot,
  SessionMetadata,
  SlashCommand,
  SubagentInfo,
  SubagentProgress,
  ToolCallInfo,
  ToolProviderPayload,
} from '../types';
import type { ProviderId } from '../types/provider';
import type { ProviderAccountUsageReader } from './AccountUsage';
import type { ProviderCommandCatalog } from './commands/ProviderCommandCatalog';
import type { ProviderCommandDiscoveryResult } from './commands/ProviderCommandDiscoveryResult';
import type { ProviderModelCatalog } from './models/ProviderModelCatalog';
import type { ProviderHost } from './ProviderHost';
import type { ProviderCLIResolutionContext } from './ProviderRuntimeHost';

export type { ProviderId } from '../types/provider';
export type { ProviderModelCatalogRefreshResult } from './models/ProviderModelCatalog';
export type { ProviderCLIResolutionContext, ProviderTransitionOwnerContext } from './ProviderRuntimeHost';

export interface ProviderCapabilities {
  providerId: ProviderId;
  supportsNativeHistory: boolean;
  /** Tab presence may start a shared runtime without creating a session, thread, or turn. */
  startsSharedRuntimeOnTabPresence?: boolean;
  /** Can execute without saving native conversation history, including clarification turns. */
  supportsEphemeralSessions: boolean;
  /** Rewinds offered for this provider or detected build. Omitted or empty disables rewind. */
  rewindModes?: readonly ChatRewindMode[];
  supportsFork: boolean;
  supportsConversationBranches?: boolean;
  /** Whether forked children can be non-persistent; defaults to supportsEphemeralSessions. */
  supportsEphemeralFork?: boolean;
  supportsProviderCommands: boolean;
  supportsImageAttachments: boolean;
  supportsTurnSteer?: boolean;
  supportsFastMode?: boolean;
  supportsAutoReviewOverride?: boolean;
  /** Can report authoritative main-agent output tokens and elapsed turn time. */
  supportsResponseThroughput?: boolean;
  reasoningControl: 'effort' | 'none';
}

export const DEFAULT_CHAT_PROVIDER_ID = 'claude' as const satisfies ProviderId;

/**
 * Chat-facing provider registration.
 *
 * This is intentionally limited to chat-facing services.
 * Shared bootstrap (defaults, storage) is in `src/core/bootstrap/`.
 * Provider-owned workspace services (CLI resolution, commands, agents,
 * settings tabs) live behind `src/providers/<id>/app/`.
 */
/** Native reply content is provider-owned; chat routes it as ordinary user input. */
export interface ProviderQuestionReply {
  content: string;
  /** Empty when the reply is presented only in its question renderer. */
  displayContent: string;
}

export interface ProviderRegistration {
  displayName: string;
  blankTabOrder: number;
  isEnabled: (settings: Record<string, unknown>) => boolean;
  setEnabled?: (settings: Record<string, unknown>, enabled: boolean) => void;
  capabilities: ProviderCapabilities;
  environmentKeyPatterns?: RegExp[];
  modelPolicy: ProviderModelPolicy;
  chatUIConfig: ProviderChatUIConfig;
  settingsReconciler: ProviderSettingsReconciler;
  /** Project the Vault root and platform for generated runtime context. Defaults to the host.
   * Resolve with the same target/settings as launch. Do not start a session or rewrite prompts.
   */
  resolveExecutionWorkspace?: (plugin: ProviderHost, hostWorkingDirectory: string) => ExecutionWorkspace | Promise<ExecutionWorkspace>;
  createExecutionBackend: (plugin: ProviderHost) => ProviderExecutionBackend;
  createSubagentHistoryService?: (plugin: ProviderHost) => ProviderSubagentHistoryService;
  historyService: ProviderConversationHistoryService;
  taskResultInterpreter: ProviderTaskResultInterpreter;
  subagentAdapter?: ProviderSubagentAdapter;
  formatQuestionReply?: (tool: ToolCallInfo, answers: AskUserAnswers) => ProviderQuestionReply | null;
}

export interface ProviderModule extends ProviderRegistration {
  id: ProviderId;
  settingsStorage: ProviderSettingsStorageAdapter;
  workspace: ProviderWorkspaceRegistration;
}

export interface ProviderSettingsStorageAdapter {
  /** Whether selected models need native effort metadata discovery during startup. */
  needsReasoningMetadata?(settings: Record<string, unknown>): boolean;
  hostScopedFields?: string[];
  /** Provider-owned durable projection; full discovery catalogs remain runtime-only. */
  projectPersistedConfig?(settings: Record<string, unknown>): Record<string, unknown>;
  normalizeStored(
    target: Record<string, unknown>,
    stored: Record<string, unknown>,
  ): boolean;
}

/** A changed runtime fingerprint restarts the provider runtime; conversation bindings never change. */
export interface ProviderEnvironmentReconciliation {
  changed: boolean;
}

export interface ProviderSettingsReconciliationContext {
  /** Host workspace used by the provider's launch and native history. */
  vaultPath?: string | null;
  /** Default WSL distro source for execution targets; see `ResolveExecutionTargetOptions.resolveDefaultWSLDistro`. */
  resolveDefaultWSLDistro?: () => string | undefined;
}

export interface ProviderSettingsReconciler {
  handleEnvironmentChange?(settings: Record<string, unknown>): boolean;

  reconcileModelWithEnvironment(settings: Record<string, unknown>, context?: ProviderSettingsReconciliationContext): ProviderEnvironmentReconciliation;

  normalizeModelVariantSettings?(settings: Record<string, unknown>, context?: ProviderSettingsReconciliationContext): boolean;
}

// ---------------------------------------------------------------------------
// App-level service interfaces
// ---------------------------------------------------------------------------

/** Provider-neutral session metadata storage. */
export interface SessionMetadataListOptions {
  /** Receives successful reads incrementally. Batches may follow completion order. */
  onBatch?: (metadata: SessionMetadata[]) => void;
  batchSize?: number;
}

export interface SessionMetadataScanResult {
  metadata: SessionMetadata[];
  /** False when any metadata directory or listed metadata file could not be read. */
  complete: boolean;
  /** Files that were read successfully but did not contain valid session metadata. */
  invalidMetadataCount: number;
}

// ---------------------------------------------------------------------------
// Provider-owned chat UI configuration
// ---------------------------------------------------------------------------

/** Option for model, reasoning, or other UI selectors. */
export interface ProviderUIOption {
  value: string;
  label: string;
  /** Spoken name when the effort picker displays a symbol. */
  ariaLabel?: string;
  /** Special presentation for a slider stop or a separate persistent effort toggle. */
  effortStyle?: 'sparkles' | 'infinity';
  description?: string;
  /** Optional group label for visual separators in dropdowns. */
  group?: string;
  /** Per-option icon override (e.g. when mixing providers in a single dropdown). */
  providerIcon?: ProviderIconSvg;
  /** Owning provider when several providers share one dropdown, so the option can carry its brand. */
  providerId?: ProviderId;
  /** The owning provider's display name when several providers share one dropdown. */
  providerLabel?: string;
}

export interface ProviderPathIconSvg {
  kind?: 'path';
  viewBox: string;
  path: string;
}

export interface ProviderSvgPathChild {
  tag: 'path';
  attributes: Record<string, string>;
}

export interface ProviderSvgGroupChild {
  tag: 'g';
  attributes: Record<string, string>;
  children: ProviderSvgChild[];
}

/** Shapes and paint servers for full-colour marks; renderers scope their ids to each rendered copy. */
export interface ProviderSvgElementChild {
  tag: 'defs' | 'ellipse' | 'feGaussianBlur' | 'filter' | 'mask';
  attributes: Record<string, string>;
  children?: ProviderSvgChild[];
}

export type ProviderSvgChild = ProviderSvgElementChild | ProviderSvgGroupChild | ProviderSvgPathChild;

export interface ProviderCompositeIconSvg {
  kind: 'composite';
  viewBox: string;
  children: ProviderSvgChild[];
}

/** SVG icon descriptor for provider branding in selectors and headers. */
export type ProviderIconSvg = ProviderPathIconSvg | ProviderCompositeIconSvg;

/** Permission-mode values a provider accepts in the shared `permissionMode` setting. */
export interface ProviderPermissionModePolicy {
  readonly values: readonly string[];
  /** Fail-closed value for unknown stored values. */
  readonly fallbackValue: string;
  /** Initial choice when no permission has been selected for this provider. */
  readonly defaultValue: string;
}

/** One toolbar permission-mode choice, in menu order. */
export interface ProviderPermissionModeOption extends ProviderUIOption {
  /** Skips approval prompts; the toolbar marks it as a warning while selected. */
  bypassesApprovals?: boolean;
}

/** One accelerated service-tier choice offered beyond Standard. */
export interface ProviderServiceTierOption extends ProviderUIOption {
  /** 1-based acceleration rank in menu order (1 for Fast / first tier, 2 for the next, etc.). */
  readonly level: number;
  /** Whether this tier is the provider's Fast tier (targeted by `/fast` and binary Fast switch). */
  readonly isFast?: boolean;
}

/** Resolved active service-tier state: either Standard (unaccelerated) or an accelerated tier. */
export type ProviderServiceTierSelection =
  | { readonly kind: 'standard'; readonly option: ProviderUIOption }
  | { readonly kind: 'accelerated'; readonly option: ProviderServiceTierOption };

/** Provider-reported service-tier choices and the resolved selection. */
export type ProviderServiceTierPolicy =
  | {
    /** Fast is the only accelerated tier: binary Fast switch and bidirectional `/fast` toggle. */
    readonly kind: 'fast-switch';
    readonly standard: ProviderUIOption;
    readonly fast: ProviderServiceTierOption;
    readonly selection: ProviderServiceTierSelection;
  }
  | {
    /** Multiple accelerated tiers, or a non-Fast tier without `/fast` activation. */
    readonly kind: 'tiers';
    readonly standard: ProviderUIOption;
    readonly accelerated: readonly [ProviderServiceTierOption, ...ProviderServiceTierOption[]];
    readonly selection: ProviderServiceTierSelection;
    /** The option `/fast` switches to from Standard; null when the provider has no Fast tier. */
    readonly fastValue: string | null;
  };

export type ProviderServiceTierToggleConfig = ProviderServiceTierPolicy;

/** Provider model and execution preferences, independent of chat rendering. */
export interface ProviderModelPolicy {
  readonly permissionModes?: ProviderPermissionModePolicy;
  /** Selected models in durable order. Mark retained, unavailable entries so callers can exclude them from execution. */
  getModelOptions(settings: Record<string, unknown>): Array<ProviderUIOption & { isAvailable?: boolean }>;

  /** Semantic default model, independent from selector display order. */
  getDefaultModel?(settings: Record<string, unknown>): string | null;

  /** Whether this provider owns the given model id. */
  ownsModel(model: string, settings: Record<string, unknown>): boolean;

  /** Whether the model takes an effort level; otherwise the saved effort is kept unvalidated. */
  supportsReasoningEffort(model: string, settings: Record<string, unknown>): boolean;

  /** Effort levels for the current model. */
  getReasoningOptions(model: string, settings: Record<string, unknown>): ProviderUIOption[];

  /** Default reasoning value for the model. */
  getDefaultReasoningValue(model: string, settings: Record<string, unknown>): string;

  /** Whether this is a built-in (default) model vs custom/env model. */
  isDefaultModel(model: string): boolean;

  /** Apply model change side effects to settings (defaults, tracking). */
  applyModelDefaults(model: string, settings: unknown): void;

  /** Apply model-scoped defaults to an ephemeral conversation settings projection. */
  applyModelProjectionDefaults?(model: string, settings: unknown): void;

  /** Optional provider hook to discover model-scoped metadata after a model is selected. */
  prepareModelMetadata?(
    model: string,
    settings: Record<string, unknown>,
    context: { plugin: ProviderHost },
  ): Promise<void>;

  /** Optional hook when the toolbar changes a reasoning selection. */
  applyReasoningSelection?(model: string, value: string, settings: unknown): void;

  /** Normalize model variant based on visibility flags. Provider extracts what it needs from the settings bag. */
  normalizeModelVariant(model: string, settings: Record<string, unknown>): string;

  /** Canonicalize an alias to a current option without applying provider fallback policy. */
  normalizeAvailableModelSelection?(
    model: string,
    settings: Record<string, unknown>,
  ): string;


  /** Available service-tier choices and the currently resolved tier. */
  getServiceTierPolicy?(settings: Record<string, unknown>): ProviderServiceTierPolicy | null;
}

/** UI composition may reuse policy, but application code consumes ProviderModelPolicy. */
export interface ProviderChatUIConfig extends Omit<ProviderModelPolicy, 'permissionModes' | 'getServiceTierPolicy'> {
  /** Presentation-only formatting of assistant Markdown; native history remains unchanged. */
  prepareAssistantMarkdown?(markdown: string): string;
  getPermissionModeOptions?(settings?: Record<string, unknown>): readonly ProviderPermissionModeOption[] | null;
  getServiceTierToggle?(settings: Record<string, unknown>): ProviderServiceTierToggleConfig | null;
  getProviderIcon?(): ProviderIconSvg | null;
}

// ---------------------------------------------------------------------------
// Provider-owned boundary services
// ---------------------------------------------------------------------------

export interface ProviderCLIResolver {
  resolveFromSettings(
    settings: Record<string, unknown>,
    context?: ProviderCLIResolutionContext,
  ): string | null | Promise<string | null>;
  reset(): void;
}

export interface ProviderCommandLoaderContext {
  allowIsolatedMetadataCreation: boolean;
  conversation: ConversationMetadataSnapshot | null;
  plugin: ProviderHost;
  readyCommandSnapshot?: readonly SlashCommand[];
  /** Cancels provider-owned discovery work when its consumer is invalidated. */
  signal?: AbortSignal;
}

export interface ProviderCommandLoader {
  /**
   * Returns a provider-owned, non-secret identity for inputs that affect command discovery.
   * Raw settings, environment values, session state, and external paths must not be included.
   */
  getCacheFingerprint(settings: Record<string, unknown>): string;
  isAvailable(settings: Record<string, unknown>): boolean;
  loadCommands(
    context: ProviderCommandLoaderContext,
  ): Promise<ProviderCommandDiscoveryResult<SlashCommand>>;
  /** Notify an active picker to reread its existing command owner; the signal owns the subscription. */
  watchCommands?(context: ProviderCommandLoaderContext, onChange: () => void): Promise<void>;
}

export interface ProviderWorkspaceServices {
  startRuntime?(): Promise<void>;
  onAgentSkillsChanged?(): Promise<void> | void;
  commandCatalog?: ProviderCommandCatalog | null;
  cliResolver?: ProviderCLIResolver | null;
  commandLoader?: ProviderCommandLoader | null;
  settingsTabRenderer?: ProviderSettingsTabRenderer | null;
  modelCatalog?: ProviderModelCatalog;
  sessionArchive?: ProviderSessionArchive | null;
  accountUsage?: ProviderAccountUsageReader;
  /** Best effort. Only acknowledge the viewed checkpoint if it still ends this native conversation. */
  markReplyRead?(binding: ProviderSessionBinding, assistantMessageId: string): Promise<void>;
  dispose?(): Promise<void> | void;
}

export interface ProviderSessionArchiveChange {
  conversation: ProviderSessionBinding;
  isArchived: boolean;
}

/** Explicit native archive operation; application archive state stays authoritative. */
export interface ProviderSessionArchive {
  /**
   * Applies every change in order. Sessions that are missing or already in the requested
   * state are unchanged; other failures reject after the remaining changes were attempted.
   */
  setSessionsArchived(changes: readonly ProviderSessionArchiveChange[]): Promise<void>;
}

/** The settings tab retains these edits when the host rebuilds a provider panel. */
export interface SettingsTextEdits {
  getText(key: string): Readonly<{ value: string; phase: 'editing' | 'saving' | 'revised' }> | undefined;
  editText(key: string, value: string): void;
  discardText(key: string): void;
  saveText(keys: readonly string[], write: () => Promise<void>): Promise<void>;
  onTextSettled(listener: (keys: readonly string[]) => void): () => void;
}

export interface CommittedControl {
  /** Shows the committed value again after something else changed it. An edit in progress settles by itself. */
  refresh(): void;
}

/** Binds controls that save as soon as they change; the settings tab keeps them right when a panel is rebuilt meanwhile. */
export interface SettingsControls {
  /**
   * `save` returns false when the draft must stay visible, such as a validation failure. `onChanged` follows a new
   * committed value, wherever it was changed.
   */
  bind<T>(
    control: { setValue(value: T): unknown; onChange(callback: (value: T) => Promise<void>): unknown },
    getValue: () => T,
    save: (value: T) => Promise<void | false>,
    onChanged?: () => void,
  ): CommittedControl;
}

export interface ProviderSettingsTabRendererContext {
  plugin: ProviderHost;
  textEdits: SettingsTextEdits;
  controls: SettingsControls;
  /** Publish provider model-option changes to every settings and chat consumer. */
  notifyProviderModelOptionsChanged(providerId: ProviderId): void;
}

export interface ProviderSettingsTabRenderHandle {
  refresh(): void;
  dispose(): void;
}

export interface ProviderSettingsTabRenderer {
  render(container: HTMLElement, context: ProviderSettingsTabRendererContext): ProviderSettingsTabRenderHandle | void;
}

export interface ProviderWorkspaceInitContext {
  plugin: ProviderHost;
  transitionScope: ProviderExecutionTransitionScope;
}

export interface ProviderWorkspaceRegistration<
  TServices extends ProviderWorkspaceServices = ProviderWorkspaceServices,
> {
  /** Shared skill changes invalidate resources even before lazy initialization. */
  consumesAgentSkills?: boolean;
  /** Initialized services provide `sessionArchive`; lets callers skip initializing other providers. */
  providesSessionArchive?: boolean;
  /** Initialized services provide `accountUsage`; lets callers list these providers without initializing any. */
  providesAccountUsage?: boolean;
  initialize(context: ProviderWorkspaceInitContext): Promise<TServices>;
}

/** Only repository-owned history fields may be proposed by native readers. */
export type ProviderHistoryState = Pick<
  Conversation, 'sessionId' | 'providerState' | 'resumeAtMessageId' | 'messages'
>;

/** Native history inspection never receives application identity or mutable repository state. */
export type ProviderHistoryInput = Readonly<ProviderHistoryState> & {
  readonly createdAt?: number;
  readonly lastActivityAt?: number;
};

/** The native session a conversation is bound to, for operations that never read its messages. */
export type ProviderSessionBinding = Omit<ProviderHistoryInput, 'messages'>;

export type ProviderHistoryUpdate = Partial<ProviderHistoryState>;

export interface ProviderHistoryResult<T> {
  readonly outcome: T;
  readonly changes?: ProviderHistoryUpdate;
}

/**
 * Readers return explicit proposals; only the repository validates and publishes them. The repository adopts
 * returned changes without copying them, so implementations must not retain or reuse their objects.
 */
export interface ProviderConversationHistoryService {
  /** Whether this conversation still references native history worth model recovery. */
  hasConversationModelRecoverySource?(conversation: ProviderHistoryInput): boolean;
  /**
   * Recovers a stable provider-owned model selection from native history.
   * Implementations must not require the model to remain in the current catalog.
   */
  recoverConversationModelSelection?(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null>;
  hydrateConversationHistory(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<ProviderHistoryUpdate>;
  /**
   * An opaque token that changes whenever the conversation's live native history changes, including
   * writes by processes other than Claudian. Callers compare tokens for equality and can pass a pair
   * back to the live provider's beginNativeHistoryCheck for attribution. Keep evidence bounded and
   * free of transcript content. Return null when the history cannot be observed cheaply (no live
   * session, unreadable store, or stopped host). Never start a process or create a session to answer.
   */
  readNativeHistoryRevision(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null>;
  resolveSessionIdForConversation(conversation: ProviderSessionBinding | null): string | null;
  /** Builds opaque fork state; the provider may create the native fork now or defer it to the child's first send. */
  buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    vaultPath?: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * Live provider state that depends on the transcript, such as state recovered from tool calls, in the form storage
   * keeps. The repository keeps no open session's messages, so it derives this whenever a session saves them.
   */
  deriveTranscriptProviderState?(
    conversation: ProviderHistoryInput,
    options?: {
      /** Locates native history so the state can omit what it already holds; resolve only when needed. */
      getNativeHistory?: () => { vaultPath: string | null; pathContext?: ProviderHistoryPathContext };
    },
  ): Record<string, unknown> | undefined;
  /** Projects provider state for storage without changing live state or native history. */
  buildPersistedProviderState?(
    conversation: ProviderSessionBinding,
    options?: {
      /** Locates native history so the projection can omit what it already holds; resolve only when needed. */
      getNativeHistory?: () => { vaultPath: string | null; pathContext?: ProviderHistoryPathContext };
    },
  ): Record<string, unknown> | undefined;
  /** Whether stored state duplicates native history, so rewriting its projection would shrink it. */
  hasRedundantPersistedState?(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): boolean;
}

export interface ProviderSubagentHistoryRequest {
  providerSessionId: string;
  subagentId: string;
  vaultPath: string;
}

/** Provider-owned transcript recovery kept separate from live execution. */
export interface ProviderSubagentHistoryService {
  loadToolCalls(request: ProviderSubagentHistoryRequest): Promise<ToolCallInfo[]>;
  loadFinalResult(request: ProviderSubagentHistoryRequest): Promise<string | null>;
}

/** The process environment a provider resolves native history paths from. */
export interface ProviderHistoryEnvironment {
  environment: NodeJS.ProcessEnv;
  hostPlatform?: NodeJS.Platform;
  vaultPath?: string | null;
}

export interface ProviderHistoryPathContext extends ProviderHistoryEnvironment {
  /** Initialize provider-owned resources lazily when native history needs them. */
  ensureWorkspace?: () => Promise<void>;
  /** The provider's own stored configuration. */
  config: Readonly<Record<string, unknown>>;
  /** Shared plus provider-scoped environment variable text, as `environment` applies it. */
  environmentText: string;
}

/** How a task ended; `cancelled` when a stop ended it. */
export type ProviderTaskTerminalStatus = 'completed' | 'error' | 'cancelled';

export interface ProviderTaskDescription {
  mode: 'sync' | 'async' | null;
  description?: string;
  prompt?: string;
}

export interface ProviderTaskLaunch {
  mode: 'sync' | 'async';
  agentId: string | null;
  result: string;
}

export interface ProviderTaskResult {
  status: 'running' | ProviderTaskTerminalStatus;
  result: string;
}

export interface ProviderTaskResultContext {
  mode: 'sync' | 'async';
  agentId?: string;
}

/**
 * Native task formats and output recovery stay behind this provider boundary. `providerPayload`
 * is the payload the same provider attached to the task tool's result; only its owner reads it.
 */
export interface ProviderTaskResultInterpreter {
  describeTask(input: Readonly<Record<string, unknown>>): ProviderTaskDescription;
  interpretLaunch(result: unknown, isError: boolean, providerPayload?: ToolProviderPayload): ProviderTaskLaunch;
  /** Correlate native input/output without recovering result files. */
  getOutputTaskId(input: Readonly<Record<string, unknown>> | undefined, result?: unknown): string | null;
  interpretResult(
    result: unknown,
    isError: boolean,
    context: ProviderTaskResultContext,
    providerPayload?: ToolProviderPayload,
  ): ProviderTaskResult;
}

export interface ProviderSubagentLaunchResult {
  agentId?: string;
  /** Other native identifiers that refer to this same agent. */
  aliases?: string[];
}

export interface ProviderManagedSubagentAdapter {
  protocol: 'managed-agent';
  isOutputTool(name: string): boolean;
  isSpawnTool(name: string): boolean;
  /**
   * Short facts about the agent a spawn call started, such as its type or model, worded for display.
   * The app shows them as given and never parses them; omit facts the description already states.
   */
  describeSpawn?(spawnToolCall: ToolCallInfo): string[];
}

export interface ProviderSubagentLifecycleAdapter {
  protocol: 'lifecycle';
  /**
   * Short facts about the agent a spawn call started, such as its type or model, worded for display.
   * The app shows them as given and never parses them; omit facts the description already states.
   */
  describeSpawn?(spawnToolCall: ToolCallInfo): string[];
  isHiddenTool(name: string): boolean;
  isToolCallFullyOwned(
    toolCall: ToolCallInfo,
    agentIdToSpawnId: ReadonlyMap<string, string>,
  ): boolean;
  isSpawnTool(name: string): boolean;
  isWaitTool(name: string): boolean;
  isCloseTool(name: string): boolean;
  resolveSpawnToolIds(
    waitToolCall: ToolCallInfo,
    agentIdToSpawnId: ReadonlyMap<string, string>,
  ): string[];
  buildSubagentInfo(
    spawnToolCall: ToolCallInfo,
    siblingToolCalls?: ToolCallInfo[],
  ): SubagentInfo;
  /** Display-only activity from provider lifecycle snapshots; never stored on the task. */
  getProgress?(
    spawnToolCall: ToolCallInfo,
    siblingToolCalls: ToolCallInfo[],
  ): SubagentProgress | undefined;
  extractSpawnResult(
    raw: string | undefined,
    toolCall?: ToolCallInfo,
  ): ProviderSubagentLaunchResult;
}

export type ProviderSubagentAdapter =
  | ProviderManagedSubagentAdapter
  | ProviderSubagentLifecycleAdapter;

// ---------------------------------------------------------------------------
// Auxiliary service contracts
// ---------------------------------------------------------------------------

// -- Title generation --

export type TitleGenerationResult =
  | { success: true; title: string }
  | { success: false; error: string };

export type TitleGenerationCallback = (
  conversationId: string,
  result: TitleGenerationResult
) => Promise<void>;

export interface TitleGenerationService {
  generateTitle(
    conversationId: string,
    userMessage: string,
    callback: TitleGenerationCallback
  ): Promise<void>;
  cancel(): void;
}
