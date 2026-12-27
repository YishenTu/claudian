// @test-ci {"inputs":["src/style/components/messages.css"]}
/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';

import { parser, Table } from '@lezer/markdown';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { Component, MarkdownRenderer } from 'obsidian';
import type { Mock } from 'vitest';

import { MarkdownContentRenderer } from '@/features/chat/rendering/markdown/MarkdownContentRenderer';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';

let renderer: MessageRenderer;
let owner: Component;
let host: HTMLElement;
let activeEmbeds: Set<Component>;
let cleanups: Mock;

function addEmbed(scope: Component): Component {
  const embed = new Component();
  embed.onload = () => {
    activeEmbeds.add(embed);
    embed.register(() => {
      activeEmbeds.delete(embed);
      cleanups();
    });
  };
  return scope.addChild(embed);
}

beforeEach(async () => {
  document.body.replaceChildren();
  host = document.body.createDiv();
  owner = new Component();
  owner.load();
  activeEmbeds = new Set();
  cleanups = vi.fn();
  renderer = new MessageRenderer(
    await createChatFeatureHost({ settings: { mediaFolder: '' } }), owner, host,
  );
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, el, _path, scope) => {
    el.textContent = markdown;
    for (let embeds = markdown.split('embed').length - 1; embeds > 0; embeds--) addEmbed(scope);
  });
});

afterEach(() => {
  renderer.dispose();
  owner.unload();
});

it('releases replaced embeds while keeping other messages alive', async () => {
  const first = host.createDiv();
  const second = host.createDiv();
  await renderer.renderContent(second, 'embed');
  for (let index = 0; index < 20; index++) await renderer.renderContent(first, 'embed');
  expect(activeEmbeds.size).toBe(2);
  expect(cleanups).toHaveBeenCalledTimes(19);
  await renderer.renderContent(first, 'plain');
  expect(activeEmbeds.size).toBe(1);
  expect(second.textContent).toBe('embed');
  renderer.dispose();
  renderer.dispose();
  expect(activeEmbeds.size).toBe(0);
  expect(cleanups).toHaveBeenCalledTimes(21);
});

it.each(['message', 'external clear', 'history replacement', 'owner unload'])(
  'releases embeds after %s', async action => {
    const message = host.createDiv({ attr: { 'data-message-id': 'test-message' } });
    await renderer.renderContent(message.createDiv(), 'embed');
    if (action === 'message') renderer.removeMessage('test-message');
    if (action === 'external clear') host.empty();
    if (action === 'history replacement') renderer.renderMessages([], () => 'Hello');
    if (action === 'owner unload') owner.unload();
    await Promise.resolve(); // MutationObserver delivery for externally removed DOM.
    expect(activeEmbeds.size).toBe(0);
    expect(cleanups).toHaveBeenCalledTimes(1);
  },
);

it.each(['message removal', 'owner unload', 'whole render', 'diverging snapshot'])(
  'keeps frozen streaming blocks, releases each replaced trailing block, and releases all after %s', async action => {
    const options = { deferMath: true, deferDiagrams: true };
    const message = host.createDiv({ attr: { 'data-message-id': 'streamed' } });
    const target = message.createDiv();
    await renderer.renderStreamingContent(target, 'embed one\n\n', options);
    const [frozen] = activeEmbeds;
    await renderer.renderStreamingContent(target, 'embed one\n\nembed two', options);
    const [, replaced] = activeEmbeds;
    await renderer.renderStreamingContent(target, 'embed one\n\nembed two more', options);
    expect(activeEmbeds.has(frozen)).toBe(true);
    expect(activeEmbeds.has(replaced)).toBe(false);
    expect(activeEmbeds.size).toBe(2);
    expect(target.textContent).toBe('embed one\n\nembed two more');

    if (action === 'message removal') renderer.removeMessage('streamed');
    if (action === 'owner unload') owner.unload();
    if (action === 'whole render') await renderer.renderContent(target, 'plain');
    if (action === 'diverging snapshot') await renderer.renderStreamingContent(target, 'plain', options);
    await Promise.resolve(); // MutationObserver delivery for externally removed DOM.
    expect(activeEmbeds.size).toBe(0);
    expect(target.textContent).toBe(action === 'whole render' || action === 'diverging snapshot'
      ? 'plain' : 'embed one\n\nembed two more');
  },
);

