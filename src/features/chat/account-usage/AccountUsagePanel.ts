import { Notice, setIcon, setTooltip } from 'obsidian';

import type { AccountUsageGroup, AccountUsageLimit } from '@/core/providers/AccountUsage';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import type { HiddenAccountUsage } from '@/core/types/settings';
import {
  formatCredits,
  formatPercent,
  formatPlan,
  formatTimeLeft,
  formatUpdated,
  limitLabel,
} from '@/features/chat/account-usage/usageText';
import {
  CREDITS_ID,
  usageItemIds,
  visibleUsage,
  withItemsShown,
  withProviderShown,
} from '@/features/chat/account-usage/usageVisibility';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { createProviderIconSvg } from '@/shared/icons';

export type AccountUsageHost = Pick<ChatFeatureHost, 'accountUsage' | 'settings' | 'mutateSettings'>;

/** One chat's provider beside that chat's context, or every enabled provider with a choice of what shows. */
export type AccountUsageScope =
  | { readonly kind: 'chat'; getProviderId(): ProviderId | null; getContextPercentage(): number | null }
  | { readonly kind: 'all' };

/** How often an open panel brings its times up to date. */
const CLOCK_MS = 60_000;

/** Whether a limit shared by the whole group is used up; a model's own limit stops only that model. */
function isReached(group: AccountUsageGroup): boolean {
  return group.limits.some(limit => !limit.scope && limit.usedPercent >= 100);
}

type PanelState =
  | { phase: 'closed' }
  | { phase: 'open'; view: 'usage' | 'filter'; stop: () => void };

/** Plan usage inside a toolbar popover: reads on open, follows every change while open. */
export class AccountUsagePanel {
  readonly #contentEl: HTMLElement;
  #state: PanelState = { phase: 'closed' };

  constructor(
    private readonly menuEl: HTMLElement,
    private readonly host: AccountUsageHost,
    private readonly scope: AccountUsageScope,
    /** Returns keyboard focus to the same control after a render replaced it. */
    private readonly restoreFocus: () => void,
  ) {
    menuEl.addClass('claudian-usage-popover');
    this.#contentEl = menuEl.createDiv({ cls: 'claudian-usage' });
  }

