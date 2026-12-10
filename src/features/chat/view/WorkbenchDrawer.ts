import { setIcon } from 'obsidian';

import { findRoleMentionTokens } from '@/core/prompt/rolePrompt';
import { normalizeProviderModelSelection } from '@/core/providers/conversationModel';
import { toProviderRuntimeModelId } from '@/core/providers/modelSelection';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId, ProviderUIOption } from '@/core/providers/types';
import type { RoleRecord } from '@/core/types';
import type { ChatFeatureHost, TabId } from '@/features/chat/ChatFeatureHost';
import { getChatSettingsSnapshot } from '@/features/chat/ChatSettings';
import { applyProjectColor } from '@/features/chat/projects/projectColor';
import { importRecommendedRolePresets, openCreateRoleModal } from '@/features/chat/roles/roleActions';
import { DEFAULT_ROLE_ICON } from '@/features/chat/roles/RoleChip';
import { getSessionProviderId } from '@/features/chat/sessions/sessionProvider';
import { getSessionSelectedModel, getSessionSettingsSnapshot } from '@/features/chat/sessions/sessionSettings';
import { projectContextUsageDisplay } from '@/features/chat/state/usageInfo';
import type { TabBarItem } from '@/features/chat/tabs/ChatTab';
import type { TabIdentity } from '@/features/chat/tabs/TabIdentity';
import {
  cancelSelectedDestinationTurn,
  hasCancellableSelectedWork,
} from '@/features/chat/tabs/TabInputEvents';
import type { TabManager } from '@/features/chat/tabs/TabManager';
import { syncTabComposerPlaceholder } from '@/features/chat/tabs/tabProviderUI';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';

const DOCKED_MIN_CHAT_PANEL_WIDTH = 680;
let nextWorkbenchDrawerId = 1;

export interface WorkbenchDrawerDeps {
  readonly plugin: ChatFeatureHost;
  getTabManager(): TabManager | null;
  getActiveTab(): AssembledTabRuntime | null;
  openUnifiedPicker(sourceTab?: AssembledTabRuntime): void;
  openRoleEditor(role: RoleRecord): void;
  requestNewTab(): void;
  requestCloseTab?(tabId: TabId): void;
  onOpenChanged?(isOpen: boolean, persist: boolean): void;
}

