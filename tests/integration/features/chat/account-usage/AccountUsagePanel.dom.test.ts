/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { AccountUsageFake } from '@test/helpers/features/chat/AccountUsageFake';
import { testDate } from '@test/helpers/testClock';
import { waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import type { AccountUsageReport } from '@/core/providers/AccountUsage';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ProviderId } from '@/core/providers/types';
import { AccountUsagePanel } from '@/features/chat/account-usage/AccountUsagePanel';
import { t } from '@/i18n/i18n';
import { antigravityProviderRegistration } from '@/providers/antigravity/registration';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { codexProviderRegistration } from '@/providers/codex/registration';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration, antigravityProviderRegistration]);

const FIVE_HOURS = 300;
const WEEK = 10_080;

const claude: AccountUsageReport = {
  kind: 'limits', plan: 'max', credits: null,
  groups: [{ name: null, limits: [
    // 90 of 300 minutes are left, so 70% of the time has passed.
    { id: 'five-hour', windowMinutes: FIVE_HOURS, usedPercent: 40, resetsAt: testDate({ minutes: 90 }).getTime() },
    { id: 'weekly:fable', scope: 'Fable', windowMinutes: WEEK, usedPercent: 0, resetsAt: testDate({ days: 2 }).getTime() },
  ] }],
};
const codex = {
  kind: 'limits', plan: 'plus', credits: 6760.8,
  groups: [{ name: null, limits: [{ id: 'codex:300', windowMinutes: FIVE_HOURS, usedPercent: 100, resetsAt: null }] }],
} satisfies AccountUsageReport;
const antigravity = {
  kind: 'limits', plan: null, credits: null,
  groups: ['Gemini', 'Claude and GPT'].map(name => ({ name, limits: [
    { id: `${name}-5h`, windowMinutes: FIVE_HOURS, usedPercent: 10, resetsAt: null },
    { id: `${name}-weekly`, windowMinutes: WEEK, usedPercent: 20, resetsAt: null },
  ] })),
} satisfies AccountUsageReport;

async function openPanel(reports: Partial<Record<ProviderId, AccountUsageReport>>) {
  const { host, coordinator } = await createFeatureHostFixture();
  const accountUsage = new AccountUsageFake(Object.keys(reports));
  const menuEl = document.body.createDiv();
  const usageHost = {
    accountUsage, get settings() { return coordinator.getCommittedSettings(); }, mutateSettings: host.mutateSettings,
  };
  const panel = new AccountUsagePanel(menuEl, usageHost, { kind: 'all' }, () => undefined);
  onTestFinished(() => {
    panel.close();
    menuEl.remove();
  });
  panel.open();
  for (const [id, report] of Object.entries(reports)) accountUsage.report(id, report!, testDate().getTime());
  const ui = within(menuEl);
  const bars = () => ui.queryAllByRole('progressbar').map(bar => bar.getAttribute('aria-label'));
  const checkbox = (name: RegExp | string, group: string) => (
    within(ui.getByRole('group', { name: group })).getByRole<HTMLInputElement>('checkbox', { name })
  );
  /** The names of the bars a chat with this provider shows, over the same settings. */
  const chatBars = (providerId: ProviderId) => {
    const chatEl = document.body.createDiv();
    const chat = new AccountUsagePanel(chatEl, usageHost, { kind: 'chat', getProviderId: () => providerId, getContextPercentage: () => null }, () => undefined);
    chat.open();
    const names = within(chatEl).queryAllByRole('progressbar').map(bar => bar.getAttribute('aria-label'));
    chat.close();
    chatEl.remove();
    return names;
  };
  return { accountUsage, panel, ui, menuEl, bars, chatBars, checkbox, settings: () => coordinator.getCommittedSettings() };
}

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(testDate().getTime()); });
afterEach(() => { vi.restoreAllMocks(); });

