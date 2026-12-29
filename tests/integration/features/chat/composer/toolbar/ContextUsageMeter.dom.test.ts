/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { AccountUsageFake } from '@test/helpers/features/chat/AccountUsageFake';
import { within } from '@testing-library/dom';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { UsageInfo } from '@/core/types';
import { ContextUsageMeter } from '@/features/chat/composer/toolbar/ContextUsageMeter';
import { setLocale, t } from '@/i18n/i18n';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { codexProviderRegistration } from '@/providers/codex/registration';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration]);

// The visibility utility from styles, so role queries skip a hidden meter.
const hiddenStyle = document.head.appendChild(document.createElement('style'));
hiddenStyle.textContent = '.claudian-hidden { display: none; }';

function createMeter(host: HTMLElement, accountUsage = new AccountUsageFake()): ContextUsageMeter {
  return new ContextUsageMeter(host, {
    accountUsageHost: { accountUsage, settings: DEFAULT_CLAUDIAN_SETTINGS, mutateSettings: async () => undefined },
    getProviderId: () => 'codex',
  });
}

afterEach(() => {
  setLocale('en');
  document.body.replaceChildren();
});

it('shows accessible context usage with one native tooltip and warns only above 80%', async () => {
  const host = document.body.createDiv();
  const meter = createMeter(host);
  const usage = { contextTokens: 170000, contextWindow: 200000, percentage: 85 } as UsageInfo;
  expect(within(host).queryByRole('button')).toBeNull();
  meter.update(usage);
  const gauge = within(host).getByRole('button', {
    name: 'Context usage: 85% · 170k / 200k (Approaching limit, run `/compact` to continue)',
  });
  expect(gauge.hasAttribute('data-tooltip')).toBe(false);
  expect(gauge.hasAttribute('title')).toBe(false);
  expect(gauge.parentElement!.classList.contains('warning')).toBe(true);
  meter.update({ ...usage, contextTokens: 50000, percentage: 25 });
  expect(within(host).getByRole('button', { name: 'Context usage: 25% · 50k / 200k' })).toBe(gauge);
  expect(within(gauge).getByText('25%')).toBeDefined();
  expect(gauge.parentElement!.classList.contains('warning')).toBe(false);
  expect((await axe(host)).violations).toEqual([]);

  meter.update({ ...usage, contextTokens: 160000, percentage: 80 });
  expect(within(host).getByRole('button', { name: 'Context usage: 80% · 160k / 200k' })).toBe(gauge);
  expect(gauge.parentElement!.classList.contains('warning')).toBe(false);
  meter.update({ ...usage, contextTokens: 500, percentage: 0 });
  expect(within(host).getByRole('button', { name: 'Context usage: 0% · 500 / 200k' })).toBe(gauge);
});

it.each([null, { contextTokens: 0, contextWindow: 200000, percentage: 0 } as UsageInfo])(
  'hides the context meter for %o, including after a visible report', emptyUsage => {
    const host = document.body.createDiv();
    const meter = createMeter(host);
    meter.update(emptyUsage);
    expect(within(host).queryByRole('button')).toBeNull();
    meter.update({ contextTokens: 50000, contextWindow: 200000, percentage: 25 } as UsageInfo);
    expect(within(host).getByRole('button', { name: 'Context usage: 25% · 50k / 200k' })).toBeDefined();
    meter.update(emptyUsage);
    expect(within(host).queryByRole('button')).toBeNull();
  },
);

