import type { UsageInfo } from '@/core/types';
import { AccountUsagePanel } from '@/features/chat/account-usage/AccountUsagePanel';
import type { ToolbarCallbacks } from '@/features/chat/composer/toolbar/types';
import { t } from '@/i18n/i18n';
import { ToolbarMenu, type ToolbarMenuGroup } from '@/shared/toolbar/ToolbarMenu';

/** The chat's context gauge; pressing it shows its provider's plan usage beside that context. */
export class ContextUsageMeter {
  readonly #menu: ToolbarMenu;
  readonly #panel: AccountUsagePanel;
  private readonly fillPath: SVGPathElement;
  private readonly percentEl: HTMLElement;
  private readonly circumference: number;
  #usage: UsageInfo | null = null;

  constructor(
    parentEl: HTMLElement,
    callbacks: Pick<ToolbarCallbacks, 'accountUsageHost' | 'getProviderId'>,
    group?: ToolbarMenuGroup,
  ) {
    this.#menu = new ToolbarMenu(parentEl, {
      anchorCls: 'claudian-context-meter claudian-hidden',
      menuLabel: t('chat.accountUsage.title'),
      popupRole: 'dialog',
      closeOnSelect: false,
      group,
      onOpen: () => this.#panel.open(),
      onClose: () => this.#panel.close(),
    });
    this.#panel = new AccountUsagePanel(this.#menu.menuEl, callbacks.accountUsageHost, {
      kind: 'chat',
      getProviderId: () => callbacks.getProviderId(),
      getContextPercentage: () => this.#usage && this.#usage.percentage,
    }, () => this.#menu.restoreFocus());

    this.#menu.buttonEl.setAttribute('aria-label', t('chat.accountUsage.title'));

    const size = 16;
    const strokeWidth = 2;
    const radius = (size - strokeWidth) / 2;
    const cx = size / 2;
    const cy = size / 2;

    // 240° arc: from 150° to 390° (upper-left through bottom to upper-right)
    const startAngle = 150;
    const endAngle = 390;
    const arcDegrees = endAngle - startAngle;
    const arcRadians = (arcDegrees * Math.PI) / 180;
    this.circumference = radius * arcRadians;

    const startRad = (startAngle * Math.PI) / 180;
    const endRad = (endAngle * Math.PI) / 180;
    const x1 = cx + radius * Math.cos(startRad);
    const y1 = cy + radius * Math.sin(startRad);
    const x2 = cx + radius * Math.cos(endRad);
    const y2 = cy + radius * Math.sin(endRad);

    const gaugeEl = this.#menu.buttonEl.createSpan({ cls: 'claudian-context-meter-gauge' });
    const svg = gaugeEl.createSvg('svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);

    const pathData = `M ${x1} ${y1} A ${radius} ${radius} 0 1 1 ${x2} ${y2}`;
    const backgroundPath = svg.createSvg('path');
    backgroundPath.classList.add('claudian-meter-bg');
    backgroundPath.setAttribute('d', pathData);
    backgroundPath.setAttribute('fill', 'none');
    backgroundPath.setAttribute('stroke-width', String(strokeWidth));
    backgroundPath.setAttribute('stroke-linecap', 'round');

    const fillPath = svg.createSvg('path');
    fillPath.classList.add('claudian-meter-fill');
    fillPath.setAttribute('d', pathData);
    fillPath.setAttribute('fill', 'none');
    fillPath.setAttribute('stroke-width', String(strokeWidth));
    fillPath.setAttribute('stroke-linecap', 'round');
    fillPath.setAttribute('stroke-dasharray', String(this.circumference));
    fillPath.setAttribute('stroke-dashoffset', String(this.circumference));

    svg.appendChild(backgroundPath);
    svg.appendChild(fillPath);
    gaugeEl.appendChild(svg);
    this.fillPath = fillPath;

    this.percentEl = this.#menu.buttonEl.createSpan({ cls: 'claudian-context-meter-percent' });
  }

  /** Shows the gauge only once the chat has a context report. */
  update(usage: UsageInfo | null): void {
    this.#usage = usage && usage.contextTokens > 0 ? usage : null;
    this.#menu.anchorEl.toggleClass('claudian-hidden', !this.#usage);
    if (!this.#usage) {
      this.#menu.close(false);
      return;
    }
    const { percentage } = this.#usage;
    this.fillPath.setAttribute('stroke-dashoffset', String(this.circumference - (percentage / 100) * this.circumference));
    this.percentEl.setText(`${percentage}%`);
    this.#menu.anchorEl.toggleClass('warning', percentage > 80);
    // The percentage leads because zen shows the gauge without its number.
    let details = `${percentage}% · ${this.#formatWindow(this.#usage)}`;
    if (percentage > 80) details += t('chat.contextUsage.nearLimit', { command: '`/compact`' });
    this.#menu.buttonEl.setAttribute('aria-label', t('chat.contextUsage.details', { details }));
    this.#panel.render();
  }

  #formatWindow(usage: UsageInfo): string {
    return `${this.#formatTokens(usage.contextTokens)} / ${this.#formatTokens(usage.contextWindow)}`;
  }

  #formatTokens(tokens: number): string {
    if (tokens >= 1000) {
      return `${Math.round(tokens / 1000)}k`;
    }
    return String(tokens);
  }
}
