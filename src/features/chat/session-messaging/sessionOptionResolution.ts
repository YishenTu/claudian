import type { NewSessionSetup } from '@/core/messaging/MailboxFile';
import { assertLinkedContentPath } from '@/core/path/LinkedContentPath';
import { getChatSettingsSnapshot } from '@/core/providers/ChatSettings';
import {
  findProviderModelOption,
  resolveConversationModel,
  resolveNewConversationModel,
} from '@/core/providers/conversationModel';
import { profileSetupFromChat, resolveProfile } from '@/core/providers/ProfileResolution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import {
  sessionChoiceError,
  type SessionToolProfile,
  type SessionToolProjectDestination,
  type SessionToolProviderDestination,
  type SessionToolReasoningDestination,
} from '@/core/session-tools/sessionToolSpecs';
import type { ConversationContext, ConversationSummary, StoredChatModelSelection } from '@/core/types';
import type { Profile, ProfileSelection } from '@/core/types/Profile';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

export interface SessionChoice {
  readonly providerId: ProviderId;
  readonly model: string;
  /** Omission keeps the destination's own reasoning selection. */
  readonly reasoning?: string;
}

export interface SessionOptions {
  readonly profile?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoning?: string;
  readonly projectId?: string;
  readonly linkedContentPath?: string;
}

export interface NewSessionOptions extends SessionOptions {
  /** A profile saved earlier by id, which survives a rename; used instead of `profile`. */
  readonly profileId?: string;
}

export interface OpenDraftOptions extends SessionOptions {
  readonly text?: string;
}

export interface ResolvedDraftOptions extends Pick<OpenDraftOptions, 'text' | 'projectId' | 'linkedContentPath'> {
  readonly choice?: SessionChoice | ProfileSelection;
}

function resolveSessionProfile(host: ChatFeatureHost, name: string):
  | ReturnType<typeof resolveProfileSetup>
  | { profile?: never; setup?: never; unavailable: string } {
  const match = host.profiles.lookupByName(name);
  if (match.status === 'missing') return { unavailable: `Unknown profile "${name}".` };
  if (match.status === 'ambiguous') {
    return { unavailable: `Several profiles share the name "${name}". Ask the user to rename one.` };
  }
  return resolveProfileSetup(host, match.profile);
}

function resolveProfileSetup(host: ChatFeatureHost, profile: Profile) {
  const result = resolveProfile(host.settings, profile);
  if (result.status === 'unavailable') {
    return { profile, unavailable: result.reason === 'provider-disabled'
      ? `Provider "${profile.providerId}" is disabled.`
      : `Model "${profile.model}" is unavailable.` };
  }
  return { profile, setup: result.setup };
}

export function listSessionProfiles(host: ChatFeatureHost): SessionToolProfile[] {
  return host.profiles.list().map(profile => {
    const { setup, unavailable } = resolveSessionProfile(host, profile.name);
    const { providerId, model, reasoning, permissionMode } = setup ?? profile;
    return {
      name: profile.name, description: profile.description, provider: providerId, model, reasoning, permissionMode,
      ...(unavailable ? { unavailable } : {}),
    };
  });
}

export type ProfilePurpose = 'new' | 'delegate' | 'saved';

/** Saved raw setups predate profiles or were explicitly scheduled without one. Never adopt a later preference. */
function sessionProfile(host: ChatFeatureHost, args: NewSessionOptions, purpose: ProfilePurpose) {
  const { newChatProfileId, delegationFallbackProfileId } = host.settings;
  const id = args.profileId ?? (purpose === 'saved' ? undefined
    : purpose === 'delegate' ? delegationFallbackProfileId ?? newChatProfileId : newChatProfileId);
  const saved = id && args.profile === undefined ? host.profiles.get(id) : undefined;
  const match = args.profile !== undefined ? resolveSessionProfile(host, args.profile)
    : saved ? resolveProfileSetup(host, saved) : undefined;
  if (!match) {
    if (id) throw new Error('The profile no longer exists.');
    return undefined;
  }
  // An explicit replacement is validated below even if the saved model is unavailable.
  if (match.profile && args.model) return match.profile;
  if (match.setup) return { ...match.setup, id: match.profile.id };
  if (args.profile === undefined) throw new Error(match.unavailable);
  const usable = listSessionProfiles(host).filter(item => !item.unavailable).map(item => item.name);
  throw new Error(`${match.unavailable} Available: ${formatOptions(usable)}`);
}

