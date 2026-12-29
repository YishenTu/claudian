/** @vitest-environment jsdom */

import { EditorView } from '@codemirror/view';
import { parser as markdownParser } from '@lezer/markdown';
import { axe } from '@test/helpers/accessibility';
import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { testDate } from '@test/helpers/testClock';
import { createEvent, fireEvent, waitFor, within } from '@testing-library/dom';
import { type App, Component, MarkdownRenderer, Notice, Platform, TFile } from 'obsidian';

import { createCatalogCommandDiscoveryStore } from '@/core/providers/commands/catalogCommandDiscovery';
import type { ProviderCommandDiscoveryResult } from '@/core/providers/commands/ProviderCommandDiscoveryResult';
import type { ProviderCommandDiscoverySnapshot } from '@/core/providers/commands/ProviderCommandDiscoveryStore';
import type { ProviderCommandEntry } from '@/core/providers/commands/ProviderCommandEntry';
import { ComposerContextTray } from '@/features/chat/composer/ComposerContextTray';
import { ComposerEditor } from '@/features/chat/composer/ComposerEditor';
import { ComposerInfoRow } from '@/features/chat/composer/ComposerInfoRow';
import { formatComposerMention } from '@/features/chat/composer/composerMentions';
import { ComposerPromptSuggestion } from '@/features/chat/composer/ComposerPromptSuggestion';
import { FileContextManager } from '@/features/chat/composer/FileContextManager';
import { ImageContextManager } from '@/features/chat/composer/ImageContextManager';
import { MainChatComposerDropdown } from '@/features/chat/composer/MainChatComposerDropdown';
import { CanvasSelectionController } from '@/features/chat/input/CanvasSelectionController';
import { ResumeSessionDropdown } from '@/features/chat/input/ResumeSessionDropdown';
import { LinkedContentChip } from '@/features/chat/linked-content/LinkedContentChip';
import { sendTabInputMessageFromExplicitEnterShortcut } from '@/features/chat/tabs/TabInputEvents';
import { setLocale, t } from '@/i18n/i18n';
import type { Locale } from '@/i18n/types';
import { CodexCommandCatalog } from '@/providers/codex/commands/CodexCommandCatalog';
import type { CodexAppServerRuntime } from '@/providers/codex/runtime/CodexAppServerRuntime';
import { CodexSkillListingService } from '@/providers/codex/skills/CodexSkillListingService';
import { ComposerDropdownController } from '@/shared/composer-dropdown/ComposerDropdownController';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

const nativeLinks: Record<string, { target: string; label: string }> = {
  '[[Notes/A note.md]]': { target: 'Notes/A note.md', label: 'A note' },
  '[[Notes/A note.md|A note]]': { target: 'Notes/A note.md', label: 'A note' },
  '[[Notes/B.md]]': { target: 'Notes/B.md', label: 'B' },
  '[[Notes/A note.md#Heading|My alias]]': { target: 'Notes/A note.md#Heading', label: 'My alias' },
  '[[DEMO.md|DEMO]]': { target: 'DEMO.md', label: 'DEMO' },
  '[[- Bases/DEMO.md|DEMO]]': { target: '- Bases/DEMO.md', label: 'DEMO' },
};

function createApp(): App {
  const file = Object.assign(new TFile(), {
    path: 'Notes/A note.md', name: 'A note.md', basename: 'A note', stat: { mtime: testDate().getTime() },
  });
  return {
    metadataCache: { getFirstLinkpathDest: () => file },
    vault: {
      getFiles: () => [file], getAllLoadedFiles: () => [file],
      getAbstractFileByPath: () => file, on: vi.fn(), offref: vi.fn(),
    },
    workspace: { iterateAllLeaves: vi.fn(), openLinkText: vi.fn().mockResolvedValue(undefined) },
  } as unknown as App;
}

function createEditor(parent: HTMLElement): ComposerEditor {
  return new ComposerEditor(parent, createApp(), new Component());
}

beforeEach(() => {

  vi.mocked(MarkdownRenderer.render).mockReset().mockImplementation(async (_app, markdown, container) => {
    const fixture = nativeLinks[markdown];
    if (!fixture) throw new Error(`No native rendering fixture for ${markdown}`);
    (container as HTMLElement).createEl('p').createEl('a', {
      cls: 'internal-link', text: fixture.label, attr: { href: fixture.target, 'data-href': fixture.target },
    });
  });
});

it('renders a wikilink through Obsidian and opens it without changing the source text', async () => {
  const parent = document.body.createDiv();
  const openLinkText = vi.fn().mockResolvedValue(undefined);
  const app = createApp();
  app.workspace.openLinkText = openLinkText;
  const component = new Component();
  vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, markdown, container) => {
    expect(markdown).toBe('[[Notes/A note.md]]');
    (container as HTMLElement).createEl('a', {
      cls: 'internal-link', text: 'A note', attr: { href: 'Notes/A note.md', 'data-href': 'Notes/A note.md' },
    });
  });
  const editor = new ComposerEditor(parent, app, component);
  try {
    editor.element.value = 'Read [[Notes/A note.md]] today';
    editor.element.focus();
    const link = await waitFor(() => within(parent).getByRole('link', { name: 'A note' }));
    expect((await axe(link.parentElement!)).violations).toEqual([]);
    fireEvent.click(link);
    expect(openLinkText).toHaveBeenCalledWith('Notes/A note.md', '', 'tab');
    expect(editor.element.value).toBe('Read [[Notes/A note.md]] today');
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it.each(['delete', 'destroy', 'parent unload'] as const)(
  'releases wikilink render resources on %s, including late embeds', async release => {
    const parent = document.body.createDiv();
    const owner = new Component();
    owner.load();
    const editor = new ComposerEditor(parent, createApp(), owner);
    let finishRender!: () => void;
    const pendingRender = new Promise<void>(resolve => { finishRender = resolve; });
    let liveResources = 0;
    const registerResource = (component: Component) => {
      liveResources++;
      component.register(() => { liveResources--; });
    };
    vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, container, _path, scope) => {
      (container as HTMLElement).createEl('a', {
        cls: 'internal-link', text: 'A note', attr: { href: 'Notes/A note.md' },
      });
      const registerEmbed = () => {
        const embed = new Component();
        registerResource(embed);
        scope.addChild(embed);
      };
      registerResource(scope);
      registerEmbed();
      await pendingRender;
      registerResource(scope);
      registerEmbed();
    });
    try {
      editor.element.value = 'Read [[Notes/A note.md]] today';
      editor.element.focus();
      await waitFor(() => within(parent).getByRole('link', { name: 'A note' }));
      expect(liveResources).toBe(2);
      // Rebuilding equivalent decorations must retain the displayed chip's owner.
      editor.element.replaceText!(editor.element.value.length, editor.element.value.length, '!');
      expect(vi.mocked(MarkdownRenderer.render)).toHaveBeenCalledTimes(1);
      expect(liveResources).toBe(2);
      expect(await axe(parent)).toHaveNoViolations();
      if (release === 'delete') editor.element.value = 'A replacement draft';
      else if (release === 'destroy') editor.destroy();
      else owner.unload();
      expect(liveResources).toBe(0);
      finishRender();
      await pendingRender;
      await Promise.resolve();
      expect(liveResources).toBe(0);
    } finally {
      finishRender();
      editor.destroy();
      owner.unload();
      parent.remove();
    }
  },
);

