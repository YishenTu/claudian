import { DEFAULT_REASONING_VALUE } from '../../core/providers/reasoning';
import type { ClaudianSettings, ProviderConfigMap } from '../../core/types/settings';

/**
 * Application defaults. Provider-owned defaults are assembled by the composition
 * root and injected, so app settings never import concrete providers.
 */
export function createDefaultClaudianSettings(providerConfigs: ProviderConfigMap): ClaudianSettings {
  return structuredClone({ ...DEFAULT_CLAUDIAN_SETTINGS, providerConfigs });
}

/** Provider-neutral defaults; `providerConfigs` stays empty until providers inject theirs. */
export const DEFAULT_CLAUDIAN_SETTINGS: ClaudianSettings = {
  userName: '',

  permissionMode: 'auto',

  model: 'haiku',
  effortLevel: DEFAULT_REASONING_VALUE,
  serviceTier: 'default',
  enableAutoTitleGeneration: true,
  titleGenerationLocale: '',
  titleGenerationModel: '',
  showTabTitlesByDefault: true,
  chatFontScale: 100,
  colorBlindFriendlyColors: false,

  excludedTags: [],
  mediaFolder: '',
  systemPrompt: '',

  sharedEnvironmentVariables: '',
  envSnippets: [],

  keyboardNavigation: {
    scrollUpKey: 'w',
    scrollDownKey: 's',
    focusInputKey: 'i',
  },
  requireCommandOrControlEnterToSend: false,

  locale: 'en',

  providerConfigs: {},

  settingsProvider: 'claude',
  lastSelectedChatModel: null,
  inlineEditModel: null,
  savedProviderModel: {},
  savedProviderEffort: {},
  savedProviderServiceTier: {},
  savedProviderPermissionMode: {},

  autoScrollMode: 'prompt',
  enableFlavorTexts: true,
  deferMathRenderingDuringStreaming: true,
  enableWidgets: true,
  pluginRenderedFenceLanguages: [],
  expandFileEditsByDefault: false,
  chatViewPlacement: 'right-sidebar',
  enableZenMode: true,
  zenModePosition: null,
  zenModeHistoryHeight: null,
  enableDualPane: true,
  dualPaneSide: 'right',
  narrowChatContextPlacement: 'footer',
  restoreTabsOnStartup: true,
  enableExperimentalChat: false,
  allowPluginAPIActions: false,
  skillsSynced: false,
  sessionManagerOrganization: 'list',
  sessionManagerSort: 'last-updated',
  sessionAutoArchiveAfter: 'off',
  sessionAutoArchiveProjectSessions: false,
  pinnedLinkedContentPaths: [],
  hiddenAccountUsage: {},

  hiddenCommands: [],
};
