/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { claudeCatalogFixture } from '@test/helpers/claudeModels';
import { createFeatureHostFixture } from '@test/helpers/FeatureHostFixture';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createObsidianPlugin, mountSettingTab } from '@test/helpers/ObsidianSettingsHost';
import { settingChoice } from '@test/helpers/settingChoices';
import { type BoundFunctions, fireEvent, type queries, within } from '@testing-library/dom';
import { Platform } from 'obsidian';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { ClaudianSettings } from '@/core/types';
import { renderStoredWriteEdit } from '@/features/chat/rendering/tools/WriteEditRenderer';
import { ChatState } from '@/features/chat/state/ChatState';
import { ThinkingIndicator } from '@/features/chat/turns/ThinkingIndicator';
import { TurnCoordinator } from '@/features/chat/turns/TurnCoordinator';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { t } from '@/i18n/i18n';
import type { TranslationKey } from '@/i18n/types';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);
afterEach(() => document.body.replaceChildren());

const OFF_ON: Record<string, TranslationKey> = { false: 'common.off', true: 'common.on' };
/** Options shown as buttons, by the label of each value. */
const CHOICES: Partial<Record<string, Record<string, TranslationKey>>> = {
  colorBlindFriendlyColors: OFF_ON,
  enableZenMode: OFF_ON,
  enableDualPane: OFF_ON,
  showTabTitlesByDefault: OFF_ON,
  enableFlavorTexts: OFF_ON,
  enableWidgets: OFF_ON,
  chatViewPlacement: { 'right-sidebar': 'settings.chatViewPlacement.rightSidebar', 'main-tab': 'settings.chatViewPlacement.mainTab' },
  dualPaneSide: { left: 'settings.dualPaneSide.left', right: 'settings.dualPaneSide.right' },
  narrowChatContextPlacement: {
    header: 'settings.narrowChatContextPlacement.header', footer: 'settings.narrowChatContextPlacement.footer',
  },
  autoScrollMode: { off: 'settings.autoScrollMode.off', prompt: 'settings.autoScrollMode.prompt', always: 'settings.autoScrollMode.always' },
  enableAutoTitleGeneration: OFF_ON,
  sessionAutoArchiveAfter: { off: 'settings.sessionAutoArchiveAfter.off', '30d': 'settings.sessionAutoArchiveAfter.days30' },
  sessionAutoArchiveProjectSessions: OFF_ON,
  requireCommandOrControlEnterToSend: OFF_ON,
  allowPluginAPIActions: OFF_ON,
  enableExperimentalChat: OFF_ON,
};

const openDualOptions = (container: HTMLElement) => fireEvent.click(within(container).getByRole('tab', { name: 'Dual' }));

const cases = [
  ['chatViewPlacement', 'settings.chatViewPlacement.name', 'right-sidebar', 'main-tab'],
  ['chatFontScale', 'settings.chatFontScale.name', 100, 90],
  ['colorBlindFriendlyColors', 'settings.colorBlindFriendlyColors.name', false, true],
  ['enableZenMode', 'settings.enableZenMode.name', true, false],
  ['enableDualPane', 'settings.enableDualPane.name', true, false],
  ['dualPaneSide', 'settings.dualPaneSide.name', 'right', 'left'],
  ['narrowChatContextPlacement', 'settings.narrowChatContextPlacement.name', 'footer', 'header'],
  ['autoScrollMode', 'settings.autoScrollMode.name', 'prompt', 'always'],
  ['autoScrollMode', 'settings.autoScrollMode.name', 'always', 'off'],
  ['enableFlavorTexts', 'settings.enableFlavorTexts.name', true, false],
  ['enableWidgets', 'settings.enableWidgets.name', true, false],
  ['showTabTitlesByDefault', 'settings.showTabTitlesByDefault.name', true, false],
  ['enableAutoTitleGeneration', 'settings.autoTitle.name', true, false],
  ['titleGenerationModel', 'settings.titleModel.name', '', 'sonnet'],
  ['titleGenerationLocale', 'settings.titleLanguage.name', '', 'zh-CN'],
  ['sessionAutoArchiveAfter', 'settings.sessionAutoArchiveAfter.name', 'off', '30d'],
  ['sessionAutoArchiveProjectSessions', 'settings.sessionAutoArchiveProjectSessions.name', false, true],
  ['requireCommandOrControlEnterToSend', 'settings.requireCommandOrControlEnterToSend.name', false, true],
  ['allowPluginAPIActions', 'settings.allowPluginAPIActions.name', false, true],
  ['enableExperimentalChat', 'settings.enableExperimentalChat.name', false, true],
] as const;

