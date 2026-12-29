// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';

it('suppresses the Obsidian hover tooltip on the session divider', () => {
  const style = document.createElement('style');
  style.textContent = readFileSync('src/style/components/history.css', 'utf8');
  document.head.appendChild(style);
  const divider = document.body.createDiv({ cls: 'claudian-session-resizer' });
  try {
    expect(getComputedStyle(divider).getPropertyValue('--no-tooltip').trim()).toBe('true');
  } finally {
    divider.remove();
    style.remove();
  }
});