it('shows each limit\'s use, with its elapsed time and reset only in the bar\'s tooltip', async () => {
  const { ui, bars, menuEl } = await openPanel({ claude, codex });
  expect(bars()).toEqual([
    '5-hour: 40% used, 70% of the time has passed · resets in 1h 30m',
    'Fable weekly: 0% used',
    '5-hour: 100% used',
  ]);
  expect(ui.queryByText(/resets in/)).toBeNull();
  expect(ui.getAllByText('Limit reached')).toHaveLength(1);
  expect(ui.getByText('6,760 left')).toBeDefined();
  expect((await axe(menuEl)).violations).toEqual([]);
});

it('hides one limit everywhere, brings it back, and remembers both', async () => {
  const { ui, bars, chatBars, checkbox, settings } = await openPanel({ claude });
  ui.getByRole('button', { name: 'Choose what to show' }).click();
  checkbox(/^Fable weekly/, 'Claude Code').click();
  await waitFor(() => expect(settings().hiddenAccountUsage).toEqual({ claude: ['weekly:fable'] }));
  await waitFor(() => expect(checkbox('Claude Code', 'Claude Code').indeterminate).toBe(true));
  ui.getByRole('button', { name: 'Done' }).click();
  expect(bars()).toEqual(['5-hour: 40% used, 70% of the time has passed · resets in 1h 30m']);

  expect(chatBars('claude')).toEqual(bars());

  ui.getByRole('button', { name: 'Choose what to show' }).click();
  // A partly shown provider turns fully on.
  checkbox('Claude Code', 'Claude Code').click();
  await waitFor(() => expect(settings().hiddenAccountUsage).toEqual({}));
});

it('turns a named group on and off together', async () => {
  const { ui, bars, checkbox, settings } = await openPanel({ antigravity });
  ui.getByRole('button', { name: 'Choose what to show' }).click();
  checkbox('Gemini', 'Antigravity').click();
  await waitFor(() => expect(settings().hiddenAccountUsage).toEqual({ antigravity: ['Gemini-5h', 'Gemini-weekly'] }));
  ui.getByRole('button', { name: 'Done' }).click();
  expect(ui.queryByText('Gemini')).toBeNull();
  expect(ui.getByText('Claude and GPT')).toBeDefined();
  expect(bars()).toHaveLength(2);
});

it('hides a provider only from the combined panel', async () => {
  const { ui, chatBars, checkbox, settings } = await openPanel({ claude, codex });
  ui.getByRole('button', { name: 'Choose what to show' }).click();
  checkbox('Codex', 'Codex').click();
  await waitFor(() => expect(settings().hiddenAccountUsage).toEqual({ codex: 'all' }));
  ui.getByRole('button', { name: 'Done' }).click();
  expect(ui.queryByText('Codex')).toBeNull();
  expect(chatBars('codex')).toEqual(['5-hour: 100% used']);

  ui.getByRole('button', { name: 'Choose what to show' }).click();
  // Bringing one limit back leaves the rest of the provider hidden.
  checkbox(/^5-hour/, 'Codex').click();
  await waitFor(() => expect(settings().hiddenAccountUsage).toEqual({ codex: ['credits'] }));
});

it('keeps every limit hidden once the last one is hidden too, but shows one the provider adds later', async () => {
  const { ui, bars, chatBars, checkbox, settings, accountUsage } = await openPanel({ claude, codex });
  ui.getByRole('button', { name: 'Choose what to show' }).click();
  checkbox(/^5-hour/, 'Codex').click();
  await waitFor(() => expect(checkbox(/^5-hour/, 'Codex').checked).toBe(false));
  checkbox(/^Credits/, 'Codex').click();
  await waitFor(() => expect(settings().hiddenAccountUsage).toEqual({ codex: ['codex:300', 'credits'] }));
  await waitFor(() => expect(checkbox('Codex', 'Codex').checked).toBe(false));
  ui.getByRole('button', { name: 'Done' }).click();
  expect(ui.queryByText('Codex')).toBeNull();
  expect(chatBars('codex')).toEqual([]);

  accountUsage.report('codex', { ...codex, groups: [...codex.groups, {
    name: 'Spark', limits: [{ id: 'spark:300', windowMinutes: FIVE_HOURS, usedPercent: 5, resetsAt: null }],
  }] });
  expect(bars()).toContain('5-hour: 5% used');
});