it.each<[string, Locale]>([
  ['click', 'en'],
  ['Enter', 'en'],
  ['Tab', 'en'],
  ['click', 'de'],
])('inserts and renders a picker wikilink using %s in %s', async (method, locale) => {
  setLocale('en');
  const englishMenuName = t('common.inputSuggestions');
  const englishMessageLabel = t('chat.composer.message');
  setLocale(locale);
  const menuName = t('common.inputSuggestions');
  const messageLabel = t('chat.composer.message');
  const parent = document.body.createDiv();
  const app = createApp();
  const editor = new ComposerEditor(parent, app, new Component());
  const files = new FileContextManager(new VaultMentionDataProvider(app));
  const dropdown = new ComposerDropdownController(parent, editor.element, [files.getMentionSource()]);
  try {
    expect(menuName !== englishMenuName).toBe(locale !== 'en');
    expect(messageLabel !== englishMessageLabel).toBe(locale !== 'en');
    editor.element.value = 'Read @A today';
    editor.element.selectionStart = editor.element.selectionEnd = 7;
    dropdown.handleInputChange();
    await waitFor(() => within(parent).getByRole('option', { name: 'Notes/A note.md' }));
    expect(within(parent).getAllByRole('textbox', { name: messageLabel })).toEqual([editor.element]);
    expect(within(parent).getByRole('textbox', { name: messageLabel }).getAttribute('aria-multiline')).toBe('true');
    expect(await axe(parent, { runOnly: ['aria-allowed-attr'] })).toHaveNoViolations();
    editor.element.focus();
    expect(within(parent).getAllByRole('textbox', { name: messageLabel })).toHaveLength(1);
    expect(within(parent).getByRole('textbox', { name: messageLabel }).getAttribute('aria-multiline')).toBe('true');
    expect(await axe(parent, { runOnly: ['aria-allowed-attr'] })).toHaveNoViolations();
    dropdown.hide();
    dropdown.handleInputChange();
    const option = await waitFor(() => within(parent).getByRole('option', { name: 'Notes/A note.md' }));
    const listbox = within(parent).getByRole('listbox');
    expect(within(parent).getAllByRole('textbox', { name: messageLabel })).toHaveLength(1);
    expect(within(parent).getByRole('textbox', { name: messageLabel }).getAttribute('aria-multiline')).toBe('true');
    expect(await axe(listbox)).toHaveNoViolations();
    expect(await axe(parent, { runOnly: ['aria-allowed-attr'] })).toHaveNoViolations();
    expect(within(parent).getByRole('listbox', { name: menuName })).toBe(listbox);
    if (method === 'click') fireEvent.click(option);
    else dropdown.handleKeydown(new KeyboardEvent('keydown', { key: method }));
    const link = await waitFor(() => within(parent).getByRole('link', { name: 'A note' }));
    fireEvent.click(link);
    expect(app.workspace.openLinkText).toHaveBeenCalledWith('Notes/A note.md', '', 'tab');
    expect(editor.element.value).toBe('Read [[Notes/A note.md|A note]] today');
    dropdown.handleInputChange();
    expect(dropdown.isVisible()).toBe(false);
  } finally {
    dropdown.destroy();
    files.destroy();
    editor.destroy();
    parent.remove();
    setLocale('en');
  }
});

it('renders identical labels while keeping each aliased link target distinct', async () => {
  const parent = document.body.createDiv();
  const app = createApp();
  const editor = new ComposerEditor(parent, app, new Component());
  try {
    const source = 'Compare [[DEMO.md|DEMO]] and [[- Bases/DEMO.md|DEMO]]';
    editor.element.value = source;
    editor.element.focus();
    const links = await waitFor(() => {
      const matches = within(parent).getAllByRole('link', { name: 'DEMO' });
      expect(matches).toHaveLength(2);
      return matches;
    });
    fireEvent.click(links[0]);
    fireEvent.click(links[1]);
    expect(app.workspace.openLinkText).toHaveBeenNthCalledWith(1, 'DEMO.md', '', 'tab');
    expect(app.workspace.openLinkText).toHaveBeenNthCalledWith(2, '- Bases/DEMO.md', '', 'tab');
    expect(editor.element.value).toBe(source);
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it('reveals wikilink syntax when the caret enters it and renders the edited target on leaving', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    const input = editor.element;
    input.value = '[[Notes/B.md]] ';
    input.focus();
    await waitFor(() => within(parent).getByRole('link', { name: 'B' }));
    input.selectionStart = input.selectionEnd = 14;
    const content = within(parent).getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(content, { key: 'ArrowLeft', code: 'ArrowLeft' });
    expect(content.textContent).toBe('[[Notes/B.md]] ');
    input.selectionStart = 8;
    input.selectionEnd = 9;
    fireEvent.paste(content, { clipboardData: { getData: () => 'A note', files: [] } });
    input.selectionStart = input.selectionEnd = input.value.length;
    await waitFor(() => within(parent).getByRole('link', { name: 'A note' }));
    expect(input.value).toBe('[[Notes/A note.md]] ');
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it('copies wikilink source and reconstructs links through paste, undo, redo, and draft restoration', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    const input = editor.element;
    input.focus();
    const content = within(parent).getByRole('textbox', { name: 'Message' });
    fireEvent.paste(content, { clipboardData: { getData: () => '[[Notes/A note.md#Heading|My alias]]', files: [] } });
    await waitFor(() => within(parent).getByRole('link', { name: 'My alias' }));
    const draft = input.value;
    input.selectionStart = 0;
    input.selectionEnd = draft.length;
    const clipboardData = { clearData: vi.fn(), setData: vi.fn() };
    fireEvent.copy(content, { clipboardData });
    expect(clipboardData.setData).toHaveBeenCalledWith('text/plain', '[[Notes/A note.md#Heading|My alias]]');
    fireEvent.keyDown(content, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(input.value).toBe('');
    fireEvent.keyDown(content, { key: 'y', code: 'KeyY', ctrlKey: true });
    expect(input.value).toBe(draft);
    await waitFor(() => within(parent).getByRole('link', { name: 'My alias' }));
    input.value = '';
    input.value = draft;
    await waitFor(() => within(parent).getByRole('link', { name: 'My alias' }));
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it('keeps wikilink examples in code and embeds as editable source', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    const source = '`[[Notes/B.md]]`\n\n```md\n[[Notes/B.md]]\n```\n\n![[Notes/B.md]]';
    editor.element.value = source;
    editor.element.focus();
    expect(within(parent).getByRole('textbox', { name: 'Message' }).textContent).toContain('`[[Notes/B.md]]`');
    expect(MarkdownRenderer.render).not.toHaveBeenCalled();
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it('parses the draft Markdown once per edit and not when only the caret moves', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const parse = vi.spyOn(markdownParser, 'parse');
  try {
    editor.element.setCommandResolver?.(token => (token === '/review' ? 'command' : null));
    const draft = '@[Plan](claudian-session:conv-1-abc) [[Notes/B.md]] /review `/review [[Notes/B.md]]` @[Editor](claudian-profile:abc) ';
    editor.element.value = draft;
    editor.element.focus();
    const expectChips = async () => {
      expect(within(parent).getByRole('img', { name: 'Profile: Editor' })).toBeTruthy();
      expect(within(parent).getByRole('img', { name: 'Session: Plan' })).toBeTruthy();
      expect(within(parent).getAllByRole('img', { name: 'Command: /review' })).toHaveLength(1);
      await waitFor(() => expect(within(parent).getAllByRole('link', { name: 'B' })).toHaveLength(1));
    };
    await expectChips();

    parse.mockClear();
    for (const caret of [3, 40, 55, draft.length]) {
      editor.element.selectionStart = editor.element.selectionEnd = caret;
    }
    expect(parse).not.toHaveBeenCalled();
    await expectChips();

    editor.element.replaceText?.(draft.length, draft.length, 'next');
    expect(parse).toHaveBeenCalledTimes(1);
    expect(editor.element.value).toBe(`${draft}next`);
    await expectChips();
  } finally {
    parse.mockRestore();
    editor.destroy();
    parent.remove();
  }
});

it('refreshes native link resolution after vault changes', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    editor.element.value = '[[Notes/B.md]]';
    editor.element.focus();
    await waitFor(() => within(parent).getByRole('link', { name: 'B' }));
    vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, container) => {
      (container as HTMLElement).createEl('a', {
        cls: 'internal-link is-unresolved', text: 'B', attr: { href: 'Notes/B.md' },
      });
    });
    editor.refreshLinks();
    await waitFor(() => expect(within(parent).getByRole('link', { name: 'B' }).classList.contains('is-unresolved')).toBe(true));
    expect(editor.element.value).toBe('[[Notes/B.md]]');
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it.each([false, true])('inserts a plain newline without rewriting draft whitespace (shift=%s)', shiftKey => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    editor.element.value = '  Keep these spaces  ';
    editor.element.focus();
    fireEvent.keyDown(within(parent).getByRole('textbox', { name: 'Message' }), {
      key: 'Enter', code: 'Enter', shiftKey,
    });
    expect(editor.element.value).toBe('  Keep these spaces  \n');
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it('allows input listeners to update composer modes', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const input = editor.element;
  input.focus();
  input.value = 'x';
  input.addEventListener('input', () => { input.placeholder = 'Save instructions'; });
  const content = within(parent).getByRole('textbox', { name: 'Message' });
  fireEvent.keyDown(content, { key: 'Backspace', code: 'Backspace' });
  await Promise.resolve();
  expect(within(parent).getByText('Save instructions')).toBeTruthy();
  editor.destroy();
  parent.remove();
});

it('leaves native spellcheck and text replacement enabled in the focused textbox', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  editor.element.focus();
  const content = within(parent).getByRole('textbox', { name: 'Message' });
  expect(content.getAttribute('spellcheck')).toBe('true');
  expect(content.getAttribute('autocorrect')).toBe('on');
  editor.destroy();
  parent.remove();
});

it('reports whether the caret is on the first or last rendered row, including soft wraps', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  editor.element.focus();
  editor.element.value = 'a'.repeat(30);
  // jsdom has no layout: render ten characters per 20px row; a wrap point belongs to the row the side faces.
  let measurable = true;
  vi.spyOn(EditorView.prototype, 'coordsAtPos').mockImplementation((pos: number, side = 1) => {
    if (!measurable) return null;
    const row = side < 0 && pos > 0 && pos % 10 === 0 ? pos / 10 - 1 : Math.floor(pos / 10);
    return { top: row * 20, bottom: row * 20 + 18, left: 0, right: 0 };
  });
  const caretOn = (pos: number) => {
    editor.element.selectionStart = editor.element.selectionEnd = pos;
    return [editor.element.isCaretOnEdgeRow!('up'), editor.element.isCaretOnEdgeRow!('down')];
  };
  expect(caretOn(5)).toEqual([true, false]);
  expect(caretOn(15)).toEqual([false, false]);
  expect(caretOn(30)).toEqual([false, true]);
  measurable = false;
  expect(caretOn(5)).toEqual([null, null]);
  editor.destroy();
  parent.remove();
});

it('keeps the explicit send shortcut focused inside the editor', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  editor.element.focus();
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const tab = { dom: { inputEl: editor.element }, controllers: { inputController: { sendMessage } } };
  const event = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: !Platform.isMacOS, metaKey: Platform.isMacOS, cancelable: true });
  expect(sendTabInputMessageFromExplicitEnterShortcut(tab as never, { requireCommandOrControlEnterToSend: false }, event, { requireInputFocus: true })).toBe(true);
  expect(sendMessage).toHaveBeenCalledWith({ intent: 'steer' });
  editor.destroy();
  parent.remove();
});

