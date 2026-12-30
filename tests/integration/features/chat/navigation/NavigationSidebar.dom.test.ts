// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { axe } from '@test/helpers/accessibility';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { fireEvent, isInaccessible, waitFor, within } from '@testing-library/dom';

import type { ProviderCapabilities } from '@/core/providers/types';
import { NavigationSidebar } from '@/features/chat/navigation/NavigationSidebar';
import { setupCollapsible } from '@/features/chat/rendering/collapsible';
import { MessageActions } from '@/features/chat/rendering/MessageActions';
import { setLocale, t } from '@/i18n/i18n';

const css = readFileSync(path.resolve('src/style/components/nav-sidebar.css'), 'utf8');
const sidebars: NavigationSidebar[] = [];

afterEach(() => {
  for (const sidebar of sidebars.splice(0)) sidebar.destroy();
  setLocale('en');
  document.head.replaceChildren();
  document.body.replaceChildren();
});

/** The first prompt's real action row, whose directory button opens `sidebar`'s directory. */
function addDirectoryButton(messagesEl: HTMLElement, sidebar: NavigationSidebar): void {
  const msgEl = messagesEl.querySelector<HTMLElement>('.claudian-message-user')!;
  msgEl.querySelector('.claudian-message-actions')?.remove();
  new MessageActions(messagesEl, () => ({}) as ProviderCapabilities,
    { toggleDirectory: (button, takeFocus) => sidebar.toggleDirectory(button, takeFocus) }, () => false,
  ).decorateUserMessage(msgEl, { id: 'first', role: 'user', content: '', timestamp: 0 }, 'First question');
}

function mount(scrollable: boolean) {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const parentEl = document.body.createDiv();
  const messagesEl = parentEl.createDiv();
  for (const title of ['First question', 'Second question']) {
    messagesEl.createDiv({ cls: 'claudian-message claudian-message-user', attr: { 'data-toc-title': title } });
  }
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: scrollable ? 2_000 : 400 });
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, value: 400 });
  messagesEl.scrollTo = vi.fn() as never;

  const sidebar = new NavigationSidebar(parentEl, messagesEl);
  sidebars.push(sidebar);
  addDirectoryButton(messagesEl, sidebar);
  return { parentEl, messagesEl, sidebar, view: within(parentEl) };
}

it('localizes the named navigation controls and the directory in the selected locale', () => {
  const englishDirectory = t('chat.navigation.directory');
  expect(setLocale('zh-CN')).toBe(true);
  const { messagesEl, sidebar, view } = mount(true);

  const names = {
    directory: t('chat.navigation.directory'),
    bottom: t('chat.navigation.scrollToBottom'),
  };
  expect(names.directory).not.toBe(englishDirectory);
  for (const name of [names.directory, names.bottom]) {
    const button = view.getByRole('button', { name });
    expect(button.getAttribute('type')).toBe('button');
  }
  // Obsidian turns aria-label into a hover tooltip, which would cover the text.
  expect(view.getByRole('button', { name: names.bottom }).closest('[aria-label]')).toBeNull();

  // External geometry the owner must target; jsdom lays nothing out.
  const secondMessage = messagesEl.querySelectorAll<HTMLElement>('.claudian-message-user')[1];
  Object.defineProperty(secondMessage, 'offsetTop', { configurable: true, value: 1_200 });
  Object.defineProperty(messagesEl, 'scrollTop', { configurable: true, value: 1_000 });

  const navigate = vi.fn();
  sidebar.setOnNavigate(navigate);

  fireEvent.click(view.getByRole('button', { name: names.bottom }));
  expect(navigate).toHaveBeenNthCalledWith(1, 'bottom');
  expect(messagesEl.scrollTo).toHaveBeenLastCalledWith({ top: 2_000, behavior: 'smooth' });

  const directory = view.getByRole('button', { name: names.directory });
  expect(directory.getAttribute('aria-expanded')).toBe('false');
  directory.focus();
  expect(document.activeElement).toBe(directory);
  fireEvent.click(directory);
  expect(directory.getAttribute('aria-expanded')).toBe('true');
  // The heading reuses the directory name; entries keep the user-authored titles and numbering.
  expect(view.getByText(names.directory, { selector: 'div' })).toBeTruthy();
  expect(view.getByRole('button', { name: '1. First question' })).toBeTruthy();

  const entry = view.getByRole('button', { name: '2. Second question' });
  expect(entry.getAttribute('type')).toBe('button');
  entry.focus();
  expect(document.activeElement).toBe(entry);
  fireEvent.click(entry);
  expect(navigate).toHaveBeenNthCalledWith(2, 'away');
  expect(messagesEl.scrollTo).toHaveBeenLastCalledWith({ top: 1_190, behavior: 'smooth' });
  expect(view.queryByRole('button', { name: '2. Second question' })).toBeNull();
  expect(directory.getAttribute('aria-expanded')).toBe('false');
});

