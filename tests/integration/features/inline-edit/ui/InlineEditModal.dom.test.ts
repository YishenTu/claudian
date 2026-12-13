/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import {
  createInlineEditHarness as createHarness,
  disposeInlineEditHarnesses,
  instructionInput as input,
  registerFakeInlineEditProvider,
  showReplacementPreview,
  submitInstruction,
  typeInstruction,
} from '@test/helpers/features/inline-edit/InlineEditDOMHarness';
import { renderObsidianHTML } from '@test/helpers/ObsidianMarkdownRenderer';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { Component, type Editor, MarkdownRenderer, Notice, TFile, TFolder, WorkspaceLeaf } from 'obsidian';

import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { InlineEditSession } from '@/features/inline-edit/ui/InlineEditModal';

afterEach(async () => {
  await disposeInlineEditHarnesses();
  vi.mocked(MarkdownRenderer.render).mockReset();
  vi.clearAllMocks();
  // Held provider starts must not outlive their test.
  vi.restoreAllMocks();
});

describe('editor resolution', () => {
  it('opens on the view editor when the callback editor has no CodeMirror view', async () => {
    const h = await createHarness();
    const result = h.createModal({} as Editor, h.editor).openAndWait();
    expect(await screen.findByRole('textbox', { name: 'Edit instructions' })).toBeDefined();
    fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' });
    await expect(result).resolves.toEqual({ decision: 'reject' });
  });

  it('rejects with a notice when neither editor exposes a CodeMirror view', async () => {
    const h = await createHarness();
    await expect(h.createModal({} as Editor, {} as Editor).openAndWait()).resolves.toEqual({ decision: 'reject' });
    expect(Notice).toHaveBeenCalledWith(
      'Inline edit unavailable: could not access the active editor. Try reopening the note.',
    );
    expect(screen.queryByRole('textbox', { name: 'Edit instructions' })).toBeNull();
  });
});

describe('provider and model resolution', () => {
  it.each([
    {
      name: 'uses the enabled settings provider when nothing is selected',
      selection: null,
      settings: { settingsProvider: 'claude', providerConfigs: { claude: { enabled: false } } },
      expectedModel: 'sonnet',
      expectedChip: 'Model: Sonnet, effort High',
    },
    {
      name: 'falls back to the settings provider without the model of a disabled selection',
      selection: { providerId: 'claude', model: 'sonnet' },
      settings: { settingsProvider: 'codex', providerConfigs: { claude: { enabled: false } } },
      expectedModel: 'sonnet',
      expectedChip: 'Model: Sonnet, effort High',
    },
    {
      name: 'uses the selected provider and model',
      selection: { providerId: 'codex', model: 'opus' },
      settings: { settingsProvider: 'claude' },
      expectedModel: 'opus',
      expectedChip: 'Model: Opus, effort High',
    },
  ])('$name', async ({ selection, settings, expectedModel, expectedChip }) => {
    const h = await createHarness();
    const codex = registerFakeInlineEditProvider('codex');
    Object.assign(h.plugin.settings, settings);
    h.plugin.getActiveModelSelection = () => selection;
    const result = h.createModal().openAndWait();
    await screen.findByRole('textbox', { name: 'Edit instructions' });
    // Without a saved model the provider's default is resolved once, shown on the chip and sent.
    expect(screen.getByRole('button', { name: expectedChip })).toBeDefined();
    submitInstruction();
    await waitFor(() => expect(codex.sessions[0]?.requests).toHaveLength(1));
    expect(h.backend.sessions).toHaveLength(0);
    expect(codex.sessions[0].requests[0].configuration.model).toBe(expectedModel);
    fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' });
    await expect(result).resolves.toEqual({ decision: 'reject' });
  });
});

/**
 * Holds a provider's start until the test settles it. Like the provider registry, callers share the
 * start in flight, and a call after a failed start begins a new one.
 */
function holdProviderStart(heldProviderId: string) {
  let pending: { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } | null = null;
  const ensureInitialized = ProviderWorkspaceRegistry.ensureInitialized.bind(ProviderWorkspaceRegistry);
  vi.spyOn(ProviderWorkspaceRegistry, 'ensureInitialized').mockImplementation((host, providerId, reason) => {
    if (providerId !== heldProviderId) return ensureInitialized(host, providerId, reason);
    if (!pending) {
      let resolve = (): void => {};
      let reject = (_error: Error): void => {};
      const promise = new Promise<void>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
      pending = { promise, resolve, reject };
    }
    return pending.promise;
  });
  return {
    finish: () => pending?.resolve(),
    fail: (error: Error) => {
      const failed = pending;
      pending = null;
      failed?.reject(error);
    },
  };
}

