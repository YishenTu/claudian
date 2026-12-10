import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import type { ClaudianSettings, ProjectColor, RoleCreateInput } from '@/core/types';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import { t } from '@/i18n/i18n';

interface RolePresetBlueprint {
  readonly key: 'ideator' | 'frontend' | 'backend' | 'reviewer' | 'writer' | 'scripter';
  readonly icon: string;
  readonly color: ProjectColor;
  readonly preferredProviders: readonly ProviderId[];
  readonly modelHints: readonly string[];
  readonly reasoningHints?: readonly string[];
  readonly preferredPermissionMode?: string;
}

const PRESET_BLUEPRINTS: readonly RolePresetBlueprint[] = [
  {
    key: 'ideator',
    icon: 'sparkles',
    color: 'orange',
    preferredProviders: ['antigravity', 'claude', 'codex'],
    modelHints: ['neon', 'gemini', 'opus', 'sonnet', 'gpt'],
    reasoningHints: ['high', 'extra', 'medium'],
  },
  {
    key: 'frontend',
    icon: 'palette',
    color: 'pink',
    preferredProviders: ['claude', 'antigravity', 'codex'],
    modelHints: ['opus', 'sonnet', 'neon', 'gemini', 'gpt'],
    reasoningHints: ['high', 'medium'],
  },
  {
    key: 'backend',
    icon: 'server',
    color: 'blue',
    preferredProviders: ['codex', 'claude', 'opencode', 'deepseek'],
    modelHints: ['gpt-5', 'codex', 'opus', 'sonnet', 'deepseek'],
    reasoningHints: ['high', 'extra', 'medium'],
  },
  {
    key: 'reviewer',
    icon: 'shield-check',
    color: 'green',
    preferredProviders: ['codex', 'claude', 'antigravity'],
    modelHints: ['gpt-5', 'codex', 'opus', 'sonnet', 'carbon'],
    reasoningHints: ['high', 'extra', 'medium'],
    preferredPermissionMode: 'plan',
  },
  {
    key: 'writer',
    icon: 'pen-tool',
    color: 'purple',
    preferredProviders: ['claude', 'antigravity', 'deepseek'],
    modelHints: ['sonnet', 'opus', 'gemini', 'neon', 'chat'],
    reasoningHints: ['medium', 'high'],
  },
  {
    key: 'scripter',
    icon: 'terminal',
    color: 'cyan',
    preferredProviders: ['codex', 'opencode', 'pi', 'claude'],
    modelHints: ['mini', 'haiku', 'gpt', 'flash', 'sonnet'],
    reasoningHints: ['medium', 'low'],
  },
];

function resolvePresetProviderAndModel(
  settings: Readonly<ClaudianSettings>,
  blueprint: RolePresetBlueprint,
): { providerId: ProviderId; model: string } | null {
  const rawSettings = settings as unknown as Record<string, unknown>;
  const enabledProviders = ProviderRegistry.getEnabledProviderIds(rawSettings);
  if (enabledProviders.length === 0) return null;

  const orderedCandidates: ProviderId[] = [
    ...blueprint.preferredProviders.filter(id => enabledProviders.includes(id)),
    ...enabledProviders.filter(id => !blueprint.preferredProviders.includes(id)),
  ];

  for (const providerId of orderedCandidates) {
    const snapshot = getChatSettingsSnapshot(settings, providerId);
    const options = ProviderRegistry.getChatUIConfig(providerId).getModelOptions(snapshot);
    const matched = findModelByHints(options, blueprint.modelHints) ?? options[0]?.value ?? snapshot.model;
    if (matched.trim()) {
      return { providerId, model: matched.trim() };
    }
  }

  return null;
}

function findModelByHints(
  options: ReadonlyArray<{ value: string; label: string }>,
  hints: readonly string[],
): string | null {
  for (const hint of hints) {
    const lowerHint = hint.toLowerCase();
    const found = options.find(
      option => option.value.toLowerCase().includes(lowerHint)
        || option.label.toLowerCase().includes(lowerHint),
    );
    if (found) return found.value;
  }
  return null;
}

function resolveSupportedReasoning(
  settings: Readonly<ClaudianSettings>,
  providerId: ProviderId,
  model: string,
  hints: readonly string[] | undefined,
): string | undefined {
  if (!hints?.length) return undefined;
  if (ProviderRegistry.getCapabilities(providerId).reasoningControl === 'none') return undefined;
  const snapshot = getChatSettingsSnapshot(settings, providerId, model);
  const options = ProviderRegistry.getChatUIConfig(providerId).getReasoningOptions(model, snapshot);
  for (const hint of hints) {
    const match = options.find(option => option.value === hint);
    if (match) return match.value;
  }
  return undefined;
}

function resolveSupportedPermissionMode(
  settings: Readonly<ClaudianSettings>,
  providerId: ProviderId,
  model: string,
  preferred: string | undefined,
): string | undefined {
  if (!preferred) return undefined;
  const policyValues = ProviderRegistry.getModelPolicy(providerId).permissionModes?.values ?? [];
  if (policyValues.includes(preferred)) return preferred;
  const snapshot = getChatSettingsSnapshot(settings, providerId, model);
  const uiOptions = ProviderRegistry.getChatUIConfig(providerId).getPermissionModeOptions?.(snapshot) ?? [];
  return uiOptions.some(option => option.value === preferred) ? preferred : undefined;
}

/**
 * Generates localized Cast-inspired starter roles matched to currently enabled providers and models.
 */
export function buildRecommendedRolePresets(settings: Readonly<ClaudianSettings>): RoleCreateInput[] {
  const presets: RoleCreateInput[] = [];
  for (const blueprint of PRESET_BLUEPRINTS) {
    const resolved = resolvePresetProviderAndModel(settings, blueprint);
    if (!resolved) continue;
    const { providerId, model } = resolved;
    const reasoning = resolveSupportedReasoning(settings, providerId, model, blueprint.reasoningHints);
    const permissionMode = resolveSupportedPermissionMode(
      settings,
      providerId,
      model,
      blueprint.preferredPermissionMode,
    );
    presets.push({
      name: t(`chat.roles.presets.${blueprint.key}.name`),
      description: t(`chat.roles.presets.${blueprint.key}.description`),
      instructions: t(`chat.roles.presets.${blueprint.key}.instructions`),
      providerId,
      model,
      ...(reasoning ? { reasoning } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      icon: blueprint.icon,
      color: blueprint.color,
    });
  }
  return presets;
}
