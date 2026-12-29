/** @vitest-environment jsdom */

import '@/providers';

import { axe } from '@test/helpers/accessibility';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { AccountUsageFake } from '@test/helpers/features/chat/AccountUsageFake';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice, setIcon } from 'obsidian';
import type { Mock } from 'vitest';

import { createServiceTierPolicy } from '@/core/providers/serviceTier';
import type { ProviderPermissionModeOption } from '@/core/providers/types';
import { toggleServiceTier } from '@/features/chat/composer/toggleServiceTier';
import { createInputToolbar } from '@/features/chat/composer/toolbar/InputToolbar';
import type { ToolbarCallbacks } from '@/features/chat/composer/toolbar/types';
import { setLocale, t } from '@/i18n/i18n';
import { antigravityChatUIConfig } from '@/providers/antigravity/ui/AntigravityChatUIConfig';
import { claudeChatUIConfig } from '@/providers/claude/ui/ClaudeChatUIConfig';
import { codexChatUIConfig } from '@/providers/codex/ui/CodexChatUIConfig';

// The visibility utility from styles, so role queries skip controls the toolbar hides.
const hiddenStyle = document.head.appendChild(document.createElement('style'));
hiddenStyle.textContent = '.claudian-hidden { display: none; }';

const EFFORT_OPTIONS = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Med' },
  { value: 'high', label: 'High', description: 'Deeper reasoning' },
  { value: 'max', label: 'Max' },
];

interface FixtureOptions {
  settings?: Record<string, unknown>;
  models?: Array<Record<string, unknown>>;
  reasoningOptions?: Array<Record<string, unknown>>;
  reasoningControl?: string;
  defaultEffort?: string;
  permissionToggle?: boolean;
  permissionModes?: readonly ProviderPermissionModeOption[];
  /** Accelerated tiers after Standard; the first is Fast. */
  serviceTiers?: Array<{ value: string; label: string; description?: string }>;
  providerIcon?: Record<string, unknown>;
}

const FAST_TIER = [{ value: 'fast', label: 'Fast', description: '1.5x speed, 2x credits' }];

function renderToolbar(fixture: FixtureOptions = {}) {
  const settings: Record<string, unknown> = {
    model: 'sonnet',
    reasoning: 'high',
    serviceTier: 'default',
    permissionMode: 'normal',
    ...fixture.settings,
  };
  const uiConfig = {
    getProviderIcon: () => fixture.providerIcon ?? null,
    getModelOptions: vi.fn(() => fixture.models ?? [
      { value: 'haiku', label: 'Haiku', description: 'Fast and efficient' },
      { value: 'sonnet', label: 'Sonnet' },
      { value: 'opus', label: 'Opus' },
    ]),
    getReasoningOptions: () => fixture.reasoningOptions ?? EFFORT_OPTIONS,
    getDefaultReasoningValue: () => fixture.defaultEffort ?? 'high',
    getPermissionModeOptions: () => (fixture.permissionToggle === false ? null : fixture.permissionModes ?? [
      { value: 'normal', label: 'Safe' },
      { value: 'yolo', label: 'YOLO', bypassesApprovals: true },
    ]),
    getServiceTierToggle: (current: Record<string, unknown>) => {
      if (!fixture.serviceTiers) return null;
      return createServiceTierPolicy({
        standard: { value: 'default', label: 'Standard' },
        accelerated: fixture.serviceTiers.map((tier, index) => ({
          ...tier,
          ...(index === 0 ? { isFast: true } : {}),
        })),
        selectedValue: typeof current.serviceTier === 'string' ? current.serviceTier : null,
      });
    },
  };
  const effortReturnPoints = new Map<string, string>();
  const callbacks = {
    accountUsageHost: { accountUsage: new AccountUsageFake(), settings: DEFAULT_CLAUDIAN_SETTINGS, mutateSettings: async () => undefined },
    getProviderId: () => 'claude',
    getEffortReturnPoints: () => effortReturnPoints,
    onModelChange: vi.fn(async (model: string) => { settings.model = model; }),
    onEffortLevelChange: vi.fn(async (effort: string) => { settings.reasoning = effort; }),
    onServiceTierChange: vi.fn(async (tier: string) => { settings.serviceTier = tier; }),
    onPermissionModeChange: vi.fn(async (mode: string) => { settings.permissionMode = mode; }),
    getSettings: () => settings,
    getEnvironmentVariables: () => 'ANTHROPIC_MODEL=opus',
    getUIConfig: () => uiConfig,
    getCapabilities: () => ({ reasoningControl: fixture.reasoningControl ?? 'effort' }),
  } as unknown as ToolbarCallbacks & Record<string, Mock>;
  const host = document.body.createDiv();
  const toolbarEl = host.createDiv({ cls: 'claudian-input-toolbar' });
  const outsideEl = host.createEl('button', { text: 'Outside', attr: { type: 'button' } });
  const toolbar = createInputToolbar(toolbarEl, callbacks);
  mountedToolbars.push(toolbar);
  const ui = within(toolbarEl);
  return { callbacks, host, outsideEl, settings, toolbar, toolbarEl, ui, uiConfig };
}

const mountedToolbars: ReturnType<typeof createInputToolbar>[] = [];

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Latest Obsidian icon set on each distinct connected element inside a container. */
function renderedIcons(container: Element): string[] {
  const icons = new Map<Node, string>();
  for (const [el, icon] of vi.mocked(setIcon).mock.calls) {
    if (container.contains(el as Node)) icons.set(el as Node, icon);
  }
  return Array.from(icons.values());
}

afterEach(() => {
  for (const toolbar of mountedToolbars.splice(0)) toolbar.menus.destroy();
  setLocale('en');
  vi.mocked(Notice).mockClear();
  document.body.replaceChildren();
});

