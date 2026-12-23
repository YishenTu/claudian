// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';

import { isInaccessible } from '@testing-library/dom';

describe('active chat status indicators', () => {
  const css = ['components/history', 'components/background-tasks', 'components/thinking', 'components/widgets', 'accessibility']
    .map(name => readFileSync(`src/style/${name}.css`, 'utf8')).join('\n');

  afterEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  it.each(['reduce', 'no-preference'])('turns spinners in steps and draws no other continuous motion with motion set to %s', preference => {
    // jsdom matches screen media but does not evaluate the OS motion preference.
    const style = document.createElement('style');
    style.textContent = css.replaceAll(`(prefers-reduced-motion: ${preference})`, 'screen');
    document.head.appendChild(style);
    document.body.innerHTML = `
      <div class="claudian-container"><span class="claudian-widget-generating">Generating visual…</span></div>
      <div class="claudian-thinking">Thinking<span class="claudian-thinking-hint">00:04</span></div>
      <span class="claudian-session-running-indicator"><svg></svg></span>
      <span class="claudian-session-group-running-indicator claudian-session-group-running-indicator--visible"><svg></svg></span>
      <div class="claudian-history-item running"><div class="claudian-history-item-icon"><svg></svg></div></div>
      <button class="claudian-background-tasks-pill" data-state="running"><span class="claudian-background-tasks-pill-icon"><svg></svg></span></button>
      <span class="claudian-background-task-spinner"><svg></svg></span>
      <button class="claudian-background-task-stop" aria-disabled="true"><svg></svg></button>
    `;

    const indicators = document.querySelectorAll('.claudian-widget-generating, .claudian-thinking, .claudian-thinking-hint, svg');
    for (const element of Array.from(indicators)) {
      expect(isInaccessible(element)).toBe(false);
      const { animation, animationIterationCount } = getComputedStyle(element);
      const shouldAnimate = preference === 'no-preference' && !element.matches('.claudian-thinking-hint');
      expect(Boolean(animation && animation !== 'none')).toBe(shouldAnimate);
      // Work can run for minutes: a spinner that stops looks stuck, and a smooth one draws every frame.
      const continuous = animation.includes('infinite') || animationIterationCount === 'infinite';
      expect(continuous).toBe(shouldAnimate && element.matches('svg'));
      expect(continuous && !/steps\(\d+\)/.test(animation)).toBe(false);
    }
  });
});