describe('a streaming render still in progress', () => {
  const options = { deferMath: true, deferDiagrams: true };
  let target: HTMLElement;
  let committed: Component;
  let finish: () => void;
  let pending: Promise<void>;

  beforeEach(async () => {
    target = host.createDiv({ attr: { 'data-message-id': 'streamed' } }).createDiv();
    await renderer.renderStreamingContent(target, 'embed one\n\n', options);
    [committed] = activeEmbeds;
    vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, markdown, el, _path, scope) => {
      el.textContent = markdown;
      addEmbed(scope);
      await new Promise<void>(resolve => { finish = resolve; });
    });
    pending = renderer.renderStreamingContent(target, 'embed one\n\nembed two', options);
  });

  it('is released by message removal', async () => {
    expect(activeEmbeds.size).toBe(2);
    renderer.removeMessage('streamed');
    expect(activeEmbeds.size).toBe(0);
    finish();
    await pending;
    expect(activeEmbeds.size).toBe(0);
  });

  it('is superseded by a newer snapshot that renders, leaving every scope releasable', async () => {
    expect(activeEmbeds.size).toBe(2);
    await renderer.renderStreamingContent(target, 'embed one\n\nplain', options);
    expect(target.textContent).toBe('embed one\n\nplain');
    expect([...activeEmbeds]).toEqual([committed]);
    finish();
    await pending;
    expect(target.textContent).toBe('embed one\n\nplain');
    renderer.removeMessage('streamed');
    expect(activeEmbeds.size).toBe(0);
  });

  it('is superseded by a return to the committed snapshot', async () => {
    expect(activeEmbeds.size).toBe(2);
    await renderer.renderStreamingContent(target, 'embed one\n\n', options);
    expect([...activeEmbeds]).toEqual([committed]);
    finish();
    await pending;
    expect(target.textContent).toBe('embed one\n\n');
    expect([...activeEmbeds]).toEqual([committed]);
  });
});