describe('model button', () => {
  it('opens on configuration, shows the list via the back button and reopens on configuration', async () => {
    const { host, ui } = renderToolbar();
    const button = ui.getByRole('button', { name: 'Model: Sonnet, effort High' });
    expect(button.getAttribute('type')).toBe('button');
    expect(button.getAttribute('aria-haspopup')).toBe('dialog');
    expect(button.getAttribute('aria-expanded')).toBe('false');

    fireEvent.mouseEnter(button);
    fireEvent.mouseOver(button);
    expect(ui.queryByRole('dialog')).toBeNull();

    fireEvent.click(button);
    const dialog = ui.getByRole('dialog', { name: 'Model options' });
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe(dialog.id);
    expect(ui.queryByRole('listbox')).toBeNull();
    expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe('High');
    // A back button leads to the list; the model name is only a label, and there is no reset.
    const toList = ui.getByRole('button', { name: 'Change model (Sonnet)' });
    expect(document.activeElement).toBe(toList);
    expect(within(dialog).getAllByRole('button').map(control => control.getAttribute('aria-label') ?? control.textContent))
      .toEqual(['Change model (Sonnet)']);
    expect(renderedIcons(toList)).toEqual(['chevron-left']);
    fireEvent.click(within(dialog).getByText('Sonnet', { selector: '.claudian-config-caption' }));
    expect(ui.queryByRole('listbox')).toBeNull();
    expect(ui.getByRole('slider')).toBeDefined();
    fireEvent.click(toList);
    const models = within(dialog).getByRole('listbox', { name: 'Model' });
    const selected = within(models).getByRole('option', { name: 'Sonnet', selected: true });
    expect(document.activeElement).toBe(selected);
    // Each list is one tab stop: its selected entry.
    expect(within(models).getAllByRole('option').map(option => option.tabIndex)).toEqual([-1, 0, -1]);
    // A model's description is its second line.
    const haiku = within(models).getByRole('option', { name: 'Haiku', description: 'Fast and efficient' });
    expect(haiku.textContent).toBe('HaikuFast and efficient');
    // A session's own provider is fixed, so there is no provider column.
    expect(within(dialog).queryByRole('tablist')).toBeNull();

    expect(ui.queryByRole('slider')).toBeNull();
    expect(button.querySelector('.claudian-toolbar-chip-chevron')).toBeNull();
    fireEvent.click(selected);
    const slider = ui.getByRole<HTMLInputElement>('slider', { name: 'Thinking' });
    expect(ui.queryByRole('listbox')).toBeNull();
    expect(ui.queryByRole('option')).toBeNull();
    const back = ui.getByRole('button', { name: 'Change model (Sonnet)' });
    expect(document.activeElement).toBe(back);
    expect([slider.min, slider.value, slider.max]).toEqual(['0', '2', '3']);
    expect(slider.getAttribute('aria-valuetext')).toBe('High');
    expect(slider.getAttribute('aria-description')).toBe('Deeper reasoning');
    expect((await axe(host)).violations).toEqual([]);

    fireEvent.click(back);
    expect(ui.queryByRole('slider')).toBeNull();
    expect(ui.getAllByRole('option')).toHaveLength(3);
    expect(document.activeElement).toBe(ui.getByRole('option', { name: 'Sonnet', selected: true }));

    fireEvent.click(button);
    expect(ui.queryByRole('dialog')).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button);
    expect(ui.getByRole('slider')).toBe(slider);
    expect(document.activeElement).toBe(toList);
  });

  it('moves through every control with Up and Down, keeping Home and End inside each list', () => {
    const { ui } = renderToolbar({ serviceTiers: FAST_TIER });
    const button = ui.getByRole('button', { name: /^Model: Sonnet/ });
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    const dialog = ui.getByRole('dialog', { name: 'Model options' });
    expect(document.activeElement).toBe(ui.getByRole('button', { name: 'Change model (Sonnet)' }));
    fireEvent.click(document.activeElement!);
    const model = (name: string) => within(dialog).getByRole('option', { name });
    expect(document.activeElement).toBe(model('Sonnet'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(model('Opus'));
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement).toBe(model('Haiku'));
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(model('Opus'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(model('Haiku'));
    fireEvent.click(model('Sonnet'));
    const slider = ui.getByRole('slider');
    slider.focus();
    for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Tab']) {
      expect(fireEvent.keyDown(slider, { key })).toBe(true);
      expect(document.activeElement).toBe(slider);
    }
    fireEvent.keyDown(slider, { key: 'Escape' });
    expect(ui.queryByRole('slider')).toBeNull();
    expect(document.activeElement).toBe(model('Sonnet'));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(ui.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(ui.getByRole('slider'));
  });

  it('consumes Escape for an open menu before document key handlers in either phase', () => {
    const { ui } = renderToolbar();
    // Stand-ins for Obsidian's keymap, whose scopes cancel a running turn on Escape.
    const seen: string[] = [];
    const record = (phase: string) => (event: KeyboardEvent) => {
      if (event.key === 'Escape') seen.push(`${phase}${event.defaultPrevented ? ':prevented' : ''}`);
    };
    const onCapture = record('capture');
    const onBubble = record('bubble');
    document.addEventListener('keydown', onCapture, true);
    document.addEventListener('keydown', onBubble);
    try {
      const button = ui.getByRole('button', { name: /^Model:/ });
      fireEvent.click(button);
      expect(ui.getByRole('dialog', { name: 'Model options' })).toBeDefined();
      fireEvent.click(ui.getByRole('button', { name: 'Change model (Sonnet)' }));
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(ui.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(button);
      expect(seen).toEqual([]);

      // With no menu open, Escape travels as before for the chat's own handling.
      fireEvent.keyDown(button, { key: 'Escape' });
      expect(seen).toEqual(['capture', 'bubble']);
    } finally {
      document.removeEventListener('keydown', onCapture, true);
      document.removeEventListener('keydown', onBubble);
    }
  });

  it('backs out only once when the Obsidian keymap consumes Escape before window capture', () => {
    const { toolbar, ui } = renderToolbar();
    const keymap = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && toolbar.menus.closeOpenMenu('escape')) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', keymap, true);
    try {
      fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
      fireEvent.keyDown(ui.getByRole('slider'), { key: 'Escape' });
      expect(ui.getByRole('option', { selected: true })).toBe(document.activeElement);
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(ui.queryByRole('dialog')).toBeNull();
    } finally {
      window.removeEventListener('keydown', keymap, true);
    }
  });

  it('closes an open menu for a keymap that runs first, returning focus to its button', () => {
    const { toolbar, ui } = renderToolbar();
    expect(toolbar.menus.closeOpenMenu()).toBe(false);
    const button = ui.getByRole('button', { name: 'Permission mode: Safe' });
    fireEvent.click(button);
    expect(toolbar.menus.closeOpenMenu()).toBe(true);
    expect(ui.queryByRole('menu')).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(button);
  });

  it('closes on an outside press or when focus leaves, and only one toolbar menu stays open', () => {
    const { outsideEl, ui } = renderToolbar();
    const modelButton = ui.getByRole('button', { name: /^Model:/ });
    const permissionButton = ui.getByRole('button', { name: 'Permission mode: Safe' });

    fireEvent.click(modelButton);
    fireEvent.pointerDown(outsideEl);
    expect(ui.queryByRole('dialog')).toBeNull();

    fireEvent.click(modelButton);
    fireEvent.click(permissionButton);
    expect(ui.queryByRole('dialog')).toBeNull();
    expect(ui.getAllByRole('menu').map(menu => menu.getAttribute('aria-label'))).toEqual(['Permission mode']);
    expect(modelButton.getAttribute('aria-expanded')).toBe('false');

    fireEvent.focusOut(document.activeElement!, { relatedTarget: outsideEl });
    expect(ui.queryByRole('menu')).toBeNull();
  });

  it('changes model through the list and keeps the popover open for the next choice', async () => {
    const { callbacks, ui } = renderToolbar();
    fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
    fireEvent.click(ui.getByRole('button', { name: 'Change model (Sonnet)' }));
    // A real click or Enter focuses the item it activates.
    const opus = ui.getByRole('option', { name: 'Opus' });
    opus.focus();
    fireEvent.click(opus);
    await flush();
    expect(callbacks.onModelChange).toHaveBeenCalledWith('opus');
    expect(ui.getByRole('button', { name: 'Model: Opus, effort High' })).toBeDefined();
    expect(ui.getByText('Opus', { selector: '.claudian-config-caption' })).toBeDefined();
    expect(ui.queryByRole('option')).toBeNull();
    expect(ui.getByRole('button', { name: 'Change model (Opus)' })).toBe(document.activeElement);
    expect(ui.getByRole('dialog', { name: 'Model options' })).toBeDefined();
  });

  it('previews a drag and saves just the released stop, keeping focus on the slider', async () => {
    const { callbacks, ui } = renderToolbar();
    const button = ui.getByRole('button', { name: /^Model:/ });
    fireEvent.click(button);
    const slider = ui.getByRole('slider');
    slider.focus();
    fireEvent.input(slider, { target: { value: '1' } });
    expect(slider.getAttribute('aria-valuetext')).toBe('Med');
    expect(callbacks.onEffortLevelChange).not.toHaveBeenCalled();
    expect(button.getAttribute('aria-label')).toBe('Model: Sonnet, effort High');
    fireEvent.change(slider, { target: { value: '0' } });
    await flush();
    expect(callbacks.onEffortLevelChange).toHaveBeenCalledWith('low');
    expect(button.getAttribute('aria-label')).toBe('Model: Sonnet, effort Low');
    expect(button.querySelector('.claudian-thinking-current')?.textContent).toBe('Low');
    expect(ui.getByRole('slider')).toBe(document.activeElement);
    expect(slider.getAttribute('aria-valuetext')).toBe('Low');
    expect(slider.hasAttribute('aria-description')).toBe(false);
  });

  it('restores focus to the chosen model when another upstream group has a model of the same name', async () => {
    const { callbacks, ui } = renderToolbar({
      settings: { model: 'openai/gpt-5' },
      models: [
        { value: 'openai/gpt-5', label: 'GPT-5', group: 'OpenAI' },
        { value: 'openrouter/gpt-5', label: 'GPT-5', group: 'OpenRouter' },
      ],
    });
    fireEvent.click(ui.getByRole('button', { name: /^Model: GPT-5/ }));
    fireEvent.click(ui.getByRole('button', { name: 'Change model (GPT-5)' }));
    const routed = within(ui.getByRole('group', { name: 'OpenRouter' })).getByRole('option', { name: 'GPT-5' });
    routed.focus();
    fireEvent.click(routed);
    await flush();
    expect(callbacks.onModelChange).toHaveBeenCalledWith('openrouter/gpt-5');
    fireEvent.click(ui.getByRole('button', { name: 'Change model (GPT-5)' }));
    const chosen = within(ui.getByRole('group', { name: 'OpenRouter' })).getByRole('option', { name: 'GPT-5', selected: true });
    expect(document.activeElement).toBe(chosen);
  });

  it('leaves Persistent for advertised High even when the provider returns a saved preference', async () => {
    const { ui, callbacks } = renderToolbar({
      settings: { reasoning: 'persistent' },
      defaultEffort: 'low',
      reasoningOptions: [...EFFORT_OPTIONS, { value: 'persistent', label: '∞', ariaLabel: 'Persistent', effortStyle: 'infinity' }],
    });
    fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
    fireEvent.click(ui.getByRole('button', { name: 'Persistent', pressed: true }));
    await waitFor(() => expect(callbacks.onEffortLevelChange).toHaveBeenCalledWith('high'));
  });

  it('can leave Persistent directly from the slider even when the native stop does not change', async () => {
    const { ui, callbacks } = renderToolbar({ reasoningOptions: [
      ...EFFORT_OPTIONS, { value: 'ultra', label: 'Ultra', effortStyle: 'sparkles' },
      { value: 'persistent', label: '∞', ariaLabel: 'Persistent', effortStyle: 'infinity' },
    ] });
    fireEvent.click(ui.getByRole('button', { name: /^Model:/ }));
    const slider = ui.getByRole<HTMLInputElement>('slider');
    const toggle = ui.getByRole('button', { name: 'Persistent' });
    fireEvent.change(slider, { target: { value: slider.max } });
    await waitFor(() => expect(slider.getAttribute('aria-valuetext')).toBe('Ultra'));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));
    expect(ui.getByText('Persistent', { selector: '.claudian-config-effort' })).toBeDefined();
    fireEvent.keyDown(slider, { key: 'End' });
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(slider);
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'));
    expect(callbacks.onEffortLevelChange).toHaveBeenCalledTimes(5);
    expect(slider.getAttribute('aria-valuetext')).toBe('Ultra');
  });

  it('keeps an unlisted effort visible until the user picks an advertised stop', async () => {
    const { ui } = renderToolbar({ settings: { reasoning: 'ultra' }, reasoningOptions: [
      { value: 'low', label: 'Low' }, { value: 'max', label: 'Max' },
    ] });
    fireEvent.click(ui.getByRole('button', { name: 'Model: Sonnet, effort Ultra' }));
    const slider = ui.getByRole<HTMLInputElement>('slider');
    expect(slider.getAttribute('aria-valuetext')).toBe('Ultra');
    expect(slider.max).toBe('1');
    fireEvent.change(slider, { target: { value: '0' } });
    await flush();
    expect(slider.getAttribute('aria-valuetext')).toBe('Low');
  });

  it.each([
    ['provider without reasoning control', { reasoningControl: 'none' }],
    ['no reasoning options', { reasoningOptions: [] }],
    ['only the default reasoning option', { reasoningOptions: [{ value: 'high', label: 'High' }] }],
  ])('omits reasoning for a %s', (_case, fixture) => {
    const { ui } = renderToolbar(fixture);
    fireEvent.click(ui.getByRole('button', { name: 'Model: Sonnet' }));
    expect(ui.getByRole('dialog', { name: 'Model options' })).toBeDefined();
    expect(ui.getByRole('listbox', { name: 'Model' })).toBeDefined();
    fireEvent.click(ui.getByRole('option', { name: 'Sonnet' }));
    expect(ui.queryByRole('slider')).toBeNull();
  });

  it('shows fast mode on the button and switches it from the model menu', async () => {
    const { callbacks, toolbar, ui, settings } = renderToolbar({ serviceTiers: FAST_TIER });
    const button = ui.getByRole('button', { name: 'Model: Sonnet, effort High' });
    const indicator = button.querySelector('.claudian-service-tier-indicator')!;
    expect(indicator.classList.contains('claudian-hidden')).toBe(true);
    expect(renderedIcons(indicator)).toEqual([]);
    fireEvent.click(button);
    const caption = ui.getByText('Sonnet', { selector: '.claudian-config-caption' });
    const fastMode = ui.getByRole('switch', { name: 'Fast' });
    // The back button leads the header and the tier switch ends it.
    const back = ui.getByRole('button', { name: 'Change model (Sonnet)' });
    expect(back.compareDocumentPosition(fastMode) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(fastMode.getAttribute('aria-checked')).toBe('false');
    expect(fastMode.getAttribute('title')).toBe('Fast mode: Standard\n1.5x speed, 2x credits');
    fireEvent.click(fastMode);
    await flush();
    expect(callbacks.onServiceTierChange).toHaveBeenCalledWith('fast');
    expect(caption.textContent).toBe('Sonnet');
    expect(ui.getByRole('switch', { name: 'Fast' }).getAttribute('aria-checked')).toBe('true');
    expect(ui.getByRole('button', { name: 'Model: Sonnet, effort High, fast mode on' })).toBe(button);
    expect(indicator.classList.contains('claudian-hidden')).toBe(false);
    expect(renderedIcons(indicator)).toEqual(['zap']);
    fireEvent.click(ui.getByRole('switch', { name: 'Fast' }));
    await flush();
    expect(callbacks.onServiceTierChange).toHaveBeenLastCalledWith('default');
    expect(ui.getByRole('switch', { name: 'Fast' }).getAttribute('aria-checked')).toBe('false');
    expect(indicator.classList.contains('claudian-hidden')).toBe(true);
    expect(renderedIcons(indicator)).toEqual([]);

    // Slash-command toggles refresh through the same public update.
    settings.serviceTier = 'default';
    toolbar.modelSelector.updateDisplay();
    expect(ui.getByRole('button', { name: 'Model: Sonnet, effort High' })).toBe(button);
    await expect(toggleServiceTier(callbacks)).resolves.toBe(true);
    expect(callbacks.onServiceTierChange).toHaveBeenLastCalledWith('fast');

    const withoutTier = renderToolbar();
    fireEvent.click(withoutTier.ui.getByRole('button', { name: /^Model:/ }));
    expect(withoutTier.ui.queryByRole('switch')).toBeNull();
    await expect(toggleServiceTier(withoutTier.callbacks)).resolves.toBe(false);
    expect(withoutTier.callbacks.onServiceTierChange).not.toHaveBeenCalled();
  });

  it('cycles every tier when the provider offers more than Fast, and /fast returns to Standard', async () => {
    const { callbacks, host, toolbar, ui } = renderToolbar({
      serviceTiers: [
        ...FAST_TIER,
        { value: 'ultrafast', label: 'Ultrafast', description: 'Lowest latency' },
      ],
    });
    const button = ui.getByRole('button', { name: 'Model: Sonnet, effort High' });
    const indicator = button.querySelector('.claudian-service-tier-indicator')!;
    expect(indicator.classList.contains('claudian-hidden')).toBe(true);
    expect(renderedIcons(indicator)).toEqual([]);
    fireEvent.click(button);
    expect(ui.queryByRole('switch')).toBeNull();
    const speed = ui.getByRole('button', { name: /Standard.*Fast/ });
    expect(speed.title).toContain('1.5x speed, 2x credits');
    fireEvent.click(speed);
    await flush();
    expect(callbacks.onServiceTierChange).toHaveBeenLastCalledWith('fast');
    expect(button.getAttribute('aria-label')).toBe('Model: Sonnet, effort High, fast mode on');
    expect(renderedIcons(indicator)).toEqual(['zap']);
    expect(speed.title).toContain('Lowest latency');
    fireEvent.click(ui.getByRole('button', { name: /Fast.*Ultrafast/ }));
    await flush();
    expect(callbacks.onServiceTierChange).toHaveBeenLastCalledWith('ultrafast');
    expect(ui.getByRole('button', { name: 'Model: Sonnet, effort High, speed Ultrafast' })).toBe(button);
    expect(indicator.classList.contains('claudian-hidden')).toBe(false);
    expect(renderedIcons(indicator)).toEqual(['zap', 'zap']);
    expect(renderedIcons(ui.getByRole('button', { name: /Ultrafast.*Standard/ }))).toEqual(['zap', 'zap']);
    expect((await axe(host)).violations).toEqual([]);
    fireEvent.click(speed);
    await flush();
    expect(callbacks.onServiceTierChange).toHaveBeenLastCalledWith('default');
    fireEvent.click(speed);
    await flush();
    fireEvent.click(speed);
    await flush();
    await expect(toggleServiceTier(callbacks)).resolves.toBe(true);
    toolbar.modelSelector.updateDisplay();
    expect(callbacks.onServiceTierChange).toHaveBeenLastCalledWith('default');
    expect(ui.getByRole('button', { name: 'Model: Sonnet, effort High' })).toBe(button);
    expect(indicator.classList.contains('claudian-hidden')).toBe(true);
    expect(renderedIcons(indicator)).toEqual([]);
  });

  it('offers fast mode only while the list shows the model in use, as for a model without it', () => {
    const { ui } = renderToolbar({
      serviceTiers: FAST_TIER,
      models: [
        { value: 'sonnet', label: 'Sonnet', providerId: 'claude', providerLabel: 'Claude' },
        { value: 'pi-model', label: 'Pi Model', providerId: 'pi', providerLabel: 'Pi' },
      ],
    });
    fireEvent.click(ui.getByRole('button', { name: /^Model: Sonnet/ }));
    expect(ui.queryByRole('tablist')).toBeNull();
    expect(ui.getByRole('switch', { name: 'Fast' })).toBeDefined();
    fireEvent.click(ui.getByRole('button', { name: 'Change model (Sonnet)' }));
    // Browsing another provider chooses no model there, so it has no fast mode to offer.
    fireEvent.click(ui.getByRole('tab', { name: 'Pi' }));
    expect(ui.getByRole('listbox', { name: 'Model' })).toBeDefined();
    expect(ui.queryByRole('switch', { name: 'Fast' })).toBeNull();
    fireEvent.click(ui.getByRole('tab', { name: 'Claude' }));
    expect(ui.queryByRole('switch')).toBeNull();
    fireEvent.click(ui.getByRole('option', { name: 'Sonnet' }));
    expect(ui.getByRole('switch', { name: 'Fast' })).toBeDefined();
  });

  it('shows the selected model provider icon ahead of the label', () => {
    const providerIcon = { kind: 'path', viewBox: '0 0 16 16', path: 'M1 1h14v14H1z' };
    const modelIcon = { kind: 'path', viewBox: '0 0 24 24', path: 'M2 2h20v20H2z' };
    const { ui } = renderToolbar({ providerIcon });
    const button = ui.getByRole('button', { name: /^Model: Sonnet/ });
    const icon = button.querySelector('svg.claudian-model-provider-icon')!;
    expect([icon.getAttribute('viewBox'), icon.getAttribute('width'), icon.getAttribute('height')])
      .toEqual(['0 0 16 16', '12', '12']);
    expect(icon.compareDocumentPosition(button.querySelector('.claudian-model-label')!) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();

    // In a mixed-provider picker the selected model's own icon wins over the provider default.
    const mixed = renderToolbar({ providerIcon, models: [{ value: 'sonnet', label: 'Sonnet', providerIcon: modelIcon }] });
    const mixedButton = mixed.ui.getByRole('button', { name: /^Model: Sonnet/ });
    expect(mixedButton.querySelector('svg.claudian-model-provider-icon')?.getAttribute('viewBox')).toBe('0 0 24 24');
  });

  it('keeps unavailable and empty model states', () => {
    const unavailable = renderToolbar({ settings: { model: 'retired' } });
    const button = unavailable.ui.getByRole('button', { name: /^Model unavailable/ });
    expect(button.title).toBe('Choose an enabled model in provider settings. If discovery failed, refresh the model list.');
    fireEvent.click(button);
    const models = within(unavailable.ui.getByRole('listbox', { name: 'Model' }));
    expect(models.queryAllByRole('option', { selected: true })).toEqual([]);
    // With nothing selected, the first model is the list's tab stop.
    expect(models.getAllByRole('option').map(option => option.tabIndex)).toEqual([0, -1, -1]);

    const empty = renderToolbar({ settings: { model: '' }, models: [] });
    fireEvent.click(empty.ui.getByRole('button', { name: /^Set up models/ }));
    expect(empty.ui.getByRole('status').textContent)
      .toBe('No models available. Check provider settings and refresh the model list if discovery failed.');
  });

  it('rereads models and settings when the menu opens', () => {
    const { settings, ui, uiConfig } = renderToolbar();
    uiConfig.getModelOptions.mockImplementation(() => [
      { value: 'gpt-new', label: 'GPT New', group: 'Codex' },
      { value: 'gpt-fast', label: 'GPT Fast', group: 'Codex' },
      { value: 'claude', label: 'Claude', group: 'Claude' },
    ]);
    settings.model = 'gpt-new';
    fireEvent.click(ui.getByRole('button', { name: /^Model: Sonnet/ }));
    expect(ui.getByRole('button', { name: /^Model: GPT New/ })).toBeDefined();
    fireEvent.click(ui.getByRole('button', { name: 'Change model (GPT New)' }));
    const codex = ui.getByRole('group', { name: 'Codex' });
    expect(within(codex).getAllByRole('option').map(item => item.textContent)).toEqual(['GPT New', 'GPT Fast']);
    expect(within(ui.getByRole('group', { name: 'Claude' })).getAllByRole('option')).toHaveLength(1);
    expect(uiConfig.getModelOptions).toHaveBeenLastCalledWith({ ...settings, environmentVariables: 'ANTHROPIC_MODEL=opus' });
  });
});

describe('permission button', () => {
  it('shows all Codex permissions and allows keyboard selection with accessible descriptions', async () => {
    const { callbacks, host, toolbar, ui, uiConfig } = renderToolbar({
      settings: { permissionMode: 'auto-review' },
    });
    uiConfig.getPermissionModeOptions = () => codexChatUIConfig.getPermissionModeOptions!()!;
    toolbar.permissionToggle.updateDisplay();
    const button = ui.getByRole('button', { name: 'Permission mode: Approve for me' });
    const icon = button.querySelector<HTMLElement>('.claudian-toolbar-chip-icon')!;
    expect(getComputedStyle(icon).display).toBe('none');
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    const items = ui.getAllByRole('menuitemradio');
    expect(items).toHaveLength(3);
    expect(items[0]).toBe(ui.getByRole('menuitemradio', { name: /^Approve for me/ }));
    expect(items[1]).toBe(ui.getByRole('menuitemradio', { name: /^Ask for approval/ }));
    expect(ui.getByRole('menuitemradio', { name: /^Approve for me/, checked: true })).toBe(document.activeElement);
    expect(ui.getByText('Auto-review extra access.')).toBeTruthy();
    expect((await axe(host)).violations).toEqual([]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    const fullAccess = ui.getByRole('menuitemradio', { name: /^Full access/ });
    expect(document.activeElement).toBe(fullAccess);
    fireEvent.click(fullAccess);
    await flush();
    expect(callbacks.onPermissionModeChange).toHaveBeenLastCalledWith('yolo');
    expect(button.classList.contains('claudian-toolbar-chip--alert')).toBe(true);
    expect(getComputedStyle(icon).display).not.toBe('none');
    fireEvent.click(button);
    fireEvent.click(ui.getByRole('menuitemradio', { name: /^Ask for approval/ }));
    await flush();
    expect(callbacks.onPermissionModeChange).toHaveBeenLastCalledWith('normal');
    expect(ui.getByRole('button', { name: 'Permission mode: Ask for approval' })).toBe(button);
    expect(getComputedStyle(icon).display).toBe('none');
  });

  it('offers both provider modes, marks the active one, and closes after a choice', async () => {
    vi.mocked(setIcon).mockClear();
    const { callbacks, host, toolbar, ui } = renderToolbar();
    const button = ui.getByRole('button', { name: 'Permission mode: Safe' });
    const chipIcons = () => vi.mocked(setIcon).mock.calls
      .filter(([el]) => button.contains(el as Node)).map(([, icon]) => icon).filter(icon => icon !== 'chevron-down');
    // Only a mode that skips approvals carries an icon.
    expect(chipIcons()).toEqual([]);
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    const menu = ui.getByRole('menu', { name: 'Permission mode' });
    const items = within(menu).getAllByRole('menuitemradio');
    expect(items.map(item => [item.textContent, item.getAttribute('aria-checked')]))
      .toEqual([['Safe', 'true'], ['YOLO', 'false']]);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    expect((await axe(host)).violations).toEqual([]);
    // A menu closes on Tab and focus continues from its button.
    fireEvent.keyDown(items[1], { key: 'Tab' });
    expect(ui.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);

    fireEvent.click(items[1]);
    await flush();
    expect(callbacks.onPermissionModeChange).toHaveBeenCalledWith('yolo');
    expect(ui.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(ui.getByRole('button', { name: 'Permission mode: YOLO' })).toBe(button);
    expect(button.classList.contains('claudian-toolbar-chip--alert')).toBe(true);
    expect(chipIcons()).toEqual(['shield-alert']);
    fireEvent.click(button);
    vi.mocked(setIcon).mockClear();
    const iconSlot = button.querySelector('.claudian-toolbar-chip-icon')!;
    iconSlot.appendChild(document.createElement('svg'));
    fireEvent.click(ui.getByRole('menuitemradio', { name: 'Safe' }));
    await flush();
    expect(callbacks.onPermissionModeChange).toHaveBeenLastCalledWith('normal');
    expect(button.classList.contains('claudian-toolbar-chip--alert')).toBe(false);
    expect(chipIcons()).toEqual([]);
    expect(iconSlot.childElementCount).toBe(0);
    fireEvent.click(button);
    fireEvent.click(ui.getByRole('menuitemradio', { name: 'YOLO' }));
    await flush();

    toolbar.permissionToggle.setVisible(false);
    expect(ui.queryByRole('button', { name: /^Permission mode/ })).toBeNull();
    toolbar.permissionToggle.setVisible(true);
    expect(ui.getByRole('button', { name: 'Permission mode: YOLO' })).toBe(button);
  });

  it('explains Antigravity permission rules and selects Auto without marking it as bypassing approvals', async () => {
    const { callbacks, host, ui } = renderToolbar({
      permissionModes: antigravityChatUIConfig.getPermissionModeOptions?.() ?? undefined,
    });
    fireEvent.click(ui.getByRole('button', { name: 'Permission mode: Ask' }));
    expect(ui.getByRole('menuitemradio', { name: 'Ask', description: /agy rules/i })).toBeDefined();
    expect(ui.getByRole('menuitemradio', { name: 'Accept edits', description: /agy rules/i })).toBeDefined();
    expect(ui.getByRole('menuitemradio', { name: 'YOLO', description: /deny rules still apply/i })).toBeDefined();
    const auto = ui.getByRole('menuitemradio', { name: 'Auto', description: /agy rules.*outside the vault/i });
    expect(auto.title).toBe(t('chat.permissionMode.antigravity.autoDesc'));
    fireEvent.click(auto);
    await flush();
    expect(callbacks.onPermissionModeChange).toHaveBeenCalledWith('auto');
    const button = ui.getByRole('button', { name: 'Permission mode: Auto' });
    expect(button.classList.contains('claudian-toolbar-chip--alert')).toBe(false);
    expect((await axe(host)).violations).toEqual([]);
  });

  it('lists every Claude permission mode with its description and alerts only on YOLO', async () => {
    const { callbacks, ui } = renderToolbar({
      settings: { permissionMode: 'auto' },
      permissionModes: claudeChatUIConfig.getPermissionModeOptions?.() ?? undefined,
    });
    const button = ui.getByRole('button', { name: 'Permission mode: Auto' });
    expect(button.classList.contains('claudian-toolbar-chip--alert')).toBe(false);
    fireEvent.click(button);
    const items = within(ui.getByRole('menu', { name: 'Permission mode' })).getAllByRole('menuitemradio');
    expect(items.map(item => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
      ['AutoClaude handles permission decisions', 'true'],
      ['ManualAlways ask before making changes', 'false'],
      ['Accept editsAutomatically accept all file edits', 'false'],
      ['YOLOAccept all permissions without asking', 'false'],
    ]);
    fireEvent.click(button);

    for (const [name, value, alert] of [
      ['Manual', 'manual', false], ['Accept edits', 'acceptEdits', false], ['YOLO', 'yolo', true],
    ] as const) {
      fireEvent.click(button);
      fireEvent.click(ui.getByRole('menuitemradio', { name: new RegExp(`^${name}`) }));
      await flush();
      expect(callbacks.onPermissionModeChange).toHaveBeenLastCalledWith(value);
      expect(ui.getByRole('button', { name: `Permission mode: ${name}` })).toBe(button);
      expect(button.classList.contains('claudian-toolbar-chip--alert')).toBe(alert);
    }
  });

  it.each([
    ['Antigravity', antigravityChatUIConfig, 'auto'],
    ['Claude', claudeChatUIConfig, 'auto'],
    ['Codex', codexChatUIConfig, 'auto-review'],
  ] as const)('names the %s permission modes in English under another locale', (_provider, config, mode) => {
    const english = config.getPermissionModeOptions!({})!;
    const { toolbar, ui, uiConfig } = renderToolbar({ settings: { permissionMode: mode } });
    uiConfig.getPermissionModeOptions = () => config.getPermissionModeOptions!({})!;
    setLocale('zh-CN');
    try {
      toolbar.permissionToggle.updateDisplay();
      const current = english.find(option => option.value === mode)!;
      const button = ui.getByRole('button', { name: t('chat.permissionMode.current', { mode: current.label }) });
      fireEvent.click(button);
      const items = within(ui.getByRole('menu')).getAllByRole('menuitemradio');
      expect(items.map(item => item.querySelector('.claudian-toolbar-popover-option-label')?.textContent))
        .toEqual(english.map(option => option.label));
    } finally {
      setLocale('en');
    }
  });

  it('shows no mode rather than guessing one when the setting matches no option', () => {
    const { settings, toolbar, ui } = renderToolbar({
      settings: { permissionMode: 'manual' },
      permissionModes: claudeChatUIConfig.getPermissionModeOptions?.() ?? undefined,
    });
    expect(ui.getByRole('button', { name: 'Permission mode: Manual' })).toBeDefined();
    settings.permissionMode = 'retired-mode';
    toolbar.permissionToggle.updateDisplay();
    expect(ui.queryByRole('button', { name: /^Permission mode/ })).toBeNull();
  });

  it('is absent when the provider has no permission toggle', () => {
    const { ui } = renderToolbar({ permissionToggle: false });
    expect(ui.queryByRole('button', { name: /^Permission mode/ })).toBeNull();
  });
});

it('tears down an open menu when the toolbar is destroyed', () => {
  const { outsideEl, toolbar, ui } = renderToolbar();
  const button = ui.getByRole('button', { name: /^Model:/ });
  fireEvent.click(button);
  toolbar.menus.destroy();
  expect(ui.queryByRole('dialog')).toBeNull();
  expect(button.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(button);
  fireEvent.pointerDown(outsideEl);
  expect(ui.queryByRole('dialog')).toBeNull();
});


describe('localized model menu', () => {
  const modelButtonName = (model: string, effort: string, extra?: string) => [
    t('chat.modelPicker.modelLabel', { label: model }),
    t('chat.modelPicker.effortLabel', { label: effort }),
    extra,
  ].filter(Boolean).join(', ');

  let englishOptions = '';

  beforeEach(() => {
    setLocale('en');
    englishOptions = t('chat.modelPicker.options');
    setLocale('zh-CN');
  });

  it('localizes the operated model, thinking and fast sections while preserving native values', async () => {
    expect(t('chat.modelPicker.options')).not.toBe(englishOptions);
    const { callbacks, host, settings, ui } = renderToolbar({ serviceTiers: FAST_TIER });
    const fastLabel = t('chat.modelPicker.fast');
    const button = ui.getByRole('button', { name: modelButtonName('Sonnet', 'High') });
    fireEvent.click(button);
    expect(ui.getByRole('dialog', { name: t('chat.modelPicker.options') })).toBeDefined();
    fireEvent.click(ui.getByRole('button', { name: t('chat.modelPicker.changeModel', { label: 'Sonnet' }) }));
    const models = within(ui.getByRole('listbox', { name: t('chat.modelPicker.model') }));
    fireEvent.click(models.getByRole('option', { name: 'Opus' }));
    await waitFor(() => expect(button.getAttribute('aria-label')).toBe(modelButtonName('Opus', 'High')));
    expect(callbacks.onModelChange).toHaveBeenCalledWith('opus');
    expect(settings.model).toBe('opus');
    fireEvent.change(ui.getByRole('slider', { name: t('chat.modelPicker.thinking') }), { target: { value: '0' } });
    await waitFor(() => expect(button.getAttribute('aria-label')).toBe(modelButtonName('Opus', 'Low')));
    expect(callbacks.onEffortLevelChange).toHaveBeenCalledWith('low');
    expect(settings.reasoning).toBe('low');
    fireEvent.click(ui.getByRole('switch', { name: fastLabel }));
    await waitFor(() => expect(ui.getByRole('switch', { name: fastLabel, checked: true })).toBeDefined());
    expect(callbacks.onServiceTierChange).toHaveBeenCalledWith('fast');
    expect(settings.serviceTier).toBe('fast');
    expect(button.getAttribute('aria-label')).toBe(modelButtonName('Opus', 'Low', t('chat.modelPicker.fastActive')));
    expect(ui.getByRole('switch', { name: fastLabel }).title).toBe(`${t('chat.modelPicker.fastLabel', { label: 'Fast' })}\n1.5x speed, 2x credits`);
    expect(ui.getByRole('dialog', { name: t('chat.modelPicker.options') })).toBeDefined();
    expect((await axe(host)).violations).toEqual([]);
    fireEvent.click(ui.getByRole('switch', { name: fastLabel }));
    await waitFor(() => expect(ui.getByRole('switch', { name: fastLabel, checked: false })).toBeDefined());
    expect(callbacks.onServiceTierChange).toHaveBeenLastCalledWith('default');
    expect(settings.serviceTier).toBe('default');
  });

  it('localizes missing-model guidance and missing-reasoning fallback', () => {
    const unavailable = renderToolbar({ settings: { model: 'retired', reasoning: null } });
    const button = unavailable.ui.getByRole('button', {
      name: `${t('chat.modelPicker.unavailable')}, ${t('chat.modelPicker.effortLabel', { label: t('chat.modelPicker.defaultEffort') })}`,
    });
    expect(button.title).toBe(t('chat.modelPicker.guidance'));
    fireEvent.click(button);
    expect(within(unavailable.ui.getByRole('listbox', { name: t('chat.modelPicker.model') })).queryAllByRole('option', { selected: true })).toEqual([]);
    const empty = renderToolbar({ settings: { model: '' }, models: [] });
    fireEvent.click(empty.ui.getByRole('button', {
      name: `${t('chat.modelPicker.setup')}, ${t('chat.modelPicker.effortLabel', { label: 'High' })}`,
    }));
    expect(empty.ui.getByRole('status').textContent).toBe(t('chat.modelPicker.empty'));
  });

  it('preserves same-spelled provider, model, group, reasoning and description data', () => {
    const { ui } = renderToolbar({
      models: [{ value: 'sonnet', label: 'Model unavailable', providerId: 'native', providerLabel: 'Default', group: 'Fast', description: 'Model unavailable' }],
      reasoningOptions: [{ value: 'low', label: 'Fast' }, { value: 'high', label: 'Default', description: 'Fast' }],
    });
    fireEvent.click(ui.getByRole('button', { name: modelButtonName('Model unavailable', 'Default') }));
    fireEvent.click(ui.getByRole('button', { name: t('chat.modelPicker.changeModel', { label: 'Model unavailable' }) }));
    expect(within(ui.getByRole('tablist', { name: t('chat.modelPicker.provider') })).getByRole('tab', { name: 'Default' })).toBeDefined();
    const option = within(ui.getByRole('group', { name: 'Fast' })).getByRole('option', { name: 'Model unavailable' });
    expect(option.title).toBe('Model unavailable');
    fireEvent.click(option);
    const slider = ui.getByRole('slider', { name: t('chat.modelPicker.thinking') });
    expect(slider.getAttribute('aria-valuetext')).toBe('Default');
    expect(slider.getAttribute('aria-description')).toBe('Fast');
    fireEvent.input(slider, { target: { value: '0' } });
    expect(slider.getAttribute('aria-valuetext')).toBe('Fast');
  });

  it.each([
    ['model', 'onModelChange', 'option', (): string => 'Opus', 'chat.modelPicker.changeModelFailed'],
    ['effort', 'onEffortLevelChange', 'slider', (): string => t('chat.modelPicker.thinking'), 'chat.modelPicker.changeEffortFailed'],
    ['tier', 'onServiceTierChange', 'switch', (): string => t('chat.modelPicker.fast'), 'chat.modelPicker.changeTierFailed'],
  ] as const)('reports a rejected %s action without changing the current choice', async (_case, callback, role, getName, messageKey) => {
    const { callbacks, settings, ui } = renderToolbar({ serviceTiers: FAST_TIER });
    vi.mocked(callbacks[callback]).mockRejectedValueOnce(new Error('external settings rejected'));
    const expectedLabel = modelButtonName('Sonnet', 'High');
    const button = ui.getByRole('button', { name: expectedLabel });
    fireEvent.click(button);
    if (_case === 'model') fireEvent.click(ui.getByRole('button', { name: t('chat.modelPicker.changeModel', { label: 'Sonnet' }) }));
    const control = ui.getByRole(role, { name: getName() });
    if (_case === 'effort') fireEvent.change(control, { target: { value: '0' } });
    else fireEvent.click(control);
    await waitFor(() => expect(Notice).toHaveBeenCalledWith(t(messageKey)));
    expect(callbacks[callback]).toHaveBeenCalledTimes(1);
    expect([settings.model, settings.reasoning, settings.serviceTier]).toEqual(['sonnet', 'high', 'default']);
    expect(button.getAttribute('aria-label')).toBe(expectedLabel);
    if (_case === 'model') fireEvent.click(ui.getByRole('option', { name: 'Sonnet', selected: true }));
    expect(ui.queryByRole('option')).toBeNull();
    expect(ui.getByRole('slider').getAttribute('aria-valuetext')).toBe('High');
    expect(ui.getByRole('switch', { name: t('chat.modelPicker.fast'), checked: false })).toBeDefined();
    expect(ui.getByRole('dialog', { name: t('chat.modelPicker.options') })).toBeDefined();
  });
});