function providerForOverride(host: ChatFeatureHost, preferred: ProviderId, model: string): ProviderId {
  const { settings } = host;
  const enabled = ProviderRegistry.getEnabledProviderIds(settings);
  if (enabled.includes(preferred) && findProviderModelOption(preferred, model, settings)) return preferred;
  const matches = enabled.filter(id => findProviderModelOption(id, model, settings));
  if (matches.length > 1) throw new Error('Specify a provider for this model. Available: ' + formatOptions(matches));
  return matches[0] ?? preferred;
}

export function resolveProfileChoice(
  host: ChatFeatureHost, args: NewSessionOptions, purpose: ProfilePurpose,
): ProfileSelection | undefined {
  const profile = sessionProfile(host, args, purpose);
  // A saved permission-only override pins its provider, never the profile's current model.
  if (args.profileId && args.provider && !args.model && args.provider !== profile?.providerId) {
    throw new Error('The saved permission mode belongs to another provider.');
  }
  if (!profile || (args.model === undefined && args.reasoning === undefined)) return profile;
  const { providerId, model } = resolveSessionChoice({
    provider: args.provider ?? (args.model ? providerForOverride(host, profile.providerId, args.model) : profile.providerId),
    model: args.model ?? profile.model, reasoning: args.reasoning,
  }, host.settings);
  const sameProvider = providerId === profile.providerId;
  const snapshot = getChatSettingsSnapshot(host.settings, providerId, model, {
    selectedReasoning: args.reasoning ?? (sameProvider ? profile.reasoning ?? undefined : undefined),
    selectedPermissionMode: sameProvider ? profile.permissionMode ?? undefined : undefined,
  });
  return { ...profileSetupFromChat(providerId, snapshot), id: profile.id };
}

type ProfileSetupOverrides = Extract<NewSessionSetup, { profileId: string }>;

/** Store only explicit choices. Provider changes drop the old permission and effort overrides. */
export function profiledSessionSetup(
  host: ChatFeatureHost, previous: NewSessionSetup | undefined,
  next: ProfileSetupOverrides & { provider: string },
): ProfileSetupOverrides {
  const { profileId, provider, model } = next;
  const sameProfile = previous && 'profileId' in previous && previous.profileId === profileId;
  const sameProvider = sameProfile && (previous.provider ?? host.profiles.get(profileId)?.providerId) === provider;
  const permissionMode = next.permissionMode ?? (sameProvider ? previous.permissionMode : undefined);
  assertSessionPermission(provider, permissionMode);
  let reasoning = next.reasoning;
  if (!reasoning && sameProvider && previous.reasoning) {
    const compatible = !model || resolveReasoningDestination(provider, model, host.settings)?.options.includes(previous.reasoning);
    if (compatible) reasoning = previous.reasoning;
  }
  return {
    profileId, ...((model || permissionMode) && { provider }),
    ...(model && { model }), ...(reasoning && { reasoning }), ...(permissionMode && { permissionMode }),
  };
}

export function assertSessionPermission(providerId: ProviderId, permissionMode?: string): void {
  const modes = ProviderRegistry.getModelPolicy(providerId).permissionModes?.values ?? [];
  if (permissionMode !== undefined && !modes.includes(permissionMode)) {
    throw new Error(`Unknown permissionMode "${permissionMode}" for ${providerId}. Available: ${modes.join(', ')}`);
  }
}