it('closes the directory once no prompt is left', async () => {
  const { messagesEl, view } = mount(true);
  fireEvent.click(view.getByRole('button', { name: 'Conversation directory' }));
  expect(view.getByRole('button', { name: '1. First question' })).toBeTruthy();

  for (const message of Array.from(messagesEl.querySelectorAll('.claudian-message-user'))) message.remove();

  await waitFor(() => expect(view.queryByText('Conversation directory')).toBeNull());
  expect(view.queryAllByRole('button').map(button => button.textContent)).toEqual(['Scroll to bottom']);
});

it('moves from one prompt\'s button to another\'s, and closes from the same one', () => {
  const { messagesEl, sidebar, view } = mount(true);
  const [first, second] = Array.from({ length: 2 }, () => messagesEl.createEl('button'));
  sidebar.toggleDirectory(first);
  sidebar.toggleDirectory(second);
  expect([first, second].map(button => button.getAttribute('aria-expanded'))).toEqual(['false', 'true']);
  expect(view.getAllByRole('button', { name: '2. Second question' })).toHaveLength(1);
  sidebar.toggleDirectory(second);
  expect(second.getAttribute('aria-expanded')).toBe('false');
  expect(view.queryByRole('button', { name: '2. Second question' })).toBeNull();
});

it('moves keyboard focus into the directory, and leaves a pointer user\'s focus alone', () => {
  const { view } = mount(true);
  const directory = view.getByRole('button', { name: 'Conversation directory' });
  directory.focus();
  fireEvent.click(directory, { detail: 1 });
  expect(document.activeElement).toBe(directory);
  fireEvent.click(directory, { detail: 1 });
  fireEvent.click(directory, { detail: 0 });
  expect(document.activeElement).toBe(view.getByRole('button', { current: true }));
  // Focus would keep the old prompt's action row on screen after a click elsewhere in the list.
  fireEvent.click(view.getByRole('button', { name: '2. Second question' }), { detail: 1 });
  expect(document.activeElement).not.toBe(directory);
});

it('offers history navigation as named native buttons and the directory as a disclosure', async () => {
  const { parentEl, messagesEl, view } = mount(true);

  for (const name of ['Conversation directory', 'Scroll to bottom']) {
    expect(view.getByRole('button', { name }).getAttribute('type')).toBe('button');
  }

  const directory = view.getByRole('button', { name: 'Conversation directory' });
  expect(directory.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(directory);
  expect(directory.getAttribute('aria-expanded')).toBe('true');

  const entry = view.getByRole('button', { name: '2. Second question' });
  expect(entry.getAttribute('type')).toBe('button');
  expect((await axe(parentEl)).violations).toEqual([]);

  fireEvent.click(entry);
  expect(messagesEl.scrollTo).toHaveBeenCalled();
  expect(view.queryByRole('button', { name: '2. Second question' })).toBeNull();
  expect(directory.getAttribute('aria-expanded')).toBe('false');
});

it.each(['select', 'escape'] as const)('returns focus to the directory toggle after keyboard %s', async action => {
  const { parentEl, view, messagesEl } = mount(true);
  const toggle = view.getByRole('button', { name: 'Conversation directory' });
  toggle.focus();
  fireEvent.click(toggle);
  const entry = view.getByRole('button', { name: '2. Second question' });
  entry.focus();
  if (action === 'escape') fireEvent.keyDown(entry, { key: 'Escape' });
  else fireEvent.click(entry, { detail: 0 });
  expect(view.queryByRole('button', { name: '2. Second question' })).toBeNull();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(toggle);
  expect(vi.mocked(messagesEl.scrollTo).mock.calls.length).toBe(action === 'select' ? 1 : 0);
  expect(await axe(parentEl)).toHaveNoViolations();
});

const nextFrame = () => new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));

