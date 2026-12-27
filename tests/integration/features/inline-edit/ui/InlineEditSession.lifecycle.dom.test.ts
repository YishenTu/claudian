/** @vitest-environment jsdom */
import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap, WidgetType } from '@codemirror/view';
import { axe } from '@test/helpers/accessibility';
import { installBrowserHighlights } from '@test/helpers/BrowserHighlights';
import {
  createInlineEditHarness as createHarness,
  disposeInlineEditHarnesses,
  instructionInput as input,
  showReplacementPreview,
  submitInstruction,
  typeInstruction,
} from '@test/helpers/features/inline-edit/InlineEditDOMHarness';
import { createObsidianEditor } from '@test/helpers/ObsidianEditor';
import { testDate } from '@test/helpers/testClock';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { MarkdownView, WorkspaceLeaf } from 'obsidian';
import { MarkdownRenderer, Notice, TFile, TFolder } from 'obsidian';
import type { Mock } from 'vitest';

import { buildCursorContext } from '@/core/prompt/editorContext';
import type { ProviderCommandCatalog } from '@/core/providers/commands/ProviderCommandCatalog';
import type { ProviderCommandEntry } from '@/core/providers/commands/ProviderCommandEntry';
import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { InlineEditModal } from '@/features/inline-edit/ui/InlineEditModal';

afterEach(async () => {
  vi.useRealTimers();
  await disposeInlineEditHarnesses();
  vi.clearAllMocks();
});

it('removes completion menus when inline edit is rejected after selection changes', async () => {
  const h = await createHarness();
  const sentinel = vi.fn();
  const sentinelRef = h.app.vault.on('create', sentinel);
  onTestFinished(() => h.app.vault.offref(sentinelRef));
  const on = vi.spyOn(h.app.vault, 'on');
  const offref = vi.spyOn(h.app.vault, 'offref');
  const oldFolder = Object.assign(new TFolder(), { name: 'OldFolder', path: 'OldFolder' });
  let inventory: TFolder[] = [oldFolder];
  h.app.vault.getAllLoadedFiles = () => inventory;
  const session = h.createSession();
  expect(on).not.toHaveBeenCalled();
  session.show();
  expect(on.mock.calls.map(([name]) => name)).toEqual(['create', 'delete', 'rename']);
  const refs = on.mock.results.map(result => result.value);
  expect(await axe(input().parentElement!)).toHaveNoViolations();
  const oldInput = input();
  typeInstruction('@');
  expect(screen.getByRole('listbox')).toBeDefined();
  h.changeSelection();
  expect(input()).not.toBe(oldInput);
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(on).toHaveBeenCalledTimes(3);
  const newFolder = Object.assign(new TFolder(), { name: 'NewFolder', path: 'NewFolder' });
  inventory = [oldFolder, newFolder];
  h.app.vault.trigger('create', newFolder);
  typeInstruction('@');
  expect(within(screen.getByRole('listbox')).getAllByRole('option').map(option => option.textContent).sort())
    .toEqual(['@NewFolder/', '@OldFolder/']);
  session.reject();
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(offref.mock.calls).toEqual(refs.map(ref => [ref]));
  session.close(); session.close();
  expect(offref).toHaveBeenCalledTimes(3);
  h.app.vault.trigger('create', newFolder);
  expect(sentinel).toHaveBeenCalledTimes(2);
});

it('leaves only the native selection once a rejected edit returns focus to the editor', async () => {
  const highlights = installBrowserHighlights();
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const h = await createHarness();
  const session = h.createSession();
  session.show();
  await waitFor(() => expect(highlights.get('claudian-selection')?.ranges.map(String)).toEqual(['hello']));

  session.reject();
  expect(h.editorView.hasFocus).toBe(true);
  expect(highlights.has('claudian-selection')).toBe(false);
});

it('stops highlighting the original text while its replacement is under review', async () => {
  const highlights = installBrowserHighlights();
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const h = await createHarness();
  h.createSession().show();
  await waitFor(() => expect(highlights.get('claudian-selection')?.ranges.map(String)).toEqual(['hello']));

  await showReplacementPreview(h);
  expect(highlights.has('claudian-selection')).toBe(false);
});

it('settles inline editing and releases provider work when its editor is destroyed', async () => {
  const h = await createHarness();
  const on = vi.spyOn(h.app.vault, 'on');
  const offref = vi.spyOn(h.app.vault, 'offref');
  h.createSession().show();
  expect(on).toHaveBeenCalledTimes(3);
  const refs = on.mock.results.map(result => result.value);
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.editorView.destroy();
  expect(offref.mock.calls).toEqual(refs.map(ref => [ref]));
  expect(h.backend.sessions[0].getSnapshot().status).toBe('disposed');
  expect(h.settled.mock.calls).toEqual([[{ decision: 'reject' }]]);
});

it('mounts another inline edit after the reused editor receives a fresh note state', async () => {
  const h = await createHarness();
  const first = h.createSession();
  first.show();
  expect(input()).toBeDefined();
  first.reject();

  h.editorView.setState(EditorState.create({ doc: 'hello world' }));
  const second = h.createSession();
  try {
    second.show();
    expect(input()).toBeDefined();
    typeInstruction('Improve this note');
    expect(input().value).toBe('Improve this note');
  } finally {
    second.close();
  }
});