it('lets image attachment handling consume image paste before the rich editor inserts fallback text', () => {
  const parent = document.body.createDiv({ cls: 'claudian-input-wrapper' });
  const editor = createEditor(parent);
  const images = new ImageContextManager({ pushScope: vi.fn(), popScope: vi.fn() }, parent, editor.element, {});
  editor.element.value = 'Keep this';
  editor.element.focus();
  const clipboardData = {
    items: [{ type: 'image/png', getAsFile: () => null }], files: [], getData: () => 'image fallback',
  };
  fireEvent.paste(within(parent).getByRole('textbox', { name: 'Message' }), { clipboardData });
  expect(editor.element.value).toBe('Keep this');
  images.destroy();
  editor.destroy();
  parent.remove();
});

describe('image batch admission through the composer', () => {
  function createFixture() {
    const parent = document.body.createDiv();
    const wrapper = parent.createDiv({ cls: 'claudian-input-wrapper' });
    const editor = createEditor(wrapper);
    const changed = vi.fn();
    const images = new ImageContextManager({ pushScope: vi.fn(), popScope: vi.fn() }, parent, editor.element, {
      onUserImagesChanged: changed,
    });
    editor.element.value = 'Keep this draft';
    editor.element.focus();
    editor.element.selectionStart = editor.element.selectionEnd = editor.element.value.length;
    const textbox = within(parent).getByRole('textbox', { name: 'Message' });
    const escapedDrop = vi.fn();
    parent.addEventListener('drop', escapedDrop);
    vi.mocked(Notice).mockClear();
    return {
      parent, wrapper, editor, images, changed, textbox, escapedDrop,
      destroy: () => { images.destroy(); editor.destroy(); parent.remove(); },
    };
  }

  function imageFile(name: string, type: string, bytes: number[]) {
    const data = new Uint8Array(bytes);
    const file = new File([data], name, { type });
    const read = vi.fn(async () => data.buffer);
    Object.defineProperty(file, 'arrayBuffer', { value: read });
    return { file, read };
  }

  function dispatchBatch(fixture: ReturnType<typeof createFixture>, operation: 'paste' | 'drop', files: File[]) {
    const event = operation === 'paste'
      ? createEvent.paste(fixture.textbox, {
        clipboardData: {
          items: files.map(file => ({ type: file.type, getAsFile: () => file })),
          files, getData: () => 'image fallback',
        },
      })
      : createEvent.drop(fixture.wrapper, { dataTransfer: { types: ['Files'], files } });
    const preventDefault = vi.spyOn(event, 'preventDefault');
    fireEvent(operation === 'paste' ? fixture.textbox : fixture.wrapper, event);
    return { event, preventDefault };
  }

  it.each(['paste', 'drop'] as const)('reports one unsupported Notice for a disabled two-image %s batch', async operation => {
    const fixture = createFixture();
    const first = imageFile('first.png', 'image/png', [1, 2, 3]);
    const second = imageFile('second.jpg', 'image/jpeg', [4, 5]);
    try {
      fixture.images.setEnabled(false);
      if (operation === 'drop') fireEvent.dragEnter(fixture.wrapper, { dataTransfer: { types: ['Files'] } });
      const overlay = fixture.parent.querySelector('.claudian-drop-overlay');
      expect(overlay?.classList.contains('visible')).toBe(operation === 'drop');
      const { event, preventDefault } = dispatchBatch(fixture, operation, [first.file, second.file]);
      // Rejected files settle synchronously through microtasks; observe the whole event, not its first Notice.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(event.defaultPrevented).toBe(true);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(fixture.escapedDrop).not.toHaveBeenCalled();
      expect(overlay?.classList.contains('visible')).toBe(false);
      expect(fixture.images.getAttachedImages()).toEqual([]);
      expect(within(fixture.parent).queryAllByRole('button', { name: /image attachment/i })).toEqual([]);
      expect(fixture.changed).not.toHaveBeenCalled();
      expect(first.read).not.toHaveBeenCalled();
      expect(second.read).not.toHaveBeenCalled();
      expect(fixture.editor.element.value).toBe('Keep this draft');
      expect(Notice).toHaveBeenCalledTimes(1);
      expect(Notice).toHaveBeenCalledWith('Image attachments are not supported by this provider.');
    } finally { fixture.destroy(); }
  });

  it.each(['', 'image/png'])('attaches a dropped PNG with MIME %j by its supported filename', async type => {
    const fixture = createFixture();
    const image = imageFile('screenshot.PNG', type, [1, 2, 3]);
    const unsupported = imageFile('notes.txt', '', [4, 5]);
    const conflicting = imageFile('renamed.png', 'text/plain', [6, 7]);
    try {
      dispatchBatch(fixture, 'drop', [unsupported.file, conflicting.file, image.file]);
      await waitFor(() => expect(fixture.images.getAttachedImages()).toHaveLength(1));
      expect(fixture.images.getAttachedImages()).toEqual([
        { id: expect.any(String), name: 'screenshot.PNG', mediaType: 'image/png', data: 'AQID', size: 3, source: 'drop' },
      ]);
      expect(within(fixture.parent).getByRole('button', { name: 'Image attachment: screenshot.PNG · 3 B' })).toBeTruthy();
      expect(fixture.changed).toHaveBeenCalledTimes(1);
      expect(image.read).toHaveBeenCalledTimes(1);
      expect(unsupported.read).not.toHaveBeenCalled();
      expect(conflicting.read).not.toHaveBeenCalled();
      expect(fixture.editor.element.value).toBe('Keep this draft');
      expect(Notice).not.toHaveBeenCalled();
    } finally { fixture.destroy(); }
  });

  it.each(['paste', 'drop'] as const)('attaches an enabled %s batch once in byte and selection order', async operation => {
    const fixture = createFixture();
    const first = imageFile(operation === 'paste' ? 'screenshot' : 'first.png', 'image/png', [1, 2, 3]);
    const second = imageFile('second.jpg', 'image/jpeg', [4, 5]);
    try {
      const { event, preventDefault } = dispatchBatch(fixture, operation, [first.file, second.file]);
      await waitFor(() => expect(fixture.images.getAttachedImages()).toHaveLength(2));
      expect(fixture.images.getAttachedImages()).toEqual([
        { id: expect.any(String), name: first.file.name, mediaType: 'image/png', data: 'AQID', size: 3, source: operation },
        { id: expect.any(String), name: 'second.jpg', mediaType: 'image/jpeg', data: 'BAU=', size: 2, source: operation },
      ]);
      expect(first.read).toHaveBeenCalledTimes(1);
      expect(second.read).toHaveBeenCalledTimes(1);
      expect(fixture.changed).toHaveBeenCalledTimes(2);
      expect(within(fixture.parent).getAllByRole('button', { name: /^Image attachment:/ }).map(button => button.getAttribute('aria-label')))
        .toEqual([`Image attachment: ${first.file.name} \u00b7 3 B`, 'Image attachment: second.jpg \u00b7 2 B']);
      expect(event.defaultPrevented).toBe(true);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(fixture.editor.element.value).toBe('Keep this draft');
      expect(Notice).not.toHaveBeenCalled();
    } finally { fixture.destroy(); }
  });

  it.each(['text', 'empty', 'null-clipboard', 'null-image', 'empty-drop', 'ineligible-drop'] as const)(
    'does not notify for a disabled %s operation without eligible images', async kind => {
      const fixture = createFixture();
      try {
        fixture.images.setEnabled(false);
        let event: Event;
        if (kind === 'empty-drop' || kind === 'ineligible-drop') {
          const files = kind === 'empty-drop' ? [] : [new File(['not an eligible extension'], 'image.svg', { type: 'image/png' })];
          event = createEvent.drop(fixture.wrapper, { dataTransfer: { files } });
          fireEvent(fixture.wrapper, event);
        } else {
          const items = kind === 'text' ? [{ type: 'text/plain', getAsFile: () => null }]
            : kind === 'null-image' ? [{ type: 'image/png', getAsFile: () => null }] : [];
          event = createEvent.paste(fixture.textbox, {
            clipboardData: kind === 'null-clipboard' ? null : {
              items, files: [], getData: () => kind === 'text' ? ' plain text' : '',
            },
          });
          fireEvent(fixture.textbox, event);
        }
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(Notice).not.toHaveBeenCalled();
        expect(fixture.images.getAttachedImages()).toEqual([]);
        expect(fixture.changed).not.toHaveBeenCalled();
        expect(fixture.editor.element.value).toBe(kind === 'text' ? 'Keep this draft plain text' : 'Keep this draft');
        expect(event.defaultPrevented).toBe(kind !== 'null-clipboard');
      } finally { fixture.destroy(); }
    },
  );
});