it('switches provider from the model picker until the first request, then keeps it', async () => {
  const h = await createHarness();
  const saves: Array<() => Promise<void>> = [];
  const mutateSettings = h.plugin.mutateSettings;
  h.plugin.mutateSettings = (mutation) => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const saving = held.then(() => mutateSettings(mutation));
    saves.push(() => { release(); return saving; });
    return saving;
  };
  // GPT's Max effort is known only once the provider has fetched the picked model's metadata.
  let gptMetadataReady = false;
  const codex = registerFakeInlineEditProvider('codex', [{ value: 'gpt', label: 'GPT' }], {
    getReasoningOptions: () => [
      { value: 'low', label: 'Low' },
      { value: 'high', label: 'High' },
      ...(gptMetadataReady ? [{ value: 'max', label: 'Max' }] : []),
    ],
    prepareModelMetadata: async (model) => { gptMetadataReady ||= model === 'gpt'; },
  });
  const result = h.createModal().openAndWait();
  await screen.findByRole('textbox', { name: 'Edit instructions' });
  typeInstruction('Make it formal');
  const codexStart = holdProviderStart('codex');

  try {
    fireEvent.click(screen.getByRole('button', { name: 'Model: Sonnet, effort High' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change model (Sonnet)' }));
    const providers = within(screen.getByRole('dialog', { name: 'Model options' })).getAllByRole('tab');
    expect(providers.map(tab => tab.getAttribute('aria-label'))).toEqual(['claude', 'codex']);
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Provider' })).getByRole('tab', { name: 'codex' }));
    fireEvent.click(screen.getByRole('option', { name: 'GPT' }));
    // The chip shows the pick while its provider starts, and an effort chosen meanwhile is kept.
    await screen.findByRole('button', { name: 'Model: GPT, effort High' });
    fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '0' } });
    await screen.findByRole('button', { name: 'Model: GPT, effort Low' });
    // Enter while the provider starts sends nothing until the edit runs on it.
    fireEvent.keyDown(input(), { key: 'Enter' });
    // Request admission is independent of remembering the low selection.
    await saves[0]();
    expect(h.plugin.settings.inlineEditModel).toEqual({ providerId: 'codex', model: 'gpt', reasoning: 'high' });
    expect([h.backend.sessions, codex.sessions]).toEqual([[], []]);
    codexStart.finish();

    await waitFor(() => expect(codex.sessions[0]?.requests).toHaveLength(1));
    expect(h.backend.sessions).toHaveLength(0);
    expect(codex.sessions[0].requests[0].configuration).toMatchObject({ model: 'gpt', reasoning: 'low' });
    // The instruction typed before the switch survives provider startup.
    expect(codex.sessions[0].requests[0].input[0]).toMatchObject({ text: expect.stringContaining('Make it formal') });
    // Sending the local low pick does not wait for its default to become durable.
    expect(h.plugin.settings.inlineEditModel).toEqual({ providerId: 'codex', model: 'gpt', reasoning: 'high' });
    await saves[1]();
    await waitFor(() => expect(h.plugin.settings.inlineEditModel).toEqual({ providerId: 'codex', model: 'gpt', reasoning: 'low' }));

    // A clarification continues the conversation on its provider, so the picker offers only its models.
    codex.sessions[0].emitText('Which tone?');
    codex.sessions[0].complete();
    await waitFor(() => expect(input().placeholder).toBe('Reply to continue...'));
    fireEvent.click(screen.getByRole('button', { name: 'Model: GPT, effort Low' }));
    const menu = screen.getByRole('dialog', { name: 'Model options' });
    fireEvent.click(within(menu).getByRole('button', { name: 'Change model (GPT)' }));
    expect(within(menu).getAllByRole('option').map(option => option.textContent)).toContain('GPT');
    expect(within(menu).queryAllByRole('tab')).toEqual([]);
    fireEvent.click(within(menu).getByRole('option', { name: 'GPT' }));
    const slider = within(menu).getByRole<HTMLInputElement>('slider', { name: 'Thinking' });
    fireEvent.input(slider, { target: { value: slider.max } });
    expect(slider.getAttribute('aria-valuetext')).toBe('Max');
    fireEvent.keyDown(slider, { key: 'Escape' });
    fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' });
    fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' });
    await expect(result).resolves.toEqual({ decision: 'reject' });
  } finally {
    codexStart.finish();
    await Promise.all(saves.map(save => save()));
  }
});

