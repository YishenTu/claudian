// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';

it.each(['claudian-session-resizer', 'claudian-session-search-field'])('suppresses the Obsidian hover tooltip on %s', (cls) => {
  const style = document.createElement('style');
  style.textContent = readFileSync('src/style/components/history.css', 'utf8');
  document.head.appendChild(style);
  const el = document.body.createDiv({ cls });
  try {
    expect(getComputedStyle(el).getPropertyValue('--no-tooltip').trim()).toBe('true');
  } finally {
    el.remove();
    style.remove();
  }
});