it('retains clarification when CodeMirror releases and later recreates the input widget', async () => {
  const h = await createHarness();
  const session = h.createSession();
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, element) => {
    (element as HTMLElement).textContent = markdown;
  });
  session.show();
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  // WidgetType.destroy/toDOM are CodeMirror's viewport resource callbacks.
  const oldContainer = input().closest<HTMLElement>('.claudian-inline-input-container')!;
  session.destroyInputDOM(oldContainer);
  oldContainer.remove();
  h.backend.sessions[0].emitText('Which tone?');
  h.backend.sessions[0].complete();
  await new Promise(resolve => window.setTimeout(resolve, 0));
  const restored = document.body.appendChild(session.createInputDOM());
  await within(restored).findByText('Which tone?');
  const restoredInput = within(restored).getByRole('textbox', { name: 'Edit instructions' }) as HTMLInputElement;
  expect(restoredInput.value).toBe('');
  expect(restoredInput.placeholder).toBe('Reply to continue...');
  expect(h.settled.mock.calls).toEqual([]);
  fireEvent.input(restoredInput, { target: { value: 'Formal' } });
  fireEvent.keyDown(restoredInput, { key: 'Enter' });
  await waitFor(() => expect(h.backend.sessions[0].requests).toHaveLength(2));
});

it('restarts from the editor context after a clarification reply fails', async () => {
  const h = await createHarness();
  h.createSession().show();
  submitInstruction('Improve');
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  h.backend.sessions[0].emitText('Which tone?');
  h.backend.sessions[0].complete();
  await waitFor(() => expect(input().placeholder).toBe('Reply to continue...'));

  submitInstruction('Formal');
  await waitFor(() => expect(h.backend.sessions[0].requests).toHaveLength(2));
  h.backend.sessions[0].fail('provider crashed');
  await waitFor(() => expect(input().disabled).toBe(false));

  // The failed conversation is gone, so the retry carries the selection again.
  submitInstruction('Formal');
  await waitFor(() => expect(h.backend.sessions[1]?.requests).toHaveLength(1));
  expect(h.backend.sessions[1].requests[0].input[0]).toMatchObject({ text: expect.stringContaining('<editor_selection') });
  expect(h.settled).not.toHaveBeenCalled();
});

it.each(['plugin unload', 'editor destruction', 'second invocation'] as const)(
  'settles pending initialization on %s and never publishes a late input', async reason => {
    const h = await createHarness();
    let initialized = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    ProviderWorkspaceRegistry.register('claude', {
      async initialize() { initialized = true; await gate; return {}; },
    });
    const result = h.createModal().openAndWait();
    await waitFor(() => expect(initialized).toBe(true));
    if (reason === 'plugin unload') h.owner.dispose();
    else if (reason === 'editor destruction') h.editorView.destroy();
    else await h.createModal().openAndWait();
    await expect(result).resolves.toEqual({ decision: 'reject' });
    release();
    await ProviderWorkspaceRegistry.ensureInitialized(h.plugin.providerHost, 'claude');
    expect(screen.queryByRole('textbox', { name: 'Edit instructions' })).toBeNull();
    expect(h.backend.sessions).toHaveLength(0);
  },
);

it.each(['cursor', 'selection'] as const)('rejects changed %s context during provider startup', async mode => {
  const h = await createHarness();
  const sourceDoc = h.editorView.state.doc;
  const context = mode === 'cursor'
    ? { mode, cursorContext: buildCursorContext(line => sourceDoc.line(line + 1).text, sourceDoc.lines, 0, 5) }
    : { mode, selectedText: 'hello' };
  let initialized = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  ProviderWorkspaceRegistry.register('claude', {
    async initialize() { initialized = true; await gate; return {}; },
  });
  const modal = new InlineEditModal(
    h.app, h.plugin, h.component, h.editor, Object.assign(new MarkdownView(new WorkspaceLeaf()), { editor: h.editor }), context, h.notePath, h.owner,
  );
  const settled = vi.fn();
  const result = modal.openAndWait().then(settled);
  await waitFor(() => expect(initialized).toBe(true));
  h.editorView.dispatch({ changes: { from: 0, insert: 'PREFIX ' } });
  release();
  await waitFor(() => expect(settled).toHaveBeenCalledWith({ decision: 'reject' }));
  await result;
  expect(Notice).toHaveBeenCalledWith(STALE_SOURCE_NOTICE);
  expect(h.backend.sessions).toHaveLength(0);
  expect(h.editorView.state.doc.toString()).toBe('PREFIX hello world');
  // Establish the same modal still opens a usable editor when its source stays unchanged.
  const retry = h.createModal().openAndWait();
  const field = await screen.findByRole('textbox', { name: 'Edit instructions' });
  expect(await axe(field.closest('.claudian-inline-input-container')!)).toHaveNoViolations();
  h.owner.dispose();
  await expect(retry).resolves.toEqual({ decision: 'reject' });
});

it('closes a visible edit on plugin unload without refocusing its editor', async () => {
  const h = await createHarness();
  const on = vi.spyOn(h.app.vault, 'on');
  const offref = vi.spyOn(h.app.vault, 'offref');
  const result = h.createModal().openAndWait();
  await screen.findByRole('textbox', { name: 'Edit instructions' });
  expect(on).toHaveBeenCalledTimes(3);
  const refs = on.mock.results.map(result => result.value);
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  const outside = document.body.appendChild(document.createElement('button'));
  outside.focus();
  h.owner.dispose();
  await expect(result).resolves.toEqual({ decision: 'reject' });
  expect(offref.mock.calls).toEqual(refs.map(ref => [ref]));
  expect(h.backend.sessions[0].getSnapshot().status).toBe('disposed');
  expect(document.activeElement).toBe(outside);
  expect(screen.queryByRole('textbox', { name: 'Edit instructions' })).toBeNull();
  await expect(h.createModal().openAndWait()).resolves.toEqual({ decision: 'reject' });
});