function grow(messagesEl: HTMLElement, scrollHeight: number): void {
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: scrollHeight });
  triggerResize(messagesEl.lastElementChild!, { contentRect: new DOMRectReadOnly(), contentBoxSize: [], borderBoxSize: [], devicePixelContentBoxSize: [] });
}

async function scrollTo(messagesEl: HTMLElement, top: number): Promise<void> {
  messagesEl.scrollTop = top;
  fireEvent.scroll(messagesEl);
  await nextFrame();
}

it('offers the way back to the end only away from it, and brightens it only for new content below the reader', async () => {
  const { messagesEl, view, parentEl } = mount(true);
  const bottom = view.getByRole('button', { name: 'Scroll to bottom' });
  const tone = () => getComputedStyle(bottom).color;
  const dim = tone();
  await scrollTo(messagesEl, 1100);
  expect(isInaccessible(bottom)).toBe(false);
  expect(tone()).toBe(dim);
  grow(messagesEl, 2_100);
  await nextFrame();
  expect(tone()).not.toBe(dim);
  expect(await axe(parentEl)).toHaveNoViolations();
  await scrollTo(messagesEl, 1700);
  expect(isInaccessible(bottom)).toBe(true);
  await scrollTo(messagesEl, 1200);
  expect(isInaccessible(bottom)).toBe(false);
  expect(tone()).toBe(dim);
  // An earlier diagram pushes the reader and the end down by the same amount.
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 2_300 });
  await scrollTo(messagesEl, messagesEl.scrollTop + 200);
  expect(tone()).toBe(dim);
});

it('does not report the longer transcript of a narrower pane as new, but still reports output after it', async () => {
  const { messagesEl, view } = mount(true);
  const bottom = view.getByRole('button', { name: 'Scroll to bottom' });
  const tone = () => getComputedStyle(bottom).color;
  await scrollTo(messagesEl, 1000);
  const dim = tone();
  Object.defineProperty(messagesEl, 'clientWidth', { configurable: true, value: 300 });
  grow(messagesEl, 2_600);
  await nextFrame();
  expect(tone()).toBe(dim);
  grow(messagesEl, 2_700);
  await nextFrame();
  expect(tone()).not.toBe(dim);
});

