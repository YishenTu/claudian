import { type App, setIcon } from 'obsidian';

import { toProviderRuntimeModelId } from '@/core/providers/modelSelection';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId, ProviderUIOption } from '@/core/providers/types';
import type { RoleRecord } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import { formatComposerSessionMention } from '@/features/chat/composer/composerSessionMentions';
import { applyProjectColor } from '@/features/chat/projects/projectColor';
import {
  importRecommendedRolePresets,
  openCreateRoleModal,
  openEditRoleModal,
} from '@/features/chat/roles/roleActions';
import { DEFAULT_ROLE_ICON } from '@/features/chat/roles/RoleChip';
import type { DraftSeed, UnifiedTabSelection } from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';
import { AccessibleModal } from '@/shared/modals/AccessibleModal';

export interface UnifiedLauncherActiveSession {
  conversationId: string | null;
  conversationTitle?: string;
  providerId: ProviderId | null;
  model: string | null;
  reasoning: string | null;
  permissionMode: string;
  serviceTier: string;
  roleId: string | null;
  isStreaming: boolean;
  isSideChat: boolean;
}

export interface UnifiedLauncherModalOptions {
  host: ChatFeatureHost;
  activeSession: UnifiedLauncherActiveSession;
  applyToCurrent(selection: UnifiedTabSelection): Promise<boolean>;
  startNewChat(seed: DraftSeed): Promise<void>;
  handOffChat(seed: DraftSeed): Promise<void>;
}

type UnifiedViewTab = 'all' | 'roles' | 'models';

interface ProviderModelGroup {
  providerId: ProviderId;
  providerName: string;
  models: ProviderUIOption[];
}

interface PartitionedSubGroup {
  name: string | null;
  items: Array<{ model: ProviderUIOption; shortLabel: string; fullLabel: string }>;
}

function extractModelSubGroup(model: ProviderUIOption): { subGroup: string | null; shortLabel: string; fullLabel: string } {
  const explicitGroup = model.group?.trim();
  if (explicitGroup) {
    return {
      subGroup: explicitGroup,
      shortLabel: model.label,
      fullLabel: `${explicitGroup} / ${model.label}`,
    };
  }
  const slashIndex = model.label.indexOf(' / ');
  if (slashIndex > 0 && slashIndex < model.label.length - 3) {
    const prefix = model.label.slice(0, slashIndex).trim();
    const rest = model.label.slice(slashIndex + 3).trim();
    if (prefix && rest) {
      return {
        subGroup: prefix,
        shortLabel: rest,
        fullLabel: model.label,
      };
    }
  }
  return {
    subGroup: null,
    shortLabel: model.label,
    fullLabel: model.label,
  };
}

function partitionProviderModels(models: readonly ProviderUIOption[]): PartitionedSubGroup[] {
  const buckets: PartitionedSubGroup[] = [];
  const byName = new Map<string | null, PartitionedSubGroup>();
  for (const model of models) {
    const parsed = extractModelSubGroup(model);
    let bucket = byName.get(parsed.subGroup);
    if (!bucket) {
      bucket = { name: parsed.subGroup, items: [] };
      byName.set(parsed.subGroup, bucket);
      buckets.push(bucket);
    }
    bucket.items.push({
      model,
      shortLabel: parsed.shortLabel,
      fullLabel: parsed.fullLabel,
    });
  }
  return buckets;
}

let nextUnifiedId = 0;

/**
 * Full cross-CLI launcher and Custom Role ("Cast") hub opened from the top entry of the model selector.
 * Keeps Thinking, Permission Mode, Service Tier, and Route Note controls live across all providers and
 * offers clean New Chat / Context Handoff actions when crossing CLI boundaries on a bound session.
 */
export class UnifiedLauncherModal extends AccessibleModal {
  private searchInput!: HTMLInputElement;
  private tabsEl!: HTMLElement;
  private providerFilterEl!: HTMLElement;
  private listEl!: HTMLElement;
  private inspectorEl!: HTMLElement;
  private footerEl!: HTMLElement;

  private viewTab: UnifiedViewTab = 'all';
  private providerFilter: ProviderId | null = null;
  private searchQuery = '';

  private inspectedProviderId!: ProviderId;
  private inspectedModel = '';
  private inspectedReasoning: string | null = null;
  private inspectedPermissionMode = '';
  private inspectedServiceTier = 'default';
  private inspectedRoleId: string | null = null;
  private selectionSource: 'role' | 'model' = 'model';
  private readonly userToggledSubGroups = new Map<string, boolean>();

  private submitting = false;
  private unsubscribeRoles: (() => void) | null = null;

  constructor(app: App, private readonly options: UnifiedLauncherModalOptions) {
    super(app);
  }