  open(): void {
    this.close();
    const view = this.menuEl.ownerDocument.defaultView ?? window;
    const update = (): void => {
      this.#readUnread();
      this.render();
    };
    const unsubscribe = this.host.accountUsage.onChanged(update);
    const clock = view.setInterval(update, CLOCK_MS);
    this.#state = {
      phase: 'open',
      view: 'usage',
      stop: () => {
        unsubscribe();
        view.clearInterval(clock);
      },
    };
    this.#refresh(this.#shownProviderIds());
    this.render();
  }

  close(): void {
    if (this.#state.phase === 'closed') return;
    this.#state.stop();
    this.#state = { phase: 'closed' };
    this.#dismissTooltip();
    this.#contentEl.empty();
  }

  /** Leaves the filter for Escape; returns whether it was showing. */
  back(): boolean {
    if (this.#state.phase !== 'open' || this.#state.view === 'usage') return false;
    this.#show('usage');
    return true;
  }

  render(): void {
    if (this.#state.phase === 'closed') return;
    const { scrollTop } = this.menuEl;
    this.#dismissTooltip();
    this.#contentEl.empty();
    if (this.#state.view === 'filter') this.#renderFilter();
    else this.#renderUsage();
    this.menuEl.scrollTop = scrollTop;
    this.restoreFocus();
  }

  #show(view: 'usage' | 'filter'): void {
    if (this.#state.phase === 'closed') return;
    this.#state = { ...this.#state, view };
    // The filter also lists hidden providers, whose limits have not been read.
    this.#refresh(this.#shownProviderIds());
    this.render();
  }

  #shownProviderIds(): ProviderId[] {
    const ids = this.host.accountUsage.getProviderIds();
    if (this.scope.kind === 'chat') {
      const current = this.scope.getProviderId();
      return ids.filter(id => id === current);
    }
    if (this.#state.phase === 'open' && this.#state.view === 'filter') return ids;
    return ids.filter(id => this.host.settings.hiddenAccountUsage[id] !== 'all');
  }

  #refresh(providerIds: readonly ProviderId[], force = false): void {
    for (const id of providerIds) this.host.accountUsage.refresh(id, { force });
  }

  /** A provider whose account may have changed drops its report, so an open panel reads it again. */
  #readUnread(): void {
    this.#refresh(this.#shownProviderIds().filter(id => this.host.accountUsage.getState(id).phase === 'unread'));
  }

  // -- Usage -----------------------------------------------------------------

  #renderUsage(): void {
    const ids = this.#shownProviderIds();
    if (this.scope.kind === 'all') {
      const headerEl = this.#contentEl.createDiv({ cls: 'claudian-usage-header' });
      headerEl.createSpan({ cls: 'claudian-usage-title', text: t('chat.accountUsage.title') });
      this.#renderControls(headerEl, ids);
    }
    const rendered = ids.filter(id => this.#renderProvider(id));
    if (this.scope.kind === 'all' && !rendered.length) {
      this.#contentEl.createDiv({ cls: 'claudian-usage-section claudian-usage-message', text: t('chat.accountUsage.empty') });
    }
    const context = this.scope.kind === 'chat' ? this.scope.getContextPercentage() : null;
    if (context !== null) {
      const sectionEl = this.#contentEl.createDiv({ cls: 'claudian-usage-section' });
      this.#renderRow(sectionEl, t('chat.accountUsage.context'), context);
    }
  }

  #renderControls(headerEl: HTMLElement, ids: readonly ProviderId[]): void {
    const states = ids.map(id => this.host.accountUsage.getState(id));
    const loading = states.some(state => state.phase === 'loading');
    const readTimes = states.flatMap(state => (state.snapshot ? [state.snapshot.readAt] : []));
    const updated = readTimes.length ? formatUpdated(Math.min(...readTimes), Date.now()) : loading ? t('chat.accountUsage.loading') : '';
    headerEl.createSpan({ cls: 'claudian-usage-updated', text: updated });
    if (this.scope.kind === 'all') {
      this.#createIconButton(headerEl, 'sliders-horizontal', t('chat.accountUsage.filter'), () => this.#show('filter'));
    }
    if (!ids.length) return;
    const refreshEl = this.#createIconButton(headerEl, 'refresh-cw', t('chat.accountUsage.refresh'), () => this.#refresh(ids, true));
    refreshEl.toggleClass('claudian-usage-refreshing', loading);
    refreshEl.setAttribute('aria-busy', String(loading));
  }

  #createIconButton(parentEl: HTMLElement, icon: string, label: string, run: () => void): HTMLElement {
    const button = parentEl.createEl('button', {
      cls: 'claudian-usage-icon-button',
      attr: { type: 'button', 'aria-label': label, 'data-menu-key': icon },
    });
    setIcon(button, icon);
    button.addEventListener('click', run);
    return button;
  }

  /** Returns false for a provider the combined panel leaves out because all its limits are hidden. */
  #renderProvider(id: ProviderId): boolean {
    const state = this.host.accountUsage.getState(id);
    const report = state.snapshot?.report ?? null;
    const shown = report?.kind === 'limits' ? visibleUsage(report, this.host.settings.hiddenAccountUsage[id]) : null;

    if (this.scope.kind === 'all' && shown && !usageItemIds(shown).length) return false;

    const sectionEl = this.#contentEl.createDiv({ cls: 'claudian-usage-section' });
    const headerEl = sectionEl.createDiv({ cls: 'claudian-usage-provider' });
    this.#renderProviderName(headerEl, id);
    if (shown?.plan) headerEl.createSpan({ cls: 'claudian-usage-plan', text: formatPlan(shown.plan) });
    if (shown?.groups.some(group => !group.name && isReached(group))) this.#renderReached(headerEl);
    if (this.scope.kind === 'chat') this.#renderControls(headerEl, [id]);

    for (const group of shown?.groups ?? []) {
      if (group.name) {
        const groupEl = sectionEl.createDiv({ cls: 'claudian-usage-group' });
        groupEl.createSpan({ text: group.name });
        if (isReached(group)) this.#renderReached(groupEl);
      }
      for (const limit of group.limits) this.#renderLimit(sectionEl, limit);
    }
    if (shown && shown.credits !== null) {
      const rowEl = sectionEl.createDiv({ cls: 'claudian-usage-row' });
      rowEl.createSpan({ cls: 'claudian-usage-label', text: t('chat.accountUsage.credits') });
      rowEl.createSpan({ cls: 'claudian-usage-credits', text: formatCredits(shown.credits) });
    }
    if (report?.kind === 'no-plan') sectionEl.createDiv({ cls: 'claudian-usage-message', text: t('chat.accountUsage.noPlan') });
    if (state.phase === 'failed') {
      const failedEl = sectionEl.createDiv({ cls: 'claudian-usage-message', attr: { role: 'status' } });
      failedEl.createSpan({ text: t('chat.accountUsage.failed') });
      const retryEl = failedEl.createEl('button', {
        cls: 'claudian-usage-text-button', text: t('common.retry'), attr: { type: 'button', 'data-menu-key': `retry:${id}` },
      });
      retryEl.addEventListener('click', () => this.#refresh([id], true));
    } else if (!report) {
      for (let row = 0; row < 2; row++) {
        const rowEl = sectionEl.createDiv({ cls: 'claudian-usage-row claudian-usage-row--loading', attr: { 'aria-hidden': 'true' } });
        rowEl.createSpan({ cls: 'claudian-usage-label' });
        rowEl.createSpan({ cls: 'claudian-usage-bar' });
      }
    }
    return true;
  }

  #renderReached(parentEl: HTMLElement): void {
    const reachedEl = parentEl.createSpan({ cls: 'claudian-usage-reached' });
    setIcon(reachedEl.createSpan({ cls: 'claudian-usage-reached-icon' }), 'circle-alert');
    reachedEl.createSpan({ text: t('chat.accountUsage.limitReached') });
  }

  #renderProviderName(parentEl: HTMLElement, id: ProviderId): void {
    const icon = ProviderRegistry.getChatUIConfig(id).getProviderIcon?.();
    if (icon) {
      createProviderIconSvg(icon, {
        className: 'claudian-provider-stamp claudian-usage-provider-icon', dataProvider: id, height: 14, parent: parentEl, width: 14,
      });
    }
    parentEl.createSpan({ cls: 'claudian-usage-title', text: ProviderRegistry.getProviderDisplayName(id) });
  }

  #renderLimit(parentEl: HTMLElement, limit: AccountUsageLimit): void {
    const timeLeft = limit.resetsAt === null ? null : limit.resetsAt - Date.now();
    // An unused limit's window has not started, or its reset does not matter yet.
    const running = limit.usedPercent > 0 && timeLeft !== null && timeLeft > 0;
    this.#renderRow(parentEl, limitLabel(limit), limit.usedPercent, running ? {
      elapsed: Math.min(100, Math.max(0, (1 - timeLeft / (limit.windowMinutes * 60_000)) * 100)),
      timeLeft,
    } : null);
  }

  /** The bar's tooltip explains its marker and gives the reset time, which the row leaves out. */
  #renderRow(parentEl: HTMLElement, label: string, percent: number, clock: { elapsed: number; timeLeft: number } | null = null): void {
    const rowEl = parentEl.createDiv({ cls: 'claudian-usage-row' });
    rowEl.createSpan({ cls: 'claudian-usage-label', text: label });
    const barEl = rowEl.createSpan({
      cls: 'claudian-usage-bar',
      attr: { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(percent)) },
    });
    barEl.createSpan({ cls: 'claudian-usage-fill' }).style.width = `${percent}%`;
    const used = formatPercent(percent);
    if (clock) {
      barEl.createSpan({ cls: 'claudian-usage-elapsed' }).style.insetInlineStart = `${clock.elapsed}%`;
      const reset = t('chat.accountUsage.resetsIn', { time: formatTimeLeft(clock.timeLeft) });
      setTooltip(barEl, `${t('chat.accountUsage.barElapsed', { label, used, elapsed: formatPercent(clock.elapsed) })} · ${reset}`, {
        placement: 'top', classes: ['claudian-usage-tooltip'],
      });
    } else {
      barEl.setAttribute('aria-label', t('chat.accountUsage.barLabel', { label, used }));
    }
    rowEl.createSpan({ cls: 'claudian-usage-percent', text: used });
  }

  // -- Filter ----------------------------------------------------------------

  #renderFilter(): void {
    const headerEl = this.#contentEl.createDiv({ cls: 'claudian-usage-header' });
    headerEl.createSpan({ cls: 'claudian-usage-title', text: t('chat.accountUsage.filterTitle') });
    const doneEl = headerEl.createEl('button', {
      cls: 'claudian-usage-done', text: t('chat.accountUsage.done'), attr: { type: 'button', 'data-menu-key': 'done' },
    });
    doneEl.addEventListener('click', () => this.#show('usage'));
    for (const id of this.#shownProviderIds()) this.#renderProviderChoices(id);
  }

  #renderProviderChoices(id: ProviderId): void {
    const state = this.host.accountUsage.getState(id);
    const report = state.snapshot?.report ?? null;
    const hidden = this.host.settings.hiddenAccountUsage[id];
    const itemIds = report?.kind === 'limits' ? usageItemIds(report) : [];
    const isShown = (itemId: string): boolean => hidden !== 'all' && !hidden?.includes(itemId);
    const name = ProviderRegistry.getProviderDisplayName(id);
    const sectionEl = this.#contentEl.createDiv({ cls: 'claudian-usage-section', attr: { role: 'group', 'aria-label': name } });

    const choice = (depth: number, key: string, ids: readonly string[], shown: boolean, value: string, save: (shown: boolean) => void): HTMLElement => {
      const labelEl = sectionEl.createEl('label', { cls: 'claudian-usage-choice' });
      labelEl.style.setProperty('--claudian-usage-depth', String(depth));
      const inputEl = labelEl.createEl('input', { attr: { type: 'checkbox', 'data-menu-key': `show:${id}:${key}` } });
      inputEl.checked = shown && ids.every(isShown);
      if (shown && !inputEl.checked) {
        // Obsidian draws the dash from the attribute; the property tells assistive technology.
        inputEl.indeterminate = true;
        inputEl.dataset.indeterminate = 'true';
      }
      labelEl.toggleClass('claudian-usage-choice--off', !shown);
      inputEl.addEventListener('change', () => save(inputEl.checked));
      const nameEl = labelEl.createSpan({ cls: 'claudian-usage-choice-name' });
      if (value) labelEl.createSpan({ cls: 'claudian-usage-choice-value', text: value });
      return nameEl;
    };
    const itemChoice = (depth: number, key: string, ids: readonly string[], text: string, value = ''): void => {
      choice(depth, key, ids, ids.some(isShown), value, shown => {
        void this.#save(current => withItemsShown(current, id, itemIds, ids, shown));
      }).setText(text);
    };

    this.#renderProviderName(choice(0, '', itemIds, itemIds.length ? itemIds.some(isShown) : hidden !== 'all', '', shown => {
      void this.#save(current => withProviderShown(current, id, shown));
    }), id);
    if (report?.kind !== 'limits') return;
    report.groups.forEach((group, index) => {
      if (group.name) itemChoice(1, `group:${index}`, group.limits.map(limit => limit.id), group.name);
      for (const limit of group.limits) {
        itemChoice(group.name ? 2 : 1, limit.id, [limit.id], limitLabel(limit), formatPercent(limit.usedPercent));
      }
    });
    if (report.credits !== null) itemChoice(1, CREDITS_ID, [CREDITS_ID], t('chat.accountUsage.credits'), formatCredits(report.credits));
  }

  async #save(change: (current: HiddenAccountUsage) => HiddenAccountUsage): Promise<void> {
    try {
      await this.host.mutateSettings(settings => { settings.hiddenAccountUsage = change(settings.hiddenAccountUsage); });
    } catch {
      new Notice(t('chat.accountUsage.saveFailed'));
    }
    // Also puts a checkbox back after a failed save.
    this.render();
  }

  /** Obsidian hides a tooltip when the pointer leaves its element, which a removed bar never reports. */
  #dismissTooltip(): void {
    const view = this.menuEl.ownerDocument.defaultView;
    const barEl = this.#contentEl.querySelector('.claudian-usage-bar:hover');
    if (view && barEl) barEl.dispatchEvent(new view.MouseEvent('pointerout', { bubbles: true }));
  }
}
