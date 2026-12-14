// @test-ci {"inputs":["src/style/**"]}
/** @vitest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { axe } from '@test/helpers/accessibility';
import { triggerResize } from '@test/helpers/dom/ResizeObserver';
import { fireEvent, waitFor, within } from '@testing-library/dom';

import type { ProviderCapabilities } from '@/core/providers/types';
import { NavigationSidebar } from '@/features/chat/navigation/NavigationSidebar';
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
  return { parentEl, messagesEl, sidebar, view: within(parentEl) };
}

it('localizes the named navigation controls and the directory in the selected locale', () => {
  const englishDirectory = t('chat.navigation.directory');
  expect(setLocale('zh-CN')).toBe(true);
  const { messagesEl, sidebar, view } = mount(true);

  const names = {
    top: t('chat.navigation.scrollToTop'),
    previous: t('chat.navigation.previousMessage'),
    directory: t('chat.navigation.directory'),
    next: t('chat.navigation.nextMessage'),
    bottom: t('chat.navigation.scrollToBottom'),
  };
  expect(names.directory).not.toBe(englishDirectory);
  for (const name of [names.top, names.previous, names.directory, names.next, names.bottom]) {
    expect(view.getByRole('button', { name }).getAttribute('type')).toBe('button');
  }

  // External geometry the owner must target; jsdom lays nothing out.
  const [firstMessage, secondMessage] = Array.from(
    messagesEl.querySelectorAll<HTMLElement>('.claudian-message-user'),
  );
  Object.defineProperty(firstMessage, 'offsetTop', { configurable: true, value: 600 });
  Object.defineProperty(secondMessage, 'offsetTop', { configurable: true, value: 1_200 });
  Object.defineProperty(messagesEl, 'scrollTop', { configurable: true, value: 1_000 });

  const navigate = vi.fn();
  sidebar.setOnNavigate(navigate);

  fireEvent.click(view.getByRole('button', { name: names.top }));
  expect(navigate).toHaveBeenNthCalledWith(1, 'away');
  expect(messagesEl.scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });

  fireEvent.click(view.getByRole('button', { name: names.bottom }));
  expect(navigate).toHaveBeenNthCalledWith(2, 'bottom');
  expect(messagesEl.scrollTo).toHaveBeenLastCalledWith({ top: 2_000, behavior: 'smooth' });

  fireEvent.click(view.getByRole('button', { name: names.previous }));
  expect(navigate).toHaveBeenNthCalledWith(3, 'away');
  expect(messagesEl.scrollTo).toHaveBeenLastCalledWith({ top: 590, behavior: 'smooth' });

  fireEvent.click(view.getByRole('button', { name: names.next }));
  expect(navigate).toHaveBeenNthCalledWith(4, 'away');
  expect(messagesEl.scrollTo).toHaveBeenLastCalledWith({ top: 1_190, behavior: 'smooth' });

  const directory = view.getByRole('button', { name: names.directory });
  expect(directory.getAttribute('aria-expanded')).toBe('false');
  directory.focus();
  expect(document.activeElement).toBe(directory);
  fireEvent.click(directory);
  expect(directory.getAttribute('aria-expanded')).toBe('true');
  // The heading reuses the directory name; entries keep the user-authored titles and numbering.
  expect(view.getByText(names.directory)).toBeTruthy();
  expect(view.getByRole('button', { name: '1. First question' })).toBeTruthy();

  const entry = view.getByRole('button', { name: '2. Second question' });
  expect(entry.getAttribute('type')).toBe('button');
  entry.focus();
  expect(document.activeElement).toBe(entry);
  fireEvent.click(entry);
  expect(navigate).toHaveBeenNthCalledWith(5, 'away');
  expect(messagesEl.scrollTo).toHaveBeenLastCalledWith({ top: 1_190, behavior: 'smooth' });
  expect(view.queryByRole('button', { name: '2. Second question' })).toBeNull();
  expect(directory.getAttribute('aria-expanded')).toBe('false');
});

it('renders the localized empty directory state once the messages are cleared', async () => {
  const englishEmpty = t('chat.navigation.emptyDirectory');
  expect(setLocale('zh-CN')).toBe(true);
  const directoryName = t('chat.navigation.directory');
  const emptyDirectoryText = t('chat.navigation.emptyDirectory');
  expect(emptyDirectoryText).not.toBe(englishEmpty);
  const { messagesEl, view } = mount(true);

  const directory = view.getByRole('button', { name: directoryName });
  fireEvent.click(directory);
  // The entry query addresses live entries while they exist.
  expect(view.getByRole('button', { name: '1. First question' })).toBeTruthy();

  for (const message of Array.from(messagesEl.querySelectorAll('.claudian-message-user'))) {
    message.remove();
  }

  // The owner's observer refreshes the open directory to the empty state.
  await waitFor(() => expect(view.getByText(emptyDirectoryText)).toBeTruthy());
  expect(directory.getAttribute('aria-expanded')).toBe('true');
  expect(view.getByText(directoryName)).toBeTruthy();
  expect(view.queryAllByRole('button', { name: /^\d+\.\s/ })).toEqual([]);
  // A hidden sidebar would make the absence check trivial; the controls stay in the accessibility tree.
  expect(view.getAllByRole('button')).toHaveLength(5);
});

it('offers history navigation as named native buttons and the directory as a disclosure', async () => {
  const { parentEl, messagesEl, view } = mount(true);

  for (const name of ['Scroll to top', 'Previous message', 'Conversation directory', 'Next message', 'Scroll to bottom']) {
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

it('brightens the bottom button only for new content below the reader, until they catch up', async () => {
  const { messagesEl, view, parentEl } = mount(true);
  const bottom = view.getByRole('button', { name: 'Scroll to bottom' });
  const frame = () => new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
  const opacity = () => Number(getComputedStyle(bottom).opacity);
  const dim = opacity();
  messagesEl.scrollTop = 1100;
  fireEvent.scroll(messagesEl);
  await frame();
  expect(opacity()).toBe(dim);
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 2_100 });
  triggerResize(messagesEl.lastElementChild!, { contentRect: new DOMRectReadOnly(), contentBoxSize: [], borderBoxSize: [], devicePixelContentBoxSize: [] });
  await frame();
  expect(opacity()).toBeGreaterThan(dim);
  expect(await axe(parentEl)).toHaveNoViolations();
  messagesEl.scrollTop = 1700;
  fireEvent.scroll(messagesEl);
  await frame();
  expect(opacity()).toBe(dim);
  messagesEl.scrollTop = 1200;
  fireEvent.scroll(messagesEl);
  await frame();
  expect(opacity()).toBe(dim);
  // An earlier diagram pushes the reader and the end down by the same amount.
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 2_300 });
  messagesEl.scrollTop += 200;
  fireEvent.scroll(messagesEl);
  await frame();
  expect(opacity()).toBe(dim);
});

it('stops measuring the transcript on destroy, including queued and later visibility updates', () => {
  vi.useFakeTimers();
  try {
    const { messagesEl, sidebar, view } = mount(false);
    const measure = vi.fn(() => 2_000);
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, get: measure });
    sidebar.updateVisibility();
    vi.advanceTimersToNextFrame();
    expect(view.getByRole('button', { name: 'Scroll to top' })).toBeInstanceOf(HTMLButtonElement);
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

it('keeps the navigation out of the accessibility tree and tab order while it is not shown', () => {
  const { view } = mount(false);

  expect(view.queryAllByRole('button')).toEqual([]);
  // The controls still exist, so the empty query reflects their hidden state.
  expect(view.getAllByRole('button', { hidden: true })).toHaveLength(5);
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
    const { messagesEl, view } = mount(true);
    messagesEl.replaceChildren();
    const msgEl = addUserPrompt(messagesEl, rawText);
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
  const { messagesEl, view } = mount(true);
  messagesEl.replaceChildren();
  addUserPrompt(messagesEl, rawText);

  fireEvent.click(view.getByRole('button', { name: 'Conversation directory' }));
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