it.each([
  { action: 'Accept', keyboard: false },
  { action: 'Accept', keyboard: true },
  { action: 'Reject', keyboard: true },
] as const)('settles the preview through $action (keyboard: $keyboard)', async ({ action, keyboard }) => {
  const h = await createHarness();
  const on = vi.spyOn(h.app.vault, 'on');
  const offref = vi.spyOn(h.app.vault, 'offref');
  const result = h.createModal().openAndWait();
  await screen.findByRole('textbox', { name: 'Edit instructions' });
  expect(on).toHaveBeenCalledTimes(3);
  const refs = on.mock.results.map(result => result.value);
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.backend.sessions[0].emitText('<replacement>Hi</replacement>');
  h.backend.sessions[0].complete();
  const control = await screen.findByRole('button', { name: `${action} inline edit` });
  expect(h.editorView.state.doc.toString()).toBe('hello world');
  expect(screen.getByRole('toolbar', { name: 'Inline edit actions' }).textContent).toContain('−1+1lines');
  expect(await axe(screen.getByRole('toolbar', { name: 'Inline edit actions' }))).toHaveNoViolations();
  let nativeActivationAllowed = true;
  if (keyboard) {
    control.focus();
    // jsdom does not synthesize a native button's click after Enter.
    nativeActivationAllowed = fireEvent.keyDown(control, { key: 'Enter' });
  }
  expect(nativeActivationAllowed).toBe(true);
  fireEvent.click(control);
  await expect(result).resolves.toEqual(action === 'Accept'
    ? { decision: 'accept', editedText: 'Hi' }
    : { decision: 'reject' });
  expect(h.editorView.state.doc.toString()).toBe(action === 'Accept' ? 'Hi world' : 'hello world');
  expect(h.backend.sessions[0].getSnapshot().status).toBe('disposed');
  expect(offref.mock.calls).toEqual(refs.map(ref => [ref]));
});

it('opens the model menu outside the clipped editor widget, above its chip, and removes it with the edit', async () => {
  const h = await createHarness();
  const session = h.createSession();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  session.show();
  const chip = screen.getByRole('button', { name: 'Model: Sonnet, effort High' });
  chip.getBoundingClientRect = () => DOMRect.fromRect({ x: 300, y: 200, width: 120, height: 24 });
  fireEvent.click(chip);
  const menu = screen.getByRole('dialog', { name: 'Model options' });
  // Obsidian gives editor widgets paint containment, which clips anything inside them that overflows.
  expect(input().closest('.claudian-inline-input-container')!.contains(menu)).toBe(false);
  // Fixed above the chip: the menu's bottom edge sits 8px over the chip's top.
  expect(menu.style.getPropertyValue('--claudian-toolbar-popover-bottom')).toBe(`${window.innerHeight - 200 + 8}px`);
  // Run the delayed composer focus while the menu is open.
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  expect(screen.getByRole('dialog', { name: 'Model options' })).toBe(menu);
  expect(menu.contains(document.activeElement)).toBe(true);
  expect(await axe(menu)).toHaveNoViolations();

  // Escape closes the menu first and leaves the edit open.
  fireEvent.keyDown(screen.getByRole('slider'), { key: 'Escape' });
  fireEvent.keyDown(screen.getByRole('option', { name: 'Sonnet' }), { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: 'Model options' })).toBeNull();
  expect(h.settled).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(chip);

  fireEvent.click(chip);
  fireEvent.click(screen.getByRole('button', { name: 'Change model (Sonnet)' }));
  fireEvent.click(screen.getByRole('option', { name: 'Opus' }));
  await screen.findByRole('button', { name: 'Model: Opus, effort High' });
  expect(screen.getByRole('dialog', { name: 'Model options' })).toBeDefined();
  session.reject();
  // Closing the edit with the menu open must not leave it behind outside the editor.
  expect(menu.isConnected).toBe(false);
  expect(screen.queryByRole('option', { name: 'Opus' })).toBeNull();
});

it('saves the model and effort chosen on its composer chip as the inline edit default', async () => {
  const h = await createHarness();
  h.createSession().show();
  expect(await axe(input().closest('.claudian-inline-input-container')!)).toHaveNoViolations();
  fireEvent.click(screen.getByRole('button', { name: 'Model: Sonnet, effort High' }));
  fireEvent.click(screen.getByRole('button', { name: 'Change model (Sonnet)' }));
  fireEvent.click(screen.getByRole('option', { name: 'Opus' }));
  await screen.findByRole('button', { name: 'Model: Opus, effort High' });
  fireEvent.change(screen.getByRole('slider', { name: 'Thinking' }), { target: { value: '0' } });
  await screen.findByRole('button', { name: 'Model: Opus, effort Low' });
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(h.backend.sessions[0].requests[0].configuration).toMatchObject({ model: 'opus', reasoning: 'low' });
  // A running request hides the chip, so its choices cannot change mid-request.
  expect(screen.getByRole('button', { name: 'Model: Opus, effort Low' }).closest('.claudian-hidden')).not.toBeNull();
  // The chat's own selection is untouched.
  await waitFor(() => expect(h.plugin.settings).toMatchObject({
    model: 'sonnet',
    effortLevel: 'high',
    inlineEditModel: { providerId: 'claude', model: 'opus', reasoning: 'low' },
  }));
  expect((await h.settingsStorage.load()).inlineEditModel).toEqual({ providerId: 'claude', model: 'opus', reasoning: 'low' });
});