it('focuses an already open note when its composer link is clicked', async () => {
  const parent = document.body.createDiv();
  const app = createApp();
  const leaf = {
    getRoot: () => ({}),

    getViewState: () => ({ type: 'markdown', state: { file: 'Notes/A note.md' } }),
    setEphemeralState: vi.fn(),
  };
  vi.mocked(app.workspace.iterateAllLeaves).mockImplementation(visit => visit(leaf as never));
  app.workspace.revealLeaf = vi.fn().mockResolvedValue(undefined);
  const editor = new ComposerEditor(parent, app, new Component());
  try {
    editor.element.value = 'Read [[Notes/A note.md|A note]] today';
    editor.element.focus();
    const link = await waitFor(() => within(parent).getByRole('link', { name: 'A note' }));
    fireEvent.click(link);
    await waitFor(() => expect(leaf.setEphemeralState).toHaveBeenCalledWith({ focus: true }));
    expect(app.workspace.revealLeaf).toHaveBeenCalledWith(leaf);
    expect(app.workspace.openLinkText).not.toHaveBeenCalled();
    expect(editor.element.value).toBe('Read [[Notes/A note.md|A note]] today');
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it('deletes a whole wikilink with Backspace after its trailing space and supports undo', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    const input = editor.element;
    input.value = 'Read [[Notes/A note.md|A note]] ';
    input.focus();
    const content = within(parent).getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(content, { key: 'Backspace', code: 'Backspace' });
    expect(input.value).toBe('Read [[Notes/A note.md|A note]]');
    fireEvent.keyDown(content, { key: 'Backspace', code: 'Backspace' });
    expect(input.value).toBe('Read ');
    expect(input.selectionStart).toBe(5);
    fireEvent.keyDown(content, { key: 'z', code: 'KeyZ', ctrlKey: true });
    expect(input.value).toContain('[[Notes/A note.md|A note]]');
    await waitFor(() => within(parent).getByRole('link', { name: 'A note' }));
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it.each([
  ['[[Notes/B.md', ']]', '[[Notes/B.m]]'],
  ['`[[Notes/B.md]]', '`', '`[[Notes/B.md]`'],
  ['![[Notes/B.md]]', '', '![[Notes/B.md]'],
])('keeps ordinary Backspace editing after %s', (before, after, expected) => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    const input = editor.element;
    input.value = before + after;
    input.focus();
    input.selectionStart = input.selectionEnd = before.length;
    fireEvent.keyDown(within(parent).getByRole('textbox', { name: 'Message' }), {
      key: 'Backspace', code: 'Backspace',
    });
    expect(input.value).toBe(expected);
  } finally {
    editor.destroy();
    parent.remove();
  }
});

it('retains Canvas selection while typing into the composer', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const canvas = { selection: new Set([{ id: 'node-1' }]) };
  const view = { getViewType: () => 'canvas', canvas, file: { path: 'Board.canvas' } };
  const app = { workspace: { getMostRecentLeaf: () => ({ view }), getLeavesOfType: () => [{ view }] } };
  const tray = new ComposerContextTray(parent.createDiv());
  const controller = new CanvasSelectionController(app as never, tray, editor.element);
  try {
    controller.poll();
    expect(controller.getContext()).toEqual({ canvasPath: 'Board.canvas', nodeIds: ['node-1'] });
    editor.element.focus();
    expect(editor.element.contains(document.activeElement)).toBe(true);
    canvas.selection.clear();
    controller.poll();
    expect(controller.getContext()).toEqual({ canvasPath: 'Board.canvas', nodeIds: ['node-1'] });
    const outside = parent.createEl('button', { text: 'Outside', attr: { type: 'button' } });
    outside.focus();
    controller.poll();
    expect(controller.getContext()).toBeNull();
  } finally {
    controller.clear();
    tray.destroy();
    editor.destroy();
    parent.remove();
  }
});

it('upgrades to the editor when a focusin reaches the composer host', () => {
  const parent = document.body.createDiv();
  const outside = document.body.createDiv();
  outside.tabIndex = 0;
  const editor = createEditor(parent);
  try {
    // Chromium skips an element's `focusin` when its `focus` handler moves focus
    // elsewhere, so the lazy upgrade hangs off `focusin` instead; otherwise the
    // ancestors tracking the note-to-composer handoff never observe it.
    editor.element.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: outside }));

    expect(document.activeElement).toBe(parent.querySelector('.cm-content'));
  } finally {
    editor.destroy();
    parent.remove();
    outside.remove();
  }
});

