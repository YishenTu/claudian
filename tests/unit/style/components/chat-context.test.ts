// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('chat context styles', () => {
  beforeEach(() => {
    const style = document.createElement('style');
    style.textContent = readFileSync(path.resolve('src/style/components/chat-context.css'), 'utf8');
    document.head.appendChild(style);
  });

  afterEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  const display = (selector: string) => window.getComputedStyle(document.querySelector(selector)!).display;

  it('hides the parts a chat does not have, over their own display rules', () => {
    document.body.innerHTML = `
      <div class="claudian-chat-context claudian-chat-context--footer">
        <button class="claudian-chat-project"><span class="claudian-chat-project-label"></span></button>
        <span class="claudian-quick-chat-mark" hidden></span>
        <button class="claudian-chat-files" hidden><span class="claudian-chat-files-label"></span></button>
      </div>
      <div class="claudian-welcome-project" hidden><button></button></div>
      <div class="claudian-session-new-row"><button class="claudian-session-quick-chat" hidden></button></div>
      <div class="claudian-chat-files-section" hidden></div>
    `;
    const hidden = [
      '.claudian-quick-chat-mark', '.claudian-chat-files', '.claudian-welcome-project', '.claudian-session-quick-chat',
      '.claudian-chat-files-section',
    ];
    expect(hidden.map(display)).toEqual(hidden.map(() => 'none'));
    document.querySelectorAll<HTMLElement>('[hidden]').forEach(el => { el.hidden = false; });
    expect(hidden.map(display)).not.toContain('none');
  });

  it('keeps accessible names without tooltips on regions or Quick Chat feathers', () => {
    // Obsidian skips an aria-label tooltip where --no-tooltip computes to "true"; jsdom does not inherit custom
    // properties, so read the declarations.
    const declared = (value: string) => Array.from(document.head.querySelector('style')!.sheet!.cssRules)
      .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule)
      .filter(rule => rule.style.getPropertyValue('--no-tooltip').trim() === value).map(rule => rule.selectorText).join();
    for (const region of ['.claudian-chat-context', '.claudian-chat-files-section', '.claudian-context-popover']) {
      expect(declared('true')).toContain(region);
    }
    for (const feather of ['.claudian-quick-chat-mark', '.claudian-session-quick-chat']) {
      expect(declared('true')).toContain(feather);
      expect(declared('false')).not.toContain(feather);
    }
    expect(declared('false')).toContain('button');
  });
});