export function resolveNewSessionOptions(host: ChatFeatureHost, args: NewSessionOptions, purpose: ProfilePurpose = 'new') {
  validateSessionOptions(args.profileId && !args.model ? { ...args, provider: undefined } : args);
  const profile = resolveProfileChoice(host, args, purpose);
  if (profile) {
    const { providerId, model, reasoning, permissionMode, id } = profile;
    return {
      providerId, selectedModel: model, selectedReasoning: reasoning ?? undefined, profileId: id,
      selectedPermissionMode: permissionMode ?? undefined, ...resolveContext(host, args),
    };
  }
  const { providerId, model, reasoning } = resolveSessionChoice(args, host.settings);
  return { providerId, selectedModel: model, selectedReasoning: reasoning, ...resolveContext(host, args) };
}

export function resolveDraftOptions(host: ChatFeatureHost, args: OpenDraftOptions): ResolvedDraftOptions {
  if (args.text !== undefined && typeof args.text !== 'string') throw new Error('"text" must be a string.');
  validateSessionOptions(args);
  const choice = resolveProfileChoice(host, args, 'new') ?? (
    args.model !== undefined || args.reasoning !== undefined ? resolveSessionChoice(args, host.settings) : undefined);
  return { choice, projectId: args.projectId, ...resolveContext(host, args), text: args.text };
}

function validateSessionOptions(args: SessionOptions): void {
  for (const key of ['profile', 'provider', 'model', 'reasoning', 'projectId'] as const) {
    const value = args[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`"${key}" must be a non-empty string.`);
    }
  }
  const conflict = sessionChoiceError(args);
  if (conflict) throw new Error(conflict);
}

/** A pending worker's missing project ID does not mean it is outside a project. */
export function assertResolvedOwner(caller: ConversationContext): void {
  if (caller.chatMembership?.phase === 'pending') throw new Error('The chat’s orchestrator is unavailable.');
}

export function assertSessionProject(host: ChatFeatureHost, projectId: string, purpose: 'list' | 'create'): void {
  const project = host.projects.get(projectId);
  if (project && (purpose === 'list' || !project.isArchived)) return;
  const available = purpose === 'list' ? host.projects.list() : liveProjects(host);
  if (!available.length) throw new Error('No project is available');
  throw new Error(`Unknown project "${projectId}". Available: ${formatOptions(available.map(item => item.id))}`);
}

function resolveContext(host: ChatFeatureHost, args: SessionOptions) {
  // Creation drops unavailable projects. Reject an explicit choice before publishing anything.
  if (args.projectId !== undefined) assertSessionProject(host, args.projectId, 'create');
  const linkedContentPath = args.linkedContentPath === undefined ? undefined : assertLinkedContentPath(args.linkedContentPath);
  if (linkedContentPath && !host.app.vault.getAbstractFileByPath(linkedContentPath)) {
    throw new Error(`Linked content "${linkedContentPath}" does not exist`);
  }
  return linkedContentPath ? { linkedContentPath } : {};
}

/** The reasoning a new session with this model would carry; null when the model has no reasoning control. */
function resolveReasoningDestination(
  providerId: ProviderId,
  model: string,
  settings: Record<string, unknown>,
  preferred?: string | null,
): SessionToolReasoningDestination | null {
  if (ProviderRegistry.getCapabilities(providerId).reasoningControl === 'none') return null;
  const snapshot = getChatSettingsSnapshot(settings, providerId, model, { selectedReasoning: preferred ?? undefined });
  if (snapshot.reasoning === null) return null;
  const options = ProviderRegistry.getModelPolicy(providerId).getReasoningOptions(snapshot.model, snapshot);
  return { options: options.map(option => option.value), default: snapshot.reasoning };
}