it('keeps focus and the caret in a pop-out window the mounted composer moves to', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const popout = createPopoutDocument();
  try {
    editor.element.value = 'abcde';
    editor.element.focus();
    popout.body.append(parent);
    startNodeInsertAnimations(parent);
    const textbox = within(popout.body).getByRole('textbox', { name: 'Message' });
    textbox.focus();
    for (let i = 0; i < 3; i++) fireEvent.keyDown(textbox, { key: 'Backspace', code: 'Backspace' });

    expect(editor.element.value).toBe('ab');
    expect(parent.querySelector('.cm-editor')!.classList.contains('cm-focused')).toBe(true);
    const selection = popout.getSelection()!;
    expect(textbox.contains(selection.focusNode)).toBe(true);
    expect(selection.focusNode!.textContent!.slice(0, selection.focusOffset)).toBe('ab');
  } finally {
    editor.destroy();
    parent.remove();
    popout.defaultView!.frameElement!.remove();
  }
});

it.each([
  ['Draft ] \\ review','@[Draft \\] \\\\ review](claudian-session:conv-1-abc)'],
  ['Fix `bug`', '@[Fix `bug`](claudian-session:conv-1-abc)'],
])('renders session title %s accessibly and deletes its token', async (title, token) => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    expect(formatComposerMention(title, 'conv-1-abc', 'session')).toBe(token + ' ');
    editor.element.value = token;
    editor.element.focus();
    const chip = within(parent).getByRole('img', { name: `Session: ${title}` });
    expect(chip.textContent).toBe(title);
    expect(editor.element.value).toBe(token);
    expect((await axe(chip)).violations).toEqual([]);
    fireEvent.keyDown(within(parent).getByRole('textbox', { name: 'Message' }), { key: 'Backspace', code: 'Backspace' });
    expect(editor.element.value).toBe('');
  } finally { editor.destroy(); parent.remove(); }
});

it.each([
  '`@[Review](claudian-session:conv-1-abc)`',
  '```md\n@[Review](claudian-session:conv-1-abc)\n```',
  '    @[Review](claudian-session:conv-1-abc)',
  '\\@[Review](claudian-session:conv-1-abc)',
])('keeps literal session token editable: %s', source => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    editor.element.value = `${source}\n\n@[Visible](claudian-session:conv-2-abc)`;
    editor.element.focus();
    expect(within(parent).getByRole('img', { name: 'Session: Visible' })).toBeTruthy();
    expect(within(parent).queryByRole('img', { name: 'Session: Review' })).toBeNull();
    expect(within(parent).getByRole('textbox', { name: 'Message' }).textContent).toContain(source.replace(/\n/g, ''));
  } finally { editor.destroy(); parent.remove(); }
});

it('renders known commands and skills as chips while unknown tokens stay text', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const entry = (kind: 'command' | 'skill', name: string, prefix: string): ProviderCommandEntry => ({
    content: '', id: `codex:${kind}:${name}`, providerId: 'codex', kind, name, scope: 'runtime',
    source: 'sdk', displayPrefix: prefix, insertPrefix: prefix,
  });
  const listeners = new Set<() => void>();
  let snapshot: ProviderCommandDiscoveryResult<ProviderCommandEntry> = {
    status: 'ready', items: [entry('command', 'review', '/')],
  };
  const files = new FileContextManager(new VaultMentionDataProvider(createApp()));
  const dropdown = new MainChatComposerDropdown(parent, editor.element, files, {
    providerId: 'codex',
    providerDiscovery: {
      getSnapshot: () => snapshot,
      load: async () => snapshot,
      retry: async () => snapshot,
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    },
  });
  try {
    editor.element.value = '/clear /review $plan /unknown /clear /review';
    editor.element.focus();
    const command = within(parent).getByRole('img', { name: 'Command: /review' });
    expect(command.textContent).toBe('/review');
    expect(within(parent).getAllByRole('img', { name: 'Command: /clear' })).toHaveLength(1);
    expect(within(parent).queryByRole('img', { name: /plan|unknown/ })).toBeNull();
    expect(within(parent).getAllByRole('img', { name: 'Command: /review' })).toHaveLength(1);
    expect((await axe(command)).violations).toEqual([]);

    snapshot = { status: 'ready', items: [entry('command', 'review', '/'), entry('skill', 'plan', '$')] };
    for (const listener of listeners) listener();
    const skill = within(parent).getByRole('img', { name: 'Skill: plan' });
    expect(skill.textContent).toBe('plan');
    expect(editor.element.value).toBe('/clear /review $plan /unknown /clear /review');

    editor.element.selectionStart = editor.element.selectionEnd = '/clear /review'.length;
    fireEvent.keyDown(within(parent).getByRole('textbox', { name: 'Message' }), { key: 'Backspace', code: 'Backspace' });
    expect(editor.element.value).toBe('/clear  $plan /unknown /clear /review');

    editor.element.value = 'Run /review ';
    const textbox = within(parent).getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(textbox, { key: 'Backspace', code: 'Backspace' });
    expect(editor.element.value).toBe('Run /review');
    expect(within(parent).getByRole('img', { name: 'Command: /review' })).toBeTruthy();
    fireEvent.keyDown(textbox, { key: 'Backspace', code: 'Backspace' });
    expect(editor.element.value).toBe('Run ');
  } finally { dropdown.destroy(); editor.destroy(); parent.remove(); }
});