describe.each(['persist-failure', 'publish-failure', 'success'] as const)('%s', phase => {
  it.each(cases)('keeps the %s control aligned with committed settings', async (key, label, initial, next) => {
    const persist = vi.fn(async () => { if (phase === 'persist-failure') throw new Error('Storage unavailable'); });
    const fixture = await createFeatureHostFixture({
      settings: { [key]: initial, providerConfigs: { claude: { ...claudeCatalogFixture(['sonnet']) } } },
      beforePersist: persist,
      afterPublish: () => { if (phase === 'publish-failure') throw new Error('Publication unavailable'); },
    });
    await fixture.settingsStorage.save(fixture.settings);
    const container = document.body.createEl('main');
    const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
    const dispose = mountSettingTab(tab, container);
    onTestFinished(dispose);
    if (key === 'enableDualPane' || key === 'dualPaneSide') openDualOptions(container);
    const choices = CHOICES[key];
    const role = typeof initial === 'number' ? 'slider' : 'combobox';
    const group = () => within(within(container).getByRole('group', { name: t(label) }));
    const input: HTMLElement = choices ? group().getByRole('button', { name: t(choices[String(next)]) })
      : within(container).getByRole(role, { name: t(label) });
    if (choices) fireEvent.click(input);
    else fireEvent.change(input, { target: { value: String(next) } });
    const error = await controlChangeSettled(input).then(() => '', (failure: Error) => failure.message);
    expect(error).toBe(phase === 'persist-failure' ? 'Storage unavailable'
      : phase === 'publish-failure' ? 'Settings were persisted, but post-commit publication failed.' : '');
    const committed = phase === 'persist-failure' ? initial : next;
    expect(fixture.settings[key]).toBe(committed);
    expect(persist).toHaveBeenCalledTimes(1);
    expect((await fixture.settingsStorage.load())[key]).toBe(committed);
    const current = choices ? within(container).getByRole('group', { name: t(label) })
      : within(container).getByRole<HTMLInputElement | HTMLSelectElement>(role, { name: t(label) });
    const shown = choices ? group().getAllByRole('button', { pressed: true }).map(button => button.textContent).join()
      : (current as HTMLInputElement).value;
    expect(shown).toBe(choices ? t(choices[String(committed)]) : String(committed));
    expect(await axe(current.closest<HTMLElement>('.setting-item')!)).toHaveNoViolations();
  });
});