describe('a submit waiting for a picked provider to start', () => {
  /** Opens an edit with codex registered, whose start is held until the returned controls settle it. */
  async function openWithHeldCodexStart() {
    const h = await createHarness();
    const codex = registerFakeInlineEditProvider('codex', [{ value: 'gpt', label: 'GPT' }]);
    const result = h.createModal().openAndWait();
    await screen.findByRole('textbox', { name: 'Edit instructions' });
    const start = holdProviderStart('codex');
    fireEvent.click(screen.getByRole('button', { name: 'Model: Sonnet, effort High' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change model (Sonnet)' }));
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Provider' })).getByRole('tab', { name: 'codex' }));
    fireEvent.click(screen.getByRole('option', { name: 'GPT' }));
    return { h, codex, result, start };
  }

  it('keeps the expanded picker and slider focus when the picked provider finishes starting', async () => {
    const { start } = await openWithHeldCodexStart();
    const slider = screen.getByRole('slider', { name: 'Thinking' });
    slider.focus();
    start.finish();
    await waitFor(() => expect(input().closest('.claudian-inline-input-container')?.getAttribute('data-provider')).toBe('codex'));
    expect(screen.getByRole('slider', { name: 'Thinking' })).toBe(slider);
    expect(document.activeElement).toBe(slider);
    expect(screen.queryByRole('option', { name: 'GPT' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Change model (GPT)' })).toBeDefined();
  });

  it('rejects a changed document before sending the captured selection to the newly started provider', async () => {
    const { h, codex, result, start } = await openWithHeldCodexStart();
    submitInstruction('Make it formal');
    expect(input().disabled).toBe(true);
    h.editorView.dispatch({ changes: { from: 0, insert: 'Edited ' } });
    start.finish();
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Edit instructions' })).toBeNull());
    await expect(result).resolves.toEqual({ decision: 'reject' });
    expect(h.editorView.state.doc.toString()).toBe('Edited hello world');
    expect([h.backend.sessions, codex.sessions]).toEqual([[], []]);
  });

  it('sends nothing when the picked provider fails to start, and retries it on the next submit', async () => {
    const { h, codex, result, start } = await openWithHeldCodexStart();
    submitInstruction('Make it formal');
    start.fail(new Error('no CLI'));
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('Failed to start the codex provider.'));
    await waitFor(() => expect(input().disabled).toBe(false));
    expect([h.backend.sessions, codex.sessions]).toEqual([[], []]);
    expect(input().value).toBe('Make it formal');

    // The chip keeps the pick, so the retry starts its provider again and runs there.
    expect(screen.getByRole('button', { name: 'Model: GPT, effort High' })).toBeDefined();
    fireEvent.keyDown(input(), { key: 'Enter' });
    start.finish();
    await waitFor(() => expect(codex.sessions[0]?.requests).toHaveLength(1));
    expect(codex.sessions[0].requests[0].configuration).toMatchObject({ model: 'gpt' });
    expect(h.backend.sessions).toHaveLength(0);
    fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' });
    await expect(result).resolves.toEqual({ decision: 'reject' });
  });

  it('sends at once on the current provider when a later pick returns to it', async () => {
    const { h, codex, result } = await openWithHeldCodexStart();
    fireEvent.click(screen.getByRole('button', { name: 'Change model (GPT)' }));
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Provider' })).getByRole('tab', { name: 'claude' }));
    fireEvent.click(screen.getByRole('option', { name: 'Opus' }));
    await screen.findByRole('button', { name: 'Model: Opus, effort High' });
    submitInstruction();
    // The codex start never settles; the edit no longer waits for it.
    await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
    expect(h.backend.sessions[0].requests[0].configuration).toMatchObject({ model: 'opus' });
    expect(codex.sessions).toHaveLength(0);
    fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' });
    await expect(result).resolves.toEqual({ decision: 'reject' });
  });
});

it('shows a model or effort pick on the chip without waiting for it to save as the default', async () => {
  const h = await createHarness();
  const saves: Array<() => void> = [];
  const mutateSettings = h.plugin.mutateSettings;
  h.plugin.mutateSettings = (mutation) => new Promise<void>((resolve) => {
    saves.push(() => { void mutateSettings(mutation).then(resolve); });
  });
  h.createSession().show();
  fireEvent.click(screen.getByRole('button', { name: 'Model: Sonnet, effort High' }));
  fireEvent.click(screen.getByRole('button', { name: 'Change model (Sonnet)' }));
  fireEvent.click(screen.getByRole('option', { name: 'Opus' }));
  await screen.findByRole('button', { name: 'Model: Opus, effort High' });
  fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '0' } });
  await screen.findByRole('button', { name: 'Model: Opus, effort Low' });
  expect(h.plugin.settings.inlineEditModel).toBeNull();
  for (const save of saves) save();
  await waitFor(() => expect(h.plugin.settings.inlineEditModel).toEqual({ providerId: 'claude', model: 'opus', reasoning: 'low' }));
});

it('keeps the provider when a picked model is not uniquely owned by one enabled provider', async () => {
  const h = await createHarness();
  const codex = registerFakeInlineEditProvider('codex', [{ value: 'opus', label: 'Opus' }]);
  const result = h.createModal().openAndWait();
  await screen.findByRole('textbox', { name: 'Edit instructions' });
  fireEvent.click(screen.getByRole('button', { name: 'Model: Sonnet, effort High' }));
  fireEvent.click(screen.getByRole('button', { name: 'Change model (Sonnet)' }));
  fireEvent.click(within(screen.getByRole('tablist', { name: 'Provider' })).getByRole('tab', { name: 'codex' }));
  fireEvent.click(screen.getByRole('option', { name: 'Opus' }));
  // Like a new chat, a model both providers own resolves to neither.
  await waitFor(() => expect(Notice).toHaveBeenCalledWith('Select an available model in Claudian settings.'));
  expect(screen.getByRole('button', { name: 'Model: Sonnet, effort High' })).toBeDefined();
  expect(h.plugin.settings.inlineEditModel).toBeNull();
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(codex.sessions).toHaveLength(0);
  expect(h.backend.sessions[0].requests[0].configuration).toMatchObject({ model: 'sonnet' });
  fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' });
  await expect(result).resolves.toEqual({ decision: 'reject' });
});

it('refreshes file and folder suggestions when the same inline session reopens its popup', async () => {
  const h = await createHarness();
  const stat = { ctime: testDate().getTime(), mtime: testDate().getTime(), size: 1 };
  const oldFile = Object.assign(new TFile(), { path: 'Old.md', name: 'Old.md', stat });
  const oldFolder = Object.assign(new TFolder(), { path: 'OldFolder', name: 'OldFolder' });
  let inventory: Array<TFile | TFolder> = [oldFile, oldFolder];
  h.app.vault.getAllLoadedFiles = () => inventory;
  const session = h.createSession();
  session.show();
  typeInstruction('@OldF');
  expect(await screen.findByRole('option', { name: '@OldFolder/' })).toBeDefined();
  typeInstruction('@');
  const labels = () => within(screen.getByRole('listbox')).getAllByRole('option').map(option => option.textContent).sort();
  expect(labels()).toEqual(['@OldFolder/', 'Old.md']);
  typeInstruction('No trigger');
  expect(screen.getByRole('listbox').hasClass('is-visible')).toBe(false);
  expect(input().hasAttribute('aria-activedescendant')).toBe(false);
  const currentInput = input();
  const newFile = Object.assign(new TFile(), { path: 'New.md', name: 'New.md', stat });
  const newFolder = Object.assign(new TFolder(), { path: 'NewFolder', name: 'NewFolder' });
  inventory = [newFile, oldFolder, newFolder];
  h.app.vault.trigger('delete', oldFile);
  h.app.vault.trigger('create', newFile);
  h.app.vault.trigger('create', newFolder);
  typeInstruction('@');
  expect(input()).toBe(currentInput);
  expect(labels()).toEqual(['@NewFolder/', '@OldFolder/', 'New.md']);
  expect(screen.queryByRole('option', { name: 'Old.md' })).toBeNull();
  expect(h.settled).not.toHaveBeenCalled();
  session.close();
  const later = h.createSession();
  later.show(); typeInstruction('@');
  expect(labels()).toEqual(['@NewFolder/', '@OldFolder/', 'New.md']);
  later.close();
});

it('keeps open inline suggestions anchored after note scroll and viewport resize', async () => {
  const h = await createHarness();
  h.app.vault.getAllLoadedFiles = () => [Object.assign(new TFolder(), { name: 'src', path: 'src' })];
  const session = h.createSession();
  session.show();
  let top = 320;
  let left = 80;
  const measure = vi.spyOn(input(), 'getBoundingClientRect').mockImplementation(() => ({
    top, bottom: top + 28, left, right: left + 300, width: 300, height: 28,
  } as DOMRect));
  typeInstruction('@s');
  const option = await screen.findByRole('option', { name: /src\// });
  const list = screen.getByRole('listbox', { name: 'Input suggestions' });
  expect(list.style.getPropertyValue('--claudian-fixed-dropdown-bottom')).toBe(`${window.innerHeight - top + 8}px`);
  const active = input().getAttribute('aria-activedescendant');
  for (const modifier of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey']) {
    const event = new KeyboardEvent('keydown', { key: 'Tab', [modifier]: true, bubbles: true, cancelable: true });
    input().dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(input().value).toBe('@s');
    expect(screen.getByRole('listbox', { name: 'Input suggestions' })).toBe(list);
    expect(input().getAttribute('aria-activedescendant')).toBe(active);
  }

  measure.mockClear();
  list.scrollTop = 25;
  fireEvent.scroll(list);
  expect(measure).not.toHaveBeenCalled();
  expect(list.scrollTop).toBe(25);
  top = 210;
  fireEvent.scroll(h.editorView.scrollDOM);
  expect(list.style.getPropertyValue('--claudian-fixed-dropdown-bottom')).toBe(`${window.innerHeight - top + 8}px`);
  left = 160;
  fireEvent.resize(window);
  expect(list.style.getPropertyValue('--claudian-fixed-dropdown-left')).toBe('160px');
  expect(input().getAttribute('aria-activedescendant')).toBe(active);
  expect(within(list).getByRole('option', { name: /src\// })).toBe(option);
  expect(await axe(list)).toHaveNoViolations();
  // Hiding and session teardown both release viewport listeners.
  typeInstruction('No trigger');
  measure.mockClear();
  fireEvent.scroll(h.editorView.scrollDOM);
  fireEvent.resize(window);
  expect(measure).not.toHaveBeenCalled();
  typeInstruction('@s');
  await screen.findByRole('option', { name: /src\// });
  fireEvent.keyDown(input(), { key: 'Tab' });
  expect(input().value).toBe('@src/ ');
  expect(list.hasClass('is-visible')).toBe(false);
  session.close();
  measure.mockClear();
  fireEvent.scroll(h.editorView.scrollDOM);
  fireEvent.resize(window);
  expect(measure).not.toHaveBeenCalled();
});

it('shows only the newest clarification when an older render finishes last', async () => {
  const h = await createHarness();
  const renders: Array<() => void> = [];
  vi.mocked(MarkdownRenderer.render).mockImplementation((_app, markdown, element) => {
    (element as HTMLElement).textContent = markdown;
    return new Promise<void>(resolve => renders.push(resolve));
  });
  h.createSession().show();
  submitInstruction('Improve');
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.backend.sessions[0].emitText('First question?');
  h.backend.sessions[0].complete();
  await waitFor(() => expect(renders).toHaveLength(1));
  submitInstruction('Formal');
  await waitFor(() => expect(h.backend.sessions[0].requests).toHaveLength(2));
  h.backend.sessions[0].emitText('Second question?');
  h.backend.sessions[0].complete();
  await waitFor(() => expect(renders).toHaveLength(2));
  expect(MarkdownRenderer.render).toHaveBeenLastCalledWith(
    h.app, 'Second question?', expect.any(HTMLElement), h.notePath, expect.any(Component),
  );

  const container = input().closest('.claudian-inline-input-container') as HTMLElement;
  renders[1]();
  await within(container).findByText('Second question?');
  renders[0]();
  await new Promise(resolve => window.setTimeout(resolve, 0));
  expect(within(container).getByText('Second question?')).toBeDefined();
  expect(within(container).queryByText('First question?')).toBeNull();
});

it.each(['replacement', 'insertion'] as const)(
  'previews the selected source as deleted and a %s reply as inserted Markdown', async wrapper => {
  const h = await createHarness();
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, element) => {
    (element as HTMLElement).textContent = markdown;
  });
  h.createSession().show();
  // A selection is always replaced on accept, whichever wrapper the model chose, so the preview must show that.
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.backend.sessions[0].emitText(`<${wrapper}>Hi</${wrapper}>`);
  h.backend.sessions[0].complete();
  await screen.findByRole('button', { name: 'Accept inline edit' });
  const preview = screen.getByRole('toolbar', { name: 'Inline edit actions' }).parentElement!;
  await waitFor(() => expect(Array.from(preview.querySelectorAll('.claudian-diff-block'), block => [
    block.classList.contains('claudian-diff-del') ? 'delete' : block.classList.contains('claudian-diff-ins') ? 'insert' : 'equal',
    block.textContent,
  ])).toEqual([['delete', 'hello'], ['insert', 'Hi']]));
  // The previewed source is hidden from the editor until the edit settles; the composer stays above it.
  const composer = input().closest('.claudian-inline-input-container')!;
  expect(h.editorView.contentDOM.textContent).toBe(`${composer.textContent}${preview.textContent} world`);
});

it('highlights only the changed characters and words inside rendered changed blocks', async () => {
  const h = await createHarness();
  // Raw HTML renders as itself, so the fixture states the rendered blocks the highlighting walks.
  const before = [
    '<p>配套：协作、权限、自动化</p>',
    '<p>今天天气很好<strong>我们</strong>去公园散步</p>',
    '<p>Keep <strong>this</strong> paragraph as is</p>',
    '<p>Draft</p>',
    '<p>Plan<br>Ship <span class="math math-inline">a</span> fast builds</p>',
    '<p>Add a clause</p>',
    '',
  ].join('\n');
  const after = [
    '<p>配套：协作、授权、自动化</p>',
    '<p>今天天气很坏他们去公园散步</p>',
    '<p>Keep <strong>this</strong> paragraph as is</p>',
    '<p>Final</p>',
    '<p>Plan<br>Ship <span class="math math-inline">b</span> faster builds</p>',
    '<p>Add a clause here</p>',
    '<p>Brand new paragraph</p>',
    '',
  ].join('\n');
  h.editorView.dispatch({ changes: { from: 0, to: h.editorView.state.doc.length, insert: before } });
  const end = h.editorView.state.doc.lineAt(h.editorView.state.doc.length);
  h.editor.getSelection = () => before;
  h.editor.getCursor = (which = 'head') => which === 'from' ? { line: 0, ch: 0 } : { line: end.number - 1, ch: end.length };
  vi.mocked(MarkdownRenderer.render).mockImplementation(renderObsidianHTML);
  new InlineEditSession(h.app, h.plugin, h.component, h.editorView, h.editor,
    { mode: 'selection', selectedText: before }, h.notePath, h.settled, { providerId: 'claude' }).show();
  await showReplacementPreview(h, after);
  const preview = screen.getByRole('toolbar', { name: 'Inline edit actions' }).parentElement!;
  const marks = (block: string, mark: string) => Array.from(
    preview.querySelectorAll(`.claudian-diff-block.${block} p`),
    p => Array.from(p.querySelectorAll(`.${mark}`), span => span.textContent),
  );

  await waitFor(() => expect(marks('claudian-diff-del', 'claudian-diff-inline-delete')).toEqual([
    ['限'],
    // A change across the bold boundary is marked on each side of it.
    ['好', '我'],
    [],
    // A rewrite with nothing in common is marked whole, or it would read like the unchanged blocks around it.
    ['Draft'],
    // Math is not compared, and offsets after it and a soft line break still land on the changed word.
    ['fast'],
    // Words added to a block leave its old side unmarked.
    [],
  ]));
  expect(marks('claudian-diff-ins', 'claudian-diff-inline-insert')).toEqual([
    ['授'], ['坏他'], [], ['Final'], ['faster'], [' here'], ['Brand new paragraph'],
  ]);
  // Marking keeps the rendered text and formatting intact.
  expect(Array.from(preview.querySelectorAll('.claudian-diff-block p'), p => p.textContent)).toEqual([
    '配套：协作、权限、自动化', '今天天气很好我们去公园散步', 'Keep this paragraph as is', 'Draft', 'PlanShip a fast builds',
    'Add a clause',
    '配套：协作、授权、自动化', '今天天气很坏他们去公园散步', 'Keep this paragraph as is', 'Final', 'PlanShip b faster builds',
    'Add a clause here', 'Brand new paragraph',
  ]);
  expect(preview.querySelector('.claudian-diff-del strong')?.textContent).toBe('我们');
  expect(preview.querySelector('.claudian-diff-del strong .claudian-diff-inline-delete')?.textContent).toBe('我');
});

it('releases Markdown resources when clarification previews are replaced and the edit closes', async () => {
  const h = await createHarness();
  const released: string[] = [];
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, element, _path, component) => {
    component.register(() => released.push(markdown));
    (element as HTMLElement).textContent = markdown;
  });
  const session = h.createSession();
  session.show();
  submitInstruction('Improve');
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.backend.sessions[0].emitText('First question?');
  h.backend.sessions[0].complete();
  await screen.findByText('First question?');
  expect(released).toEqual([]);
  submitInstruction('Formal');
  await waitFor(() => expect(h.backend.sessions[0].requests).toHaveLength(2));
  h.backend.sessions[0].emitText('Second question?');
  h.backend.sessions[0].complete();
  await screen.findByText('Second question?');
  expect(released).toEqual(['First question?']);
  session.close();
  expect(released).toEqual(['First question?', 'Second question?']);
  expect(screen.queryByRole('textbox', { name: 'Edit instructions' })).toBeNull();
});

it('releases late Markdown registrations after a preview is rejected', async () => {
  const h = await createHarness();
  const released = vi.fn();
  const childReleased = vi.fn();
  let finishRender!: () => void;
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, _markdown, _element, _path, component) => {
    await new Promise<void>(resolve => { finishRender = resolve; });
    component.register(released);
    const child = new Component();
    child.register(childReleased);
    component.addChild(child);
  });
  const session = h.createSession();
  session.show();
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.backend.sessions[0].emitText('Which tone?');
  h.backend.sessions[0].complete();
  await waitFor(() => expect(finishRender).toBeDefined());
  session.reject();
  finishRender();
  await waitFor(() => expect(released).toHaveBeenCalledTimes(1));
  expect(childReleased).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Which tone?')).toBeNull();
});

it('releases both Markdown diff documents when review is rejected', async () => {
  const h = await createHarness();
  const released: string[] = [];
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, element, _path, component) => {
    component.register(() => released.push(markdown));
    (element as HTMLElement).textContent = markdown;
  });
  const session = h.createSession();
  session.show();
  await showReplacementPreview(h, 'Hi');
  await screen.findByText('Hi');
  expect(released).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Reject inline edit' }));
  expect(released).toEqual(['hello', 'Hi']);
  expect(screen.queryByRole('toolbar', { name: 'Inline edit actions' })).toBeNull();
});

it('keeps the floating model menu inside the viewport near the top and after scrolling', async () => {
  const h = await createHarness();
  h.createSession().show();
  const chip = screen.getByRole('button', { name: 'Model: Sonnet, effort High' });
  const menu = document.querySelector<HTMLElement>('.claudian-model-popover')!;
  let chipTop = 24;
  const bounds = () => {
    const cap = Number.parseFloat(menu.style.getPropertyValue('--claudian-toolbar-popover-max-height')) || 196;
    const height = Math.min(196, cap);
    const topValue = menu.style.getPropertyValue('--claudian-toolbar-popover-top');
    const top = topValue && topValue !== 'auto' ? Number.parseFloat(topValue)
      : window.innerHeight - Number.parseFloat(menu.style.getPropertyValue('--claudian-toolbar-popover-bottom')) - height;
    return { top, bottom: top + height };
  };
  const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 100, right: 200, width: 100, height } as DOMRect);
  vi.spyOn(chip, 'getBoundingClientRect').mockImplementation(() => rect(chipTop, 28));
  const measureMenu = vi.spyOn(menu, 'getBoundingClientRect').mockImplementation(() => rect(0, menu.hidden ? 0 : 196));
  fireEvent.click(chip);
  expect(screen.getByRole('dialog', { name: 'Model options' })).toBe(menu);
  expect(bounds().top).toBeGreaterThanOrEqual(8);
  expect(bounds().bottom).toBeLessThanOrEqual(window.innerHeight - 8);
  expect(menu.style.getPropertyValue('--claudian-toolbar-popover-top')).toBe('60px');
  expect(menu.style.getPropertyValue('--claudian-toolbar-popover-bottom')).toBe('auto');
  expect(chip.getAttribute('data-menu-placement')).toBe('below');
  const limitBelow = window.innerHeight - 52 - 8 - 8;
  expect(menu.style.getPropertyValue('--claudian-toolbar-popover-max-height')).toBe(`${limitBelow}px`);
  expect((await axe(menu)).violations).toEqual([]);
  fireEvent.click(within(menu).getByRole('button', { name: 'Change model (Sonnet)' }));
  fireEvent.click(within(menu).getByRole('option', { name: 'Opus' }));
  await waitFor(() => expect(h.plugin.settings.inlineEditModel?.model).toBe('opus'));
  measureMenu.mockClear();
  const placement = menu.style.cssText;
  fireEvent.scroll(within(menu).getByRole('slider', { name: 'Thinking' }));
  expect(measureMenu).not.toHaveBeenCalled();
  expect(menu.style.cssText).toBe(placement);
  chipTop = window.innerHeight - 60;
  fireEvent.scroll(window);
  expect(measureMenu).toHaveBeenCalledTimes(1);
  expect(menu.style.getPropertyValue('--claudian-toolbar-popover-top')).toBe('auto');
  expect(menu.style.getPropertyValue('--claudian-toolbar-popover-bottom')).toBe('68px');
  expect(chip.hasAttribute('data-menu-placement')).toBe(false);
  const viewport = window.innerHeight;
  window.innerHeight = 120;
  try {
    chipTop = 24;
    fireEvent.resize(window);
    expect(menu.style.getPropertyValue('--claudian-toolbar-popover-max-height')).toBe('52px');
    expect(bounds().top).toBeGreaterThanOrEqual(8);
    expect(bounds().bottom).toBeLessThanOrEqual(window.innerHeight - 8);
  } finally {
    window.innerHeight = viewport;
  }
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(within(menu).queryByRole('slider')).toBeNull();
  expect(menu.hidden).toBe(false);
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(menu.hidden).toBe(true);
  expect(document.activeElement).toBe(chip);
});