it('reloads Codex skills for typed tokens while keeping completed chips atomic', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  let name = 'first-skill';
  const nativeRequest = vi.fn(async () => ({ data: [{ cwd: '/vault', skills: [{
    name, path: '/skills/SKILL.md', scope: 'user', enabled: true,
  }] }] }));
  const skills = new CodexSkillListingService({
    onSkillsChanged: () => () => undefined,
    acquire: async () => ({
      connection: {
        launchSpec: { targetCwd: '/vault', pathMapper: { toHostPath: (path: string) => path } },
        transport: { request: nativeRequest }, refreshPlugins: async () => undefined,
      },
      release: async () => undefined,
    }),
  } as unknown as CodexAppServerRuntime);
  const catalog = new CodexCommandCatalog(skills);
  const dropdown = new MainChatComposerDropdown(parent, editor.element, new FileContextManager(new VaultMentionDataProvider(createApp())), {
    providerId: 'codex', providerConfig: catalog.getDropdownConfig(),
    // Codex has no command loader; its catalog discovers skills itself.
    providerDiscovery: createCatalogCommandDiscoveryStore(catalog, async () => ({ result: { status: 'empty' } })),
  });
  const handleInput = vi.fn(() => dropdown.handleInputChange());
  editor.element.addEventListener('input', handleInput);
  try {
    editor.element.value = '$';
    editor.element.selectionStart = editor.element.selectionEnd = 1;
    dropdown.handleInputChange();
    await waitFor(() => within(parent).getByRole('option', { name: '$first-skill' }));
    editor.element.value = '$first';
    editor.element.selectionStart = editor.element.selectionEnd = 6;
    dropdown.handleInputChange();
    await waitFor(() => within(parent).getByRole('option', { name: '$first-skill' }));
    expect(nativeRequest).toHaveBeenCalledTimes(1);
    dropdown.hide();
    name = 'second-skill';
    editor.element.value = '$';
    editor.element.selectionStart = editor.element.selectionEnd = 1;
    dropdown.handleInputChange();
    await waitFor(() => within(parent).getByRole('option', { name: '$second-skill' }));
    expect(within(parent).queryByRole('option', { name: '$first-skill' })).toBeNull();
    expect(nativeRequest).toHaveBeenCalledTimes(2);
    expect((await axe(within(parent).getByRole('option', { name: '$second-skill' }))).violations).toEqual([]);

    fireEvent.click(within(parent).getByRole('option', { name: '$second-skill' }));
    expect(editor.element.value).toBe('$second-skill ');
    expect((await axe(within(parent).getByRole('img', { name: 'Skill: second-skill' }))).violations).toEqual([]);
    const textbox = within(parent).getByRole('textbox', { name: 'Message' });
    fireEvent.keyDown(textbox, { key: 'Backspace', code: 'Backspace' });
    await waitFor(() => expect(handleInput).toHaveBeenCalledTimes(1));
    expect(editor.element.value).toBe('$second-skill');
    expect(within(parent).getByRole('img', { name: 'Skill: second-skill' })).toBeTruthy();
    expect(dropdown.isVisible()).toBe(false);
    fireEvent.keyDown(textbox, { key: 'Backspace', code: 'Backspace' });
    await waitFor(() => expect(handleInput).toHaveBeenCalledTimes(2));
    expect(editor.element.value).toBe('');
    expect(within(parent).queryByRole('img', { name: 'Skill: second-skill' })).toBeNull();
    expect(dropdown.isVisible()).toBe(false);
    expect(nativeRequest).toHaveBeenCalledTimes(2);
  } finally {
    editor.element.removeEventListener('input', handleInput);
    dropdown.destroy();
    editor.destroy();
    parent.remove();
    await skills.dispose();
  }
});


it('accepts a visible prompt suggestion with Tab only, without sending', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const suggestion = new ComposerPromptSuggestion(editor.element, () => true, parent);
  const send = vi.fn();
  editor.element.addEventListener('keydown', event => {
    if (suggestion.handleKeydown(event)) return;
    if (event.key === 'Enter') send();
  }, true);
  try {
    editor.element.focus();
    suggestion.beginTurn();
    suggestion.bindTurn('turn', () => true);
    suggestion.receive('turn', 'Add regression tests');
    const input = within(parent).getByRole('textbox', { name: 'Message' });
    expect(within(parent).getByText('Add regression tests')).toBeDefined();
    expect(within(parent).getByText('(Tab to accept)')).toBeDefined();
    expect(editor.element.value).toBe('');
    expect(input.getAttribute('aria-description')).toBe('Add regression tests. Tab to accept');
    expect(editor.element.getAttribute('aria-description')).toBeNull();
    expect(await axe(parent)).toHaveNoViolations();
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(editor.element.value).toBe('');
    expect(within(parent).getByText('Add regression tests')).toBeDefined();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(editor.element.value).toBe('Add regression tests');
    expect(send).not.toHaveBeenCalled();
    editor.element.value = '';
    fireEvent.input(editor.element);
    expect(within(parent).queryByText('Add regression tests')).toBeNull();
    expect(within(parent).queryByText('(Tab to accept)')).toBeNull();
    expect(within(parent).getByText('Ask to make changes, @mention files, run /commands')).toBeDefined();
  } finally { suggestion.destroy(); editor.destroy(); parent.remove(); }
});

it('describes a suggestion on the unfocused host textbox and hands the description to the editor on focus', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const suggestion = new ComposerPromptSuggestion(editor.element, () => true, parent);
  try {
    suggestion.beginTurn();
    suggestion.bindTurn('turn', () => true);
    suggestion.receive('turn', 'Add regression tests');
    const host = within(parent).getByRole('textbox', { name: 'Message' });
    expect(host).toBe(editor.element);
    expect(host.getAttribute('aria-description')).toBe('Add regression tests. Tab to accept');
    // A restored draft hides the suggestion without an input event.
    editor.element.value = 'Restored draft';
    expect(host.getAttribute('aria-description')).toBeNull();
    editor.element.value = '';
    expect(host.getAttribute('aria-description')).toBe('Add regression tests. Tab to accept');
    editor.element.focus();
    const input = within(parent).getByRole('textbox', { name: 'Message' });
    expect(input).not.toBe(editor.element);
    expect(input.getAttribute('aria-description')).toBe('Add regression tests. Tab to accept');
    expect(editor.element.getAttribute('aria-description')).toBeNull();
  } finally { suggestion.destroy(); editor.destroy(); parent.remove(); }
});

it('retains a hidden suggestion through text, attachments, expanded popups and IME composition', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  let attachments = false;
  const suggestion = new ComposerPromptSuggestion(editor.element, () => !attachments, parent);
  try {
    editor.element.value = 'My draft';
    editor.element.focus();
    suggestion.beginTurn();
    suggestion.bindTurn('turn', () => true);
    suggestion.receive('turn', 'Add regression tests');
    const input = within(parent).getByRole('textbox', { name: 'Message' });
    expect(within(parent).queryByText('Add regression tests')).toBeNull();
    expect(editor.element.value).toBe('My draft');
    for (const text of ['', 'Typing', '/command', '$skill', '']) {
      editor.element.value = text;
      fireEvent.input(editor.element);
      expect(within(parent).queryByText('Add regression tests') !== null).toBe(text === '');
    }
    attachments = true;
    suggestion.refresh();
    expect(within(parent).queryByText('Add regression tests')).toBeNull();
    attachments = false;
    suggestion.refresh();
    expect(within(parent).getByText('Add regression tests')).toBeDefined();
    // Disclosures are not always native buttons.
    const disclosure = parent.createDiv({ text: 'Details', attr: { role: 'button', tabindex: '0', 'aria-expanded': 'false' } });
    disclosure.setAttribute('aria-expanded', 'true');
    await waitFor(() => expect(within(parent).queryByText('Add regression tests')).toBeNull());
    disclosure.setAttribute('aria-expanded', 'false');
    await waitFor(() => expect(within(parent).getByText('Add regression tests')).toBeDefined());
    fireEvent.compositionStart(input);
    expect(suggestion.handleKeydown(new KeyboardEvent('keydown', { key: 'Tab' }))).toBe(false);
    fireEvent.compositionEnd(input);
    expect(suggestion.handleKeydown(new KeyboardEvent('keydown', { key: 'Tab', isComposing: true }))).toBe(false);
    expect(suggestion.handleKeydown(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true }))).toBe(false);
    expect(editor.element.value).toBe('');
    expect(within(parent).getByText('Add regression tests')).toBeDefined();
  } finally { suggestion.destroy(); editor.destroy(); parent.remove(); }
});