interface ResolvedModelDetails {
  readonly label: string;
  readonly optionValue: string;
  readonly note: string | null;
  readonly reasoningLabel: string | null;
  readonly permissionLabel: string | null;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = (tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '');
    return `${value}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    const value = k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
    return `${value}k`;
  }
  return String(tokens);
}

function isProviderRegistered(providerId: string | null): providerId is ProviderId {
  return Boolean(providerId && ProviderRegistry.getRegisteredProviderIds().includes(providerId));
}

function appendProviderBadgeIcon(
  parentEl: HTMLElement,
  providerId: string | null,
  fallbackIcon: string,
): HTMLElement {
  const iconWrap = parentEl.createSpan({ cls: 'claudian-workbench-env-icon' });
  iconWrap.setAttribute('aria-hidden', 'true');
  if (isProviderRegistered(providerId)) {
    const icon = ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.();
    if (icon) {
      iconWrap.dataset.provider = providerId;
      createProviderIconSvg(icon, {
        parent: iconWrap,
        width: 14,
        height: 14,
        className: 'claudian-model-provider-icon',
        dataProvider: providerId,
      });
      return iconWrap;
    }
  }
  setIcon(iconWrap, fallbackIcon);
  return iconWrap;
}

function findModelOption(
  providerId: ProviderId,
  modelId: string,
  options: readonly ProviderUIOption[],
): ProviderUIOption | undefined {
  const runtimeModelId = toProviderRuntimeModelId(providerId, modelId);
  return options.find(
    option => option.value === modelId || toProviderRuntimeModelId(providerId, option.value) === runtimeModelId,
  );
}

/** Collapsible right-hand inspector showing environment telemetry, quick role controls, and active sessions. */
export class WorkbenchDrawer {
  private readonly drawerId = `claudian-workbench-drawer-${nextWorkbenchDrawerId++}`;
  private chatPanelEl: HTMLElement | null = null;
  private drawerEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private navButtonEl: HTMLButtonElement | null = null;
  private floatingButtonEl: HTMLButtonElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private pendingRenderFrame: ScheduledAnimationFrame | null = null;
  private unsubscribers: Array<() => void> = [];
  private usageUnsubscribe: (() => void) | null = null;
  private subscribedUsageTab: AssembledTabRuntime | null = null;

  private open = false;
  private zenAttached = false;
  private layoutMode: 'docked' | 'overlay' = 'overlay';

  constructor(private readonly deps: WorkbenchDrawerDeps) {}

  get isOpen(): boolean {
    return this.open;
  }

  mount(chatPanelEl: HTMLElement): void {
    this.chatPanelEl = chatPanelEl;

    this.floatingButtonEl = chatPanelEl.createEl('button', {
      cls: 'claudian-workbench-floating-toggle',
      attr: {
        type: 'button',
        'aria-label': t('chat.workbench.toggle'),
        title: t('chat.workbench.toggle'),
        'aria-expanded': 'false',
        'aria-controls': this.drawerId,
      },
    });
    setIcon(this.floatingButtonEl, 'panel-right');
    this.floatingButtonEl.addEventListener('click', () => this.toggle());

    this.drawerEl = chatPanelEl.createEl('aside', {
      cls: 'claudian-workbench-drawer claudian-hidden',
      attr: {
        id: this.drawerId,
        'aria-label': t('chat.workbench.title'),
      },
    });
    this.buildDrawerChrome(this.drawerEl);

    const ResizeObserverConstructor = chatPanelEl.ownerDocument.defaultView?.ResizeObserver;
    if (typeof ResizeObserverConstructor === 'function') {
      this.resizeObserver = new ResizeObserverConstructor((entries) => {
        const width = entries.at(-1)?.contentRect.width ?? chatPanelEl.getBoundingClientRect().width;
        this.updateLayoutMode(width);
      });
      this.resizeObserver.observe(chatPanelEl);
    }

    this.unsubscribers.push(
      this.deps.plugin.roles.onChanged(() => this.scheduleRefresh()),
      this.deps.plugin.projects.onChanged(() => this.scheduleRefresh()),
    );

    this.updateLayoutMode(chatPanelEl.getBoundingClientRect().width);
    this.syncVisibility();
  }

  mountNavButton(navActionsEl: HTMLElement): HTMLButtonElement {
    const btn = navActionsEl.createEl('button', {
      cls: 'claudian-input-nav-btn claudian-workbench-btn',
      attr: {
        type: 'button',
        'aria-label': t('chat.workbench.toggle'),
        title: t('chat.workbench.toggle'),
        'aria-expanded': this.open ? 'true' : 'false',
        'aria-controls': this.drawerId,
      },
    });
    setIcon(btn, 'panel-right');
    btn.toggleClass('is-active', this.open);
    btn.addEventListener('click', () => this.toggle());
    this.navButtonEl = btn;
    return btn;
  }

  toggle(): void {
    this.setOpen(!this.open, { persist: true });
  }

  setOpen(open: boolean, options: { persist?: boolean; restoreFocus?: boolean } = {}): void {
    const changed = this.open !== open;
    this.open = open;
    if (open) {
      this.syncVisibility();
      this.renderContent();
    } else {
      this.syncVisibility();
      if (options.restoreFocus) this.restoreToggleFocus();
    }
    if (changed) {
      this.deps.onOpenChanged?.(open, options.persist !== false);
    }
  }

  setZenAttached(attached: boolean): void {
    if (this.zenAttached === attached) return;
    this.zenAttached = attached;
    this.syncVisibility();
    if (!attached && this.open) {
      this.scheduleRefresh();
    }
  }

  handleEscape(): boolean {
    if (!this.open || this.zenAttached || this.layoutMode !== 'overlay') return false;
    this.setOpen(false, { persist: true, restoreFocus: true });
    return true;
  }

  scheduleRefresh(): void {
    if (!this.open || this.zenAttached || !this.drawerEl) return;
    if (this.pendingRenderFrame !== null) return;
    const win = this.drawerEl.ownerDocument.defaultView ?? null;
    this.pendingRenderFrame = scheduleAnimationFrame(() => {
      this.pendingRenderFrame = null;
      if (!this.open || this.zenAttached) return;
      this.renderContent();
    }, win);
  }

  dispose(): void {
    if (this.pendingRenderFrame !== null) {
      cancelScheduledAnimationFrame(this.pendingRenderFrame);
      this.pendingRenderFrame = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.usageUnsubscribe?.();
    this.usageUnsubscribe = null;
    this.subscribedUsageTab = null;
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    if (this.chatPanelEl) {
      delete this.chatPanelEl.dataset.workbench;
    }
    this.chatPanelEl = null;
    this.drawerEl = null;
    this.bodyEl = null;
    this.navButtonEl = null;
    this.floatingButtonEl = null;
  }

  private buildDrawerChrome(drawerEl: HTMLElement): void {
    const headerEl = drawerEl.createDiv({ cls: 'claudian-workbench-header' });
    const titleEl = headerEl.createDiv({ cls: 'claudian-workbench-header-title' });
    const titleIcon = titleEl.createSpan({ cls: 'claudian-workbench-header-icon' });
    titleIcon.setAttribute('aria-hidden', 'true');
    setIcon(titleIcon, 'panel-right');
    titleEl.createSpan({ text: t('chat.workbench.title') });

    const closeBtn = headerEl.createEl('button', {
      cls: 'claudian-workbench-icon-btn',
      attr: {
        type: 'button',
        'aria-label': t('chat.workbench.collapse'),
        title: t('chat.workbench.collapse'),
      },
    });
    setIcon(closeBtn, 'x');
    closeBtn.addEventListener('click', () => {
      this.setOpen(false, { persist: true, restoreFocus: true });
    });

    this.bodyEl = drawerEl.createDiv({ cls: 'claudian-workbench-body' });
  }

  private updateLayoutMode(width: number): void {
    const nextMode: 'docked' | 'overlay' = width >= DOCKED_MIN_CHAT_PANEL_WIDTH ? 'docked' : 'overlay';
    if (this.layoutMode === nextMode && this.chatPanelEl?.dataset.workbench === (this.open && !this.zenAttached ? nextMode : undefined)) {
      return;
    }
    this.layoutMode = nextMode;
    this.syncVisibility();
  }

  private syncVisibility(): void {
    const showDrawer = this.open && !this.zenAttached;
    const expandedStr = showDrawer ? 'true' : 'false';
    this.navButtonEl?.setAttribute('aria-expanded', expandedStr);
    this.navButtonEl?.toggleClass('is-active', showDrawer);
    this.floatingButtonEl?.setAttribute('aria-expanded', expandedStr);
    this.floatingButtonEl?.toggleClass('claudian-hidden', this.open || this.zenAttached);

    if (this.drawerEl) {
      this.drawerEl.toggleClass('claudian-hidden', !showDrawer);
      this.drawerEl.toggleClass('is-docked', showDrawer && this.layoutMode === 'docked');
      this.drawerEl.toggleClass('is-overlay', showDrawer && this.layoutMode === 'overlay');
    }

    if (this.chatPanelEl) {
      if (showDrawer) this.chatPanelEl.dataset.workbench = this.layoutMode;
      else delete this.chatPanelEl.dataset.workbench;
    }
  }

  private restoreToggleFocus(): void {
    const floatingVisible = this.floatingButtonEl
      && this.floatingButtonEl.offsetParent !== null
      && !this.floatingButtonEl.hasClass('claudian-hidden');
    if (floatingVisible) {
      this.floatingButtonEl?.focus();
      return;
    }
    if (this.navButtonEl && this.navButtonEl.offsetParent !== null) {
      this.navButtonEl.focus();
      return;
    }
    this.deps.getActiveTab()?.composer.focus();
  }

  private ensureUsageSubscription(activeTab: AssembledTabRuntime | null): void {
    if (this.subscribedUsageTab === activeTab) return;
    this.usageUnsubscribe?.();
    this.usageUnsubscribe = null;
    this.subscribedUsageTab = activeTab;
    if (activeTab) {
      this.usageUnsubscribe = activeTab.state.subscribeUsage(() => this.scheduleRefresh());
    }
  }

  private renderContent(): void {
    const bodyEl = this.bodyEl;
    if (!bodyEl) return;

    const activeTab = this.deps.getActiveTab();
    this.ensureUsageSubscription(activeTab);

    const prevScrollTop = bodyEl.scrollTop;
    bodyEl.empty();

    this.renderEnvironmentSection(bodyEl, activeTab);
    this.renderContextSection(bodyEl, activeTab);
    this.renderRolesSection(bodyEl, activeTab);
    this.renderSessionsSection(bodyEl, activeTab);

    bodyEl.scrollTop = prevScrollTop;
  }

  private resolveModelDetails(
    providerId: ProviderId | null,
    modelId: string | null,
    reasoning: string | null | undefined,
    permissionMode: string | null | undefined,
  ): ResolvedModelDetails {
    if (!providerId || !isProviderRegistered(providerId)) {
      return {
        label: modelId || '',
        optionValue: modelId || '',
        note: null,
        reasoningLabel: reasoning || null,
        permissionLabel: permissionMode || null,
      };
    }

    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const settings = this.deps.plugin.getCommittedSettings();
    const snapshot = getChatSettingsSnapshot(settings, providerId, modelId ?? undefined);
    const envVars = this.deps.plugin.getActiveEnvironmentVariables(providerId);
    const modelOptions = uiConfig.getModelOptions({
      ...snapshot,
      ...(envVars ? { environmentVariables: envVars } : {}),
    });
    const matched = modelId ? findModelOption(providerId, modelId, modelOptions) : undefined;
    const optionValue = matched?.value ?? modelId ?? '';
    const runtimeModelId = modelId ? toProviderRuntimeModelId(providerId, modelId) : '';
    const notes = settings.modelNotes ?? {};
    const note = (
      (optionValue ? notes[`${providerId}:${optionValue}`] : undefined)
      ?? (modelId ? notes[`${providerId}:${modelId}`] : undefined)
      ?? (runtimeModelId ? notes[`${providerId}:${runtimeModelId}`] : undefined)
      ?? ''
    ).trim() || null;

    let reasoningLabel: string | null = null;
    if (reasoning && uiConfig.supportsReasoningEffort(optionValue || modelId || '', snapshot)) {
      const rOptions = uiConfig.getReasoningOptions(optionValue || modelId || '', snapshot);
      reasoningLabel = rOptions.find(opt => opt.value === reasoning)?.label ?? reasoning;
    }

    let permissionLabel: string | null = null;
    const pOptions = uiConfig.getPermissionModeOptions?.();
    if (permissionMode && pOptions) {
      permissionLabel = pOptions.find(opt => opt.value === permissionMode)?.label ?? permissionMode;
    }

    return {
      label: matched?.label ?? (modelId || ''),
      optionValue,
      note,
      reasoningLabel,
      permissionLabel,
    };
  }

  private renderEnvironmentSection(parentEl: HTMLElement, activeTab: AssembledTabRuntime | null): void {
    const { plugin } = this.deps;
    const sectionEl = parentEl.createDiv({ cls: 'claudian-workbench-section' });
    const headerEl = sectionEl.createDiv({ cls: 'claudian-workbench-section-header' });
    headerEl.createSpan({ cls: 'claudian-workbench-section-title', text: t('chat.workbench.envTitle') });

    const switchBtn = headerEl.createEl('button', {
      cls: 'claudian-workbench-link-btn',
      text: t('chat.workbench.switchAction'),
      attr: { type: 'button' },
    });
    switchBtn.disabled = !activeTab;
    switchBtn.addEventListener('click', () => {
      const liveTab = this.deps.getActiveTab();
      if (liveTab) this.deps.openUnifiedPicker(liveTab);
    });

    const cardEl = sectionEl.createDiv({ cls: 'claudian-workbench-card' });

    const sideChat = activeTab?.controllers.sideChatController;
    const isSideChat = sideChat?.destination === 'side';
    const providerId = activeTab
      ? (isSideChat ? (sideChat.runtime?.providerId ?? getSessionProviderId(activeTab, plugin)) : getSessionProviderId(activeTab, plugin))
      : null;
    const baseSnapshot = activeTab ? getSessionSettingsSnapshot(activeTab.session.runtime, plugin) : null;
    const sideSettings = isSideChat ? sideChat?.runtime?.settings : null;
    const snapshot = baseSnapshot && sideSettings ? { ...baseSnapshot, ...sideSettings } : baseSnapshot;
    const modelId = activeTab
      ? (isSideChat ? (sideSettings?.model ?? snapshot?.model ?? null) : (getSessionSelectedModel(activeTab, plugin) ?? snapshot?.model ?? null))
      : null;

    const details = this.resolveModelDetails(providerId, modelId, snapshot?.reasoning, snapshot?.permissionMode);
    const providerName = isProviderRegistered(providerId)
      ? ProviderRegistry.getProviderDisplayName(providerId)
      : (providerId ?? t('chat.unifiedPicker.allProviders'));

    // Provider + Model row
    const cliRow = cardEl.createDiv({ cls: 'claudian-workbench-env-row' });
    appendProviderBadgeIcon(cliRow, providerId, 'cpu');
    const cliText = cliRow.createSpan({ cls: 'claudian-workbench-env-text' });
    cliText.createSpan({ text: providerName });
    if (details.label) {
      cliText.createSpan({ cls: 'claudian-workbench-env-subtext', text: ` · ${details.label}` });
    }
    cliRow.title = details.label ? `${providerName} · ${details.label}` : providerName;
    if (isSideChat) {
      cliRow.createSpan({ cls: 'claudian-workbench-pill claudian-workbench-pill--accent', text: t('chat.workbench.sideChatBadge') });
    }

    // Active Role row
    const rawRoleId = activeTab?.controllers.conversationController.role.roleId;
    const rawRole = rawRoleId ? plugin.roles.get(rawRoleId) : null;
    const activeRole = rawRole && !rawRole.isArchived ? rawRole : null;
    const roleRow = cardEl.createDiv({ cls: 'claudian-workbench-env-row' });
    const roleIconEl = roleRow.createSpan({ cls: 'claudian-workbench-env-icon' });
    roleIconEl.setAttribute('aria-hidden', 'true');
    setIcon(roleIconEl, activeRole?.icon ?? DEFAULT_ROLE_ICON);
    applyProjectColor(roleIconEl, activeRole?.color ?? undefined);
    roleRow.createSpan({
      cls: 'claudian-workbench-env-text',
      text: activeRole ? activeRole.name : t('chat.roles.noRole'),
    });
    if (activeRole && activeTab && !isSideChat) {
      const clearBtn = roleRow.createEl('button', {
        cls: 'claudian-workbench-link-btn',
        text: t('chat.roles.noRole'),
        attr: { type: 'button' },
      });
      clearBtn.disabled = activeTab.state.isStreaming;
      clearBtn.addEventListener('click', () => {
        const liveTab = this.deps.getActiveTab();
        if (!liveTab || liveTab.state.isStreaming) return;
        liveTab.controllers.inputController.clearDelegatedBaseline();
        void (async () => {
          if (liveTab.conversationId !== null) {
            await plugin.setConversationRole(liveTab.conversationId, null);
          } else {
            liveTab.controllers.conversationController.selectRole(null);
          }
          liveTab.composer.refreshRole();
          syncTabComposerPlaceholder(liveTab, plugin);
          this.scheduleRefresh();
        })();
      });
    } else if (!activeRole && activeTab) {
      const assignBtn = roleRow.createEl('button', {
        cls: 'claudian-workbench-link-btn',
        text: t('chat.workbench.assignRole'),
        attr: { type: 'button' },
      });
      assignBtn.addEventListener('click', () => {
        const liveTab = this.deps.getActiveTab();
        if (liveTab) this.deps.openUnifiedPicker(liveTab);
      });
    }

    // Vault + Project + Linked content rows
    const vaultName = typeof plugin.app.vault.getName === 'function' ? plugin.app.vault.getName() : '';
    const vaultRow = cardEl.createDiv({ cls: 'claudian-workbench-env-row' });
    const vaultIcon = vaultRow.createSpan({ cls: 'claudian-workbench-env-icon' });
    vaultIcon.setAttribute('aria-hidden', 'true');
    setIcon(vaultIcon, 'folder');
    vaultRow.createSpan({
      cls: 'claudian-workbench-env-text',
      text: vaultName || t('chat.workbench.localVault'),
    });

    const projectId = activeTab?.controllers.conversationController.project.projectId;
    const project = projectId ? plugin.projects.get(projectId) : null;
    if (project && !project.isArchived) {
      const projectRow = cardEl.createDiv({ cls: 'claudian-workbench-env-row' });
      const projIcon = projectRow.createSpan({ cls: 'claudian-workbench-env-icon' });
      projIcon.setAttribute('aria-hidden', 'true');
      setIcon(projIcon, project.icon ?? 'folder');
      applyProjectColor(projIcon, project.color ?? undefined);
      projectRow.createSpan({ cls: 'claudian-workbench-env-text', text: project.name });
    }

    const linkedPath = activeTab?.ui.linkedContentController.getSnapshot().path
      ?? (activeTab?.conversationId ? plugin.getConversationMetadata(activeTab.conversationId)?.linkedContentPath : undefined)
      ?? null;
    if (linkedPath) {
      const linkedRow = cardEl.createDiv({ cls: 'claudian-workbench-env-row' });
      const linkedIcon = linkedRow.createSpan({ cls: 'claudian-workbench-env-icon' });
      linkedIcon.setAttribute('aria-hidden', 'true');
      setIcon(linkedIcon, 'file-text');
      const textEl = linkedRow.createSpan({ cls: 'claudian-workbench-env-text', text: linkedPath });
      textEl.title = linkedPath;
    }

    // Reasoning / Permission / Route note pills
    if (details.reasoningLabel || details.permissionLabel || details.note) {
      const pillsEl = cardEl.createDiv({ cls: 'claudian-workbench-meta-pills' });
      if (details.reasoningLabel) {
        pillsEl.createSpan({ cls: 'claudian-workbench-pill', text: details.reasoningLabel });
      }
      if (details.permissionLabel) {
        pillsEl.createSpan({ cls: 'claudian-workbench-pill', text: details.permissionLabel });
      }
      if (details.note) {
        const notePill = pillsEl.createSpan({ cls: 'claudian-workbench-pill claudian-workbench-pill--accent', text: details.note });
        notePill.title = details.note;
      }
    }

    // Multi-CLI Relay Segment Trail
    const metadata = activeTab?.conversationId ? plugin.getConversationMetadata(activeTab.conversationId) : null;
    const segments = metadata?.segments ?? [];
    if (segments.length > 0) {
      const trailEl = cardEl.createDiv({
        cls: 'claudian-workbench-trail',
        attr: { 'aria-label': t('chat.workbench.relayTrailLabel') },
      });
      trailEl.createSpan({ text: `${t('chat.workbench.relayTrailLabel')}:` });
      for (const seg of segments) {
        const segProvider = isProviderRegistered(seg.providerId)
          ? ProviderRegistry.getProviderDisplayName(seg.providerId)
          : seg.providerId;
        const segRole = seg.roleId ? plugin.roles.get(seg.roleId)?.name : null;
        trailEl.createSpan({
          cls: 'claudian-workbench-trail-item',
          text: segRole ? `${segRole} (${segProvider})` : segProvider,
        });
        const arrow = trailEl.createSpan({ cls: 'claudian-workbench-trail-arrow' });
        arrow.setAttribute('aria-hidden', 'true');
        setIcon(arrow, 'chevron-right');
      }
      const currentLabel = activeRole ? `${activeRole.name} (${providerName})` : providerName;
      trailEl.createSpan({
        cls: 'claudian-workbench-trail-item',
        text: `${currentLabel} · ${t('chat.workbench.currentSegment')}`,
      });
    }
  }

  private renderContextSection(parentEl: HTMLElement, activeTab: AssembledTabRuntime | null): void {
    const sectionEl = parentEl.createDiv({ cls: 'claudian-workbench-section' });
    const headerEl = sectionEl.createDiv({ cls: 'claudian-workbench-section-header' });
    headerEl.createSpan({ cls: 'claudian-workbench-section-title', text: t('chat.workbench.contextTitle') });

    const canCompact = Boolean(
      activeTab
      && activeTab.controllers.sideChatController.destination === 'main'
      && !activeTab.state.isStreaming
      && !activeTab.controllers.inputController.isPreparingMainTurn
      && activeTab.state.messages.length > 0,
    );
    const compactBtn = headerEl.createEl('button', {
      cls: 'claudian-workbench-link-btn',
      text: t('chat.workbench.compactAction'),
      attr: {
        type: 'button',
        title: canCompact ? t('chat.workbench.compactTooltip') : t('chat.workbench.compactUnavailable'),
      },
    });
    compactBtn.disabled = !canCompact;
    compactBtn.addEventListener('click', () => {
      const liveTab = this.deps.getActiveTab();
      if (!liveTab) return;
      void liveTab.controllers.inputController.sendMessage({
        destination: 'main',
        content: '/compact',
        images: [],
        editorContextOverride: null,
        browserContextOverride: null,
        canvasContextOverride: null,
      });
    });

    const cardEl = sectionEl.createDiv({ cls: 'claudian-workbench-card' });
    const usage = activeTab ? projectContextUsageDisplay(activeTab.state.usage) : null;
    if (!usage) {
      cardEl.createDiv({ cls: 'claudian-workbench-empty', text: t('chat.workbench.contextEmpty') });
      return;
    }

    const isWarning = usage.percentage > 80;
    const statsEl = cardEl.createDiv({ cls: 'claudian-workbench-context-stats' });
    statsEl.createSpan({
      cls: `claudian-workbench-context-pct${isWarning ? ' is-warning' : ''}`,
      text: t('chat.workbench.contextUsed', { percent: String(usage.percentage) }),
    });
    statsEl.createSpan({
      cls: 'claudian-workbench-context-tokens',
      text: `${formatCompactTokens(usage.contextTokens)} / ${formatCompactTokens(usage.contextWindow)}`,
    });

    const trackEl = cardEl.createDiv({
      cls: 'claudian-workbench-progress-track',
      attr: {
        role: 'progressbar',
        'aria-label': t('chat.contextUsage.label'),
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(usage.percentage),
      },
    });
    const fillEl = trackEl.createDiv({
      cls: `claudian-workbench-progress-fill${isWarning ? ' is-warning' : ''}`,
    });
    fillEl.style.width = `${usage.percentage}%`;
  }

  private renderRolesSection(parentEl: HTMLElement, activeTab: AssembledTabRuntime | null): void {
    const { plugin } = this.deps;
    const sectionEl = parentEl.createDiv({ cls: 'claudian-workbench-section' });
    const headerEl = sectionEl.createDiv({ cls: 'claudian-workbench-section-header' });
    headerEl.createSpan({ cls: 'claudian-workbench-section-title', text: t('chat.workbench.rolesTitle') });

    const actionsEl = headerEl.createDiv({ cls: 'claudian-workbench-section-actions' });
    const roles = plugin.roles.list().filter(role => !role.isArchived);
    if (roles.length === 0) {
      const presetsBtn = actionsEl.createEl('button', {
        cls: 'claudian-workbench-link-btn',
        text: t('chat.workbench.importPresets'),
        attr: { type: 'button' },
      });
      presetsBtn.addEventListener('click', () => {
        void importRecommendedRolePresets(plugin);
      });
    }

    const newBtn = actionsEl.createEl('button', {
      cls: 'claudian-workbench-link-btn',
      text: t('chat.workbench.newRole'),
      attr: { type: 'button' },
    });
    newBtn.addEventListener('click', () => {
      const providerId = activeTab ? getSessionProviderId(activeTab, plugin) : null;
      const snapshot = activeTab && providerId
        ? getChatSettingsSnapshot(plugin.getCommittedSettings(), providerId, getSessionSelectedModel(activeTab, plugin))
        : null;
      openCreateRoleModal(plugin, {
        ...(providerId && snapshot ? {
          initialSelection: {
            providerId,
            model: snapshot.model,
            reasoning: snapshot.reasoning,
            permissionMode: snapshot.permissionMode,
          },
        } : {}),
      });
    });

    if (roles.length === 0) {
      sectionEl.createDiv({ cls: 'claudian-workbench-empty', text: t('chat.workbench.noRoles') });
      return;
    }

    const activeRoleId = activeTab?.controllers.conversationController.role.roleId ?? null;
    const settings = plugin.getCommittedSettings();
    const listEl = sectionEl.createEl('ul', { cls: 'claudian-workbench-list' });

    for (const role of roles) {
      const isActive = role.id === activeRoleId;
      const providerEnabled = ProviderRegistry.isEnabled(role.providerId, settings);
      const providerName = isProviderRegistered(role.providerId)
        ? ProviderRegistry.getProviderDisplayName(role.providerId)
        : role.providerId;
      const modelLabel = this.resolveModelDetails(role.providerId, role.model || null, null, null).label || role.model;

      const rowEl = listEl.createEl('li', {
        cls: `claudian-workbench-role-row${isActive ? ' is-active' : ''}`,
      });

      const mainBtn = rowEl.createEl('button', {
        cls: 'claudian-workbench-row-main',
        attr: {
          type: 'button',
          'aria-label': t('chat.workbench.switchRoleAction', { name: role.name }),
          ...(providerEnabled ? {} : { title: t('chat.workbench.providerDisabled', { provider: providerName }) }),
        },
      });
      const isSideDestination = activeTab?.controllers.sideChatController.destination === 'side';
      mainBtn.disabled = !activeTab || !providerEnabled || activeTab.state.isStreaming || isSideDestination;
      mainBtn.addEventListener('click', () => {
        const liveTab = this.deps.getActiveTab();
        if (!liveTab || liveTab.state.isStreaming || liveTab.controllers.sideChatController.destination === 'side') {
          return;
        }
        const snapshot = getChatSettingsSnapshot(plugin.getCommittedSettings(), role.providerId);
        const normalizedModel = normalizeProviderModelSelection(
          role.providerId,
          plugin.settings,
          role.model,
        ) ?? (role.model || snapshot.model);
        void liveTab.ui.applyUnifiedSelection({
          providerId: role.providerId,
          model: normalizedModel,
          ...(role.reasoning ? { reasoning: role.reasoning } : {}),
          ...(role.permissionMode ? { permissionMode: role.permissionMode } : {}),
          roleId: role.id,
        }).then((applied) => {
          if (applied) {
            this.scheduleRefresh();
            liveTab.composer.focus();
          }
        });
      });

      const iconEl = mainBtn.createSpan({ cls: 'claudian-workbench-env-icon' });
      iconEl.setAttribute('aria-hidden', 'true');
      setIcon(iconEl, role.icon ?? DEFAULT_ROLE_ICON);
      applyProjectColor(iconEl, role.color ?? undefined);

      const copyEl = mainBtn.createDiv({ cls: 'claudian-workbench-row-copy' });
      const titleLineEl = copyEl.createDiv({ cls: 'claudian-workbench-row-title-line' });
      titleLineEl.createSpan({ cls: 'claudian-workbench-row-title', text: role.name });
      if (isActive) {
        titleLineEl.createSpan({ cls: 'claudian-workbench-active-tag', text: t('chat.workbench.activeRoleBadge') });
      }
      copyEl.createDiv({
        cls: 'claudian-workbench-row-subtitle',
        text: modelLabel ? `${modelLabel} · ${providerName}` : providerName,
      });

      const rowActions = rowEl.createDiv({ cls: 'claudian-workbench-row-actions' });
      const insertBtn = rowActions.createEl('button', {
        cls: 'claudian-workbench-icon-btn',
        attr: {
          type: 'button',
          'aria-label': t('chat.workbench.insertRoleAction', { name: role.name }),
          title: t('chat.workbench.insertRoleAction', { name: role.name }),
        },
      });
      insertBtn.disabled = !activeTab || !providerEnabled;
      setIcon(insertBtn, 'at-sign');
      insertBtn.addEventListener('click', () => {
        const liveTab = this.deps.getActiveTab();
        if (!liveTab) return;
        this.insertRolePipelineToken(liveTab, role);
      });

      const editBtn = rowActions.createEl('button', {
        cls: 'claudian-workbench-icon-btn',
        attr: {
          type: 'button',
          'aria-label': t('chat.workbench.editRoleAction', { name: role.name }),
          title: t('chat.workbench.editRoleAction', { name: role.name }),
        },
      });
      setIcon(editBtn, 'pencil');
      editBtn.addEventListener('click', () => this.deps.openRoleEditor(role));
    }
  }

  private insertRolePipelineToken(tab: AssembledTabRuntime, role: RoleRecord): void {
    const current = tab.dom.inputEl.value;
    const hasExistingRole = findRoleMentionTokens(
      current,
      this.deps.plugin.roles.list(),
      { allowEndOfInput: true },
    ).length > 0;
    const token = hasExistingRole ? `-> @${role.name} ` : `@${role.name} `;
    tab.composer.appendText(token);
    tab.composer.focus();
  }

  private renderSessionsSection(parentEl: HTMLElement, activeTab: AssembledTabRuntime | null): void {
    const sectionEl = parentEl.createDiv({ cls: 'claudian-workbench-section' });
    const headerEl = sectionEl.createDiv({ cls: 'claudian-workbench-section-header' });
    headerEl.createSpan({ cls: 'claudian-workbench-section-title', text: t('chat.workbench.sessionsTitle') });

    const tabManager = this.deps.getTabManager();
    const canCreateTab = tabManager?.canCreateTab() ?? false;
    const newTabBtn = headerEl.createEl('button', {
      cls: 'claudian-workbench-link-btn',
      text: t('chat.workbench.newTabAction'),
      attr: { type: 'button' },
    });
    newTabBtn.disabled = !canCreateTab;
    newTabBtn.addEventListener('click', () => this.deps.requestNewTab());

    // Pending auto-relay pipeline or queued follow-up card
    const queue = activeTab?.controllers.inputController.queue ?? null;
    if (queue && queue.isBusy) {
      this.renderQueueBanner(sectionEl, queue);
    }

    const rawItems = tabManager?.getTabBarItems() ?? [];
    if (rawItems.length === 0) return;

    const identitiesById = new Map(
      (tabManager?.getTabIdentities() ?? []).map(identity => [identity.id, identity] as const),
    );
    const loadedTabs = tabManager?.getAllTabs() ?? [];
    const loadedConvIds = new Set(
      loadedTabs
        .map(tab => tab.conversationId)
        .filter((id): id is string => Boolean(id)),
    );
    const loadedSessionKeys = new Set(
      loadedTabs.map(tab => tab.session.runtime.sessionKey),
    );
    const items = rawItems.filter((item) => {
      if (item.isActive || tabManager?.getTab(item.id)) return true;
      const identity = identitiesById.get(item.id);
      if (identity?.conversationId && loadedConvIds.has(identity.conversationId)) {
        return false;
      }
      const heldKey = tabManager?.getHeldDraftSessionKey(item.id) ?? null;
      if (heldKey && loadedSessionKeys.has(heldKey)) {
        return false;
      }
      return true;
    });

    const listEl = sectionEl.createEl('ul', { cls: 'claudian-workbench-list' });
    for (const item of items) {
      const identity = identitiesById.get(item.id) ?? null;
      const runtimeTab = tabManager?.getTab(item.id) ?? null;
      const canCloseRow = items.length > 1
        || Boolean(identity?.conversationId)
        || Boolean(runtimeTab?.state.messages.length);
      this.renderSessionRow(listEl, tabManager, item, identity, runtimeTab, canCloseRow);
    }
  }

  private renderQueueBanner(
    sectionEl: HTMLElement,
    queue: AssembledTabRuntime['controllers']['inputController']['queue'],
  ): void {
    const cardEl = sectionEl.createDiv({ cls: 'claudian-workbench-card claudian-workbench-pipeline-card' });
    const stages = queue.pendingPipelineStages;
    const topRow = cardEl.createDiv({ cls: 'claudian-workbench-section-header' });
    topRow.createSpan({
      cls: 'claudian-workbench-row-title',
      text: stages.length > 0
        ? t('chat.workbench.pipelineBanner', { count: String(stages.length) })
        : t('chat.workbench.queuedFollowUp'),
    });

    const actionsEl = topRow.createDiv({ cls: 'claudian-workbench-section-actions' });
    const withdrawBtn = actionsEl.createEl('button', {
      cls: 'claudian-workbench-link-btn',
      text: t('chat.workbench.withdrawAction'),
      attr: { type: 'button' },
    });
    withdrawBtn.addEventListener('click', () => {
      queue.withdrawToComposer();
      this.scheduleRefresh();
    });
    const discardBtn = actionsEl.createEl('button', {
      cls: 'claudian-workbench-link-btn',
      text: t('chat.workbench.discardAction'),
      attr: { type: 'button' },
    });
    discardBtn.addEventListener('click', () => {
      queue.clear();
      this.scheduleRefresh();
    });

    if (stages.length > 0) {
      const stagesEl = cardEl.createDiv({ cls: 'claudian-workbench-pipeline-stages' });
      for (const stage of stages) {
        const lineEl = stagesEl.createDiv({ cls: 'claudian-workbench-pipeline-stage' });
        lineEl.createSpan({ cls: 'claudian-workbench-pipeline-role', text: `@${stage.roleName}` });
        lineEl.createSpan({ cls: 'claudian-workbench-pipeline-prompt', text: stage.prompt });
      }
    } else if (queue.message) {
      cardEl.createDiv({ cls: 'claudian-workbench-row-subtitle', text: queue.message.content });
    }
  }

  private renderSessionRow(
    listEl: HTMLElement,
    tabManager: TabManager | null,
    item: TabBarItem,
    identity: Readonly<TabIdentity> | null,
    runtimeTab: AssembledTabRuntime | null,
    canCloseRow: boolean,
  ): void {
    const rowEl = listEl.createEl('li', {
      cls: `claudian-workbench-session-row${item.isActive ? ' is-active' : ''}`,
    });

    const { plugin } = this.deps;
    const providerId = runtimeTab ? getSessionProviderId(runtimeTab, plugin) : (identity?.providerId ?? null);
    const providerName = isProviderRegistered(providerId)
      ? ProviderRegistry.getProviderDisplayName(providerId)
      : providerId;
    const roleId = runtimeTab?.controllers.conversationController.role.roleId
      ?? (identity?.conversationId ? plugin.getConversationMetadata(identity.conversationId)?.roleId : undefined);
    const role = roleId ? plugin.roles.get(roleId) : null;

    const triggerClose = () => {
      if (this.deps.requestCloseTab) {
        this.deps.requestCloseTab(item.id);
      } else if (tabManager) {
        void tabManager.closeTab(item.id).then(() => {
          this.scheduleRefresh();
        });
      }
    };

    const mainBtn = rowEl.createEl('button', {
      cls: 'claudian-workbench-row-main',
      attr: { type: 'button' },
    });
    mainBtn.addEventListener('click', () => {
      if (tabManager) {
        void tabManager.focusTab(item.id);
      }
    });
    if (canCloseRow) {
      mainBtn.addEventListener('mousedown', (event) => {
        if (event.button === 1) event.preventDefault();
      });
      mainBtn.addEventListener('auxclick', (event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        triggerClose();
      });
    }

    appendProviderBadgeIcon(mainBtn, providerId, 'message-square');

    const copyEl = mainBtn.createDiv({ cls: 'claudian-workbench-row-copy' });
    const titleLineEl = copyEl.createDiv({ cls: 'claudian-workbench-row-title-line' });
    titleLineEl.createSpan({ cls: 'claudian-workbench-row-title', text: item.label ?? item.title });

    const status = this.resolveTabStatus(item);
    titleLineEl.createSpan({ cls: `claudian-workbench-status-pill ${status.cls}`, text: status.label });

    const subtitleParts = [role && !role.isArchived ? role.name : null, providerName].filter(Boolean);
    if (subtitleParts.length > 0) {
      copyEl.createDiv({ cls: 'claudian-workbench-row-subtitle', text: subtitleParts.join(' · ') });
    }

    const showStop = Boolean(runtimeTab && (item.isWorking || hasCancellableSelectedWork(runtimeTab)));
    if (showStop || canCloseRow) {
      const rowActions = rowEl.createDiv({ cls: 'claudian-workbench-row-actions' });
      if (showStop && runtimeTab) {
        const stopBtn = rowActions.createEl('button', {
          cls: 'claudian-workbench-icon-btn',
          attr: {
            type: 'button',
            'aria-label': t('chat.workbench.stopTurnAction'),
            title: t('chat.workbench.stopTurnAction'),
          },
        });
        setIcon(stopBtn, 'square');
        stopBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          cancelSelectedDestinationTurn(runtimeTab);
          this.scheduleRefresh();
        });
      }
      if (canCloseRow) {
        const displayTitle = item.label ?? item.title;
        const closeLabel = `${t('chat.tabNavigation.closeTab')}: ${displayTitle}`;
        const closeBtn = rowActions.createEl('button', {
          cls: 'claudian-workbench-icon-btn claudian-workbench-close-tab-btn',
          attr: {
            type: 'button',
            'aria-label': closeLabel,
            title: t('chat.tabNavigation.closeTab'),
          },
        });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          triggerClose();
        });
      }
    }
  }

  private resolveTabStatus(item: TabBarItem): { label: string; cls: string } {
    if (item.attention?.kind === 'action-required') {
      return { label: t('chat.workbench.statusNeedsInput'), cls: 'is-attention' };
    }
    if (item.isWorking) {
      return { label: t('chat.workbench.statusWorking'), cls: 'is-working' };
    }
    if (item.attention?.kind === 'review') {
      return item.attention.outcome === 'error'
        ? { label: t('chat.workbench.statusError'), cls: 'is-error' }
        : { label: t('chat.workbench.statusReady'), cls: 'is-ready' };
    }
    return { label: t('chat.workbench.statusIdle'), cls: 'is-idle' };
  }
}