describe('a streamed reply finishes as its whole render', () => {
  /**
   * Renders each top-level block with its kind, and inline footnotes as one numbered list per render, as the host
   * does. Like the host, it gives table cells their own direction only when the render is a lone table.
   */
  const normalizeLabel = (label: string) => label.replace(/\s+/g, ' ').toLowerCase();
  const renderBlocks = async (_app: unknown, markdown: string, el: HTMLElement) => {
    const tree = parser.configure(Table).parse(markdown);
    // Link reference definitions anywhere in the render, including inside containers, resolve every block's links.
    const definitions = new Set<string>();
    tree.iterate({ enter: node => {
      if (node.name === 'LinkLabel' && node.node.parent?.name === 'LinkReference') {
        definitions.add(normalizeLabel(markdown.slice(node.from, node.to)));
      }
    } });
    const blocks = [];
    for (let block = tree.topNode.firstChild; block; block = block.nextSibling) blocks.push(block);
    for (const block of blocks) {
      const text = markdown.slice(block.from, block.to);
      if (block.name !== 'Table') {
        const links = [...definitions].filter(label => normalizeLabel(text).includes(label));
        el.createDiv({ attr: { 'data-block': block.name, ...(links.length ? { 'data-links': links.join(' ') } : {}) }, text });
        continue;
      }
      const cell = el.createEl('table').createEl('tr').createEl('td', { text });
      if (blocks.length === 1) {
        el.style.overflowX = 'auto';
        cell.setAttribute('dir', 'auto');
      }
    }
    const notes = markdown.split('^[').length - 1;
    if (notes > 0) {
      const list = el.createEl('ol', { cls: 'footnotes' });
      for (let note = 1; note <= notes; note++) list.createEl('li', { text: String(note) });
    }
  };

  it.each(['whole', 'streamed'])('keeps wide tables independently scrollable in a %s reply', async mode => {
    vi.mocked(MarkdownRenderer.render).mockImplementation(renderBlocks);
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = readFileSync('src/style/components/messages.css', 'utf8');
    const content = host.createDiv({ cls: 'claudian-message-content' });
    const target = content.createDiv({ cls: 'claudian-text-block' });
    const table = '| a | b |\n|---|---|\n| 1 | 2 |\n\n';
    try {
      if (mode === 'streamed') {
        await renderer.renderStreamingContent(target, table, {});
        await renderer.finishStreamingContent(target, table + 'After');
      } else {
        await renderer.renderContent(target, table);
        await renderer.renderContent(target, table + 'After');
      }
      const parent = target.querySelector('table')!.parentElement!;
      expect(getComputedStyle(parent).overflowX).toBe('auto');
      expect(getComputedStyle(target).overflowX).not.toBe('auto');
    } finally {
      style.remove();
    }
  });

  it.each([
    ['a fence that escaping an HTML block exposes', '<div>\n```\nalpha\n\nbeta\n```\n\nend\n'],
    ['a link definition after a fence that escaping an HTML block exposes', 'See [docs][d].\n\n<div>\n```js\nalpha\n\nbeta\n```\n\n[d]: /guide\n'],
    ['inline footnotes in separate paragraphs', 'First.^[one]\n\nSecond.^[two]\n'],
    ['a table between paragraphs', 'Intro\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter\n'],
    ['a link definition with a multiline label', 'See [multi line].\n\n[multi\nline]: /url\n'],
    ['a link definition in a blockquote', 'See [quoted].\n\n> [quoted]: /url\n'],
    ['a link definition in a list item', 'See [listed].\n\n- item\n\n  [listed]: /url\n'],
    ['a link definition on a list marker line', 'See [marked].\n\n1. [marked]: /url\n'],
  ])('with %s', async (_name, markdown) => {
    vi.mocked(MarkdownRenderer.render).mockImplementation(renderBlocks);
    const streamed = host.createDiv();
    const options = { deferMath: true, deferDiagrams: true };
    for (let end = 1; end <= markdown.length; end++) {
      await renderer.renderStreamingContent(streamed, markdown.slice(0, end), options);
    }
    await renderer.finishStreamingContent(streamed, markdown);
    const whole = host.createDiv();
    await renderer.renderContent(whole, markdown);
    expect(streamed.innerHTML).toBe(whole.innerHTML);
  });

  it.each([
    ['a label continued after a backslash', 'See [ref][a\\ b].\n\n[a\\\nb]: /target\n'],
    ['a label over 999 characters', `See [${'a'.repeat(1000)}].\n\n[${'a'.repeat(1000)}]: /target\n`],
    ['a ten-digit list marker', 'See [ref][label].\n\n1234567890. [label]: /target\n'],
  ])('renders whole when a link definition has %s', async (_name, markdown) => {
    const options = { deferMath: true, deferDiagrams: true };
    const streamed = host.createDiv();
    const firstParagraph = markdown.slice(0, markdown.indexOf('\n\n') + 2);
    await renderer.renderStreamingContent(streamed, firstParagraph, options);
    await renderer.renderStreamingContent(streamed, markdown, options);
    vi.mocked(MarkdownRenderer.render).mockClear();
    await renderer.finishStreamingContent(streamed, markdown);
    expect(vi.mocked(MarkdownRenderer.render).mock.calls.map(call => call[1])).toEqual([markdown]);
  });

  it('keeps its frozen blocks when code brackets precede a colon', async () => {
    vi.mocked(MarkdownRenderer.render).mockImplementation(renderBlocks);
    const markdown = 'Intro\n\n```python\ndef f() -> list[int]:\n    return values[0]: int\n```\n\nEnd\n';
    const streamed = host.createDiv();
    const options = { deferMath: true, deferDiagrams: true };
    for (let end = 1; end <= markdown.length; end++) {
      await renderer.renderStreamingContent(streamed, markdown.slice(0, end), options);
    }
    const frozen = [...streamed.children].slice(0, 2);
    await renderer.finishStreamingContent(streamed, markdown);
    expect([...streamed.children].slice(0, 2)).toEqual(frozen);
    expect(frozen.every(block => block.isConnected)).toBe(true);
    const whole = host.createDiv();
    await renderer.renderContent(whole, markdown);
    expect(streamed.innerHTML).toBe(whole.innerHTML);
  });
});