it('keeps completion relationships on the current textbox through mount and editing, then releases them', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const app = createApp();
  const originalFiles = app.vault.getFiles();
  app.vault.getFiles = () => [...originalFiles, Object.assign(new TFile(), {
    path: 'Notes/B.md', name: 'B.md', basename: 'B', stat: { mtime: testDate().getTime() },
  })];
  const files = new FileContextManager(new VaultMentionDataProvider(app));
  const input = editor.element;
  // Another tab's composer menu shares the document, so option ids must not collide.
  const otherParent = document.body.createDiv();
  const otherEditor = createEditor(otherParent);
  const otherDropdown = new ComposerDropdownController(otherParent, otherEditor.element, [files.getMentionSource()]);
  const dropdown = new ComposerDropdownController(parent, input, [files.getMentionSource()]);
  try {
    otherEditor.element.value = '@';
    otherEditor.element.selectionStart = otherEditor.element.selectionEnd = 1;
    otherDropdown.handleInputChange();
    await waitFor(() => within(otherParent).getByRole('option', { name: 'Notes/A note.md' }));
    input.value = '@';
    input.selectionStart = input.selectionEnd = 1;
    dropdown.handleInputChange();
    const option = await waitFor(() => within(parent).getByRole('option', { name: 'Notes/A note.md' }));
    const listbox = within(parent).getByRole('listbox');
    const expectRelationships = (textbox: HTMLElement, active: HTMLElement | null) => {
      const activeId = textbox.getAttribute('aria-activedescendant');
      expect(activeId === null ? null : document.getElementById(activeId)).toBe(active);
      expect(document.getElementById(textbox.getAttribute('aria-controls') ?? '')).toBe(listbox);
      expect(textbox.getAttribute('aria-autocomplete')).toBe('list');
    };
    expectRelationships(within(parent).getByRole('textbox', { name: 'Message' }), option);
    input.focus();
    expect(within(parent).getAllByRole('textbox', { name: 'Message' })).toHaveLength(1);
    const textbox = within(parent).getByRole('textbox', { name: 'Message' });
    expect(textbox).not.toBe(input);
    expectRelationships(textbox, option);
    expect(await axe(parent, { runOnly: ['aria-allowed-attr'] })).toHaveNoViolations();
    const second = within(parent).getByRole('option', { name: 'Notes/B.md' });
    dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(second.getAttribute('aria-selected')).toBe('true');
    expectRelationships(textbox, second);
    fireEvent.mouseEnter(option);
    fireEvent.mouseMove(option);
    expect(option.getAttribute('aria-selected')).toBe('true');
    expectRelationships(textbox, option);
    // Editor updates must not strip relationships written by the menu.
    fireEvent.keyDown(textbox, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(input.value).toBe('@\n'));
    expectRelationships(textbox, option);
    input.value = '@nonexistent';
    input.selectionStart = input.selectionEnd = input.value.length;
    dropdown.handleInputChange();
    expect(textbox.getAttribute('aria-activedescendant')).toBeNull();
    await waitFor(() => within(parent).getByRole('option', { name: 'No matches' }));
    expectRelationships(textbox, null);
    expect(dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(true);
    expect(textbox.getAttribute('aria-activedescendant')).toBeNull();
    expect(textbox.getAttribute('aria-controls')).toBeNull();
    dropdown.destroy();
    expect(textbox.getAttribute('aria-autocomplete')).toBeNull();
    expect(await axe(parent, { runOnly: ['aria-allowed-attr'] })).toHaveNoViolations();
  } finally {
    dropdown.destroy(); otherDropdown.destroy(); files.destroy();
    editor.destroy(); otherEditor.destroy(); parent.remove(); otherParent.remove();
  }
});

it('leaves Resume picker relationships intact when an inactive completion controller is destroyed', async () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const files = new FileContextManager(new VaultMentionDataProvider(createApp()));
  const dropdown = new ComposerDropdownController(parent, editor.element, [files.getMentionSource()]);
  let resume: ResumeSessionDropdown | undefined;
  try {
    editor.element.value = '@A';
    editor.element.selectionStart = editor.element.selectionEnd = 2;
    dropdown.handleInputChange();
    await waitFor(() => within(parent).getByRole('option', { name: 'Notes/A note.md' }));
    dropdown.hide();
    editor.element.focus();
    const textbox = within(parent).getByRole('textbox', { name: 'Message' });
    resume = new ResumeSessionDropdown(parent, editor.element, [{
      id: 'previous', providerId: 'claude', title: 'Previous conversation',
      createdAt: testDate({ minutes: -2 }).getTime(), lastActivityAt: testDate({ minutes: -1 }).getTime(),
    }], null, {
      onSelect: () => undefined, onDismiss: () => resume?.destroy(),
    });
    const listbox = within(parent).getByRole('listbox', { name: 'Resume conversation' });
    const option = within(listbox).getByRole('option', { name: /Previous conversation/ });
    expect(textbox.getAttribute('aria-activedescendant')).toBe(option.id);
    expect(textbox.getAttribute('aria-controls')).toBe(listbox.id);
    dropdown.destroy();
    expect(textbox.getAttribute('aria-activedescendant')).toBe(option.id);
    expect(textbox.getAttribute('aria-controls')).toBe(listbox.id);
    expect(textbox.getAttribute('aria-haspopup')).toBe('listbox');
    expect(resume.isVisible()).toBe(true);
    expect(await axe(parent, { runOnly: ['aria-allowed-attr'] })).toHaveNoViolations();
    resume.handleKeydown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(textbox.getAttribute('aria-activedescendant')).toBeNull();
    expect(textbox.getAttribute('aria-controls')).toBeNull();
    expect(textbox.getAttribute('aria-haspopup')).toBeNull();
    expect(textbox.getAttribute('aria-autocomplete')).toBeNull();
  } finally { resume?.destroy(); dropdown.destroy(); files.destroy(); editor.destroy(); parent.remove(); }
});


it('localizes the default composer hint before and after CodeMirror mounts', () => {
  setLocale('en');
  const englishHint = t('chat.composer.placeholder');
  const englishMessage = t('chat.composer.message');
  setLocale('zh-CN');
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    const hint = t('chat.composer.placeholder');
    const messageLabel = t('chat.composer.message');
    expect(hint).not.toBe(englishHint);
    expect(messageLabel).not.toBe(englishMessage);
    expect(editor.element.placeholder).toBe(hint);
    expect(within(parent).getByRole('textbox', { name: messageLabel }).getAttribute('data-placeholder')).toBe(hint);
    editor.element.focus();
    expect(within(parent).getByRole('textbox', { name: messageLabel })).toBeDefined();
    expect(within(parent).getByText(hint)).toBeDefined();
  } finally {
    editor.destroy();
    parent.remove();
    setLocale('en');
  }
});