it('localizes the context meter name and hint while preserving reported values and visibility', async () => {
  setLocale('en');
  const englishLabel = t('chat.contextUsage.label');
  const englishNearLimit = t('chat.contextUsage.nearLimit', { command: '`/compact`' });
  setLocale('zh-CN');
  const label = t('chat.contextUsage.label');
  const nearLimit = t('chat.contextUsage.nearLimit', { command: '`/compact`' });
  expect(label).not.toBe(englishLabel);
  expect(nearLimit).not.toBe(englishNearLimit);
  const detailsName = (details: string) => t('chat.contextUsage.details', { details });
  const host = document.body.createDiv();
  const meter = createMeter(host);
  const usage = { contextTokens: 170000, contextWindow: 200000, percentage: 85 } as UsageInfo;
  expect(within(host).queryByRole('button')).toBeNull();
  const warningName = detailsName(`85% · 170k / 200k${nearLimit}`);
  meter.update(usage);
  const gauge = within(host).getByRole('button', { name: warningName });
  expect(gauge.hasAttribute('data-tooltip')).toBe(false);
  expect(gauge.hasAttribute('title')).toBe(false);
  expect(within(gauge).getByText('85%')).toBeDefined();
  expect(gauge.parentElement!.classList.contains('warning')).toBe(true);
  expect((await axe(host)).violations).toEqual([]);

  meter.update({ ...usage, contextTokens: 50000, percentage: 25 });
  expect(within(host).getByRole('button', { name: detailsName('25% · 50k / 200k') })).toBe(gauge);
  expect(within(gauge).getByText('25%')).toBeDefined();
  expect(gauge.parentElement!.classList.contains('warning')).toBe(false);

  meter.update({ ...usage, contextTokens: 160000, percentage: 80 });
  expect(within(host).getByRole('button', { name: detailsName('80% · 160k / 200k') })).toBe(gauge);
  expect(within(gauge).getByText('80%')).toBeDefined();
  expect(gauge.parentElement!.classList.contains('warning')).toBe(false);

  meter.update({ ...usage, contextTokens: 500, percentage: 0 });
  expect(within(host).getByRole('button', { name: detailsName('0% · 500 / 200k') })).toBe(gauge);
  expect(within(gauge).getByText('0%')).toBeDefined();

  meter.update(null);
  expect(within(host).queryByRole('button')).toBeNull();
  meter.update(usage);
  expect(within(host).getByRole('button', { name: warningName })).toBe(gauge);
  meter.update({ ...usage, contextTokens: 0, percentage: 0 });
  expect(within(host).queryByRole('button')).toBeNull();
});

it('opens the current provider\'s plan usage beside this chat\'s context', async () => {
  const accountUsage = new AccountUsageFake(['claude', 'codex']);
  const host = document.body.createDiv();
  const meter = createMeter(host, accountUsage);
  // A new chat has no context report, so its gauge stays hidden even though the provider reports usage.
  meter.update(null);
  expect(within(host).queryByRole('button')).toBeNull();
  meter.update({ contextTokens: 20000, contextWindow: 200000, percentage: 10 } as UsageInfo);
  const gauge = within(host).getByRole('button', { name: 'Context usage: 10% · 20k / 200k' });

  gauge.click();
  expect(accountUsage.refreshes).toEqual([{ providerId: 'codex', force: false }]);
  accountUsage.report('codex', {
    kind: 'limits', plan: 'plus', credits: null,
    groups: [{ name: null, limits: [{ id: 'codex:300', windowMinutes: 300, usedPercent: 30, resetsAt: null }] }],
  });
  const panel = within(within(host).getByRole('dialog', { name: 'Plan usage' }));
  expect(panel.getByRole('progressbar', { name: '5-hour: 30% used' })).toBeDefined();
  expect(panel.queryByText('Claude Code')).toBeNull();
  expect(panel.getByRole('progressbar', { name: 'Context: 10% used' })).toBeDefined();

  meter.update({ contextTokens: 50000, contextWindow: 200000, percentage: 25 } as UsageInfo);
  expect(panel.getByRole('progressbar', { name: 'Context: 25% used' })).toBeDefined();
  expect((await axe(host)).violations).toEqual([]);

  // Losing the report hides the gauge with its open panel.
  meter.update(null);
  expect(within(host).queryByRole('button')).toBeNull();
  expect(within(host).queryByRole('dialog')).toBeNull();
  expect(accountUsage.listenerCount).toBe(0);
});