it('runs a new edit with the model and effort its chip shows when nothing is chosen or saved', async () => {
  const h = await createHarness();
  void h.createModal().openAndWait();
  // The chip resolves the provider's saved model and effort; the request must use exactly those.
  await screen.findByRole('button', { name: 'Model: Sonnet, effort High' });
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  expect(h.backend.sessions[0].requests[0].configuration).toMatchObject({ model: 'sonnet', reasoning: 'high' });
});

it.each([
  { saved: { providerId: 'claude', model: 'opus', reasoning: 'low' }, chip: 'Model: Opus, effort Low', model: 'opus', reasoning: 'low' },
  // An unavailable saved model falls back to the chat selection. The provider's saved effort, not its
  // default, is what the chip shows, and it is sent explicitly: some providers omit an unset effort.
  { saved: { providerId: 'claude', model: 'retired' }, chip: 'Model: Sonnet, effort Low', model: 'sonnet', reasoning: 'low' },
])('starts a new edit from the saved inline default ($saved.model) or else the chat selection', async ({ saved, chip, model, reasoning }) => {
  const h = await createHarness();
  await h.plugin.mutateSettings(settings => { settings.effortLevel = 'low'; settings.inlineEditModel = saved; });
  h.plugin.getActiveModelSelection = () => ({ providerId: 'claude', model: 'sonnet' });
  void h.createModal().openAndWait();
  await screen.findByRole('button', { name: chip });
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.requests).toHaveLength(1));
  const { configuration } = h.backend.sessions[0].requests[0];
  expect(configuration.model).toBe(model);
  expect(configuration.reasoning).toBe(reasoning);
});

it.each([
  { key: 'Enter', from: 'where focus lands after generation' },
  { key: 'Escape', from: 'where focus lands after generation' },
  { key: 'Enter', from: 'the note editor' },
  { key: 'Escape', from: 'the note editor' },
] as const)('settles the preview with $key pressed in $from', async ({ key, from }) => {
  const h = await createHarness();
  const result = h.createModal().openAndWait();
  await screen.findByRole('textbox', { name: 'Edit instructions' });
  await showReplacementPreview(h);
  if (from === 'the note editor') h.editorView.contentDOM.focus();
  // CodeMirror would insert a newline on Enter, so the decision must be taken before it sees the key.
  const reachedEditor = vi.fn();
  h.editorView.contentDOM.addEventListener('keydown', reachedEditor);
  fireEvent.keyDown(document.activeElement ?? document.body, { key });
  expect(reachedEditor).not.toHaveBeenCalled();
  await expect(result).resolves.toEqual(key === 'Enter'
    ? { decision: 'accept', editedText: 'Hi' }
    : { decision: 'reject' });
  expect(h.editorView.state.doc.toString()).toBe(key === 'Enter' ? 'Hi world' : 'hello world');
});

it('continues provider execution when vault mentions cannot load and reports one notice', async () => {
  const h = await createHarness();
  h.app.vault.getFiles = () => { throw new Error('vault unavailable'); };
  h.createSession().show();
  submitInstruction('Improve @missing');
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  expect((Notice as unknown as Mock).mock.calls).toEqual([
    ['Failed to load vault files. Vault @-mentions may be unavailable.'],
  ]);
});

it('reads the vault only once an instruction needs a mention', async () => {
  const h = await createHarness();
  const getFiles = vi.fn(() => { throw new Error('vault unavailable'); });
  h.app.vault.getFiles = getFiles;
  const getAllLoadedFiles = vi.spyOn(h.app.vault, 'getAllLoadedFiles');
  h.createSession().show();
  // Bounds a background enumeration queued during open.
  await new Promise(resolve => window.setTimeout(resolve, 0));
  submitInstruction('Make this clearer');
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  expect(getFiles).not.toHaveBeenCalled();
  expect(getAllLoadedFiles).not.toHaveBeenCalled();
  expect(Notice).not.toHaveBeenCalled();
});