it('localizes the linked content removal button through the info row', async () => {
  setLocale('en');
  const englishRemoveLabel = t('chat.removeItem', { item: t('chat.linkedContent.path', { path: 'Notes/A.md' }) });
  setLocale('zh-CN');
  const parent = document.body.createDiv();
  const row = new ComposerInfoRow(parent);
  const remove = vi.fn();
  const chip = new LinkedContentChip(row, vi.fn(), remove);
  try {
    const removeLabel = t('chat.removeItem', { item: t('chat.linkedContent.path', { path: 'Notes/A.md' }) });
    expect(removeLabel).not.toBe(englishRemoveLabel);
    chip.render({ path: 'Notes/A.md', label: 'A', icon: 'file-text', missing: false, target: null }, true);
    const button = within(parent).getByRole('button', { name: removeLabel });
    expect(await axe(parent)).toHaveNoViolations();
    fireEvent.click(button);
    expect(remove).toHaveBeenCalledTimes(1);
  } finally {
    chip.destroy();
    row.destroy();
    parent.remove();
    setLocale('en');
  }
});


it('localizes image attachment labels and removal controls', async () => {
  setLocale('en');
  const englishAttachment = t('chat.images.attachment', { name: 'photo.png', size: '500 B' });
  setLocale('zh-CN');
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const images = new ImageContextManager({ pushScope: vi.fn(), popScope: vi.fn() }, parent, editor.element, {});
  try {
    const attachmentLabel = t('chat.images.attachment', { name: 'photo.png', size: '500 B' });
    expect(attachmentLabel).not.toBe(englishAttachment);
    images.setImages([{ id: 'image', name: 'photo.png', mediaType: 'image/png', data: 'dGVzdA==', size: 500, source: 'paste' }]);
    fireEvent.click(within(parent).getByRole('button', { name: attachmentLabel }));
    const preview = within(document.body).getByRole('dialog', { name: t('chat.images.preview', { name: 'photo.png' }) });
    expect(within(preview).getByRole('img', { name: 'photo.png' })).toBeDefined();
    expect(await axe(preview)).toHaveNoViolations();
    fireEvent.click(within(preview).getByRole('button', { name: t('chat.images.closePreview') }));
    const remove = within(parent).getByRole('button', { name: t('chat.removeItem', { item: attachmentLabel }) });
    expect(await axe(remove)).toHaveNoViolations();
    fireEvent.click(remove);
    expect(images.getAttachedImages()).toEqual([]);
  } finally {
    images.destroy();
    editor.destroy();
    parent.remove();
    setLocale('en');
  }
});


it('localizes image overflow controls and updates their accessible names on expansion', async () => {
  setLocale('en');
  const englishMoreContext = t('chat.composer.moreContext', { count: 2 });
  setLocale('zh-CN');
  const parent = document.body.createDiv();
  // jsdom has no layout engine or host stylesheet; supply row metrics and host visibility semantics.
  const style = parent.createEl('style', { text: '.claudian-hidden, .claudian-context-chip--overflow-hidden { display: none; }' });
  const editor = createEditor(parent);
  const trayEl = parent.createDiv();
  const tray = new ComposerContextTray(trayEl);
  const images = new ImageContextManager({ pushScope: vi.fn(), popScope: vi.fn() }, parent, editor.element, {}, undefined, tray);
  try {
    const moreContext = t('chat.composer.moreContext', { count: 2 });
    const moreItems = t('chat.composer.moreItems', { count: 2 });
    const showLess = t('chat.composer.showLess');
    const photo3Label = t('chat.images.attachment', { name: 'photo-3.png', size: '500 B' });
    expect(moreContext).not.toBe(englishMoreContext);
    images.setImages(Array.from({ length: 4 }, (_, index) => ({
      id: `image-${index}`, name: `photo-${index}.png`, mediaType: 'image/png' as const,
      data: 'dGVzdA==', size: 500, source: 'paste' as const,
    })));
    const chips = trayEl.querySelectorAll<HTMLElement>('.claudian-context-chip');
    [0, 0, 38, 76].forEach((top, index) => Object.defineProperties(chips[index], {
      offsetParent: { configurable: true, value: trayEl },
      offsetTop: { configurable: true, value: top }, offsetHeight: { configurable: true, value: 20 },
    }));
    tray.refreshLayout();
    const more = within(trayEl).getByRole('button', { name: moreContext });
    expect(more.textContent).toBe(moreItems);
    fireEvent.click(more);
    const less = within(trayEl).getByRole('button', { name: showLess });
    expect(less).toBe(more);
    expect(less.textContent).toBe(showLess);
    expect(less.getAttribute('aria-expanded')).toBe('true');
    expect(within(trayEl).getByRole('button', { name: photo3Label })).toBeDefined();
    expect(await axe(trayEl)).toHaveNoViolations();
    fireEvent.click(less);
    expect(within(trayEl).getByRole('button', { name: moreContext })).toBe(more);
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(within(trayEl).queryByRole('button', { name: photo3Label })).toBeNull();
  } finally {
    images.destroy(); tray.destroy(); editor.destroy(); style.remove(); parent.remove(); setLocale('en');
  }
});


it.each(['loading', 'error'] as const)('localizes provider command %s wrappers through the real dropdown', async status => {
  setLocale('en');
  const englishLabel = t(status === 'loading' ? 'chat.suggestions.providerLoading' : 'chat.suggestions.providerRetry');
  setLocale('zh-CN');
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  const files = new FileContextManager(new VaultMentionDataProvider(createApp()));
  const snapshot: ProviderCommandDiscoverySnapshot<ProviderCommandEntry> = status === 'loading'
    ? { status: 'loading' } : { status: 'error', message: 'Native discovery failure', retryable: true };
  const dropdown = new MainChatComposerDropdown(parent, editor.element, files, {
    providerId: 'codex', providerDiscovery: {
      getSnapshot: () => snapshot, load: async () => ({ status: 'empty' }), retry: async () => ({ status: 'empty' }), subscribe: () => () => undefined,
    },
  });
  try {
    const localizedLabel = t(status === 'loading' ? 'chat.suggestions.providerLoading' : 'chat.suggestions.providerRetry');
    expect(localizedLabel).not.toBe(englishLabel);
    editor.element.value = '/';
    editor.element.selectionStart = editor.element.selectionEnd = 1;
    dropdown.handleInputChange();
    const expectedTexts = status === 'loading'
      ? [localizedLabel] : [localizedLabel, 'Native discovery failure'];
    await waitFor(() => expect(expectedTexts.map(text => within(parent).getByText(text).textContent)).toEqual(expectedTexts));
    const optionName = status === 'loading' ? localizedLabel : new RegExp(t('common.retry'));
    expect(within(parent).getByRole('option', { name: optionName })).toBeDefined();
  } finally {
    dropdown.destroy(); files.destroy(); editor.destroy(); parent.remove(); setLocale('en');
  }
});

it('places the caret after multiline replacement text using editor offsets', () => {
  const parent = document.body.createDiv();
  const editor = createEditor(parent);
  try {
    editor.element.value = 'a-b';
    editor.element.replaceText!(1, 2, 'c\r\nd');
    expect(editor.element.value).toBe('ac\ndb');
    expect(editor.element.selectionStart).toBe(4);
  } finally {
    editor.destroy();
    parent.remove();
  }
});