describe('pictures of the committed settings', () => {
  async function openSettings(settings: Partial<ClaudianSettings>, beforePersist = async () => {}) {
    const fixture = await createFeatureHostFixture({
      settings: { ...settings, providerConfigs: { claude: { ...claudeCatalogFixture(['sonnet']) } } },
      beforePersist,
    });
    await fixture.settingsStorage.save(fixture.settings);
    const container = document.body.createEl('main');
    const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
    onTestFinished(mountSettingTab(tab, container));
    return { ui: within(container), container, fixture };
  }
  const failSave = async () => { throw new Error('Storage unavailable'); };

  it.each(['persist-failure', 'success'] as const)('lists the keys of the committed send mode after a %s change', async phase => {
    const { ui } = await openSettings({ requireCommandOrControlEnterToSend: false }, phase === 'success' ? undefined : failSave);
    const keys = () => ['send', 'newline', 'steer'].map(action => ui
      .getByText(t(`settings.requireCommandOrControlEnterToSend.${action as 'send' | 'newline' | 'steer'}`))
      .parentElement!.querySelector('dd')!.textContent);
    const mod = Platform.isMacOS ? 'Cmd' : 'Ctrl';
    const byDefault = ['Enter', 'ShiftEnter', `${mod}Enter`];
    expect(keys()).toEqual(byDefault);
    await settingChoice(ui, t('settings.requireCommandOrControlEnterToSend.name')).choose(t('common.on')).catch(() => undefined);
    expect(keys()).toEqual(phase === 'success' ? [`${mod}Enter`, 'Enter', `${mod}ShiftEnter`] : byDefault);
  });

  /** The pictured states of the active option, by label, with the one in effect in brackets. */
  const comparison = (ui: BoundFunctions<typeof queries>, ...labels: string[]) => labels.map((label) => {
    const state = ui.getAllByText(label).map(el => el.parentElement!).find(el => el.closest('[aria-hidden="true"]'));
    return state ? state.getAttribute('aria-current') === 'true' ? `[${label}]` : label : null;
  });

  it.each(['persist-failure', 'success'] as const)('compares the states of a display option and marks the committed one after a %s change', async phase => {
    const { ui } = await openSettings({ enableFlavorTexts: true }, phase === 'success' ? undefined : failSave);
    const option = within(ui.getByRole('group', { name: t('settings.enableFlavorTexts.name') }));
    const off = option.getByRole('button', { name: t('common.off') });
    fireEvent.focusIn(off);
    // Both states are pictured, whichever is in effect.
    expect(ui.getByText(t('chat.busyIndicator.flavors.sippingCoffee'))).toBeDefined();
    expect(ui.getAllByText(t('chat.busyIndicator.flavors.thinking'))).not.toHaveLength(0);
    expect(comparison(ui, t('common.off'), t('common.on'))).toEqual(['Off', '[On]']);
    fireEvent.click(off);
    await controlChangeSettled(off).catch(() => undefined);
    expect(comparison(ui, t('common.off'), t('common.on'))).toEqual(phase === 'success' ? ['[Off]', 'On'] : ['Off', '[On]']);
  });

  it('compares every display option, one at a time, under its name', async () => {
    const { ui, container, fixture } = await openSettings({ chatFontScale: 110, pluginRenderedFenceLanguages: [] });
    const shown = (key: TranslationKey) => ui.getAllByText(t(key)).map(el => el.closest('[aria-hidden="true"]') !== null);
    const point = (key: TranslationKey) => fireEvent.mouseEnter(ui.getAllByText(t(key)).at(-1)!.closest('.setting-item')!);
    point('settings.chatViewPlacement.name');
    expect(comparison(ui, 'Left sidebar', 'Main editor tab', 'Right sidebar')).toEqual(['Left sidebar', 'Main editor tab', '[Right sidebar]']);
    expect(shown('settings.chatViewPlacement.name')).toEqual([true, false]);
    point('settings.autoScrollMode.name');
    expect(comparison(ui, 'Off', 'Latest prompt', 'Always follow')).toEqual(['Off', '[Latest prompt]', 'Always follow']);
    expect(shown('settings.autoScrollMode.name')).toEqual([true, false]);
    expect(shown('settings.chatViewPlacement.name')).toEqual([false]);
    point('settings.chatFontScale.name');
    expect(comparison(ui, '80%', '110%', '120%')).toEqual(['80%', '[110%]', '120%']);
    point('settings.pluginRenderedFenceLanguages.name');
    expect(comparison(ui, 'Off', 'On')).toEqual(['[Off]', 'On']);
    fireEvent.input(ui.getByRole('textbox', { name: t('settings.pluginRenderedFenceLanguages.name') }), { target: { value: 'vega-lite' } });
    expect(comparison(ui, 'Off', 'On')).toEqual(['Off', '[On]']);
    for (const option of [
      'colorBlindFriendlyColors', 'enableZenMode', 'showTabTitlesByDefault', 'enableDualPane', 'enableWidgets',
    ] as const) {
      if (option === 'enableDualPane') openDualOptions(container);
      const name = t(`settings.${option}.name`);
      fireEvent.mouseEnter(ui.getByRole('group', { name }).closest('.setting-item')!);
      expect(shown(`settings.${option}.name`)).toEqual([true, false]);
      expect(comparison(ui, 'Off', 'On')).toEqual(fixture.settings[option] ? ['Off', '[On]'] : ['[Off]', 'On']);
    }
  });

  it('sorts the display options into named subsections', async () => {
    const { ui } = await openSettings({});
    const display = within(ui.getByRole('group', { name: t('settings.display') }));
    const subsections = () => display.getAllByRole('heading', { level: 3 }).map((heading) => {
      const section = display.getByRole('group', { name: heading.textContent });
      return [heading.textContent, ...Array.from(section.querySelectorAll('.claudian-display-option .setting-item-name'), el => el.textContent)];
    });
    expect(subsections()).toEqual([
      ['Layout', 'Open Claudian in', 'Enable zen mode'],
      ['Appearance', 'Chat font size', 'Color-blind friendly colors', 'Playful waiting messages'],
      ['Responses', ...(['autoScrollMode', 'enableWidgets', 'pluginRenderedFenceLanguages'] as const)
        .map(option => t(`settings.${option}.name`))],
    ]);
  });

  /** Leaves every element that `to` is outside of, as a browser does. */
  const movePointer = (from: Element, to: Element) => {
    for (let el: Element | null = from; el && !el.contains(to); el = el.parentElement) fireEvent.mouseLeave(el, { relatedTarget: to });
  };

  it('shows the pictures only while a display option is pointed at or focused', async () => {
    const { ui } = await openSettings({});
    const row = (key: TranslationKey) => ui.getByRole('group', { name: t(key) }).closest<HTMLElement>('.setting-item')!;
    const zen = row('settings.enableZenMode.name');
    const titles = row('settings.showTabTitlesByDefault.name');
    const pictured = () => ui.queryAllByText(/./, { selector: '[aria-hidden="true"]:not([hidden]) > .claudian-display-preview-name' });
    expect(pictured()).toEqual([]);
    fireEvent.mouseEnter(zen);
    expect(pictured().map(el => el.textContent)).toEqual([t('settings.enableZenMode.name')]);
    const section = ui.getByRole('group', { name: t('settings.display') });
    expect(section.contains(pictured()[0])).toBe(true);
    // Moving on to another option, or onto the pictures themselves, keeps them.
    movePointer(zen, titles);
    fireEvent.mouseEnter(titles);
    movePointer(titles, pictured()[0]);
    expect(pictured().map(el => el.textContent)).toEqual([t('settings.showTabTitlesByDefault.name')]);
    movePointer(pictured()[0], section.nextElementSibling!);
    expect(pictured()).toEqual([]);
    // The card has space around its options, which the pointer can leave through.
    fireEvent.mouseEnter(zen);
    movePointer(zen, zen.parentElement!);
    expect(pictured()).toHaveLength(1);
    movePointer(zen.parentElement!, section.nextElementSibling!);
    expect(pictured()).toEqual([]);
    // The keyboard shows them too, until focus leaves the section.
    const on = within(zen).getByRole('button', { name: t('common.on') });
    fireEvent.focusIn(on);
    expect(pictured()).toHaveLength(1);
    fireEvent.focusOut(on, { relatedTarget: within(ui.getByRole('group', { name: t('settings.autoTitle.name') })).getByRole('button', { name: t('common.on') }) });
    expect(pictured()).toEqual([]);
  });

  it.each(['pointer', 'keyboard'] as const)('stops picturing an option when its tab closes by %s', async (by) => {
    const { ui } = await openSettings({});
    const title = t('settings.showTabTitlesByDefault.name');
    const row = ui.getByRole('group', { name: title }).closest<HTMLElement>('.setting-item')!;
    const on = within(row).getByRole('button', { name: t('common.on') });
    const single = ui.getByRole('tab', { name: 'Single' });
    const dual = ui.getByRole('tab', { name: 'Dual' });
    const pictured = () => ui.queryAllByText(/./, { selector: '[aria-hidden="true"]:not([hidden]) > .claudian-display-preview-name' })
      .map(el => el.textContent);
    if (by === 'pointer') fireEvent.mouseEnter(row);
    else fireEvent.focusIn(on);
    expect(pictured()).toEqual([title]);
    if (by === 'pointer') {
      movePointer(row, dual);
      fireEvent.click(dual);
    } else {
      fireEvent.focusOut(on, { relatedTarget: single });
      single.focus();
      fireEvent.keyDown(single, { key: 'ArrowRight' });
    }
    expect(dual.getAttribute('aria-selected')).toBe('true');
    expect(pictured()).toEqual([]);
  });

  it('leaves the options alone while the pane has no room for pictures', async () => {
    const { ui, container } = await openSettings({});
    const style = document.head.createEl('style', { text: '.claudian-display-preview { display: none !important; }' });
    onTestFinished(() => style.remove());
    const zen = ui.getByRole('group', { name: t('settings.enableZenMode.name') }).closest<HTMLElement>('.setting-item')!;
    const scroll = vi.spyOn(container, 'scrollTop', 'set');
    fireEvent.mouseEnter(zen);
    fireEvent.focusIn(within(zen).getByRole('button', { name: t('common.on') }));
    expect(scroll).not.toHaveBeenCalled();
    expect(ui.getAllByText(t('settings.enableZenMode.name'))).toHaveLength(1);
    style.remove();
    fireEvent.mouseMove(zen, { movementX: 1 });
    expect(ui.getAllByText(t('settings.enableZenMode.name'))).toHaveLength(2);
  });

  it('pictures rendered fences and widgets beside their source', async () => {
    const { ui } = await openSettings({ pluginRenderedFenceLanguages: ['vega-lite'] });
    const state = (label: string) => ui.getAllByText(label).map(el => el.parentElement!).find(el => el.closest('[aria-hidden="true"]'))!;
    // Rendered fences are code until the reply finishes; the others stay code.
    fireEvent.focusIn(ui.getByRole('textbox', { name: t('settings.pluginRenderedFenceLanguages.name') }));
    expect(state('On').textContent).toContain('vega-lite');
    expect(state('Off').textContent).toContain('vega-lite');
    const charted = (label: string) => state(label).querySelector('.claudian-display-picture-chart') !== null;
    expect([charted('Off'), charted('On')]).toEqual([false, true]);
    // A widget is its source or something to use.
    fireEvent.focusIn(ui.getByRole('group', { name: t('settings.enableWidgets.name') }));
    expect(['Off', 'On'].map(label => state(label).textContent.includes('<svg>'))).toEqual([true, false]);
    expect([charted('Off'), charted('On')]).toEqual([false, true]);
  });

  it('pictures waiting messages as the chat shows them', async () => {
    const { ui } = await openSettings({});
    const state = (label: string) => ui.getAllByText(label).map(el => el.parentElement!).find(el => el.closest('[aria-hidden="true"]'))!;
    fireEvent.focusIn(ui.getByRole('group', { name: t('settings.enableFlavorTexts.name') }));
    // Each wait has one message, beside the time since the reply began; only the next wait picks another.
    const waits = (label: string) => Array.from(state(label).querySelectorAll('.claudian-thinking'), el => el.firstElementChild!.textContent);
    expect(waits('Off')).toEqual(['Thinking...', 'Thinking...']);
    expect(waits('On')).toEqual(['Sipping coffee...', 'Brewing ideas...']);
    for (const label of ['Off', 'On']) expect(state(label).textContent).toContain(t('chat.busyIndicator.hint', { duration: '2s' }));
  });

  it('styles waiting messages and diffs with the elements the chat uses', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const chatEl = document.body.createDiv();
    const state = new ChatState({}, undefined, new TurnCoordinator());
    state.currentContentEl = chatEl;
    state.responseStartTime = performance.now();
    const indicator = new ThinkingIndicator({ state, updateQueueIndicator: () => {}, getFlavorTextsEnabled: () => true });
    onTestFinished(() => indicator.dispose());
    indicator.show();
    vi.advanceTimersByTime(1000);
    const edit = { id: 'edit', name: 'Edit', input: { file_path: 'week.md' } };
    renderStoredWriteEdit(chatEl, {
      ...edit, status: 'completed',
      diffData: {
        filePath: 'week.md', stats: { added: 1, removed: 1 },
        diffLines: [{ type: 'delete', text: 'a' }, { type: 'insert', text: 'b' }],
      },
    }, { initiallyExpanded: true });
    vi.useRealTimers();

    /** Classes other than the pictures' own. */
    const chatClasses = (root: Element) => Array.from(root.querySelectorAll('[class]'))
      .flatMap(el => Array.from(el.classList)).filter(cls => !cls.startsWith('claudian-display-'));
    const known = new Set(chatClasses(chatEl));
    const { ui, container } = await openSettings({});
    for (const [key, block] of [
      ['settings.enableFlavorTexts.name', '.claudian-thinking'],
      ['settings.colorBlindFriendlyColors.name', '.claudian-write-edit-diff'],
    ] as const) {
      fireEvent.focusIn(ui.getByRole('group', { name: t(key) }));
      const pictured = Array.from(container.querySelectorAll('.claudian-display-picture'), picture => picture.querySelector(block)!);
      expect(pictured).toEqual([expect.any(Element), expect.any(Element)]);
      expect(pictured.flatMap(chatClasses).filter(cls => !known.has(cls))).toEqual([]);
    }
  });

  it('leaves the pictures alone while typing does not change what they compare', async () => {
    const { ui } = await openSettings({ pluginRenderedFenceLanguages: [] });
    const input = ui.getByRole('textbox', { name: t('settings.pluginRenderedFenceLanguages.name') });
    fireEvent.focusIn(input);
    const picture = () => ui.getAllByText('Off').find(el => el.closest('[aria-hidden="true"]'))!;
    const type = (value: string) => fireEvent.input(input, { target: { value } });
    const empty = picture();
    type('v');
    const listed = picture();
    expect(listed).not.toBe(empty);
    type('vega-lite');
    expect(picture()).toBe(listed);
    type(' ');
    expect(picture()).not.toBe(listed);
  });

  it('greets the user by the name being typed', async () => {
    const { ui } = await openSettings({ userName: '' });
    expect(ui.getByText(t('chat.welcome.hey'))).toBeDefined();
    fireEvent.input(ui.getByRole('textbox', { name: t('settings.userName.name') }), { target: { value: ' Ada ' } });
    expect(ui.getByText(t('chat.welcome.heyNamed', { name: 'Ada' }))).toBeDefined();
  });

  it('adds, pastes and removes excluded tags, and keeps an unfinished one when the panel reopens', async () => {
    const { ui, fixture, container } = await openSettings({ excludedTags: ['system'] });
    const input = () => within(container).getByRole<HTMLInputElement>('textbox', { name: t('settings.excludedTags.name') });
    const remove = (tag: string) => ui.queryByRole('button', { name: t('settings.modelPicker.removeLabel', { model: tag }) });
    fireEvent.input(input(), { target: { value: '#private' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(input().value).toBe('');
    // A tag still being typed joins the pasted lines, except for the text they replace.
    fireEvent.input(input(), { target: { value: 'typed' } });
    fireEvent.paste(input(), { clipboardData: { getData: () => 'draft\n#private\n\nwork/old' } });
    expect(remove('typed')).not.toBeNull();
    fireEvent.click(remove('typed')!);
    fireEvent.input(input(), { target: { value: 'replaced' } });
    input().select();
    fireEvent.paste(input(), { clipboardData: { getData: () => 'draft\nwork/old' } });
    expect(remove('replaced')).toBeNull();
    fireEvent.click(remove('system')!);
    expect(document.activeElement).toBe(input());
    fireEvent.input(input(), { target: { value: 'unfinished' } });
    fireEvent.blur(input());
    await vi.waitFor(() => expect(fixture.settings.excludedTags).toEqual(['private', 'draft', 'work/old', 'unfinished']));
    expect(remove('unfinished')).not.toBeNull();
    fireEvent.keyDown(input(), { key: 'Backspace' });
    expect(remove('unfinished')).toBeNull();
    fireEvent.input(input(), { target: { value: 'later' } });

    const tab = new ClaudianSettingTab(fixture.host.app, createObsidianPlugin(fixture.host.app), fixture.host);
    const second = document.body.createEl('main');
    let close = mountSettingTab(tab, second);
    const tags = within(second).getByRole<HTMLInputElement>('textbox', { name: t('settings.excludedTags.name') });
    fireEvent.input(tags, { target: { value: 'kept' } });
    close();
    close = mountSettingTab(tab, second);
    onTestFinished(close);
    expect(within(second).getByRole('button', { name: t('settings.modelPicker.removeLabel', { model: 'kept' }) })).toBeDefined();
    expect(await axe(within(second).getByRole('textbox', { name: t('settings.excludedTags.name') }).closest<HTMLElement>('.setting-item')!)).toHaveNoViolations();
  });
});