describe('Vault paths that resemble environment variables', () => {
  const variable = 'CLAUDIAN_INLINE_MENTION_VAR';
  const percentPath = `notes/a%${variable}%b.md`;
  const dollarPath = `notes/$${variable}.md`;
  let previous: string | undefined;

  beforeEach(() => {
    previous = process.env[variable];
    process.env[variable] = 'expanded';
  });

  afterEach(() => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  });

  function withVaultFiles(h: Awaited<ReturnType<typeof createHarness>>): void {
    h.app.vault.getFiles = () => [percentPath, dollarPath].map(filePath => {
      const name = filePath.split('/').pop()!;
      return Object.assign(new TFile(), { basename: name.replace(/\.md$/, ''), extension: 'md', name, path: filePath, stat: { ctime: 1, mtime: 1, size: 1 } });
    });
  }

  it('attaches mentioned files by their literal Vault paths', async () => {
    const h = await createHarness();
    withVaultFiles(h);
    h.createSession().show();
    typeInstruction(`Improve @${percentPath} using @${dollarPath}`);
    // The trailing mention is still an open trigger, so Enter first accepts its suggestion.
    fireEvent.click(await screen.findByRole('option', { name: dollarPath }));
    fireEvent.keyDown(input(), { key: 'Enter' });
    await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
    const prompt = h.backend.sessions[0].requests[0].input
      .map(block => block.type === 'text' ? block.text : '')
      .join('\n');
    expect(prompt).toContain(`<context_files>\n<context_file path="${percentPath}" />\n<context_file path="${dollarPath}" />\n</context_files>`);
  });

  it('inserts the literal Vault path of a selected suggestion', async () => {
    const h = await createHarness();
    withVaultFiles(h);
    h.createSession().show();
    typeInstruction(`@a%${variable}`);
    const option = await screen.findByRole('option', { name: percentPath });
    const listbox = screen.getByRole('listbox');
    expect(await axe(listbox)).toHaveNoViolations();
    expect(screen.getByRole('listbox', { name: 'Input suggestions' })).toBe(listbox);
    fireEvent.click(option);
    expect(input().value).toBe(`@${percentPath} `);
  });
});

describe('Vault mentions whose literal path ends in punctuation', () => {
  function withVaultFiles(h: Awaited<ReturnType<typeof createHarness>>, paths: readonly string[]): void {
    const timestamp = testDate().getTime();
    h.app.vault.getFiles = () => paths.map(path => {
      const name = path.split('/').pop()!;
      return Object.assign(new TFile(), {
        basename: name.replace(/\.[^.]+$/, ''),
        extension: name.includes('.') ? name.split('.').pop()! : '',
        name,
        path,
        stat: { ctime: timestamp, mtime: timestamp, size: 1 },
      });
    });
  }

  it.each([
    {
      name: 'only the punctuation-ended file is known',
      vault: ['Report!'],
      instruction: 'Improve @Report!',
      openSuggestion: 'Report!',
      contextBlock: '<context_files>\n<context_file path="Report!" />\n</context_files>',
    },
    {
      name: 'a shorter stem is known as well',
      vault: ['Report', 'Report!'],
      instruction: 'Improve @Report!',
      openSuggestion: 'Report!',
      contextBlock: '<context_files>\n<context_file path="Report!" />\n</context_files>',
    },
    {
      name: 'sentence punctuation follows the punctuation-ended file',
      vault: ['Report', 'Report!'],
      instruction: 'Improve @Report!,please',
      contextBlock: '<context_files>\n<context_file path="Report!" />\n</context_files>',
    },
    {
      name: 'sentence punctuation follows a normal file',
      vault: ['note.md'],
      instruction: 'Improve @note.md, please',
      contextBlock: '<context_files>\n<context_file path="note.md" />\n</context_files>',
    },
    {
      name: 'a sentence period follows a spaced file',
      vault: ['src/my', 'src/my file.md'],
      instruction: 'Check @src/my file.md. then continue',
      contextBlock: '<context_files>\n<context_file path="src/my file.md" />\n</context_files>',
    },
    {
      name: 'a repeated period follows a period-ended file',
      vault: ['Report', 'Report.'],
      instruction: 'Improve @Report..',
      contextBlock: '<context_files>\n<context_file path="Report." />\n</context_files>',
    },
  ])('attaches the literal file for $name and keeps the complete instruction', async ({
    vault, instruction, openSuggestion, contextBlock,
  }) => {
    const h = await createHarness();
    withVaultFiles(h, vault);
    const result = h.createModal().openAndWait();
    await screen.findByRole('textbox', { name: 'Edit instructions' });
    typeInstruction(instruction);
    // A trailing mention that names a file is still an open trigger; accepting it keeps the literal path.
    if (openSuggestion) fireEvent.click(await screen.findByRole('option', { name: openSuggestion }));
    fireEvent.keyDown(input(), { key: 'Enter' });
    await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
    const prompt = h.backend.sessions[0].requests[0].input
      .map(block => block.type === 'text' ? block.text : '')
      .join('\n');
    expect(prompt).toContain(instruction);
    expect(prompt).toContain(contextBlock);
    h.owner.dispose();
    await expect(result).resolves.toEqual({ decision: 'reject' });
  });
});