it.each([
  ['click', (header: HTMLElement) => fireEvent.click(header)],
  ['Enter', (header: HTMLElement) => fireEvent.keyDown(header, { key: 'Enter' })],
])('does not report content the reader expanded with %s as new, but still reports output after it', async (_name, toggle) => {
  const { messagesEl, view } = mount(true);
  const bottom = view.getByRole('button', { name: 'Scroll to bottom' });
  const tone = () => getComputedStyle(bottom).color;
  const card = messagesEl.createDiv();
  const header = card.createDiv({ text: 'Read' });
  setupCollapsible(card, header, card.createDiv(), { isExpanded: false });
  await scrollTo(messagesEl, 1000);
  const dim = tone();
  toggle(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  grow(messagesEl, 2_200);
  await nextFrame();
  expect(tone()).toBe(dim);
  grow(messagesEl, 2_300);
  await nextFrame();
  expect(tone()).not.toBe(dim);
});

it('marks the prompt the directory was opened from, counting prompts not rendered yet, and keeps the mark while scrolling', async () => {
  const { parentEl, messagesEl, sidebar } = mount(true);
  sidebar.destroy();
  const prompts = Array.from(messagesEl.querySelectorAll<HTMLElement>('.claudian-message-user'));
  const rendered = prompts.map((element, index) => ({ title: `Rendered ${index + 1}`, element, reveal: () => element }));
  const next = new NavigationSidebar(parentEl, messagesEl, () => [{ title: 'Earlier', reveal: () => null }, ...rendered]);
  sidebars.push(next);
  const view = within(parentEl);
  const current = () => view.getAllByRole('button', { current: true }).map(item => item.textContent);

  const [first, second] = prompts.map(prompt => prompt.createEl('button'));
  next.toggleDirectory(second);
  expect(current()).toEqual(['3. Rendered 2']);
  await scrollTo(messagesEl, 0);
  expect(current()).toEqual(['3. Rendered 2']);
  next.toggleDirectory(first);
  expect(current()).toEqual(['2. Rendered 1']);
});

it('leaves focus in the composer when Escape closes a directory opened from elsewhere', () => {
  const { sidebar, view } = mount(true);
  const composer = document.body.createEl('textarea');
  const directory = view.getByRole('button', { name: 'Conversation directory' });
  fireEvent.click(directory, { detail: 1 });
  composer.focus();

  expect(sidebar.handleEscape()).toBe(true);
  expect(directory.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(composer);

  fireEvent.click(directory);
  view.getByRole('button', { name: /First question/ }).focus();
  sidebar.handleEscape();
  expect(document.activeElement).toBe(directory);
});

it('opens the directory scrolled to its prompt', () => {
  const { parentEl, messagesEl, sidebar } = mount(true);
  const prompts = Array.from({ length: 28 }, (_, index) => messagesEl.createDiv({
    cls: 'claudian-message-user', attr: { 'data-toc-title': `Question ${index + 3}` },
  }));
  // External geometry: 20px rows in a list that shows three of them.
  const rowTop = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches('.claudian-nav-toc-item') ? Array.from(this.parentElement!.children).indexOf(this) * 20 : 0;
  });
  const rowHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(20);
  const listHeight = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(60);
  onTestFinished(() => { for (const spy of [rowTop, rowHeight, listHeight]) spy.mockRestore(); });

  sidebar.toggleDirectory(prompts[18].createEl('button'));
  expect(parentEl.querySelector('.claudian-nav-toc-list')!.scrollTop).toBe(20 * 20 - 20);
});

describe('directory placement', () => {
  /** External geometry: a pane, a 20px button in it, and a list that would be `listHeight` tall. */
  function layOut(buttonTop: number, paneHeight: number, listHeight = 420) {
    const mounted = mount(true);
    const { parentEl, messagesEl, view } = mounted;
    const directory = view.getByRole('button', { name: 'Conversation directory' });
    const setPane = (height: number) => {
      parentEl.getBoundingClientRect = () => ({ top: 0, bottom: height, height }) as DOMRect;
      Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, value: height });
    };
    setPane(paneHeight);
    directory.getBoundingClientRect = () => ({ top: buttonTop, bottom: buttonTop + 20 }) as DOMRect;
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(listHeight);
    onTestFinished(() => { height.mockRestore(); });
    const placement = () => {
      const style = getComputedStyle(parentEl.querySelector('.claudian-nav-toc-popover')!);
      return ['top', 'bottom', 'max-height'].map(name => style.getPropertyValue(`--claudian-directory-${name}`));
    };
    return { ...mounted, directory, setPane, placement };
  }

  it.each([
    ['below a prompt near the top', 100, 800, 420, ['126px', 'auto', '420px']],
    ['above a prompt near the end', 700, 800, 420, ['auto', '106px', '420px']],
    ['on the roomier side of a short pane, no taller than it', 300, 500, 420, ['auto', '206px', '288px']],
    ['over the button when neither side shows an entry', 50, 120, 420, ['6px', 'auto', '108px']],
    ['beside the button when a short list fits there', 40, 160, 80, ['66px', 'auto', '88px']],
  ])('opens %s', (_name, buttonTop, paneHeight, listHeight, expected) => {
    const { directory, placement } = layOut(buttonTop, paneHeight, listHeight);
    fireEvent.click(directory);
    expect(placement()).toEqual(expected);
  });

  it('moves with the pane when it is resized, and stays put while the transcript scrolls', async () => {
    const { directory, messagesEl, setPane, placement } = layOut(300, 800);
    await scrollTo(messagesEl, 10);
    fireEvent.click(directory);
    expect(placement()).toEqual(['326px', 'auto', '420px']);
    directory.getBoundingClientRect = () => ({ top: 250, bottom: 270 }) as DOMRect;
    await scrollTo(messagesEl, 50);
    expect(placement()).toEqual(['326px', 'auto', '420px']);
    setPane(300);
    grow(messagesEl, 2_000);
    await nextFrame();
    expect(placement()).toEqual(['auto', '56px', '238px']);
  });

  it('keeps its place while its tab is hidden, when the pane measures nothing', async () => {
    const { directory, messagesEl, setPane, placement } = layOut(300, 800);
    await scrollTo(messagesEl, 10);
    fireEvent.click(directory);
    for (const height of [0, 800]) {
      setPane(height);
      grow(messagesEl, 2_000);
      await nextFrame();
      expect(placement()).toEqual(['326px', 'auto', '420px']);
    }
  });

  it('keeps the focused entry in view when the pane is resized', async () => {
    const { directory, messagesEl, setPane, view } = layOut(300, 800);
    await scrollTo(messagesEl, 10);
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    onTestFinished(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); });
    fireEvent.click(directory);
    const entry = view.getByRole('button', { name: '2. Second question' });
    const resize = async (height: number) => {
      setPane(height);
      grow(messagesEl, 2_000);
      await nextFrame();
    };
    entry.focus();
    await resize(300);
    expect(scrollIntoView.mock.contexts).toEqual([entry]);
    // The list keeps its own scroll position while focus is elsewhere.
    directory.focus();
    await resize(400);
    expect(scrollIntoView).toHaveBeenCalledOnce();
  });
});