it('marks only the group whose shared limit is used up', async () => {
  const [gemini, others] = antigravity.groups;
  const { ui } = await openPanel({ antigravity: { ...antigravity, groups: [
    gemini, { ...others, limits: others.limits.map(limit => ({ ...limit, usedPercent: 100 })) },
  ] } });
  expect(ui.getByText('Limit reached').closest('div')!.textContent).toBe('Claude and GPTLimit reached');
});

it('restores a checkbox whose choice could not be saved', async () => {
  const { host } = await createFeatureHostFixture();
  const accountUsage = new AccountUsageFake(['codex']);
  const menuEl = document.body.createDiv();
  const panel = new AccountUsagePanel(menuEl, {
    accountUsage, settings: host.settings, mutateSettings: async () => { throw new Error('disk full'); },
  }, { kind: 'all' }, () => undefined);
  panel.open();
  accountUsage.report('codex', codex);
  const ui = within(menuEl);
  ui.getByRole('button', { name: 'Choose what to show' }).click();
  ui.getByRole('checkbox', { name: 'Codex' }).click();
  await waitFor(() => expect(Notice).toHaveBeenCalledWith('Couldn\'t save what usage shows.'));
  expect(ui.getByRole<HTMLInputElement>('checkbox', { name: 'Codex' }).checked).toBe(true);
  panel.close();
  menuEl.remove();
});

it('keeps one provider\'s failure to itself and retries it', async () => {
  const { ui, accountUsage, bars } = await openPanel({ claude, codex });
  accountUsage.publish('codex', { phase: 'failed', snapshot: null });
  expect(bars()).toHaveLength(2);
  expect(ui.getByText('Couldn\'t load usage.')).toBeDefined();
  accountUsage.refreshes.length = 0;
  ui.getByRole('button', { name: 'Retry' }).click();
  expect(accountUsage.refreshes).toEqual([{ providerId: 'codex', force: true }]);
  accountUsage.report('codex', { kind: 'no-plan' });
  expect(ui.getByText('Sign in with a plan account to see usage.')).toBeDefined();
});

it('reads again when an open panel\'s account may have changed', async () => {
  const { accountUsage } = await openPanel({ claude });
  accountUsage.refreshes.length = 0;
  accountUsage.publish('claude', { phase: 'unread', snapshot: null });
  expect(accountUsage.refreshes).toEqual([{ providerId: 'claude', force: false }]);
});

it('notices within a minute that an open panel\'s report was dropped', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { accountUsage } = await openPanel({ claude });
  accountUsage.refreshes.length = 0;
  vi.spyOn(accountUsage, 'getState').mockReturnValueOnce({ phase: 'unread', snapshot: null });
  vi.advanceTimersByTime(60_000);
  expect(accountUsage.refreshes).toContainEqual({ providerId: 'claude', force: false });
});

it('says so when every limit of every provider is hidden', async () => {
  const { ui, checkbox, settings } = await openPanel({ codex });
  ui.getByRole('button', { name: 'Choose what to show' }).click();
  checkbox(/^5-hour/, 'Codex').click();
  await waitFor(() => expect(checkbox(/^5-hour/, 'Codex').checked).toBe(false));
  checkbox(/^Credits/, 'Codex').click();
  await waitFor(() => expect(settings().hiddenAccountUsage).toEqual({ codex: ['codex:300', 'credits'] }));
  ui.getByRole('button', { name: 'Done' }).click();
  expect(ui.getByText(t('chat.accountUsage.empty'))).toBeDefined();
});