it.each([
  'Use `</replacement>` literally in XML.',
  'Document <replacement>old</replacement> and <insertion>new</insertion>.',
])('applies the complete raw replacement containing wrapper text: %s', async replacement => {
  const h = await createHarness();
  h.createSession().show();
  const accept = await showReplacementPreview(h, replacement);
  expect(h.backend.sessions[0].requests[0].configuration.systemInstructions).toMatchObject({
    instructions: expect.stringContaining('with no explanation outside the tag'),
  });
  expect((await axe(screen.getByRole('toolbar', { name: 'Inline edit actions' }))).violations).toEqual([]);
  fireEvent.click(accept);
  expect(h.editorView.state.doc.toString()).toBe(`${replacement} world`);
  expect(h.settled).toHaveBeenCalledWith({ decision: 'accept', editedText: replacement });
});

it.each([false, true].flatMap(alreadyOpen => [
  { alreadyOpen, target: 'target#Overview', label: 'Target', path: 'target', samePage: false },
  { alreadyOpen, target: '#Overview', label: 'Overview', path: '', samePage: true },
  { alreadyOpen, target: '#^quote-of-the-day', label: 'Quote', path: '', samePage: true },
]))('opens inline-code $target from the edited note context (already open: $alreadyOpen)', async ({ alreadyOpen, target, label, path, samePage }) => {
  const h = await createHarness();
  const sourcePath = 'Section/note.md';
  const file = Object.assign(new TFile(), { path: samePage ? sourcePath : 'Section/target.md', basename: samePage ? 'note' : 'target' });
  h.app.vault.getAbstractFileByPath = vi.fn((path: string) => path === sourcePath ? file : null);
  const leaf = Object.assign(new WorkspaceLeaf(), { getRoot: () => ({}), getViewState: () => ({ type: 'markdown', state: { file: file.path } }), setEphemeralState: vi.fn() });
  const unrelated = Object.assign(new WorkspaceLeaf(), { getRoot: () => ({}), getViewState: () => ({ type: 'markdown', state: { file: 'Elsewhere/target.md' } }), setEphemeralState: vi.fn() });
  h.app.metadataCache.getFirstLinkpathDest = vi.fn((_path: string, source: string) => source === sourcePath ? file : Object.assign(new TFile(), { path: 'Elsewhere/target.md' }));
  Object.assign(h.app.workspace, {
    iterateAllLeaves: (visit: (entry: typeof leaf) => void) => [unrelated, ...(alreadyOpen ? [leaf] : [])].forEach(visit),
    revealLeaf: vi.fn().mockResolvedValue(undefined),
    openLinkText: vi.fn().mockResolvedValue(undefined),
  } satisfies Partial<typeof h.app.workspace>);
  const rendered: string[] = [];
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, element) => {
    rendered.push(markdown);
    const code = element.createEl('code');
    code.textContent = `[[${target}|${label}]]`;
  });
  const session = new InlineEditSession(h.app, h.plugin, h.component, h.editorView, h.editor,
    { mode: 'selection', selectedText: 'hello' }, sourcePath, h.settled, { providerId: 'claude' });
  try {
    session.show();
    submitInstruction();
    await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
    h.backend.sessions[0].emitText(`Check \`[[${target}|${label}]]\`.`);
    h.backend.sessions[0].complete();
    const link = await screen.findByRole('link', { name: label });
    expect(rendered).toEqual([`Check \`[[${target}|${label}]]\`.`]);
    // Keep jsdom navigation out of the host-boundary assertion.
    link.addEventListener('click', event => event.preventDefault());
    fireEvent.click(link);
    await waitFor(() => expect(alreadyOpen ? h.app.workspace.revealLeaf : h.app.workspace.openLinkText).toHaveBeenCalledTimes(1));
    expect(vi.mocked(h.app.workspace.revealLeaf).mock.calls).toEqual(alreadyOpen ? [[leaf]] : []);
    expect(leaf.setEphemeralState.mock.calls).toEqual(alreadyOpen ? [[{ focus: true, subpath: target.slice(path.length) }]] : []);
    expect(vi.mocked(h.app.workspace.openLinkText).mock.calls).toEqual(alreadyOpen ? [] : [[target, sourcePath, 'tab']]);
    const destinationReads = samePage ? vi.mocked(h.app.vault.getAbstractFileByPath).mock.calls
      : vi.mocked(h.app.metadataCache.getFirstLinkpathDest).mock.calls;
    expect(destinationReads).toContainEqual(samePage ? [sourcePath] : [path, sourcePath]);
    expect(await axe(link)).toHaveNoViolations();
    session.close();
    fireEvent.click(link);
    expect(alreadyOpen ? h.app.workspace.revealLeaf : h.app.workspace.openLinkText).toHaveBeenCalledTimes(1);
  } finally { session.close(); }
});
