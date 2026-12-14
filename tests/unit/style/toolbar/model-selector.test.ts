// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('Toolbar popover styles', () => {
  const css = ['src/style/base/variables.css', 'src/style/toolbar/model-selector.css', 'src/style/toolbar/thinking-selector.css', 'src/style/toolbar/permission-toggle.css', 'src/style/toolbar/service-tier-toggle.css']
    .map(file => readFileSync(path.resolve(file), 'utf8'))
    .join('\n');

  afterEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  function renderToolbar(): HTMLElement {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    document.body.innerHTML = `
      <div class="claudian-input-toolbar">
        <div class="claudian-toolbar-chip-anchor claudian-toolbar-chip-anchor--model">
          <button type="button" class="claudian-toolbar-chip claudian-model-btn">
            <span class="claudian-toolbar-chip-primary claudian-model-label">Sonnet</span>
            <span class="claudian-toolbar-chip-secondary claudian-thinking-current">High</span>
            <span class="claudian-toolbar-chip-secondary claudian-service-tier-indicator"><span><svg></svg></span></span>
          </button>
          <div class="claudian-toolbar-popover claudian-model-popover" data-popover="model">
            <div class="claudian-model-column claudian-model-providers" role="tablist">
              <button type="button" role="tab" aria-selected="true" class="claudian-toolbar-popover-option claudian-model-provider-tab">
                <span class="claudian-model-provider-tile"><svg class="claudian-provider-icon claudian-model-provider-icon"></svg></span>
              </button>
              <button type="button" role="tab" aria-selected="false" class="claudian-toolbar-popover-option claudian-model-provider-tab">
                <span class="claudian-model-provider-tile"><svg class="claudian-provider-icon claudian-model-provider-icon"></svg></span>
              </button>
            </div>
            <div class="claudian-model-column claudian-model-options">
              <button type="button" role="option" aria-selected="true" class="claudian-toolbar-popover-option claudian-model-option">
                <span class="claudian-toolbar-popover-option-label">Sonnet</span>
                <span class="claudian-toolbar-popover-option-check"></span>
              </button>
              <button type="button" role="option" aria-selected="false" class="claudian-toolbar-popover-option claudian-model-option">
                <span class="claudian-toolbar-popover-option-label">Opus</span>
              </button>
              <div class="claudian-model-config">
                <button type="button" class="claudian-config-button claudian-config-tier is-active" role="switch" aria-checked="true"></button>
                <div class="claudian-config-effort">High</div>
                <div class="claudian-config-controls">
                  <div class="claudian-effort-range">
                    <input type="range" class="claudian-effort-slider">
                    <div class="claudian-effort-track"><div class="claudian-effort-fill"></div></div>
                    <div class="claudian-effort-thumb"></div>
                  </div>
                  <button type="button" class="claudian-config-button claudian-config-infinity" aria-pressed="true"></button>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="claudian-toolbar-chip-anchor claudian-permission-toggle">
          <button type="button" class="claudian-toolbar-chip claudian-toolbar-chip--alert">
            <span class="claudian-toolbar-chip-icon" data-part="permission-icon"></span>
            <span class="claudian-toolbar-chip-primary claudian-permission-label">YOLO</span>
            <span class="claudian-toolbar-chip-chevron"></span>
          </button>
          <div class="claudian-toolbar-popover" data-popover="permission"></div>
        </div>
      </div>
    `;
    return document.querySelector('.claudian-input-toolbar') as HTMLElement;
  }

  const style = (el: Element) => window.getComputedStyle(el);

  it('sizes the model popover from its button and its content instead of a fixed width', () => {
    const toolbar = renderToolbar();
    const anchor = toolbar.querySelector('.claudian-toolbar-chip-anchor--model')!;
    const popover = style(toolbar.querySelector('[data-popover="model"]')!);
    // The button is the containing block, so the popover starts at its edge and is at least as wide.
    expect(style(anchor).position).toBe('relative');
    expect({ start: popover.getPropertyValue('inset-inline-start'), width: popover.width })
      .toEqual({ start: '0', width: 'max-content' });
    expect(popover.minWidth).toContain('100%');
  });

  it('gives the model and permission chips no fill on hover, focus or while open', () => {
    const toolbar = renderToolbar();
    const rules = Array.from(document.head.querySelector('style')!.sheet!.cssRules)
      .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
      .filter(rule => rule.selectorText.includes('button.claudian-toolbar-chip')
        && /:hover|aria-expanded/.test(rule.selectorText)
        && !rule.selectorText.includes('--accent'));
    expect(rules.map(rule => rule.style.getPropertyValue('background')).filter(value => value && value !== 'transparent'))
      .toEqual([]);
    const button = toolbar.querySelector<HTMLElement>('button.claudian-model-btn')!;
    button.setAttribute('aria-expanded', 'true');
    expect(style(button).background).not.toContain('modifier-hover');
  });

  it('draws the menus with a border only, no shadow spilling past it', () => {
    const toolbar = renderToolbar();
    for (const popover of Array.from(toolbar.querySelectorAll('.claudian-toolbar-popover'))) {
      expect(['', 'none']).toContain(style(popover).boxShadow);
    }
  });

  it('flips the permission chip chevron to point up while its menu is open above it', () => {
    const toolbar = renderToolbar();
    for (const button of Array.from(toolbar.querySelectorAll<HTMLElement>('.claudian-permission-toggle button.claudian-toolbar-chip'))) {
      const chevron = button.querySelector('.claudian-toolbar-chip-chevron')!;
      expect(['', 'none']).toContain(style(chevron).transform);
      button.setAttribute('aria-expanded', 'true');
      expect(style(chevron).transform).toBe('rotate(180deg)');
      // A floating menu that opens below the chip keeps the chevron pointing down at it.
      button.setAttribute('data-menu-placement', 'below');
      expect(['', 'none']).toContain(style(chevron).transform);
      button.removeAttribute('data-menu-placement');
      button.setAttribute('aria-expanded', 'false');
      expect(['', 'none']).toContain(style(chevron).transform);
    }
  });

  it('sizes the permission menu from its own button the same way, without the slider floor, opening from its end edge', () => {
    const toolbar = renderToolbar();
    const popover = style(toolbar.querySelector('[data-popover="permission"]')!);
    expect(style(toolbar.querySelector('.claudian-permission-toggle')!).position).toBe('relative');
    expect({
      start: popover.getPropertyValue('inset-inline-start'),
      end: popover.getPropertyValue('inset-inline-end'),
      width: popover.width,
      minWidth: popover.minWidth,
    }).toEqual({ start: 'auto', end: '0', width: 'max-content', minWidth: '100%' });
  });

  it.each([
    ['the toolbar buttons', /button\.claudian-toolbar-chip$/],
    // The popover's own label would otherwise pop up over every control inside it, such as the slider.
    ['the popovers and everything inside them', /^\.claudian-toolbar-popover$/],
  ])('suppresses Obsidian hover tooltips on %s', (_name, pattern) => {
    renderToolbar();
    // Obsidian skips aria-label tooltips when the hovered element computes --no-tooltip to "true";
    // jsdom does not compute custom properties, so check the declaration on the rule.
    const sheet = document.head.querySelector('style')!.sheet!;
    const declared = Array.from(sheet.cssRules)
      .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
      .filter(rule => rule.selectorText.split(',').some(selector => pattern.test(selector.trim())))
      .map(rule => rule.style.getPropertyValue('--no-tooltip').trim())
      .filter(Boolean);
    expect(declared).toEqual(['true']);
  });

  it('shows every provider icon in its brand colour and marks the chosen model with a light green tick only', () => {
    const toolbar = renderToolbar();
    const color = (selector: string) => style(toolbar.querySelector(selector)!).color;
    const brand = 'var(--claudian-provider-logo)';
    // Only provider icons are tinted; model names read as normal text.
    expect({
      selectedProvider: color('[role="tab"][aria-selected="true"] .claudian-model-provider-tile'),
      otherProvider: color('[role="tab"][aria-selected="false"] .claudian-model-provider-tile'),
      selectedLabel: color('.claudian-model-option[aria-selected="true"] .claudian-toolbar-popover-option-label'),
      otherLabel: color('.claudian-model-option[aria-selected="false"] .claudian-toolbar-popover-option-label'),
    }).toEqual({
      selectedProvider: brand, otherProvider: brand, selectedLabel: 'var(--text-normal)', otherLabel: 'var(--text-normal)',
    });

    // No model row takes a fill; only the tick marks the choice.
    const fill = (selector: string) => {
      const declared = style(toolbar.querySelector(selector)!);
      return `${declared.background} ${declared.backgroundColor}`;
    };
    for (const selected of ['true', 'false']) {
      expect(fill(`.claudian-model-option[aria-selected="${selected}"]`)).not.toMatch(/modifier-hover|claudian-brand/);
    }
    expect(color('.claudian-toolbar-popover-option-check')).toBe('var(--claudian-selection-check)');
    expect({
      buttonModel: color('.claudian-model-label'),
      buttonReasoning: color('.claudian-thinking-current'),
      buttonFastMode: color('.claudian-service-tier-indicator'),
      level: color('.claudian-config-effort'),
      permission: color('.claudian-permission-label'),
    }).toEqual({
      buttonModel: 'var(--text-normal)',
      buttonReasoning: 'var(--text-muted)',
      // The zap only shows while fast mode is on, so it reads as an active state, not a muted detail.
      buttonFastMode: 'var(--text-normal)',
      level: 'var(--claudian-effort-label)',
      permission: 'var(--text-normal)',
    });

    // Hover, focus and an open menu brighten the chip itself, but the reasoning level stays a muted detail.
    toolbar.querySelector('button.claudian-model-btn')!.setAttribute('aria-expanded', 'true');
    expect({
      buttonReasoning: color('.claudian-thinking-current'),
      buttonFastMode: color('.claudian-service-tier-indicator'),
    }).toEqual({ buttonReasoning: 'var(--text-muted)', buttonFastMode: 'var(--text-normal)' });
  });

  it.each(['claudian-container', 'claudian-inline-menu-layer'])(
    'uses Claude orange for effort only while Claude is active in %s',
    (surface) => {
      const toolbar = renderToolbar();
      const host = document.body.appendChild(document.createElement('div'));
      host.className = surface;
      host.appendChild(toolbar);
      const menu = toolbar.querySelector('.claudian-model-popover')!;
      const accents = () => ['--claudian-effort-label', '--claudian-effort-fill']
        .map(token => style(menu).getPropertyValue(token).trim());
      host.dataset.provider = 'claude';
      expect(accents()).toEqual(['var(--claudian-brand-claude)', 'var(--claudian-brand-claude)']);
      host.dataset.provider = 'codex';
      expect(accents()).toEqual(['#79bcff', '#0a84ff']);
    },
  );

  it.each(['claude', 'codex', 'opencode', 'pi', 'grok', 'deepseek'])(
    'gives the %s provider tab its own brand colour for its icon',
    (provider) => {
      renderToolbar();
      // jsdom does not compute custom properties, so check the alias declared for the row.
      const sheet = document.head.querySelector('style')!.sheet!;
      const aliases = Array.from(sheet.cssRules)
        .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
        .filter(rule => rule.selectorText.split(',')
          .some(selector => selector.trim().endsWith(`.claudian-model-provider-tab[data-provider="${provider}"]`)))
        .map(rule => rule.style.getPropertyValue('--claudian-provider-logo').trim());
      expect(aliases).toEqual([`var(--claudian-brand-${provider})`]);
    },
  );

  it('keeps the DeepSeek brand colour on its logo and gives its other accents neutral text colour', () => {
    renderToolbar();
    const sheet = document.head.querySelector('style')!.sheet!;
    const rule = Array.from(sheet.cssRules)
      .filter((candidate): candidate is CSSStyleRule => candidate instanceof CSSStyleRule)
      .find(candidate => candidate.selectorText.includes('.claudian-container[data-provider="deepseek"]'))!;
    expect({
      logo: rule.style.getPropertyValue('--claudian-provider-logo').trim(),
      accent: rule.style.getPropertyValue('--claudian-brand').trim(),
      accentRgb: rule.style.getPropertyValue('--claudian-brand-rgb').trim(),
    }).toEqual({
      logo: 'var(--claudian-brand-deepseek)',
      accent: 'var(--claudian-brand-neutral)',
      accentRgb: 'var(--claudian-brand-neutral-rgb)',
    });
  });

  it('warns about the unrestricted permission mode through its icon only', () => {
    const toolbar = renderToolbar();
    const color = (selector: string) => style(toolbar.querySelector(selector)!).color;
    // The warning shield is Claude orange under every provider; the label reads like any other chip.
    expect({
      icon: color('[data-part="permission-icon"]'),
      label: color('.claudian-permission-label'),
      button: color('.claudian-toolbar-chip--alert'),
    }).toEqual({
      icon: 'var(--claudian-brand-claude)',
      label: 'var(--text-normal)',
      button: 'var(--text-muted)',
    });
  });

  it('shows fast mode on in its own amber, not the provider brand', () => {
    const toolbar = renderToolbar();
    expect(style(toolbar.querySelector('.claudian-config-tier')!).color).toBe('var(--claudian-fast-mode)');
  });

  it('shows Persistent in the Ultra violet on the button and in the panel, with the fast-mode zap filled on the button', () => {
    const toolbar = renderToolbar();
    const effort = toolbar.querySelector<HTMLElement>('.claudian-thinking-current')!;
    const panel = toolbar.querySelector<HTMLElement>('.claudian-model-config')!;
    const readout = panel.querySelector('.claudian-config-effort')!;
    for (const level of ['sparkles', 'infinity']) {
      effort.dataset.effort = panel.dataset.effort = level;
      expect({ button: style(effort).color, panel: style(readout).color })
        .toEqual({ button: 'var(--claudian-effort-violet)', panel: 'var(--claudian-effort-violet)' });
    }
    expect(style(toolbar.querySelector('.claudian-service-tier-indicator svg')!).fill).toBe('currentColor');
  });

  it('keeps the thumb without a glow at Ultra', () => {
    const panel = renderToolbar().querySelector<HTMLElement>('.claudian-model-config')!;
    const thumb = panel.querySelector('.claudian-effort-thumb')!;
    const plain = style(thumb).boxShadow;
    panel.dataset.effort = 'sparkles';
    expect(style(thumb).boxShadow).toBe(plain);
  });

  it('merges the bar and the persistent toggle into one pill and returns to the slider position on exit', () => {
    const panel = renderToolbar().querySelector<HTMLElement>('.claudian-model-config')!;
    const track = panel.querySelector('.claudian-effort-track')!;
    const fill = panel.querySelector('.claudian-effort-fill')!;
    const thumb = panel.querySelector('.claudian-effort-thumb')!;
    const slider = panel.querySelector('.claudian-effort-slider')!;
    const toggle = panel.querySelector('.claudian-config-infinity')!;
    // The toggle stays clickable above the slider and the track that runs under it.
    expect(style(toggle).position).toBe('relative');
    expect(Number(style(toggle).zIndex)).toBeGreaterThan(Number(style(slider).zIndex));

    panel.dataset.effort = 'infinity';
    expect(style(fill).width).toBe('100%');
    const extended = style(track).right;
    expect(extended).toMatch(/^calc\(-/);
    // The toggle takes the thumb's place at the end of the pill.
    expect(style(thumb).opacity).toBe('0');
    delete panel.dataset.effort;
    expect(style(fill).width).toBe('var(--effort-position)');
    expect(style(track).right).not.toBe(extended);
    expect(style(thumb).opacity).not.toBe('0');
    expect(style(thumb).left).toBe('var(--effort-position)');
  });
});
