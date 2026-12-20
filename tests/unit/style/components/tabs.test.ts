// @test-ci {"inputs":["src/style/**"]}
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('tab attention styles', () => {
  const tabsCss = fs.readFileSync(
    path.join(process.cwd(), 'src/style/components/tabs.css'),
    'utf8',
  );

  it('uses distinct finished, error and input-request borders in both palettes', () => {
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

  it('animates working tabs only where motion is welcome, keeping a steady border otherwise', () => {
    const guard = tabsCss.indexOf('@media (prefers-reduced-motion: no-preference)');
    const unconditional = tabsCss.slice(0, guard);

    expect(tabsCss.slice(guard)).toMatch(/\.claudian-tab-badge-streaming::before \{[^}]*animation: claudian-tab-arc /);
    expect(unconditional).toMatch(/\.claudian-tab-badge-streaming \{\s*border-color: var\(--text-faint\);\s*\}/);
    expect(unconditional).not.toContain('animation');
  });
});