it('keeps keyboard focus on its entry when another prompt arrives', async () => {
  const { messagesEl, sidebar, view } = mount(true);
  const directory = view.getByRole('button', { name: 'Conversation directory' });
  fireEvent.click(directory);
  view.getByRole('button', { name: '2. Second question' }).focus();
  messagesEl.createDiv({ cls: 'claudian-message-user', attr: { 'data-toc-title': 'Queued question' } });
  await waitFor(() => expect(view.getByRole('button', { name: '3. Queued question' })).toBeTruthy());
  expect(document.activeElement).toBe(view.getByRole('button', { name: '2. Second question' }));
  sidebar.handleEscape();
  expect(document.activeElement).toBe(directory);
});

it('closes the directory when a rerender replaces the prompt it was opened from', async () => {
  const { messagesEl, view } = mount(true);
  fireEvent.click(view.getByRole('button', { name: 'Conversation directory' }));
  const first = messagesEl.querySelector('.claudian-message-user')!;
  first.replaceWith(first.cloneNode(true));
  await waitFor(() => expect(view.queryByRole('button', { name: '1. First question' })).toBeNull());
});

it('stops measuring the transcript on destroy, including queued and later visibility updates', () => {
  vi.useFakeTimers();
  try {
    const { messagesEl, sidebar, view } = mount(false);
    const measure = vi.fn(() => 2_000);
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, get: measure });
    sidebar.updateVisibility();
    vi.advanceTimersToNextFrame();
    expect(view.getByRole('button', { name: 'Scroll to bottom' })).toBeInstanceOf(HTMLButtonElement);
    expect(measure).toHaveBeenCalled();
    measure.mockClear();
    sidebar.updateVisibility();
    sidebar.destroy();
    vi.advanceTimersToNextFrame();
    expect(measure).not.toHaveBeenCalled();
    sidebar.updateVisibility();
    vi.advanceTimersToNextFrame();
    expect(measure).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the way back to the end out of the accessibility tree and tab order while it is not shown', () => {
  const { view } = mount(false);

  expect(view.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
  // The control still exists, so the empty query reflects its hidden state.
  expect(view.getByText('Scroll to bottom')).toBeTruthy();
});

// Expected names are acceptance literals: the title keeps whole characters and
// the 80-unit cap (ellipsis included), never slicing a surrogate pair apart.
const EMOJI = '😀';
const directoryTitleCases = [
  [
    'truncates at a surrogate pair boundary without splitting the pair',
    `${'x'.repeat(76)}${EMOJI}tail`,
    `${'x'.repeat(76)}...`,
  ],
  [
    'keeps a surrogate pair that fits before the truncation boundary',
    `${'x'.repeat(75)}${EMOJI}tail`,
    `${'x'.repeat(75)}${EMOJI}...`,
  ],
  [
    'leaves an exact 80-unit title unchanged',
    `${'x'.repeat(78)}${EMOJI}`,
    `${'x'.repeat(78)}${EMOJI}`,
  ],
] as const;

