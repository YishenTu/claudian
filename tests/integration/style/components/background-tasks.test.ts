// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('Agent history full height styles', () => {
  // jsdom applies rules in sheet order regardless of specificity; the utilities load last, as in index.css.
  const css = [
    'src/style/base/container.css',
    'src/style/components/messages.css',
    'src/style/components/input.css',
    'src/style/components/side-chat.css',
    'src/style/components/background-tasks.css',
    'src/style/base/visibility.css',
  ].map(file => readFileSync(path.resolve(file), 'utf8')).join('\n');

  afterEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  function renderView(fullHeight: boolean, agentView = false) {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    document.body.innerHTML = `
      <div class="claudian-container">
        <div class="claudian-chat-panel${fullHeight ? ' claudian-chat-panel--agent-detail-full-height' : ''}${agentView ? ' claudian-chat-panel--agent-detail-open' : ''}">
          <div class="claudian-tab-content-container"></div>
          <div class="claudian-input-footer">
            <div class="claudian-background-tasks-panel-slot">
              <div class="claudian-background-tasks-panel${fullHeight ? ' claudian-background-tasks-panel--full-height' : ''}">
                <ul class="claudian-background-tasks-list"></ul>
                <div class="claudian-agent-detail"><div class="claudian-agent-detail-body"></div></div>
              </div>
            </div>
            <div class="claudian-input-nav-row"><div class="claudian-side-chat-chip-slot"></div></div>
            <div class="claudian-active-input-slot">
              <div class="claudian-input-composer${agentView ? ' claudian-input-composer--agent-view' : ''}">
                <div class="claudian-side-chat-chip-slot claudian-wide-chips"></div>
                <div class="claudian-ask-question-inline"></div>
                <div class="claudian-input-container"></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    const get = (selector: string) => window.getComputedStyle(document.querySelector<HTMLElement>(selector)!);
    return { get };
  }

  it('frames the agent view with the panel\'s border alone', () => {
    // jsdom does not expand border shorthands, so the rule is read as written.
    const rule = /\n\.claudian-agent-detail \{([^}]*)\}/.exec(readFileSync(path.resolve('src/style/components/background-tasks.css'), 'utf8'))!;
    expect(rule[1]).not.toMatch(/border/);
  });

  it('gives the wide layout\'s full height to the composer that holds the panel, not the empty compact slot', () => {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    document.body.innerHTML = `
      <div class="claudian-container claudian-wide-session-layout">
        <div class="claudian-chat-panel claudian-chat-panel--agent-detail-full-height claudian-chat-panel--agent-detail-open">
          <div class="claudian-tab-content-container"></div>
          <div class="claudian-input-footer">
            <div class="claudian-background-tasks-panel-slot"></div>
            <div class="claudian-active-input-slot">
              <div class="claudian-input-composer claudian-input-composer--agent-view">
                <div class="claudian-background-tasks-panel claudian-background-tasks-panel--full-height"></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    const get = (selector: string) => window.getComputedStyle(document.querySelector<HTMLElement>(selector)!);
    expect(get('.claudian-background-tasks-panel-slot').display).toBe('none');
    expect(get('.claudian-active-input-slot').flexGrow).toBe('1');
  });

  it('marks the focused pill and row with a fill rather than a ring, since Escape hands focus back to them', () => {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    document.body.innerHTML = `
      <button type="button" class="claudian-background-tasks-pill">Agents (1)</button>
      <button type="button" class="claudian-background-task-main">Survey</button>
    `;
    for (const selector of ['.claudian-background-tasks-pill', '.claudian-background-task-main']) {
      const el = document.querySelector<HTMLElement>(selector)!;
      el.focus();
      const computed = window.getComputedStyle(el);
      expect([selector, computed.outlineStyle || computed.outline, computed.backgroundColor])
        .toEqual([selector, 'none', 'var(--background-modifier-hover)']);
    }
  });

  it('avoids :has, which forces broad selector invalidation', () => {
    expect(readFileSync(path.resolve('src/style/components/background-tasks.css'), 'utf8')).not.toContain(':has(');
  });

  it('gives the main transcript space to the agent history while full height', () => {
    const { get } = renderView(true);
    expect(get('.claudian-tab-content-container').display).toBe('none');
    expect(get('.claudian-input-footer').flexGrow).toBe('1');
    expect(get('.claudian-background-tasks-panel-slot').flexGrow).toBe('1');
    expect(get('.claudian-background-tasks-panel').flexGrow).toBe('1');
    expect(get('.claudian-agent-detail-body').maxHeight).toBe('none');
    // The compact composer keeps its own height below the history.
    expect(get('.claudian-active-input-slot > .claudian-input-composer').flexGrow).not.toBe('1');
  });

  it('caps the agent history and keeps the transcript at default height', () => {
    const { get } = renderView(false);
    expect(get('.claudian-tab-content-container').display).not.toBe('none');
    expect(get('.claudian-agent-detail-body').maxHeight).toBe('55vh');
    expect(get('.claudian-input-container').display).not.toBe('none');
  });

  it('leaves the lower part to an agent\'s view: no nav row, chips, or input, but any pending prompt', () => {
    const { get } = renderView(false, true);
    expect(get('.claudian-input-nav-row').display).toBe('none');
    // Wide: the chips and the input sit in the composer beside the panel.
    expect(get('.claudian-wide-chips').display).toBe('none');
    expect(get('.claudian-input-container').display).toBe('none');
    expect(get('.claudian-background-tasks-panel-slot').display).not.toBe('none');
    // An approval or question the turn waits on stays answerable.
    expect(get('.claudian-ask-question-inline').display).not.toBe('none');
  });
});