it('uses provider-scoped hidden commands and cancels widget-owned discovery on replacement', async () => {
  const h = await createHarness();
  const signals: AbortSignal[] = [];
  const entries = ['analyze', 'visible'].map(name => ({
    name, id: name, providerId: 'claude', kind: 'command', scope: 'runtime', source: 'user',
    content: '', displayPrefix: '/', insertPrefix: '/',
  } satisfies ProviderCommandEntry));
  const catalog: ProviderCommandCatalog = {
    getDropdownConfig: () => ({ providerId: 'claude', triggerChars: ['/'] }),
    async listDropdownEntries({ signal }) { signals.push(signal!); return entries; },
  };
  ProviderWorkspaceRegistry.register('claude', { initialize: async () => ({ commandCatalog: catalog }) });
  await ProviderWorkspaceRegistry.ensureInitialized(h.plugin.providerHost, 'claude');
  await h.plugin.mutateSettings(settings => { settings.hiddenCommands = ['analyze']; });
  const session = h.createSession();
  session.show();
  typeInstruction('/');
  await screen.findByRole('option', { name: '/visible' });
  expect(screen.queryByRole('option', { name: '/analyze' })).toBeNull();
  h.changeSelection();
  expect(screen.queryByRole('listbox')).toBeNull();
  catalog.listDropdownEntries = ({ signal }) => new Promise(resolve => {
    signals.push(signal!);
    signal!.addEventListener('abort', () => resolve([]), { once: true });
  });
  typeInstruction('/');
  await waitFor(() => expect(signals.length).toBe(2));
  session.reject();
  expect(signals[1].aborted).toBe(true);
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('discovers commands without a chat session and refreshes the same widget after a provider change', async () => {
  const h = await createHarness();
  // A runtime catalog lists only what a session or loader reported; nothing has chatted in this run.
  const catalog = new RuntimeCommandCatalog({
    dropdownConfig: { providerId: 'claude', triggerChars: ['/'] },
  });
  let name = 'summarize';
  const loadCommands = vi.fn(async () => ({ status: 'ready' as const, items: [
    { id: 'skill:' + name, name, description: name, content: '', kind: 'skill' as const },
  ] as [ProviderCommandEntry] }));
  ProviderWorkspaceRegistry.register('claude', {
    initialize: async () => ({
      commandCatalog: catalog,
      commandLoader: { getCacheFingerprint: () => 'test', isAvailable: () => true, loadCommands },
    }),
  });
  await ProviderWorkspaceRegistry.ensureInitialized(h.plugin.providerHost, 'claude');
  h.createSession().show();
  typeInstruction('/');
  await screen.findByRole('option', { name: /^\/summarize\b/ });
  expect(loadCommands).toHaveBeenCalledWith(expect.objectContaining({ allowIsolatedMetadataCreation: true, conversation: null }));
  expect(screen.queryByRole('option', { name: '/clear' })).toBeNull();

  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(screen.getByRole('listbox').classList.contains('is-visible')).toBe(false);
  typeInstruction('');
  await h.plugin.providerHost.executionLifecycleRegistry.runTransition(['claude'], async () => { name = 'updated'; });
  typeInstruction('/');
  await screen.findByRole('option', { name: /^\/updated\b/ });
  expect(screen.queryByRole('option', { name: /^\/summarize\b/ })).toBeNull();
});

async function rejectAfterSourceChange(h: Awaited<ReturnType<typeof createHarness>>, expectedRequests: number): Promise<void> {
  h.editorView.dispatch({ changes: { from: 0, insert: 'XXXXX' } });
  submitInstruction('Use uppercase');
  await waitFor(() => expect(h.settled).toHaveBeenCalledWith({ decision: 'reject' }));
  expect(h.backend.sessions.flatMap(session => session.requests)).toHaveLength(expectedRequests);
  expect(screen.queryByRole('button', { name: 'Accept inline edit' })).toBeNull();
}

it('rejects changed source before first submission without sending stale edit context', async () => {
  const h = await createHarness();
  h.createSession().show();
  await rejectAfterSourceChange(h, 0);
  expect(h.editorView.state.doc.toString()).toBe('XXXXXhello world');
});

it('rejects changed source before clarification reply without continuing stale edit context', async () => {
  const h = await createHarness();
  h.createSession().show();
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.backend.sessions[0].emitText('Which tone?');
  h.backend.sessions[0].complete();
  await waitFor(() => expect(input().placeholder).toBe('Reply to continue...'));
  await rejectAfterSourceChange(h, 1);
  expect(h.editorView.state.doc.toString()).toBe('XXXXXhello world');
});

const STALE_SOURCE_NOTICE = 'Inline edit was not applied because the source document or selection changed.';

it.each(['while the provider runs', 'before the preview is accepted'] as const)(
  'refuses a replacement when the source changes %s', async timing => {
    const h = await createHarness();
    h.createSession().show();
    submitInstruction();
    await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
    const changeSource = () => h.editorView.dispatch({ changes: { from: h.editorView.state.doc.length, insert: '!' } });
    if (timing === 'while the provider runs') changeSource();
    h.backend.sessions[0].emitText('<replacement>Hi</replacement>');
    h.backend.sessions[0].complete();
    if (timing === 'before the preview is accepted') {
      const accept = await screen.findByRole('button', { name: 'Accept inline edit' });
      changeSource();
      fireEvent.click(accept);
    }
    await waitFor(() => expect(h.settled.mock.calls).toEqual([[{ decision: 'reject' }]]));
    expect(Notice).toHaveBeenCalledWith(STALE_SOURCE_NOTICE);
    expect(h.editorView.state.doc.toString()).toBe('hello world!');
    expect(screen.queryByRole('toolbar', { name: 'Inline edit actions' })).toBeNull();
  },
);

it('applies an accepted replacement once and ignores later decisions', async () => {
  const h = await createHarness();
  const session = h.createSession();
  session.show();
  fireEvent.click(await showReplacementPreview(h));
  session.accept();
  session.reject();
  expect(h.settled.mock.calls).toEqual([[{ decision: 'accept', editedText: 'Hi' }]]);
  expect(h.editorView.state.doc.toString()).toBe('Hi world');
  expect(h.editorView.hasFocus).toBe(true);
});

/** Like Obsidian's Live Preview, shows `block` as one rendered widget unless the note editor has focus. */
function renderBlockWithoutFocus(block: { from: number; to: number }) {
  class RenderedBlock extends WidgetType {
    toDOM(): HTMLElement {
      return createDiv({ text: 'Rendered block' });
    }
  }
  const setRendered = StateEffect.define<boolean>();
  const rendered = Decoration.set(Decoration.replace({ widget: new RenderedBlock(), block: true }).range(block.from, block.to));
  return [
    EditorView.focusChangeEffect.of((_state, focusing) => setRendered.of(!focusing)),
    StateField.define({
      create: () => Decoration.none,
      update: (deco, tr) => tr.effects.reduce(
        (current, effect) => effect.is(setRendered) ? (effect.value ? rendered : Decoration.none) : current,
        deco.map(tr.changes),
      ),
      provide: field => EditorView.decorations.from(field),
    }),
  ];
}

it.each([
  { name: 'on a formula line', doc: 'Before\n$$\nE = mc\n$$\nAfter', line: 2, column: 6, expected: 'Before\n$$\nE = mc^2\n$$\nAfter' },
  { name: 'on the blank line of an empty formula', doc: 'Before\n$$\n\n$$\nAfter', line: 2, column: 0, expected: 'Before\n$$\n^2\n$$\nAfter' },
])('stays usable when Live Preview renders the block around a cursor $name', async ({ doc, line, column, expected }) => {
  const h = await createHarness();
  h.editorView.setState(EditorState.create({
    doc, extensions: renderBlockWithoutFocus({ from: doc.indexOf('$$'), to: doc.lastIndexOf('$$') + 2 }),
  }));
  h.editorView.focus();
  const editor = createObsidianEditor(h.editorView);
  const cursorContext = buildCursorContext(editor.getLine, editor.lineCount(), line, column);
  const view = Object.assign(new MarkdownView(new WorkspaceLeaf()), { editor });
  const result = new InlineEditModal(
    h.app, h.plugin, h.component, editor, view, { mode: 'cursor', cursorContext }, h.notePath, h.owner,
  ).openAndWait();

  // Focus moves to the instruction, so the block is rendered around the cursor.
  const rendered = await screen.findByText('Rendered block');
  const instruction = screen.getByRole<HTMLInputElement>('textbox', { name: 'Insert instructions' });
  expect(instruction.compareDocumentPosition(rendered) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(instruction));

  fireEvent.input(instruction, { target: { value: 'Square it' } });
  fireEvent.keyDown(instruction, { key: 'Enter' });
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  h.backend.sessions[0].emitText('<insertion>^2</insertion>');
  h.backend.sessions[0].complete();
  fireEvent.click(await screen.findByRole('button', { name: 'Accept inline edit' }));
  await expect(result).resolves.toEqual({ decision: 'accept', editedText: '^2' });
  expect(h.editorView.state.doc.toString()).toBe(expected);
});

it('never previews a provider result that resolves after the edit is rejected', async () => {
  const h = await createHarness();
  const session = h.createSession();
  session.show();
  submitInstruction();
  await waitFor(() => expect(h.backend.sessions[0]?.getSnapshot().status).toBe('executing'));
  // The run finishes before rejection, so its result is already on its way to the session.
  h.backend.sessions[0].emitText('<replacement>Hi</replacement>');
  h.backend.sessions[0].complete();
  session.reject();
  await new Promise(resolve => window.setTimeout(resolve, 0));
  expect(screen.queryByRole('button', { name: 'Accept inline edit' })).toBeNull();
  expect(h.settled.mock.calls).toEqual([[{ decision: 'reject' }]]);
  expect(h.editorView.state.doc.toString()).toBe('hello world');
});

it.each([
  { target: 'outside', key: 'Escape', expected: [] },
  { target: 'outside', key: 'Enter', expected: [] },
  { target: 'editor', key: 'Escape', expected: [[{ decision: 'reject' }]] },
  { target: 'editor', key: 'Enter', expected: [[{ decision: 'accept', editedText: 'Hi' }]] },
] as const)('handles $key in the $target only when it belongs to the edit', async ({ target, key, expected }) => {
  const h = await createHarness();
  h.createSession().show();
  await showReplacementPreview(h);
  const outside = document.body.appendChild(document.createElement('button'));
  fireEvent.keyDown(target === 'outside' ? outside : h.editorView.contentDOM, { key });
  expect(h.settled.mock.calls).toEqual(expected);
});

const FOLLOW_UP_PLACEHOLDER = 'Ask for changes, or press Enter to accept';

it('revises a pending proposal through follow-ups in the same conversation', async () => {
  const h = await createHarness();
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, element) => {
    (element as HTMLElement).textContent = markdown;
  });
  h.createSession().show();
  await showReplacementPreview(h, 'Hi');
  const preview = () => screen.getByRole('toolbar', { name: 'Inline edit actions' }).parentElement!;
  // The composer stays above the preview, so the proposal can be discussed before it is settled.
  expect(input().placeholder).toBe(FOLLOW_UP_PLACEHOLDER);

  submitInstruction('Why Hi?');
  await waitFor(() => expect(h.backend.sessions[0].requests).toHaveLength(2));
  const reachedEditor = vi.fn();
  h.editorView.contentDOM.addEventListener('keydown', reachedEditor);
  // A stray Enter while the follow-up runs neither accepts the proposal it may replace nor edits the note.
  fireEvent.keyDown(document.body, { key: 'Enter' });
  const accept = screen.getByRole<HTMLButtonElement>('button', { name: 'Accept inline edit' });
  accept.focus();
  if (fireEvent.keyDown(accept, { key: 'Enter' })) accept.click();
  // A click already dispatched to the session must also recheck the decision.
  fireEvent.click(accept);
  expect(h.editorView.state.doc.toString()).toBe('hello world');
  expect(accept.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reject inline edit' }).disabled).toBe(false);
  expect(reachedEditor).not.toHaveBeenCalled();
  expect(h.settled).not.toHaveBeenCalled();
  h.backend.sessions[0].emitText('It is shorter.');
  h.backend.sessions[0].complete();
  // The answer shows under the question it answers, and the proposal stays pending.
  const composer = input().closest<HTMLElement>('.claudian-inline-input-container')!;
  await within(composer).findByText('It is shorter.');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Accept inline edit' }).disabled).toBe(false);
  expect(within(composer).getByText('Why Hi?')).toBeDefined();
  expect(preview().textContent).toContain('Hi');
  expect(await axe(composer)).toHaveNoViolations();

  submitInstruction('Use Yo');
  await waitFor(() => expect(h.backend.sessions[0].requests).toHaveLength(3));
  h.backend.sessions[0].emitText('<replacement>Yo</replacement>');
  h.backend.sessions[0].complete();
  await waitFor(() => expect(preview().textContent).toContain('Yo'));
  expect(preview().textContent).not.toContain('Hi');
  // The new proposal clears the answer about the previous one; no history accumulates.
  expect(screen.queryByText('It is shorter.')).toBeNull();
  expect(screen.queryByText('Why Hi?')).toBeNull();
  expect(input().placeholder).toBe(FOLLOW_UP_PLACEHOLDER);
  // Follow-ups carry only the instruction; the provider already holds the editor context and proposal.
  expect(h.backend.sessions).toHaveLength(1);
  expect(h.backend.sessions[0].requests.slice(1).map(request => request.input))
    .toEqual([[{ text: 'Why Hi?', type: 'text' }], [{ text: 'Use Yo', type: 'text' }]]);

  // Enter on an empty composer accepts the latest proposal.
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(h.settled.mock.calls).toEqual([[{ decision: 'accept', editedText: 'Yo' }]]);
  expect(h.editorView.state.doc.toString()).toBe('Yo world');
});

it.each([
  { key: 'Enter', draft: 'Shorter', modifier: { ctrlKey: true }, expected: { decision: 'accept', editedText: 'Hi' } },
  { key: 'Enter', draft: 'Shorter', modifier: { metaKey: true }, expected: { decision: 'accept', editedText: 'Hi' } },
  { key: 'Escape', draft: 'Shorter', modifier: {}, expected: { decision: 'reject' } },
] as const)('settles a proposal with $key and $modifier from a composer holding a draft', async ({ key, draft, modifier, expected }) => {
  const h = await createHarness();
  h.createSession().show();
  await showReplacementPreview(h, 'Hi');
  typeInstruction(draft);
  fireEvent.keyDown(input(), { key, ...modifier });
  expect(h.settled.mock.calls).toEqual([[expected]]);
  // The draft is never sent as a follow-up.
  expect(h.backend.sessions[0].requests).toHaveLength(1);
});

it.each(['drafting', 'reviewing'] as const)('closes the composer suggestion menu on Escape before rejecting while %s', async phase => {
  const h = await createHarness();
  h.createSession().show();
  if (phase === 'reviewing') await showReplacementPreview(h, 'Hi');
  typeInstruction('@');
  // The dropdown hides through its visibility class, which jsdom cannot turn into layout.
  const menu = screen.getByRole('listbox');
  expect(menu.classList.contains('is-visible')).toBe(true);
  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(menu.classList.contains('is-visible')).toBe(false);
  expect(h.settled).not.toHaveBeenCalled();
  fireEvent.keyDown(input(), { key: 'Escape' });
  expect(h.settled.mock.calls).toEqual([[{ decision: 'reject' }]]);
});

it('rejects on Escape in a note editor whose own keymap handles Escape', async () => {
  const h = await createHarness();
  // Obsidian's editor binds Escape, so CodeMirror marks the event handled before it bubbles to the document.
  h.editorView.dispatch({ effects: StateEffect.appendConfig.of(keymap.of([{ key: 'Escape', run: () => true }])) });
  h.createSession().show();
  h.editorView.contentDOM.focus();
  expect(fireEvent.keyDown(h.editorView.contentDOM, { key: 'Escape' })).toBe(false);
  expect(h.settled.mock.calls).toEqual([[{ decision: 'reject' }]]);
});

it('keeps the proposal pending when a follow-up fails', async () => {
  const h = await createHarness();
  h.createSession().show();
  await showReplacementPreview(h, 'Hi');
  submitInstruction('Shorter');
  await waitFor(() => expect(h.backend.sessions[0].requests).toHaveLength(2));
  h.backend.sessions[0].fail('provider crashed');
  await waitFor(() => expect(input().disabled).toBe(false));
  // A selection change does not swap the pending proposal's preview back to a new edit's composer.
  h.changeSelection();
  screen.getByRole<HTMLButtonElement>('button', { name: 'Accept inline edit' }).click();
  expect(h.settled.mock.calls).toEqual([[{ decision: 'accept', editedText: 'Hi' }]]);
});
