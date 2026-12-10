// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('Workbench drawer, task checkbox, and unified picker styles', () => {
  const readCss = (relPath: string) => readFileSync(path.resolve(relPath), 'utf8');

  afterEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  function mountStyles(files: string[]): CSSRule[] {
    const style = document.createElement('style');
    style.textContent = files.map(readCss).join('\n');
    document.head.appendChild(style);
    return Array.from(style.sheet?.cssRules ?? []);
  }

  function findStyleRule(rules: CSSRule[], selector: string): CSSStyleRule | undefined {
    return rules.find((rule): rule is CSSStyleRule => (
      rule instanceof CSSStyleRule && rule.selectorText === selector
    ));
  }

  it('gives Markdown task lists enough inline-start padding so checkboxes do not clip', () => {
    const rules = mountStyles(['src/style/components/messages.css']);
    const rule = findStyleRule(rules, '.claudian-message-content ul.contains-task-list');
    expect(rule).toBeDefined();
    expect(rule!.style.getPropertyValue('padding-inline-start')).toBe('calc(1.6em + 6px)');
  });

  it('constrains UnifiedLauncherModal grid rows and ModelSelector provider rail scrolling', () => {
    const pickerRules = mountStyles(['src/style/modals/unified-picker.css']);
    const bodyRule = findStyleRule(pickerRules, '.claudian-unified-body');
    expect(bodyRule).toBeDefined();
    expect(bodyRule!.style.getPropertyValue('grid-template-rows')).toBe('minmax(0, 1fr)');
    expect(bodyRule!.style.getPropertyValue('height')).toBe('min(54vh, 520px)');

    const listRule = pickerRules.find((rule): rule is CSSStyleRule => (
      rule instanceof CSSStyleRule
      && rule.selectorText.includes('.claudian-unified-list')
      && rule.selectorText.includes('.claudian-unified-inspector')
    ));
    expect(listRule).toBeDefined();
    expect(listRule!.style.getPropertyValue('height')).toBe('100%');
    expect(listRule!.style.getPropertyValue('overflow-y')).toBe('auto');

    const selectorRules = mountStyles(['src/style/toolbar/model-selector.css']);
    const railProvidersRule = findStyleRule(selectorRules, '.claudian-model-providers');
    expect(railProvidersRule).toBeDefined();
    expect(railProvidersRule!.style.getPropertyValue('flex')).toContain('1 1 0');
    expect(railProvidersRule!.style.getPropertyValue('min-height')).toBe('0');
    expect(railProvidersRule!.style.getPropertyValue('overflow-y')).toBe('auto');
  });

  it('lays out docked workbench beside the transcript/footer and hides overlay buttons when collapsed', () => {
    const rules = mountStyles([
      'src/style/base/container.css',
      'src/style/components/workbench-drawer.css',
      'src/style/base/visibility.css',
    ]);
    const dockedRule = findStyleRule(rules, ".claudian-chat-panel[data-workbench='docked']");
    expect(dockedRule).toBeDefined();
    expect(dockedRule!.style.getPropertyValue('display')).toBe('grid');
    expect(dockedRule!.style.getPropertyValue('grid-template-columns')).toBe('minmax(0, 1fr) 264px');

    document.body.innerHTML = `
      <div class="claudian-chat-panel" data-workbench="overlay">
        <aside class="claudian-workbench-drawer is-overlay claudian-hidden"></aside>
      </div>
    `;
    const drawer = document.querySelector<HTMLElement>('.claudian-workbench-drawer')!;
    expect(window.getComputedStyle(drawer).display).toBe('none');
    drawer.classList.remove('claudian-hidden');
    expect(window.getComputedStyle(drawer).display).toBe('flex');
    expect(window.getComputedStyle(drawer).position).toBe('absolute');
  });
});
