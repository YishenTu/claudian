// @test-ci {"inputs":["src/style/**"]}
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('tab attention styles', () => {
  const tabsCss = fs.readFileSync(
    path.join(process.cwd(), 'src/style/components/tabs.css'),
    'utf8',
  );

  it('keeps the active accent separate from finished and input-request borders in both palettes', () => {
    expect(tabsCss).toMatch(
      /\.claudian-tab-badge-active \{[^}]*border-color: var\(--interactive-accent\);/,
    );
    expect(tabsCss).toMatch(
      /\.claudian-tab-badge-review \{[^}]*border-color: var\(--claudian-completed, var\(--color-green\)\);[\s\S]*?\}/,
    );
    expect(tabsCss).toMatch(
      /\.claudian-tab-badge-review-error \{[^}]*border-color: var\(--text-error\);[\s\S]*?\}/,
    );
    expect(tabsCss).toMatch(
      /\.claudian-tab-badge-action-required \{[^}]*border-color: var\(--claudian-warning, var\(--color-orange\)\);[\s\S]*?\}/,
    );
  });

  it('uses theme-neutral working borders without provider overrides', () => {
    expect(tabsCss).toMatch(
      /\.claudian-tab-badge-streaming \{[\s\S]*?border-color: var\(--text-normal\);[\s\S]*?\}/,
    );
    expect(tabsCss).toMatch(
      /body\.theme-light (?:button)?\.claudian-tab-badge-streaming \{[\s\S]*?border-color: #000(?:000)?;[\s\S]*?\}/,
    );
    expect(tabsCss).toMatch(
      /body\.theme-dark (?:button)?\.claudian-tab-badge-streaming \{[\s\S]*?border-color: #fff(?:fff)?;[\s\S]*?\}/,
    );
    expect(tabsCss).not.toMatch(
      /\.claudian-tab-badge-streaming\[data-provider=/,
    );
  });
});