it('preserves embeds when their message is moved within the container', async () => {
  const message = host.createDiv();
  const destination = host.createDiv();
  await renderer.renderContent(message, 'embed');
  destination.append(message);
  await Promise.resolve();
  expect(activeEmbeds.size).toBe(1);
});

it.each(['replacement', 'disposal', 'owner unload'])(
  'cleans late registrations after %s', async action => {
    let finish!: () => void;
    const lateCleanup = vi.fn();
    vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, _el, _path, scope) => {
      addEmbed(scope);
      await new Promise<void>(resolve => { finish = resolve; });
      addEmbed(scope);
      scope.register(lateCleanup);
    });
    const target = host.createDiv();
    const pending = renderer.renderContent(target, 'embed');
    if (action === 'replacement') await renderer.renderContent(target, 'plain');
    if (action === 'disposal') renderer.dispose();
    if (action === 'owner unload') owner.unload();
    expect(activeEmbeds.size).toBe(0);
    finish();
    await pending;
    expect(activeEmbeds.size).toBe(0);
    expect(lateCleanup).toHaveBeenCalledTimes(1);
  },
);

it('cleans a failed render and suppresses errors from a superseded render', async () => {
  let reject!: (error: Error) => void;
  vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, _el, _path, scope) => {
    addEmbed(scope);
    await new Promise<void>((_resolve, rejectRender) => { reject = rejectRender; });
  });
  const target = host.createDiv();
  const pending = renderer.renderContent(target, 'embed');
  await renderer.renderContent(target, 'plain');
  reject(new Error('late error'));
  await pending;
  expect(target.textContent).toBe('plain');
  expect(activeEmbeds.size).toBe(0);

  vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, _el, _path, scope) => {
    addEmbed(scope);
    throw new Error('render failure');
  });
  await renderer.renderContent(target, 'embed');
  expect(target.querySelector('.claudian-render-error')).not.toBeNull();
  expect(activeEmbeds.size).toBe(0);
});

it('does not start another render after disposal', async () => {
  renderer.dispose();
  await renderer.renderContent(host, 'embed');
  expect(activeEmbeds.size).toBe(0);
  expect(host.textContent).toBe('');
});

it('releases a late child even when its onload throws', async () => {
  let finish!: () => void;
  vi.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, _el, _path, scope) => {
    await new Promise<void>(resolve => { finish = resolve; });
    const child = new Component();
    child.onload = () => {
      activeEmbeds.add(child);
      child.register(() => activeEmbeds.delete(child));
      throw new Error('postprocessor failed after acquiring a resource');
    };
    scope.addChild(child);
  });
  const pending = renderer.renderContent(host, 'embed');
  renderer.dispose();
  finish();
  await pending;
  expect(activeEmbeds.size).toBe(0);
});


it('releases nested render scopes without visiting every highlighted span', async () => {
  const wrapper = host.createDiv();
  for (let index = 0; index < 4; index += 1) {
    const content = wrapper.createDiv();
    await renderer.renderContent(content, 'embed');
    for (let span = 0; span < 100; span += 1) content.createSpan({ text: 'token' });
  }
  await Promise.resolve();
  const release = vi.spyOn(MarkdownContentRenderer.prototype, 'releaseRemoved');
  try {
    const destination = host.createDiv();
    destination.append(wrapper);
    await Promise.resolve();
    expect(activeEmbeds.size).toBe(4);
    expect(release).not.toHaveBeenCalled();
    wrapper.remove();
    await Promise.resolve();
    expect(activeEmbeds.size).toBe(0);
    expect(cleanups).toHaveBeenCalledTimes(4);
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    release.mockRestore();
  }
});