function addUserPrompt(messagesEl: HTMLElement, rawText: string): HTMLElement {
  const msgEl = messagesEl.createDiv({ cls: 'claudian-message claudian-message-user' });
  msgEl.createDiv({ cls: 'claudian-message-content', text: rawText });
  return msgEl;
}

describe.each(directoryTitleCases)('directory title: %s', (_name, rawText, expectedTitle) => {
  it('shows the published title from real MessageActions metadata', () => {
    const { messagesEl, sidebar, view } = mount(true);
    messagesEl.replaceChildren();
    const msgEl = addUserPrompt(messagesEl, rawText);
    addDirectoryButton(messagesEl, sidebar);
    const actions = new MessageActions(
      messagesEl, () => ({}) as ProviderCapabilities, {}, () => false,
    );
    actions.applyTocTitle(msgEl, rawText);

    fireEvent.click(view.getByRole('button', { name: 'Conversation directory' }));
    expect(view.getByRole('button', { name: `1. ${expectedTitle}` }).textContent).toBe(`1. ${expectedTitle}`);
  });
});

it('falls back to visible message text without metadata through the same formatter', () => {
  const rawText = `${'x'.repeat(76)}${EMOJI}tail`;
  const { messagesEl, sidebar, view } = mount(true);
  messagesEl.replaceChildren();
  addUserPrompt(messagesEl, rawText);
  sidebar.toggleDirectory(messagesEl.createEl('button'));
  expect(view.getByRole('button', { name: `1. ${'x'.repeat(76)}...` }).textContent).toBe(`1. ${'x'.repeat(76)}...`);
});

describe('transcript growth', () => {
  const NativeObserver = window.MutationObserver;
  afterEach(() => {
    window.MutationObserver = NativeObserver;
    globalThis.MutationObserver = NativeObserver;
  });

  /** Counts the mutation records delivered to observers created from now on. */
  function countDeliveredRecords(): { count: number } {
    const delivered = { count: 0 };
    class CountingObserver extends NativeObserver {
      constructor(callback: MutationCallback) {
        super((records, observer) => {
          delivered.count += records.length;
          callback(records, observer);
        });
      }
    }
    window.MutationObserver = CountingObserver;
    globalThis.MutationObserver = CountingObserver;
    return delivered;
  }

  it('receives no mutation records while a reply renders inside its message', async () => {
    const delivered = countDeliveredRecords();
    const { messagesEl } = mount(false);
    const reply = messagesEl.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    await Promise.resolve();
    const afterNewMessage = delivered.count;
    expect(afterNewMessage).toBeGreaterThan(0);

    const content = reply.createDiv({ cls: 'claudian-message-content' });
    for (let index = 0; index < 200; index += 1) content.createSpan({ cls: 'token', text: 'x' });
    await Promise.resolve();
    expect(delivered.count).toBe(afterNewMessage);
  });

  it('shows the navigation once a message grows the transcript past its height', async () => {
    const { messagesEl, parentEl } = mount(false);
    const reply = messagesEl.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    await Promise.resolve();
    // Let the frame the new message scheduled apply before the transcript grows.
    await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
    const container = parentEl.querySelector('.claudian-nav-sidebar')!;
    expect(container.classList.contains('visible')).toBe(false);

    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 2_000 });
    triggerResize(reply, { contentRect: new DOMRectReadOnly(0, 0, 300, 1_600) } as Omit<ResizeObserverEntry, 'target'>);

    await waitFor(() => expect(container.classList.contains('visible')).toBe(true));
  });

  it('refreshes an open directory when a prompt title changes', async () => {
    const { messagesEl, view } = mount(true);
    fireEvent.click(view.getByRole('button', { name: 'Conversation directory' }));
    messagesEl.querySelector('.claudian-message-user')!.setAttribute('data-toc-title', 'Renamed question');
    await waitFor(() => expect(view.getByRole('button', { name: '1. Renamed question' })).toBeTruthy());
  });
});