  onOpen(): void {
    const { host, activeSession } = this.options;
    this.setTitle(t('chat.unifiedPicker.title'));
    this.modalEl.addClass('claudian-unified-picker-modal');

    const rawSettings = host.settings as unknown as Record<string, unknown>;
    const enabledProviders = ProviderRegistry.getEnabledProviderIds(rawSettings);
    const initialProviderId = (
      activeSession.providerId && enabledProviders.includes(activeSession.providerId)
        ? activeSession.providerId
        : enabledProviders[0]
    ) ?? ProviderRegistry.resolveSettingsProviderId(rawSettings);

    const activeRole = activeSession.roleId ? host.roles.get(activeSession.roleId) : null;
    this.inspectedRoleId = activeRole && !activeRole.isArchived ? activeRole.id : null;
    this.selectionSource = this.inspectedRoleId ? 'role' : 'model';
    this.inspectedProviderId = initialProviderId;

    const snapshot = getChatSettingsSnapshot(
      host.settings,
      initialProviderId,
      activeSession.model ?? undefined,
    );
    this.inspectedModel = activeSession.model || snapshot.model;
    this.inspectedReasoning = activeSession.reasoning ?? snapshot.reasoning;
    this.inspectedPermissionMode = activeSession.permissionMode || snapshot.permissionMode;
    this.inspectedServiceTier = activeSession.serviceTier || snapshot.serviceTier;
    this.reconcileInspectorValues();

    const headerEl = this.contentEl.createDiv({ cls: 'claudian-unified-header' });
    const searchRowEl = headerEl.createDiv({ cls: 'claudian-unified-search-row' });
    this.searchInput = searchRowEl.createEl('input', {
      cls: 'claudian-unified-search',
      attr: {
        type: 'search',
        'aria-label': t('chat.unifiedPicker.searchPlaceholder'),
        placeholder: t('chat.unifiedPicker.searchPlaceholder'),
      },
    });
    this.searchInput.addEventListener('input', () => {
      this.searchQuery = this.searchInput.value;
      this.renderList();
    });
    this.searchInput.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.focusOptionAt(0);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        this.activatePrimaryFooterAction();
      }
    });

    const headerActionsEl = searchRowEl.createDiv({ cls: 'claudian-unified-header-actions' });
    const newRoleBtn = headerActionsEl.createEl('button', {
      cls: 'claudian-unified-action-btn',
      text: t('chat.roles.newRole'),
      attr: { type: 'button' },
    });
    newRoleBtn.addEventListener('click', () => this.handleCreateRole());

    const importPresetsBtn = headerActionsEl.createEl('button', {
      cls: 'claudian-unified-action-btn',
      text: t('chat.roles.importPresets'),
      attr: { type: 'button' },
    });
    importPresetsBtn.addEventListener('click', () => {
      void this.handleImportPresets();
    });

    const controlsRowEl = headerEl.createDiv({ cls: 'claudian-unified-controls-row' });
    this.tabsEl = controlsRowEl.createDiv({
      cls: 'claudian-unified-tabs',
      attr: { role: 'tablist', 'aria-label': t('chat.unifiedPicker.title') },
    });
    this.providerFilterEl = controlsRowEl.createDiv({
      cls: 'claudian-unified-provider-filters',
      attr: { role: 'group', 'aria-label': t('chat.modelPicker.provider') },
    });

    const bodyEl = this.contentEl.createDiv({ cls: 'claudian-unified-body' });
    this.listEl = bodyEl.createDiv({ cls: 'claudian-unified-list' });
    this.listEl.addEventListener('keydown', (event) => this.handleListKeydown(event));
    this.inspectorEl = bodyEl.createDiv({ cls: 'claudian-unified-inspector' });
    this.footerEl = this.contentEl.createDiv({ cls: 'claudian-unified-footer' });

    this.unsubscribeRoles = host.roles.onChanged(() => {
      this.refreshAll();
    });

    this.refreshAll();
    this.searchInput.focus();
  }

  onClose(): void {
    this.unsubscribeRoles?.();
    this.unsubscribeRoles = null;
    this.userToggledSubGroups.clear();
    this.contentEl.empty();
  }

  private refreshAll(): void {
    if (this.inspectedRoleId) {
      const role = this.options.host.roles.get(this.inspectedRoleId);
      if (!role || role.isArchived) {
        this.inspectedRoleId = null;
        this.selectionSource = 'model';
      }
    } else if (this.selectionSource === 'role') {
      this.selectionSource = 'model';
    }
    this.renderTabs();
    this.renderProviderFilters();
    this.renderList();
    this.renderInspector();
    this.renderFooter();
  }

  private renderTabs(): void {
    this.tabsEl.empty();
    const tabs: Array<{ id: UnifiedViewTab; label: string }> = [
      { id: 'all', label: t('chat.unifiedPicker.tabs.all') },
      { id: 'roles', label: t('chat.unifiedPicker.tabs.roles') },
      { id: 'models', label: t('chat.unifiedPicker.tabs.models') },
    ];
    for (const tab of tabs) {
      const selected = this.viewTab === tab.id;
      const btn = this.tabsEl.createEl('button', {
        cls: `claudian-unified-tab${selected ? ' is-active' : ''}`,
        text: tab.label,
        attr: {
          type: 'button',
          role: 'tab',
          'aria-selected': selected ? 'true' : 'false',
        },
      });
      btn.addEventListener('click', () => {
        if (this.viewTab === tab.id) return;
        this.viewTab = tab.id;
        this.renderTabs();
        this.renderList();
      });
    }
  }

  private renderProviderFilters(): void {
    this.providerFilterEl.empty();
    const rawSettings = this.options.host.settings as unknown as Record<string, unknown>;
    const enabledProviders = ProviderRegistry.getEnabledProviderIds(rawSettings);

    const allSelected = this.providerFilter === null;
    const allBtn = this.providerFilterEl.createEl('button', {
      cls: `claudian-unified-filter-chip${allSelected ? ' is-active' : ''}`,
      text: t('chat.unifiedPicker.allProviders'),
      attr: {
        type: 'button',
        'aria-pressed': allSelected ? 'true' : 'false',
      },
    });
    allBtn.addEventListener('click', () => {
      this.providerFilter = null;
      this.renderProviderFilters();
      this.renderList();
    });

    for (const providerId of enabledProviders) {
      const selected = this.providerFilter === providerId;
      const name = ProviderRegistry.getProviderDisplayName(providerId);
      const chip = this.providerFilterEl.createEl('button', {
        cls: `claudian-unified-filter-chip${selected ? ' is-active' : ''}`,
        attr: {
          type: 'button',
          'aria-pressed': selected ? 'true' : 'false',
          'data-provider': providerId,
        },
      });
      const icon = ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.();
      if (icon) {
        createProviderIconSvg(icon, {
          className: 'claudian-model-provider-icon',
          height: 12,
          parent: chip,
          width: 12,
        });
      }
      chip.createSpan({ text: name });
      chip.addEventListener('click', () => {
        this.providerFilter = this.providerFilter === providerId ? null : providerId;
        this.renderProviderFilters();
        this.renderList();
      });
    }
  }

  private renderList(preserveScroll = false): void {
    const previousScrollTop = preserveScroll ? this.listEl.scrollTop : 0;
    this.listEl.empty();
    const needle = this.searchQuery.trim().toLowerCase();
    const roles = this.getFilteredRoles(needle);
    const modelGroups = this.getFilteredModelGroups(needle);
    const pinnedFavorites = this.collectPinnedModels(modelGroups);

    const showRoles = this.viewTab === 'all' || this.viewTab === 'roles';
    const showModels = this.viewTab === 'all' || this.viewTab === 'models';

    let hasContent = false;
    if (showRoles) {
      if (roles.length > 0) {
        hasContent = true;
        this.renderRoleSection(roles);
      } else if (this.viewTab === 'roles' && !needle) {
        hasContent = true;
        this.listEl.createDiv({
          cls: 'claudian-unified-empty',
          text: t('chat.unifiedPicker.emptyRoles'),
        });
      }
    }

    if (showModels && pinnedFavorites.length > 0) {
      hasContent = true;
      this.renderFavoriteModelsSection(pinnedFavorites);
    }

    if (showModels && modelGroups.length > 0) {
      hasContent = true;
      this.renderModelSections(modelGroups);
    }

    if (!hasContent) {
      this.listEl.createDiv({
        cls: 'claudian-unified-empty',
        text: t('chat.unifiedPicker.emptyMatch'),
        attr: { role: 'status' },
      });
    }
    if (preserveScroll && previousScrollTop > 0) {
      this.listEl.scrollTop = previousScrollTop;
    }
  }

  private renderRoleSection(roles: readonly RoleRecord[]): void {
    const section = this.listEl.createDiv({ cls: 'claudian-unified-section' });
    const headingId = `claudian-unified-roles-heading-${++nextUnifiedId}`;
    section.createDiv({
      cls: 'claudian-unified-group-heading',
      text: t('chat.unifiedPicker.sections.roles'),
      attr: { id: headingId },
    });

    const ul = section.createEl('ul', {
      cls: 'claudian-unified-role-list',
      attr: { 'aria-labelledby': headingId },
    });

    const notes = this.options.host.settings.modelNotes ?? {};
    const activeRoleId = this.options.activeSession.roleId;
    for (const role of roles) {
      const li = ul.createEl('li', { cls: 'claudian-unified-role-row' });
      const selected = this.inspectedRoleId === role.id;
      const isActiveRole = activeRoleId === role.id;
      const providerName = this.getProviderLabel(role.providerId);
      const modelLabel = this.getModelLabel(role.providerId, role.model);
      const note = notes[`${role.providerId}:${role.model}`]?.trim();

      const btn = li.createEl('button', {
        cls: `claudian-unified-option claudian-unified-option--role${selected ? ' is-selected' : ''}`,
        attr: {
          type: 'button',
          'aria-pressed': selected ? 'true' : 'false',
          'aria-label': `${role.name} (${modelLabel} · ${providerName})`,
        },
      });
      const iconEl = btn.createSpan({ cls: 'claudian-unified-role-icon' });
      applyProjectColor(iconEl, role.color);
      setIcon(iconEl, role.icon ?? DEFAULT_ROLE_ICON);

      const copyEl = btn.createDiv({ cls: 'claudian-unified-option-copy' });
      const titleRowEl = copyEl.createDiv({ cls: 'claudian-unified-option-title-row' });
      titleRowEl.createSpan({ cls: 'claudian-unified-option-title', text: role.name });
      titleRowEl.createSpan({
        cls: 'claudian-unified-option-meta',
        text: `${modelLabel} · ${providerName}`,
      });
      if (isActiveRole) {
        titleRowEl.createSpan({
          cls: 'claudian-unified-active-badge',
          text: t('chat.unifiedPicker.activeBadge'),
        });
      }
      if (note) {
        titleRowEl.createSpan({ cls: 'claudian-unified-route-badge', text: note });
      }
      if (role.description) {
        copyEl.createDiv({ cls: 'claudian-unified-option-desc', text: role.description });
      }
      if (isActiveRole) {
        const checkEl = btn.createSpan({ cls: 'claudian-unified-current-check' });
        checkEl.setAttribute('aria-hidden', 'true');
        setIcon(checkEl, 'check');
      }

      btn.addEventListener('click', () => {
        this.selectRole(role);
      });
      btn.addEventListener('dblclick', () => {
        this.selectRole(role);
        this.activatePrimaryFooterAction();
      });

      const editBtn = li.createEl('button', {
        cls: 'claudian-unified-edit-btn clickable-icon',
        attr: {
          type: 'button',
          'aria-label': t('chat.roles.editNamed', { name: role.name }),
          title: t('chat.roles.menu.edit'),
        },
      });
      setIcon(editBtn, 'pencil');
      editBtn.addEventListener('click', () => {
        openEditRoleModal(this.options.host, role, {
          onUpdated: () => {
            const updated = this.options.host.roles.get(role.id);
            if (updated && this.inspectedRoleId === updated.id) {
              this.selectRole(updated);
            } else {
              this.refreshAll();
            }
          },
          onDeleted: () => {
            if (this.inspectedRoleId === role.id) this.inspectedRoleId = null;
            this.refreshAll();
          },
        });
      });
    }
  }

  private renderFavoriteModelsSection(
    favorites: ReadonlyArray<{ providerId: ProviderId; providerName: string; model: ProviderUIOption }>,
  ): void {
    const section = this.listEl.createDiv({ cls: 'claudian-unified-section claudian-unified-favorites-section' });
    const headingId = `claudian-unified-favorites-heading-${++nextUnifiedId}`;
    const headingEl = section.createDiv({
      cls: 'claudian-unified-group-heading',
      attr: { id: headingId },
    });
    const starIcon = headingEl.createSpan({ cls: 'claudian-unified-favorites-icon' });
    starIcon.setAttribute('aria-hidden', 'true');
    setIcon(starIcon, 'star');
    headingEl.createSpan({ text: t('chat.unifiedPicker.sections.favorites') });

    const listboxEl = section.createDiv({
      cls: 'claudian-unified-favorites-list',
      attr: {
        role: 'listbox',
        'aria-labelledby': headingId,
      },
    });
    for (const entry of favorites) {
      const parsed = extractModelSubGroup(entry.model);
      this.renderModelOptionButton(listboxEl, {
        providerId: entry.providerId,
        providerName: entry.providerName,
        model: entry.model,
        titleText: parsed.fullLabel,
        ariaLabelBase: parsed.fullLabel,
        showProviderMeta: true,
        showProviderIcon: true,
      });
    }
  }

  private renderModelSections(groups: readonly ProviderModelGroup[]): void {
    const modelsRoot = this.listEl.createDiv({ cls: 'claudian-unified-models' });
    const { activeSession } = this.options;
    const isSearching = this.searchQuery.trim().length > 0;

    for (const group of groups) {
      const headingId = `claudian-unified-provider-${group.providerId}-${++nextUnifiedId}`;
      const groupEl = modelsRoot.createDiv({
        cls: 'claudian-unified-provider-group',
        attr: { 'aria-labelledby': headingId },
      });
      const headingEl = groupEl.createDiv({
        cls: 'claudian-unified-group-heading claudian-unified-provider-heading',
        attr: { id: headingId, 'data-provider': group.providerId },
      });
      const providerIcon = ProviderRegistry.getChatUIConfig(group.providerId).getProviderIcon?.();
      if (providerIcon) {
        createProviderIconSvg(providerIcon, {
          className: 'claudian-model-provider-icon',
          height: 13,
          parent: headingEl,
          width: 13,
        });
      }
      headingEl.createSpan({ text: group.providerName });

      const partitioned = partitionProviderModels(group.models);
      const namedSubGroups = partitioned.filter(bucket => bucket.name !== null);
      const useSubGroups = namedSubGroups.length >= 2
        || (group.models.length > 6 && namedSubGroups.length >= 1 && namedSubGroups.some(bucket => bucket.items.length >= 2));

      if (!useSubGroups) {
        const listEl = groupEl.createDiv({
          cls: 'claudian-unified-provider-list',
          attr: { role: 'listbox', 'aria-labelledby': headingId },
        });
        for (const bucket of partitioned) {
          for (const entry of bucket.items) {
            this.renderModelOptionButton(listEl, {
              providerId: group.providerId,
              providerName: group.providerName,
              model: entry.model,
              titleText: entry.fullLabel,
              ariaLabelBase: entry.fullLabel,
              showProviderMeta: false,
              showProviderIcon: false,
            });
          }
        }
        continue;
      }

      let namedIndex = 0;
      for (const bucket of partitioned) {
        if (bucket.name === null) {
          const flatListEl = groupEl.createDiv({
            cls: 'claudian-unified-provider-list',
            attr: { role: 'listbox', 'aria-labelledby': headingId },
          });
          for (const entry of bucket.items) {
            this.renderModelOptionButton(flatListEl, {
              providerId: group.providerId,
              providerName: group.providerName,
              model: entry.model,
              titleText: entry.fullLabel,
              ariaLabelBase: entry.fullLabel,
              showProviderMeta: false,
              showProviderIcon: false,
            });
          }
          continue;
        }

        const currentNamedIndex = namedIndex++;
        const subKey = `${group.providerId}::${bucket.name}`;
        const containsRelevant = bucket.items.some(({ model }) =>
          (activeSession.providerId === group.providerId && activeSession.model === model.value)
          || (this.inspectedRoleId === null && this.inspectedProviderId === group.providerId && this.inspectedModel === model.value)
          || this.isModelPinned(group.providerId, model.value));
        let expanded: boolean;
        if (isSearching) expanded = true;
        else if (this.userToggledSubGroups.has(subKey)) expanded = this.userToggledSubGroups.get(subKey)!;
        else if (group.models.length <= 8) expanded = true;
        else expanded = currentNamedIndex === 0 || containsRelevant;

        const subGroupEl = groupEl.createDiv({ cls: 'claudian-unified-subgroup' });
        const subHeadingId = `claudian-unified-subgroup-heading-${++nextUnifiedId}`;
        const subListId = `claudian-unified-subgroup-list-${++nextUnifiedId}`;
        const toggleBtn = subGroupEl.createEl('button', {
          cls: `claudian-unified-subgroup-toggle${expanded ? ' is-expanded' : ''}`,
          attr: {
            type: 'button',
            id: subHeadingId,
            'aria-expanded': expanded ? 'true' : 'false',
            'aria-controls': subListId,
            'data-subgroup-key': subKey,
          },
        });
        const chevronEl = toggleBtn.createSpan({ cls: 'claudian-unified-subgroup-chevron' });
        chevronEl.setAttribute('aria-hidden', 'true');
        setIcon(chevronEl, expanded ? 'chevron-down' : 'chevron-right');
        toggleBtn.createSpan({ cls: 'claudian-unified-subgroup-title', text: bucket.name });
        toggleBtn.createSpan({ cls: 'claudian-unified-subgroup-count', text: String(bucket.items.length) });
        toggleBtn.addEventListener('click', () => {
          this.userToggledSubGroups.set(subKey, !expanded);
          this.renderList(true);
          const refreshedToggle = Array.from(this.listEl.querySelectorAll<HTMLButtonElement>('button.claudian-unified-subgroup-toggle'))
            .find(btn => btn.dataset.subgroupKey === subKey);
          refreshedToggle?.focus({ preventScroll: true });
        });

        const subListEl = subGroupEl.createDiv({
          cls: `claudian-unified-subgroup-list${expanded ? '' : ' claudian-hidden'}`,
          attr: {
            id: subListId,
            role: 'listbox',
            'aria-labelledby': subHeadingId,
            ...(expanded ? {} : { hidden: '' }),
          },
        });
        if (expanded) {
          for (const entry of bucket.items) {
            this.renderModelOptionButton(subListEl, {
              providerId: group.providerId,
              providerName: group.providerName,
              model: entry.model,
              titleText: entry.shortLabel,
              ariaLabelBase: entry.fullLabel,
              showProviderMeta: false,
              showProviderIcon: false,
            });
          }
        }
      }
    }
  }

  private renderModelOptionButton(
    parentEl: HTMLElement,
    params: {
      providerId: ProviderId;
      providerName: string;
      model: ProviderUIOption;
      titleText: string;
      ariaLabelBase: string;
      showProviderMeta: boolean;
      showProviderIcon: boolean;
    },
  ): void {
    const { providerId, providerName, model, titleText, ariaLabelBase, showProviderMeta, showProviderIcon } = params;
    const { activeSession } = this.options;
    const notes = this.options.host.settings.modelNotes ?? {};
    const selected = this.inspectedRoleId === null
      && this.inspectedProviderId === providerId
      && this.inspectedModel === model.value;
    const isCurrentSessionModel = activeSession.providerId === providerId
      && activeSession.model === model.value;
    const isActiveModelDirectly = isCurrentSessionModel && !activeSession.roleId;
    const note = notes[`${providerId}:${model.value}`]?.trim();
    const pinned = this.isModelPinned(providerId, model.value);

    const btn = parentEl.createEl('button', {
      cls: `claudian-unified-option claudian-unified-option--model${selected ? ' is-selected' : ''}`,
      attr: {
        type: 'button',
        role: 'option',
        'aria-selected': selected ? 'true' : 'false',
        'aria-label': note ? `${ariaLabelBase} (${note})` : ariaLabelBase,
      },
    });

    if (showProviderIcon) {
      const icon = ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.();
      if (icon) {
        const iconWrap = btn.createSpan({ cls: 'claudian-unified-option-provider-icon' });
        iconWrap.setAttribute('aria-hidden', 'true');
        createProviderIconSvg(icon, {
          className: 'claudian-model-provider-icon',
          height: 13,
          parent: iconWrap,
          width: 13,
        });
      }
    }

    const copyEl = btn.createDiv({ cls: 'claudian-unified-option-copy' });
    const titleRowEl = copyEl.createDiv({ cls: 'claudian-unified-option-title-row' });
    titleRowEl.createSpan({ cls: 'claudian-unified-option-title', text: titleText });
    if (showProviderMeta) {
      titleRowEl.createSpan({ cls: 'claudian-unified-option-meta', text: providerName });
    }
    if (isActiveModelDirectly) {
      titleRowEl.createSpan({
        cls: 'claudian-unified-active-badge',
        text: t('chat.unifiedPicker.activeBadge'),
      });
    }
    if (note) {
      titleRowEl.createSpan({ cls: 'claudian-unified-route-badge', text: note });
    }
    if (model.description) {
      copyEl.createDiv({ cls: 'claudian-unified-option-desc', text: model.description });
    }

    const starEl = btn.createSpan({
      cls: `claudian-unified-row-star${pinned ? ' is-pinned' : ''}`,
      attr: {
        'data-pin-toggle': 'true',
        'aria-hidden': 'true',
        title: t(pinned ? 'chat.unifiedPicker.actions.unpinModel' : 'chat.unifiedPicker.actions.pinModel'),
      },
    });
    setIcon(starEl, 'star');

    if (isCurrentSessionModel) {
      const checkEl = btn.createSpan({ cls: 'claudian-unified-current-check' });
      checkEl.setAttribute('aria-hidden', 'true');
      setIcon(checkEl, 'check');
    }

    btn.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-pin-toggle="true"]')) {
        event.stopPropagation();
        void this.togglePinnedModel(providerId, model.value);
        return;
      }
      this.selectModel(providerId, model.value);
    });
    btn.addEventListener('dblclick', (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-pin-toggle="true"]')) return;
      this.selectModel(providerId, model.value);
      this.activatePrimaryFooterAction();
    });
  }

  private renderInspector(): void {
    this.inspectorEl.empty();
    const { host } = this.options;
    const providerId = this.inspectedProviderId;
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const capabilities = ProviderRegistry.getCapabilities(providerId);
    const providerName = this.getProviderLabel(providerId);
    const modelLabel = this.getModelLabel(providerId, this.inspectedModel);

    const summaryEl = this.inspectorEl.createDiv({ cls: 'claudian-unified-inspector-summary' });
    const summaryTopEl = summaryEl.createDiv({ cls: 'claudian-unified-inspector-summary-top' });
    const badgeEl = summaryTopEl.createDiv({ cls: 'claudian-unified-inspector-badge' });
    const icon = uiConfig.getProviderIcon?.();
    if (icon) {
      createProviderIconSvg(icon, {
        className: 'claudian-model-provider-icon',
        height: 14,
        parent: badgeEl,
        width: 14,
      });
    }
    badgeEl.createSpan({
      cls: 'claudian-unified-inspector-title',
      text: `${providerName} · ${modelLabel || t('chat.modelPicker.setup')}`,
    });

    if (this.inspectedModel.trim()) {
      const pinned = this.isModelPinned(providerId, this.inspectedModel);
      const pinBtn = summaryTopEl.createEl('button', {
        cls: `claudian-unified-inline-btn claudian-unified-pin-btn${pinned ? ' is-active' : ''}`,
        attr: {
          type: 'button',
          'aria-pressed': pinned ? 'true' : 'false',
          'aria-label': t(
            pinned ? 'chat.unifiedPicker.actions.unpinNamed' : 'chat.unifiedPicker.actions.pinNamed',
            { name: modelLabel || this.inspectedModel },
          ),
        },
      });
      const pinIcon = pinBtn.createSpan({ cls: 'claudian-unified-pin-btn-icon' });
      pinIcon.setAttribute('aria-hidden', 'true');
      setIcon(pinIcon, 'star');
      pinBtn.createSpan({
        text: t(pinned ? 'chat.unifiedPicker.actions.unpinModel' : 'chat.unifiedPicker.actions.pinModel'),
      });
      pinBtn.addEventListener('click', () => {
        void this.togglePinnedModel(providerId, this.inspectedModel);
      });
    }

    const activeRole = this.inspectedRoleId ? host.roles.get(this.inspectedRoleId) : null;
    if (activeRole && !activeRole.isArchived) {
      const roleRowEl = summaryEl.createDiv({ cls: 'claudian-unified-inspector-role-row' });
      const roleTag = roleRowEl.createSpan({ cls: 'claudian-unified-inspector-role-tag' });
      const iconEl = roleTag.createSpan({ cls: 'claudian-unified-role-icon' });
      applyProjectColor(iconEl, activeRole.color);
      setIcon(iconEl, activeRole.icon ?? DEFAULT_ROLE_ICON);
      roleTag.createSpan({ text: activeRole.name });

      const editRoleBtn = roleRowEl.createEl('button', {
        cls: 'claudian-unified-inline-btn',
        text: t('chat.unifiedPicker.actions.editRole'),
        attr: { type: 'button' },
      });
      editRoleBtn.addEventListener('click', () => {
        openEditRoleModal(host, activeRole, {
          onUpdated: () => {
            const refreshed = host.roles.get(activeRole.id);
            if (refreshed && !refreshed.isArchived) this.selectRole(refreshed);
            else this.refreshAll();
          },
          onDeleted: () => {
            if (this.inspectedRoleId === activeRole.id) this.inspectedRoleId = null;
            this.refreshAll();
          },
        });
      });
    }

    const liveRoles = host.roles.list().filter(role => !role.isArchived);
    if (this.selectionSource === 'model' && liveRoles.length > 0) {
      const roleAssignBlock = this.inspectorEl.createDiv({ cls: 'claudian-unified-inspector-block' });
      const selectId = `claudian-unified-role-select-${++nextUnifiedId}`;
      roleAssignBlock.createEl('label', {
        cls: 'claudian-unified-inspector-label',
        text: t('chat.unifiedPicker.roleAssignLabel'),
        attr: { for: selectId },
      });
      const roleSelect = roleAssignBlock.createEl('select', {
        cls: 'dropdown claudian-unified-select',
        attr: { id: selectId },
      });
      roleSelect.createEl('option', { value: '', text: t('chat.roles.noRole') });
      for (const role of liveRoles) {
        roleSelect.createEl('option', { value: role.id, text: role.name });
      }
      roleSelect.value = activeRole && !activeRole.isArchived ? activeRole.id : '';
      roleSelect.addEventListener('change', () => {
        this.inspectedRoleId = roleSelect.value || null;
        this.renderList();
        this.renderInspector();
      });
    }

    const snapshot = getChatSettingsSnapshot(host.settings, providerId, this.inspectedModel || null);
    const reasoningOptions = capabilities.reasoningControl === 'none'
      ? []
      : uiConfig.getReasoningOptions(this.inspectedModel || snapshot.model, snapshot);
    if (reasoningOptions.length > 0) {
      const block = this.inspectorEl.createDiv({ cls: 'claudian-unified-inspector-block' });
      const labelId = `claudian-unified-thinking-${++nextUnifiedId}`;
      block.createDiv({
        cls: 'claudian-unified-inspector-label',
        text: t('chat.unifiedPicker.inspector.thinking'),
        attr: { id: labelId },
      });
      const pillsEl = block.createDiv({
        cls: 'claudian-unified-pills',
        attr: { role: 'group', 'aria-labelledby': labelId },
      });
      for (const option of [...reasoningOptions].reverse()) {
        const selected = this.inspectedReasoning === option.value;
        const btn = pillsEl.createEl('button', {
          cls: `claudian-unified-pill${selected ? ' is-selected' : ''}`,
          text: option.label,
          attr: {
            type: 'button',
            'aria-pressed': selected ? 'true' : 'false',
          },
        });
        btn.addEventListener('click', () => {
          this.inspectedReasoning = option.value;
          this.renderInspector();
        });
      }
    }

    const permissionOptions = uiConfig.getPermissionModeOptions?.(snapshot) ?? [];
    if (permissionOptions.length > 0) {
      const block = this.inspectorEl.createDiv({ cls: 'claudian-unified-inspector-block' });
      const labelId = `claudian-unified-permission-${++nextUnifiedId}`;
      block.createDiv({
        cls: 'claudian-unified-inspector-label',
        text: t('chat.unifiedPicker.inspector.permission'),
        attr: { id: labelId },
      });
      const pillsEl = block.createDiv({
        cls: 'claudian-unified-pills',
        attr: { role: 'group', 'aria-labelledby': labelId },
      });
      for (const option of permissionOptions) {
        const selected = this.inspectedPermissionMode === option.value;
        const btn = pillsEl.createEl('button', {
          cls: `claudian-unified-pill${selected ? ' is-selected' : ''}`,
          text: option.label,
          attr: {
            type: 'button',
            'aria-pressed': selected ? 'true' : 'false',
          },
        });
        btn.addEventListener('click', () => {
          this.inspectedPermissionMode = option.value;
          this.renderInspector();
        });
      }
    }

    const tierToggle = uiConfig.getServiceTierToggle?.({
      ...snapshot,
      serviceTier: this.inspectedServiceTier,
    });
    if (tierToggle) {
      const tierOptions = tierToggle.kind === 'fast-switch'
        ? [tierToggle.standard, tierToggle.fast]
        : [tierToggle.standard, ...tierToggle.accelerated];
      if (tierOptions.length > 1) {
        const block = this.inspectorEl.createDiv({ cls: 'claudian-unified-inspector-block' });
        const labelId = `claudian-unified-tier-${++nextUnifiedId}`;
        block.createDiv({
          cls: 'claudian-unified-inspector-label',
          text: t('chat.unifiedPicker.inspector.fastMode'),
          attr: { id: labelId },
        });
        const pillsEl = block.createDiv({
          cls: 'claudian-unified-pills',
          attr: { role: 'group', 'aria-labelledby': labelId },
        });
        for (const option of tierOptions) {
          const selected = this.inspectedServiceTier === option.value;
          const btn = pillsEl.createEl('button', {
            cls: `claudian-unified-pill${selected ? ' is-selected' : ''}`,
            text: option.label,
            attr: {
              type: 'button',
              'aria-pressed': selected ? 'true' : 'false',
            },
          });
          btn.addEventListener('click', () => {
            this.inspectedServiceTier = option.value;
            this.renderInspector();
          });
        }
      }
    }

    if (this.inspectedModel.trim()) {
      const noteKey = `${providerId}:${this.inspectedModel}`;
      const noteBlock = this.inspectorEl.createDiv({ cls: 'claudian-unified-inspector-block' });
      const noteInputId = `claudian-unified-route-note-${++nextUnifiedId}`;
      noteBlock.createEl('label', {
        cls: 'claudian-unified-inspector-label',
        text: t('chat.unifiedPicker.routeNoteLabel'),
        attr: { for: noteInputId },
      });
      noteBlock.createDiv({
        cls: 'claudian-unified-inspector-desc',
        text: t('chat.unifiedPicker.routeNoteDesc'),
      });
      const noteInput = noteBlock.createEl('input', {
        cls: 'claudian-unified-route-input',
        attr: {
          id: noteInputId,
          type: 'text',
          placeholder: t('chat.unifiedPicker.routeNotePlaceholder'),
        },
      });
      noteInput.value = host.settings.modelNotes?.[noteKey] ?? '';

      const saveNote = async (): Promise<void> => {
        const trimmed = noteInput.value.trim();
        const current = (host.settings.modelNotes?.[noteKey] ?? '').trim();
        if (trimmed === current) return;
        await host.mutateSettings((settings) => {
          const next = { ...(settings.modelNotes ?? {}) };
          if (trimmed) next[noteKey] = trimmed;
          else delete next[noteKey];
          settings.modelNotes = next;
        });
        this.renderList();
      };
      noteInput.addEventListener('change', () => {
        void saveNote();
      });
      noteInput.addEventListener('blur', () => {
        void saveNote();
      });
      noteInput.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        void saveNote();
      });
    }

    if (activeRole && !activeRole.isArchived && (activeRole.description || activeRole.instructions)) {
      const previewBlock = this.inspectorEl.createDiv({ cls: 'claudian-unified-inspector-block' });
      previewBlock.createDiv({
        cls: 'claudian-unified-inspector-label',
        text: t('chat.unifiedPicker.instructionsPreview'),
      });
      if (activeRole.description) {
        previewBlock.createDiv({
          cls: 'claudian-unified-inspector-desc',
          text: activeRole.description,
        });
      }
      if (activeRole.instructions.trim()) {
        previewBlock.createEl('pre', {
          cls: 'claudian-unified-instructions-preview',
          text: activeRole.instructions,
        });
      }
    }
  }

  private renderFooter(): void {
    this.footerEl.empty();
    const { host, activeSession } = this.options;
    const rawSettings = host.settings as unknown as Record<string, unknown>;
    const providerEnabled = ProviderRegistry.isEnabled(this.inspectedProviderId, rawSettings);
    const hasModel = this.inspectedModel.trim().length > 0;
    const isBound = activeSession.conversationId !== null || activeSession.isSideChat;
    const isCrossProviderBound = isBound
      && activeSession.providerId !== null
      && activeSession.providerId !== this.inspectedProviderId;

    if (isCrossProviderBound && activeSession.providerId && !activeSession.isSideChat) {
      this.footerEl.createDiv({
        cls: 'claudian-unified-footer-hint',
        text: t('chat.unifiedPicker.boundHint', {
          current: this.getProviderLabel(activeSession.providerId),
          target: this.getProviderLabel(this.inspectedProviderId),
        }),
      });
    }

    const actionsEl = this.footerEl.createDiv({ cls: 'claudian-unified-footer-actions' });
    const canSubmitTarget = providerEnabled && hasModel && !this.submitting;

    if (activeSession.conversationId !== null && !activeSession.isSideChat) {
      const newBtn = actionsEl.createEl('button', {
        cls: 'claudian-unified-footer-btn',
        text: t('chat.unifiedPicker.actions.startNew'),
        attr: { type: 'button' },
      });
      newBtn.disabled = !canSubmitTarget;
      newBtn.addEventListener('click', () => {
        void this.executeStartNewChat();
      });

      if (isCrossProviderBound) {
        const handoffBtn = actionsEl.createEl('button', {
          cls: 'claudian-unified-footer-btn',
          text: t('chat.unifiedPicker.actions.handoff'),
          attr: { type: 'button' },
        });
        handoffBtn.disabled = !canSubmitTarget;
        handoffBtn.addEventListener('click', () => {
          void this.executeHandoffChat();
        });
      }
    }

    if (activeSession.isSideChat && isCrossProviderBound) {
      const newBtn = actionsEl.createEl('button', {
        cls: 'claudian-unified-footer-btn mod-cta',
        text: t('chat.unifiedPicker.actions.startNew'),
        attr: { type: 'button' },
      });
      newBtn.disabled = !canSubmitTarget;
      newBtn.addEventListener('click', () => {
        void this.executeStartNewChat();
      });
      return;
    }

    const applyBtn = actionsEl.createEl('button', {
      cls: 'claudian-unified-footer-btn mod-cta',
      text: t('chat.unifiedPicker.actions.applyCurrent'),
      attr: { type: 'button' },
    });
    applyBtn.disabled = !canSubmitTarget || activeSession.isStreaming;
    applyBtn.addEventListener('click', () => {
      void this.executeApplyToCurrent();
    });
  }

  private getFilteredRoles(needle: string): RoleRecord[] {
    const notes = this.options.host.settings.modelNotes ?? {};
    return this.options.host.roles.list().filter((role) => {
      if (role.isArchived) return false;
      if (this.providerFilter && role.providerId !== this.providerFilter) return false;
      if (!needle) return true;
      const providerName = this.getProviderLabel(role.providerId);
      const modelLabel = this.getModelLabel(role.providerId, role.model);
      const routeNote = notes[`${role.providerId}:${role.model}`] ?? '';
      return [
        role.name,
        role.description,
        role.model,
        modelLabel,
        role.providerId,
        providerName,
        routeNote,
      ].some(part => part.toLowerCase().includes(needle));
    });
  }

  private getFilteredModelGroups(needle: string): ProviderModelGroup[] {
    const { host } = this.options;
    const rawSettings = host.settings as unknown as Record<string, unknown>;
    const enabledProviders = ProviderRegistry.getEnabledProviderIds(rawSettings);
    const notes = host.settings.modelNotes ?? {};
    const groups: ProviderModelGroup[] = [];

    for (const providerId of enabledProviders) {
      if (this.providerFilter && providerId !== this.providerFilter) continue;
      const providerName = ProviderRegistry.getProviderDisplayName(providerId);
      const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
      const snapshot = getChatSettingsSnapshot(host.settings, providerId);
      const envVars = host.getActiveEnvironmentVariables(providerId);
      const allModels = uiConfig.getModelOptions({
        ...snapshot,
        ...(envVars ? { environmentVariables: envVars } : {}),
      });
      const models = needle
        ? allModels.filter((model) => {
          const note = notes[`${providerId}:${model.value}`] ?? '';
          return [
            model.label,
            model.value,
            model.group ?? '',
            model.description ?? '',
            providerId,
            providerName,
            note,
          ].some(part => part.toLowerCase().includes(needle));
        })
        : allModels;
      if (models.length > 0) {
        groups.push({ providerId, providerName, models });
      }
    }
    return groups;
  }

  private isModelPinned(providerId: ProviderId, modelValue: string): boolean {
    const pinned = this.options.host.settings.pinnedModels ?? [];
    return pinned.includes(`${providerId}:${modelValue}`);
  }

  private async togglePinnedModel(providerId: ProviderId, modelValue: string): Promise<void> {
    const key = `${providerId}:${modelValue}`;
    await this.options.host.mutateSettings((settings) => {
      const current = settings.pinnedModels ?? [];
      settings.pinnedModels = current.includes(key)
        ? current.filter(item => item !== key)
        : [...current, key];
    });
    this.renderList(true);
    this.renderInspector();
  }

  private collectPinnedModels(
    groups: readonly ProviderModelGroup[],
  ): Array<{ providerId: ProviderId; providerName: string; model: ProviderUIOption }> {
    const pinnedKeys = this.options.host.settings.pinnedModels ?? [];
    if (pinnedKeys.length === 0) return [];
    const lookup = new Map<string, { providerId: ProviderId; providerName: string; model: ProviderUIOption }>();
    for (const group of groups) {
      for (const model of group.models) {
        lookup.set(`${group.providerId}:${model.value}`, {
          providerId: group.providerId,
          providerName: group.providerName,
          model,
        });
      }
    }
    const favorites: Array<{ providerId: ProviderId; providerName: string; model: ProviderUIOption }> = [];
    for (const key of pinnedKeys) {
      const entry = lookup.get(key);
      if (entry) favorites.push(entry);
    }
    return favorites;
  }

  private selectRole(role: RoleRecord): void {
    const { host } = this.options;
    this.selectionSource = 'role';
    this.inspectedRoleId = role.id;
    this.inspectedProviderId = role.providerId;
    const snapshot = getChatSettingsSnapshot(host.settings, role.providerId, role.model);
    this.inspectedModel = role.model || snapshot.model;
    this.inspectedReasoning = role.reasoning ?? snapshot.reasoning;
    this.inspectedPermissionMode = role.permissionMode ?? snapshot.permissionMode;
    this.inspectedServiceTier = snapshot.serviceTier;
    this.reconcileInspectorValues();
    this.renderList(true);
    this.renderInspector();
    this.renderFooter();
  }

  private selectModel(providerId: ProviderId, modelValue: string): void {
    const { host, activeSession } = this.options;
    this.selectionSource = 'model';
    this.inspectedRoleId = null;
    this.inspectedProviderId = providerId;
    this.inspectedModel = modelValue;
    const snapshot = getChatSettingsSnapshot(host.settings, providerId, modelValue);
    const sameModel = activeSession.providerId === providerId && activeSession.model === modelValue;
    const sameProvider = activeSession.providerId === providerId;
    this.inspectedReasoning = sameModel && activeSession.reasoning !== null
      ? activeSession.reasoning
      : snapshot.reasoning;
    this.inspectedPermissionMode = sameProvider && activeSession.permissionMode
      ? activeSession.permissionMode
      : snapshot.permissionMode;
    this.inspectedServiceTier = sameProvider && activeSession.serviceTier
      ? activeSession.serviceTier
      : snapshot.serviceTier;
    this.reconcileInspectorValues();
    this.renderList(true);
    this.renderInspector();
    this.renderFooter();
  }

  private reconcileInspectorValues(): void {
    const { host } = this.options;
    const providerId = this.inspectedProviderId;
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const capabilities = ProviderRegistry.getCapabilities(providerId);
    const snapshot = getChatSettingsSnapshot(host.settings, providerId, this.inspectedModel || null);

    if (!this.inspectedModel.trim()) {
      const envVars = host.getActiveEnvironmentVariables(providerId);
      const firstOption = uiConfig.getModelOptions({
        ...snapshot,
        ...(envVars ? { environmentVariables: envVars } : {}),
      })[0];
      this.inspectedModel = firstOption?.value ?? snapshot.model ?? '';
    }

    const nextSnapshot = getChatSettingsSnapshot(host.settings, providerId, this.inspectedModel || null);
    if (capabilities.reasoningControl === 'none') {
      this.inspectedReasoning = null;
    } else {
      const options = uiConfig.getReasoningOptions(this.inspectedModel || nextSnapshot.model, nextSnapshot);
      if (options.length === 0) {
        this.inspectedReasoning = null;
      } else if (!this.inspectedReasoning || !options.some(option => option.value === this.inspectedReasoning)) {
        this.inspectedReasoning = uiConfig.getDefaultReasoningValue(
          this.inspectedModel || nextSnapshot.model,
          nextSnapshot,
        );
      }
    }

    const permissionOptions = uiConfig.getPermissionModeOptions?.(nextSnapshot) ?? [];
    if (permissionOptions.length === 0) {
      this.inspectedPermissionMode = '';
    } else if (!permissionOptions.some(option => option.value === this.inspectedPermissionMode)) {
      this.inspectedPermissionMode = nextSnapshot.permissionMode;
    }
  }

  private handleCreateRole(): void {
    openCreateRoleModal(this.options.host, {
      initialSelection: {
        providerId: this.inspectedProviderId,
        model: this.inspectedModel,
        reasoning: this.inspectedReasoning,
        permissionMode: this.inspectedPermissionMode,
      },
      onSaved: (created) => {
        this.selectRole(created);
      },
    });
  }

  private async handleImportPresets(): Promise<void> {
    await importRecommendedRolePresets(this.options.host);
    this.refreshAll();
  }

  private buildSelection(): UnifiedTabSelection {
    return {
      providerId: this.inspectedProviderId,
      model: this.inspectedModel,
      reasoning: this.inspectedReasoning,
      ...(this.inspectedPermissionMode ? { permissionMode: this.inspectedPermissionMode } : {}),
      ...(this.inspectedServiceTier ? { serviceTier: this.inspectedServiceTier } : {}),
      roleId: this.inspectedRoleId,
    };
  }

  private buildDraftSeed(extraDraftText?: string): DraftSeed {
    return {
      providerId: this.inspectedProviderId,
      model: this.inspectedModel,
      reasoning: this.inspectedReasoning,
      ...(this.inspectedPermissionMode ? { permissionMode: this.inspectedPermissionMode } : {}),
      ...(this.inspectedServiceTier ? { serviceTier: this.inspectedServiceTier } : {}),
      ...(this.inspectedRoleId ? { roleId: this.inspectedRoleId } : {}),
      ...(extraDraftText ? { draftText: extraDraftText } : {}),
    };
  }

  private async executeApplyToCurrent(): Promise<void> {
    if (this.submitting) return;
    this.submitting = true;
    this.renderFooter();
    try {
      const ok = await this.options.applyToCurrent(this.buildSelection());
      if (ok) this.close();
    } finally {
      this.submitting = false;
      if (this.contentEl.isConnected) this.renderFooter();
    }
  }

  private async executeStartNewChat(): Promise<void> {
    if (this.submitting) return;
    this.submitting = true;
    this.renderFooter();
    try {
      await this.options.startNewChat(this.buildDraftSeed());
      this.close();
    } finally {
      this.submitting = false;
      if (this.contentEl.isConnected) this.renderFooter();
    }
  }

  private async executeHandoffChat(): Promise<void> {
    const { activeSession } = this.options;
    if (this.submitting || !activeSession.conversationId) return;
    this.submitting = true;
    this.renderFooter();
    try {
      const title = activeSession.conversationTitle?.trim() || t('chat.unifiedPicker.untitledSession');
      const mention = formatComposerSessionMention(title, activeSession.conversationId);
      const draftText = `${mention}${t('chat.unifiedPicker.handoffPrompt')}`;
      await this.options.handOffChat(this.buildDraftSeed(draftText));
      this.close();
    } finally {
      this.submitting = false;
      if (this.contentEl.isConnected) this.renderFooter();
    }
  }

  private handleListKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const target = event.target as HTMLElement | null;
    if (!target || !target.classList.contains('claudian-unified-option')) return;
    const buttons = this.visibleOptionButtons();
    const index = buttons.indexOf(target as HTMLButtonElement);
    if (index < 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.focusOptionAt(Math.min(index + 1, buttons.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (index === 0) this.searchInput.focus();
      else this.focusOptionAt(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      this.focusOptionAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      this.focusOptionAt(buttons.length - 1);
    }
  }

  private visibleOptionButtons(): HTMLButtonElement[] {
    return Array.from(this.listEl.querySelectorAll<HTMLButtonElement>('button.claudian-unified-option'));
  }

  private focusOptionAt(index: number): void {
    const buttons = this.visibleOptionButtons();
    buttons[index]?.focus();
  }

  private activatePrimaryFooterAction(): void {
    const primary = this.footerEl.querySelector<HTMLButtonElement>('button.mod-cta:not(:disabled)');
    primary?.click();
  }

  private getProviderLabel(providerId: ProviderId): string {
    if (ProviderRegistry.getRegisteredProviderIds().includes(providerId)) {
      return ProviderRegistry.getProviderDisplayName(providerId);
    }
    return providerId;
  }

  private getModelLabel(providerId: ProviderId, modelValue: string): string {
    if (!modelValue) return '';
    if (!ProviderRegistry.getRegisteredProviderIds().includes(providerId)) return modelValue;
    const envVars = this.options.host.getActiveEnvironmentVariables(providerId);
    const snapshot = getChatSettingsSnapshot(this.options.host.settings, providerId);
    const runtimeModel = toProviderRuntimeModelId(providerId, modelValue);
    const option = ProviderRegistry.getChatUIConfig(providerId)
      .getModelOptions({ ...snapshot, ...(envVars ? { environmentVariables: envVars } : {}) })
      .find(item => item.value === modelValue || toProviderRuntimeModelId(providerId, item.value) === runtimeModel);
    return option?.label ?? modelValue;
  }
}