/** A blank tab can retain unavailable selections. A background prompt needs a runnable model. */
function sessionModels(
  providerId: ProviderId,
  settings: Record<string, unknown>,
  defaults: StoredChatModelSelection | null,
) {
  const ids = ProviderRegistry.getModelPolicy(providerId).getModelOptions(settings)
    .filter(option => option.isAvailable !== false).map(option => option.value);
  const defaultModel = defaults?.providerId === providerId
    ? (ids.includes(defaults.model) ? defaults.model : ids[0])
    : undefined;
  return { ids, defaultModel };
}

export function listProviderDestinations(host: ChatFeatureHost): SessionToolProviderDestination[] {
  const { settings } = host;
  const profile = host.profiles.get(settings.newChatProfileId ?? undefined);
  const setup = profile && resolveProfileSetup(host, profile).setup;
  const defaults = settings.newChatProfileId ? setup ?? null : resolveNewConversationModel(settings);
  return ProviderRegistry.getEnabledProviderIds(settings).map(providerId => {
    const { ids, defaultModel } = sessionModels(providerId, settings, defaults);
    const models = ids.map(id => {
      const reasoning = resolveReasoningDestination(providerId, id, settings, profile?.providerId === providerId ? profile.reasoning : null);
      return {
        id,
        ...(id === defaultModel ? { default: true as const } : {}),
        ...(reasoning ? { reasoning } : {}),
      };
    });
    return { provider: providerId, ...(defaultModel ? { default: true as const } : {}), models };
  });
}

/** Validate once for the model the recipient will use, retaining its canonical id even without a write. */
export function resolveSessionChoice(
  args: SessionOptions,
  settings: Record<string, unknown>,
  target?: ConversationSummary,
): SessionChoice {
  const defaults = target ? null : resolveNewConversationModel(settings);
  const providerId = target?.providerId ?? args.provider ?? defaults?.providerId;
  if (!providerId) throw new Error('No provider is available for a new session');
  if (!target) {
    const enabled = ProviderRegistry.getEnabledProviderIds(settings);
    if (!enabled.includes(providerId)) {
      throw new Error(`Unknown or disabled provider "${providerId}". Available: ${formatOptions(enabled)}`);
    }
  }
  let model: string | null;
  if (target && args.model === undefined) {
    model = resolveConversationModel(settings, providerId, target).model;
  } else {
    const { ids, defaultModel } = sessionModels(providerId, settings, defaults);
    model = args.model === undefined ? defaultModel ?? null : findProviderModelOption(providerId, args.model, settings);
    if (args.model !== undefined && (!model || !ids.includes(model))) {
      throw new Error(`Unknown model "${args.model}" for ${providerId}. Available: ${formatOptions(ids)}`);
    }
  }
  if (!model) throw new Error(`No model is available for ${providerId}`);
  if (target && args.reasoning === undefined) return { providerId, model };
  const reasoning = resolveReasoningDestination(providerId, model, settings);
  if (args.reasoning === undefined) return { providerId, model, reasoning: reasoning?.default };
  if (!reasoning) throw new Error(`Model ${model} for ${providerId} has no reasoning control.`);
  if (!reasoning.options.includes(args.reasoning)) {
    throw new Error(`Unknown reasoning "${args.reasoning}" for ${providerId} model ${model}. Available: ${formatOptions(reasoning.options)}`);
  }
  return { providerId, model, reasoning: args.reasoning };
}

/** Projects a new session can start in. */
function liveProjects(host: ChatFeatureHost) {
  return host.projects.list().filter(project => !project.isArchived);
}

export function listProjectDestinations(host: ChatFeatureHost, currentId?: string): SessionToolProjectDestination[] {
  return liveProjects(host).map(({ id, name }) => ({
    projectId: id, name, ...(id === currentId ? { current: true as const } : {}),
  }));
}

function formatOptions(options: readonly string[]): string {
  return options.length > 0 ? options.join(', ') : 'none';
}
