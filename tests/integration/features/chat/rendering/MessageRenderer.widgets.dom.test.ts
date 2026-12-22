/** @vitest-environment jsdom */
import { axe } from '@test/helpers/accessibility';
import {
  ControlledIntersectionObserver,
  intersectionObserversOf,
  resetIntersectionObservers,
  triggerIntersection,
} from '@test/helpers/dom/IntersectionObserver';
import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { createChatFeatureHost } from '@test/helpers/features/chat/ChatFeatureHostFixture';
import { renderFencesAsHost } from '@test/helpers/obsidianFenceRendering';
import { fireEvent, within } from '@testing-library/dom';
import { Component, MarkdownRenderer, TFile, TFolder } from 'obsidian';
import type { MockInstance } from 'vitest';

import type { ChatMessage } from '@/core/types';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { LIVE_WIDGET_CAP } from '@/features/chat/rendering/widgets/WidgetFrameHost';

const widgetBody = '<div id="chart">Chart</div>\n<script>draw()</script>';
/** The code block's text as Testing Library normalizes it. */
const widgetText = widgetBody.replace(/\s+/g, ' ');
const widgetFence = `\`\`\`claudian-widget title="Compound interest"\n${widgetBody}\n\`\`\``;
const WIDGET_POLICY_DIRECTIVES = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data:', 'font-src data:',
  "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-src 'none'",
];

let owner: Component;
let renderer: MessageRenderer;
let host: HTMLElement;
let settings: { enableWidgets: boolean; pluginRenderedFenceLanguages: string[] };
let workspace: { trigger(name: string): void };
let renderContent: MockInstance<MessageRenderer['renderContent']>;

beforeEach(async () => {
  document.body.replaceChildren();
  host = document.body.createDiv();
  const featureHost = await createChatFeatureHost({ settings: { mediaFolder: '' } });
  settings = featureHost.settings;
  workspace = featureHost.app.workspace as unknown as typeof workspace;
  owner = new Component();
  owner.load();
  renderer = new MessageRenderer(featureHost, owner, host);
  renderContent = vi.spyOn(renderer, 'renderContent');
  vi.mocked(MarkdownRenderer.render).mockImplementation(async (_app, markdown, target) => {
    renderFencesAsHost(markdown, target as HTMLElement);
  });
});
afterEach(() => { renderer.dispose(); owner.unload(); });

function assistant(id: string, content: string): ChatMessage {
  return { id, role: 'assistant', content, timestamp: 1, contentBlocks: [{ type: 'text', content }] };
}

/** Every Markdown render the transcript has started so far, including deferred and expanded ones, has finished. */
async function rendered(): Promise<void> {
  await Promise.all(renderContent.mock.results.map(result => result.value));
}

function widgetFrames(root: HTMLElement = host): HTMLIFrameElement[] {
  return Array.from(root.querySelectorAll('iframe'));
}

function postFromFrame(frame: HTMLIFrameElement, data: unknown, source: MessageEventSource | null = frame.contentWindow): void {
  window.dispatchEvent(new MessageEvent('message', { data, source, origin: 'null' }));
}

it('renders a widget fence in assistant text as a titled frame, and the same fence in a user message as code', async () => {
  renderer.renderMessages([
    { id: 'u1', role: 'user', content: widgetFence, timestamp: 1 },
    assistant('a1', `Here it is:\n\n${widgetFence}`),
  ], () => 'Hello');
  await rendered();

  const user = host.querySelector<HTMLElement>('[data-message-id="u1"]')!;
  const reply = host.querySelector<HTMLElement>('[data-message-id="a1"]')!;
  expect(within(user).getByText(widgetText)).toBeDefined();
  expect(widgetFrames(user)).toEqual([]);
  const frame = within(reply).getByTitle('Compound interest');
  expect(within(reply).queryByText('Generating visual…')).toBeNull();
  expect(frame.localName).toBe('iframe');
  expectOnlyFrame(frame);
});

it('keeps widget fences in thinking and task notifications as code', async () => {
  renderer.renderMessages([{
    id: 'a1', role: 'assistant', content: '', timestamp: 1,
    contentBlocks: [{ type: 'thinking', content: widgetFence }, { type: 'task_notification', content: widgetFence }],
  }], () => 'Hello');
  await rendered();
  for (const header of within(host).getAllByRole('button', { expanded: false })) fireEvent.click(header);
  await rendered();
  expect(within(host).getAllByText(widgetText)).toHaveLength(2);
  expect(widgetFrames()).toEqual([]);
});

it('keeps widget fences as code when widgets are turned off', async () => {
  settings.enableWidgets = false;
  renderer.renderMessages([assistant('a1', widgetFence)], () => 'Hello');
  await rendered();
  expect(within(host).getByText(widgetText)).toBeDefined();
  expect(widgetFrames()).toEqual([]);
  settings.enableWidgets = true;
  renderer.renderMessages([assistant('a1', widgetFence)], () => 'Hello');
  await rendered();
  expect(widgetFrames()).toHaveLength(1);
});

it('keeps widget fences Claudian\'s own when the plugin fence list names their language', async () => {
  settings.pluginRenderedFenceLanguages = ['Claudian-Widget'];
  renderer.renderMessages([
    { id: 'u1', role: 'user', content: widgetFence, timestamp: 1 },
    assistant('a1', widgetFence),
  ], () => 'Hello');
  await rendered();
  const user = host.querySelector<HTMLElement>('[data-message-id="u1"]')!;
  expect(within(user).getByText(widgetText)).toBeDefined();
  expect(widgetFrames(user)).toEqual([]);
  expect(widgetFrames()).toHaveLength(1);
});

it('isolates the widget in a nested sandbox whose documents block every network and navigation channel', async () => {
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [outer] = widgetFrames();
  expect(outer.getAttribute('sandbox')).toBe('allow-scripts');
  const shell = new DOMParser().parseFromString(outer.srcdoc, 'text/html');
  const policy = (doc: Document) => doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';
  for (const directive of WIDGET_POLICY_DIRECTIVES) expect(policy(shell)).toContain(directive);
  const inner = shell.querySelector('iframe')!;
  expect(inner.getAttribute('sandbox')).toBe('allow-scripts');
  const content = new DOMParser().parseFromString(inner.getAttribute('srcdoc')!, 'text/html');
  for (const directive of WIDGET_POLICY_DIRECTIVES) expect(policy(content)).toContain(directive);
  // The plugin scanner rejects runtime script creation even inside the sandbox's bundled source.
  expect(outer.srcdoc).not.toMatch(/createElement\(\s*['"`]script['"`]/);
  // The host only sends the model's markup after the sandbox is ready.
  expect(outer.srcdoc).not.toContain('draw()');
});

it('sends the widget body once its runtime is ready and follows its reported height', async () => {
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [frame] = widgetFrames();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');

  postFromFrame(frame, { claudianWidget: 1, type: 'ready' }, null);
  expect(post).not.toHaveBeenCalled();
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenCalledWith({ claudianWidget: 1, type: 'content', html: widgetBody, libraries: [], final: true }, '*');

  const height = () => frame.style.getPropertyValue('--claudian-widget-height');
  postFromFrame(frame, { claudianWidget: 1, type: 'height', value: 240 }, window);
  expect(height()).toBe('');
  postFromFrame(frame, { claudianWidget: 1, type: 'height', value: 240 });
  expect(height()).toBe('240px');
  postFromFrame(frame, { claudianWidget: 1, type: 'height', value: 'tall' });
  expect(height()).toBe('240px');
  postFromFrame(frame, { claudianWidget: 1, type: 'height', value: 1e9 });
  expect(height()).toBe('2000px');

  // A reload of the frame (for example after the transcript moves it) boots a fresh runtime.
  post.mockClear();
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenCalledTimes(1);
});

it('loads only declared bundled libraries, ignoring case', async () => {
  const fence = widgetFence.replace('title=', 'libs="ChartJS, d3" title=');
  await renderer.renderContent(host, fence, { widgets: true });
  const [frame] = widgetFrames();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenCalledWith(contentMessage(widgetBody, true, [expect.stringMatching(/^\/\*!\n \* Chart\.js v4/)]), '*');
});

it('shows a script error the widget reports', async () => {
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [frame] = widgetFrames();
  postFromFrame(frame, { claudianWidget: 1, type: 'error', message: 'draw is not defined' });
  expect(within(host).getByText(/draw is not defined/)).toBeDefined();
  fireEvent.click(within(host).getByRole('button', { name: 'Retry' }));
  const [retry] = widgetFrames();
  expect(retry).not.toBe(frame);
  postFromFrame(retry, { claudianWidget: 1, type: 'ready' });
  expect(within(host).queryByRole('alert')).toBeNull();
});

it('toggles between the widget and its accessible source', async () => {
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [frame] = widgetFrames();
  const toggle = within(host).getByRole('button', { name: 'Show widget source' });
  expect(toggle.getAttribute('type')).toBe('button');
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  const copy = { name: 'Copy claudian-widget code' };
  expect(within(host).queryByRole('button', copy)).toBeNull();
  expect((await axe(host)).violations).toEqual([]);

  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  expect(frame.hidden).toBe(true);
  expect(within(host).getByRole('button', copy)).toBeDefined();
  expect(within(host).getByText(widgetText)).toBeDefined();
  expect((await axe(host)).violations).toEqual([]);

  fireEvent.click(toggle);
  expect(frame.hidden).toBe(false);
  expect(within(host).queryByRole('button', copy)).toBeNull();
});

it.each([
  ['an unclosed fence', `\`\`\`claudian-widget title="x"\n${widgetBody}`, widgetText],
  ['a fence inside an outer fence', `\`\`\`\`markdown\n${widgetFence}\n\`\`\`\``, widgetFence.replace(/\s+/g, ' ')],
])('keeps %s as code', async (_name, markdown, shown) => {
  await renderer.renderContent(host, markdown, { widgets: true });
  expect(host.querySelector('code')?.textContent?.replace(/\s+/g, ' ')).toBe(shown);
  expect(widgetFrames()).toEqual([]);
});

const STREAMING = { deferMath: true, deferDiagrams: true, widgets: true } as const;
const chartOpener = '```claudian-widget title="Chart" libs="chartjs"';

/** `frame` is still the one widget element; `toEqual` would accept an identical replacement. */
function expectOnlyFrame(frame: Element): void {
  const frames = widgetFrames();
  expect(frames).toHaveLength(1);
  expect(frames[0]).toBe(frame);
}

function contentMessage(html: string, final: boolean, libraries: unknown[] = []) {
  return { claudianWidget: 1, type: 'content', html, libraries, final };
}

it('grows a streaming widget in place and runs its scripts once, when its fence closes', async () => {
  const partial = '<div id="chart">$5 to $10</div>\n<scr';
  await renderer.renderStreamingContent(host, `Intro\n\n${chartOpener}\n<div id="ch`, STREAMING);
  const [frame] = widgetFrames();
  expect(frame.title).toBe('Chart');
  const cue = within(host).getByText('Generating visual…');
  expect(cue.closest('[aria-busy="true"]')).toBe(frame.parentElement);
  expect(within(host).getByRole('button', { name: 'Show widget source' })).toBeDefined();
  expect((await axe(host)).violations).toEqual([]);
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');

  // Text that arrives before the runtime boots is sent once it is ready.
  await renderer.renderStreamingContent(host, `Intro\n\n${chartOpener}\n${partial}`, STREAMING);
  expect(post).not.toHaveBeenCalled();
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenLastCalledWith(contentMessage(partial, false), '*');
  expect(within(host).getByText('Generating visual…')).toBe(cue);

  const fence = `${chartOpener}\n${widgetBody}\n\`\`\``;
  // A closer counts once its line ends: until then it could still turn into body text.
  await renderer.renderStreamingContent(host, `Intro\n\n${fence}`, STREAMING);
  expect(post).toHaveBeenLastCalledWith(contentMessage(`${widgetBody}\n\`\`\``, false), '*');
  await renderer.renderStreamingContent(host, `Intro\n\n${fence}\n`, STREAMING);
  expect(within(host).queryByText('Generating visual…')).toBeNull();
  expect(frame.closest('[aria-busy="true"]')).toBeNull();
  expect(post).toHaveBeenCalledTimes(3);
  expect(post).toHaveBeenLastCalledWith(contentMessage(widgetBody, true, [expect.stringMatching(/Chart\.js v4/)]), '*');
  expect(host.querySelector('.claudian-widget-source code')?.textContent).toBe(widgetBody);

  await renderer.renderStreamingContent(host, `Intro\n\n${fence}\n\nDone`, STREAMING);
  await renderer.finishStreamingContent(host, `Intro\n\n${fence}\n\nDone.`, { widgets: true });
  expectOnlyFrame(frame);
  expect(post).toHaveBeenCalledTimes(3);
  expect(within(host).getByText('Done.')).toBeDefined();
});

it.each(['', 'Intro\n\n'])('finalizes a widget delivered in one snapshot ending at the closer (prefix %j)', async prefix => {
  const content = `${prefix}${chartOpener}\n${widgetBody}\n\`\`\``;
  await renderer.renderStreamingContent(host, content, STREAMING);
  const [frame] = widgetFrames();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenLastCalledWith(contentMessage(`${widgetBody}\n\`\`\``, false), '*');

  await renderer.finishStreamingContent(host, content, { widgets: true });
  expectOnlyFrame(frame);
  expect(post).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenLastCalledWith(contentMessage(widgetBody, true, [expect.any(String)]), '*');
});

it('keeps a widget whose fence closed and was followed in the same update', async () => {
  await renderer.renderStreamingContent(host, `${chartOpener}\n<div>`, STREAMING);
  const [frame] = widgetFrames();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });

  const fence = `${chartOpener}\n${widgetBody}\n\`\`\``;
  await renderer.renderStreamingContent(host, `${fence}\n\nMore`, STREAMING);
  expectOnlyFrame(frame);
  expect(post).toHaveBeenLastCalledWith(contentMessage(widgetBody, true, [expect.any(String)]), '*');
  await renderer.finishStreamingContent(host, `${fence}\n\nMore text.`, { widgets: true });
  expectOnlyFrame(frame);
});

it.each(['together', 'stream', 'finish'])('keeps the widget when the next paragraph arrives (%s)', async step => {
  const closed = widgetFence + '\n';
  await renderer.renderStreamingContent(host, step === 'together' ? closed + 'More' : closed, STREAMING);
  expect(widgetFrames()).toHaveLength(1);
  const [frame] = widgetFrames();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenCalledWith(contentMessage(widgetBody, true), '*');

  if (step === 'stream') await renderer.renderStreamingContent(host, closed + 'More', STREAMING);
  expectOnlyFrame(frame);
  expect(within(host).queryByText('More') !== null).toBe(step !== 'finish');
  await renderer.finishStreamingContent(host, closed + 'More text.', { widgets: true });
  expectOnlyFrame(frame);
  expect(within(host).getByText('More text.')).toBeDefined();
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([true, false])('previews consecutive widgets with a separately streamed separator (%s)', async split => {
  const first = widgetFence + '\n';
  await renderer.renderStreamingContent(host, first, STREAMING);
  const [frame] = widgetFrames();
  if (split) await renderer.renderStreamingContent(host, first + '\n', STREAMING);
  await renderer.renderStreamingContent(host, first + '\n' + chartOpener + '\n<div>', STREAMING);
  expect(widgetFrames()[0]).toBe(frame);
  expect(within(host).getByTitle('Chart').localName).toBe('iframe');
});

it('replaces a closed widget when a corrected snapshot changes its body under the same opener', async () => {
  await renderer.renderStreamingContent(host, widgetFence + '\n', STREAMING);
  const [first] = widgetFrames();
  const revised = widgetFence.replace(widgetBody, 'Revised') + '\n';
  await renderer.renderStreamingContent(host, revised, STREAMING);
  await renderer.finishStreamingContent(host, revised, { widgets: true });
  const [frame] = widgetFrames();
  expect(first.isConnected).toBe(false);
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenCalledWith(contentMessage('Revised', true), '*');
});

it('runs the whole body when a closer at the end of a snapshot turns out to be body text', async () => {
  const early = '~~~claudian-widget\n<pre>\n~~~';
  const body = '<pre>\n~~~js\nsample\n</pre>';
  await renderer.renderStreamingContent(host, early, STREAMING);
  const [frame] = widgetFrames();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenLastCalledWith(contentMessage('<pre>\n~~~', false), '*');

  await renderer.renderStreamingContent(host, `~~~claudian-widget\n${body}\n~~~`, STREAMING);
  await renderer.finishStreamingContent(host, `~~~claudian-widget\n${body}\n~~~`, { widgets: true });
  expectOnlyFrame(frame);
  expect(post).toHaveBeenLastCalledWith(contentMessage(body, true), '*');
  expect(post.mock.calls.filter(([message]) => (message as { final: boolean }).final)).toHaveLength(1);
  expect(host.querySelector('.claudian-widget-source code')?.textContent).toBe(body);
});

it('mounts a widget once text that shared its block settles before it', async () => {
  const mixed = `Intro\n${widgetFence}\n\n`;
  await renderer.renderStreamingContent(host, mixed, STREAMING);
  expect(widgetFrames()).toEqual([]);
  await renderer.renderStreamingContent(host, `${mixed}Next`, STREAMING);
  expect(widgetFrames()).toHaveLength(1);
  expect(within(host).getByText('Next')).toBeDefined();
});

it('keeps code inert when the final render disallows widgets', async () => {
  const open = `${chartOpener}\n${widgetBody}`;
  await renderer.renderStreamingContent(host, open, STREAMING);
  const [frame] = widgetFrames();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  await renderer.finishStreamingContent(host, `${open}\n\`\`\``, { widgets: false });
  expect(widgetFrames()).toEqual([]);
  expect(post.mock.calls.some(([message]) => (message as { final: boolean }).final)).toBe(false);
  expect(within(host).getByText(widgetText)).toBeDefined();
});

it('keeps a settled widget at finish when its script reads like a footnote or reference', async () => {
  const body = '<script>\nconst words = s.split(/[^a-z]/);\n[a, b] = [b, a]; const o = { [k]: 1 };\n</script>';
  const fence = `\`\`\`claudian-widget\n${body}\n\`\`\``;
  await renderer.renderStreamingContent(host, `Intro\n\n${fence}\n\nDone`, STREAMING);
  const [frame] = widgetFrames();
  expect(frame.title).toBe('Interactive widget');
  await renderer.finishStreamingContent(host, `Intro\n\n${fence}\n\nDone.`, { widgets: true });
  expectOnlyFrame(frame);
});

it('shows a widget fence as code while it shares a streaming block with other text', async () => {
  await renderer.renderStreamingContent(host, `Intro\n${widgetFence}`, STREAMING);
  expect(widgetFrames()).toEqual([]);
  expect(within(host).getByText(widgetText)).toBeDefined();
  await renderer.finishStreamingContent(host, `Intro\n${widgetFence}`, { widgets: true });
  expect(widgetFrames()).toHaveLength(1);
});

it('leaves a widget whose fence never closed as code when the stream finishes', async () => {
  const unclosed = `${chartOpener}\n${widgetBody}`;
  await renderer.renderStreamingContent(host, unclosed, STREAMING);
  expect(widgetFrames()).toHaveLength(1);
  await renderer.finishStreamingContent(host, unclosed, { widgets: true });
  expect(widgetFrames()).toEqual([]);
  expect(within(host).getByText(widgetText)).toBeDefined();
});

it.each([
  ['replacing the content', async () => {
    await renderer.renderContent(host.querySelector<HTMLElement>('.claudian-text-block')!, 'Replaced', { widgets: true });
  }],
  ['removing its message from the transcript', async () => {
    host.querySelector('[data-message-id="a1"]')!.remove();
    // The transcript releases removed renders from its mutation observer, whose callback is queued as a
    // microtask by the removal itself and so runs before this continuation.
    await Promise.resolve();
  }],
  ['disposing the renderer', async () => renderer.dispose()],
  ['unloading its owner', async () => owner.unload()],
])('stops answering a removed widget after %s', async (_name, remove) => {
  renderer.renderMessages([assistant('a1', widgetFence)], () => 'Hello');
  await rendered();
  const [frame] = widgetFrames();
  const frameWindow = frame.contentWindow!;
  const post = vi.spyOn(frameWindow, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenCalledTimes(1);

  await remove();
  expect(frame.isConnected).toBe(false);
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' }, frameWindow);
  expect(post).toHaveBeenCalledTimes(1);
});

describe('in a long chat', () => {
  const chartFence = (title: string) => `${chartOpener}\n<p>${title}</p>\n\`\`\``.replace('"Chart"', `"${title}"`);
  function show(widget: HTMLElement): HTMLIFrameElement {
    triggerIntersection(widget, true);
    const [frame] = widgetFrames(widget);
    expect(frame.hasAttribute('srcdoc')).toBe(true);
    return frame;
  }

  beforeEach(() => { vi.stubGlobal('IntersectionObserver', ControlledIntersectionObserver); });
  afterEach(() => { resetIntersectionObservers(); vi.unstubAllGlobals(); });

  async function renderWidgets(count: number): Promise<HTMLElement[]> {
    for (let index = 0; index < count; index++) {
      await renderer.renderContent(host.createDiv(), chartFence(`W${index}`), { widgets: true });
    }
    const widgets = Array.from(host.querySelectorAll<HTMLElement>('.claudian-widget'));
    expect(widgets).toHaveLength(count);
    expect(widgetFrames()).toHaveLength(0);
    return widgets;
  }

  it('sends a widget that streamed while off-screen its whole body once it loads', async () => {
    const fence = chartFence('Late');
    await renderer.renderStreamingContent(host, fence.slice(0, -10), STREAMING);
    await renderer.renderStreamingContent(host, `${fence}\n`, STREAMING);
    expect(widgetFrames()).toHaveLength(0);
    const frame = show(host.querySelector<HTMLElement>('.claudian-widget')!);
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(contentMessage('<p>Late</p>', true, [expect.any(String)]), '*');
  });

  it(`unloads the least recently seen off-screen widgets beyond ${LIVE_WIDGET_CAP}, keeping their place`, async () => {
    const widgets = await renderWidgets(LIVE_WIDGET_CAP + 2);
    const frames = widgets.map(show);
    postFromFrame(frames[0], { claudianWidget: 1, type: 'height', value: 240 });
    // Visible widgets always run, however many there are.
    expect(widgetFrames()).toHaveLength(frames.length);

    const unloadedWindow = frames[0].contentWindow;
    for (const widget of widgets.slice(0, 3)) triggerIntersection(widget, false);
    expect(widgetFrames()).toEqual(frames.slice(2));
    expect(frames[0].isConnected).toBe(false);
    const placeholder = widgets[0].querySelector<HTMLElement>('.claudian-widget-frame')!;
    expect(placeholder.style.getPropertyValue('--claudian-widget-height')).toBe('240px');

    // Scrolling back restores its height and body, making room from the next least recently seen.
    const restored = show(widgets[0]);
    expect(restored.style.getPropertyValue('--claudian-widget-height')).toBe('240px');
    expect(widgetFrames()).toEqual([restored, ...frames.slice(3)]);
    const post = vi.spyOn(restored.contentWindow!, 'postMessage');
    postFromFrame(restored, { claudianWidget: 1, type: 'ready' }, unloadedWindow);
    expect(post).not.toHaveBeenCalled();
    postFromFrame(restored, { claudianWidget: 1, type: 'ready' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(contentMessage('<p>W0</p>', true, [expect.any(String)]), '*');
  });

  it('reloads running widgets when the theme changes, and only then', async () => {
    const [first, unseen] = await renderWidgets(2);
    const shown = show(first);
    shown.focus();
    expect(document.activeElement).toBe(shown);
    const shell = shown.srcdoc;
    expect(shown.classList.contains('claudian-widget-frame--light')).toBe(true);

    workspace.trigger('css-change');
    expect(widgetFrames()[0]).toBe(shown);
    expect(shown.srcdoc).toBe(shell);

    document.body.addClass('theme-dark');
    onTestFinished(() => { document.body.removeClass('theme-dark'); });
    postFromFrame(shown, { claudianWidget: 1, type: 'height', value: 240 });
    workspace.trigger('css-change');
    // A fresh frame element takes the new scheme, keeping the widget's place and height.
    const [reloaded] = widgetFrames();
    expect(reloaded).not.toBe(shown);
    expect(document.activeElement).toBe(within(first).getByRole('button', { name: 'Show widget source' }));
    expect(reloaded.srcdoc).not.toBe(shell);
    expect(reloaded.classList.contains('claudian-widget-frame--dark')).toBe(true);
    expect(reloaded.style.getPropertyValue('--claudian-widget-height')).toBe('240px');
    expect(widgetFrames(unseen)).toHaveLength(0);
    expect(show(unseen).classList.contains('claudian-widget-frame--dark')).toBe(true);
    const post = vi.spyOn(reloaded.contentWindow!, 'postMessage');
    postFromFrame(reloaded, { claudianWidget: 1, type: 'ready' });
    expect(post).toHaveBeenCalledWith(contentMessage('<p>W0</p>', true, [expect.any(String)]), '*');
  });

  it('keeps answering, observing and theming widgets after the transcript moves to another window', async () => {
    const [widget] = await renderWidgets(1);
    show(widget);
    const [original] = intersectionObserversOf(widget);
    const popout = createPopoutDocument();
    Object.assign(popout.defaultView!, { IntersectionObserver: ControlledIntersectionObserver });
    // The other window resolves a different theme, so the running widget reloads in it.
    popout.body.addClass('theme-dark');
    popout.body.append(host);
    startNodeInsertAnimations(host);

    const observers = intersectionObserversOf(widget);
    expect(observers).toHaveLength(1);
    expect(observers[0]).not.toBe(original);
    const [moved] = widgetFrames();
    expect(moved.classList.contains('claudian-widget-frame--dark')).toBe(true);
    const post = vi.spyOn(moved.contentWindow!, 'postMessage');
    popout.defaultView!.dispatchEvent(new MessageEvent('message', {
      data: { claudianWidget: 1, type: 'ready' }, source: moved.contentWindow, origin: 'null',
    }));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('unloads the widget that left the viewport longest ago, not the one seen first', async () => {
    const widgets = await renderWidgets(LIVE_WIDGET_CAP + 1);
    const frames = widgets.slice(0, LIVE_WIDGET_CAP).map(show);
    // Scrolling back up: the second widget leaves the viewport before the first.
    triggerIntersection(widgets[1], false);
    triggerIntersection(widgets[0], false);
    show(widgets[LIVE_WIDGET_CAP]);
    expect(widgetFrames(widgets[0])[0]).toBe(frames[0]);
    expect(widgetFrames(widgets[1])).toHaveLength(0);
    expect(widgetFrames(widgets[2])[0]).toBe(frames[2]);
  });

  it('observes nothing for replies without widgets', async () => {
    const listen = vi.spyOn(window, 'addEventListener');
    await renderer.renderContent(host.createDiv(), 'Plain reply', { widgets: true });
    expect(listen.mock.calls.some(([type]) => type === 'message')).toBe(false);
    await renderWidgets(1);
    expect(listen.mock.calls.some(([type]) => type === 'message')).toBe(true);
  });
});

it('restores only numeric helper state from the current frame and clears it on reset', async () => {
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [frame] = widgetFrames();
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  postFromFrame(frame, { claudianWidget: 1, type: 'state', values: [1, 4.5] });
  postFromFrame(frame, { claudianWidget: 1, type: 'state', values: ['bad'] });
  postFromFrame(frame, { claudianWidget: 1, type: 'state', values: [2] }, window);
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  expect(post).toHaveBeenCalledWith({ ...contentMessage(widgetBody, true), values: [1, 4.5] }, '*');
  postFromFrame(frame, { claudianWidget: 1, type: 'rendered' });
  fireEvent.click(within(host).getByRole('button', { name: 'Reset widget' }));
  const [fresh] = widgetFrames();
  expect(fresh).not.toBe(frame);
  const send = vi.spyOn(fresh.contentWindow!, 'postMessage');
  postFromFrame(fresh, { claudianWidget: 1, type: 'ready' });
  expect(send).toHaveBeenCalledWith(contentMessage(widgetBody, true), '*');
});

it('shows a requested result as inert text and only inserts it on a user action', async () => {
  const insert = vi.fn();
  const plugin = await createChatFeatureHost({});
  vi.spyOn(plugin.app.fileManager, 'getNewFileParent').mockReturnValue(Object.assign(new TFolder(), { path: 'Inbox' }));
  const create = vi.spyOn(plugin.app.vault, 'create').mockImplementation(async path => Object.assign(new TFile(), { path }));
  renderer.dispose();
  renderer = new MessageRenderer(plugin, owner, host, undefined, undefined, undefined, undefined, undefined, insert);
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [frame] = widgetFrames();
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  postFromFrame(frame, { claudianWidget: 1, type: 'rendered' });
  const message = { claudianWidget: 1, type: 'result', text: '<b>Balance</b> $120' };
  const view = within(host);
  postFromFrame(frame, message);
  expect(view.queryByText(message.text)).toBeNull();
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
  fireEvent.click(view.getByRole('button', { name: 'Review widget result' }));
  expect(post).toHaveBeenCalledWith({ claudianWidget: 1, type: 'read' }, '*');
  postFromFrame(frame, message, window);
  expect(view.queryByText(message.text)).toBeNull();
  postFromFrame(frame, message);
  postFromFrame(frame, { ...message, text: 'swapped' });
  expect(view.getByText(message.text)).toBeDefined();
  expect(insert).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: 'Save snapshot to note' }));
  expect(await view.findByText(/^Saved to Inbox\//)).toBeDefined();
  expect(create).toHaveBeenCalledWith(expect.stringMatching(/^Inbox\/Compound interest \d{4}-\d\d-\d\d .*\.md$/), '# Compound interest\n\n    <b>Balance</b> $120\n');
  fireEvent.click(view.getByRole('button', { name: 'Insert into composer' }));
  expect(insert).toHaveBeenCalledWith(message.text);
});

it('previews a PNG chart before saving it and rejects other image formats', async () => {
  const plugin = await createChatFeatureHost({});
  const create = vi.spyOn(plugin.app.vault, 'create').mockImplementation(async path => Object.assign(new TFile(), { path }));
  renderer.dispose();
  renderer = new MessageRenderer(plugin, owner, host);
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [frame] = widgetFrames();
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  const view = within(host);
  const review = view.getByRole('button', { name: 'Review widget result' });
  postFromFrame(frame, { claudianWidget: 1, type: 'rendered' });
  const attachment = Object.assign(new TFile(), { path: 'Images/Test.png' });
  const destination = vi.spyOn(plugin.app.fileManager, 'getAvailablePathForAttachment').mockResolvedValue(attachment.path);
  const write = vi.spyOn(plugin.app.vault, 'createBinary').mockResolvedValue(attachment);
  const link = vi.spyOn(plugin.app.fileManager, 'generateMarkdownLink').mockReturnValue('[[Images/Test.png]]');
  const trash = vi.spyOn(plugin.app.fileManager, 'trashFile').mockResolvedValue();
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+sLncAAAAASUVORK5CYII=';
  const result = { claudianWidget: 1, type: 'result', text: 'Editor 15 h', png };
  fireEvent.click(review);
  postFromFrame(frame, { ...result, png: 'data:image/svg+xml,<svg/>' });
  expect(view.getByText(result.text)).toBeDefined();
  expect(host.querySelector('img')).toBeNull();
  fireEvent.click(review);
  fireEvent.click(review);
  postFromFrame(frame, result);
  expect(host.querySelector('img')?.src).toBe(png);
  expect(create).not.toHaveBeenCalled();
  const save = view.getByRole('button', { name: 'Save snapshot to note' });
  create.mockRejectedValueOnce(new Error('Unable to create note'));
  save.click();
  save.click();
  expect(await view.findByText('Could not complete this action.')).toBeDefined();
  expect(create).toHaveBeenCalledTimes(1);
  expect(trash).toHaveBeenCalledWith(attachment);
  save.click();
  expect(await view.findByText(/^Saved to /)).toBeDefined();
  const [path, contents] = create.mock.calls[1];
  expect(destination).toHaveBeenLastCalledWith(expect.stringMatching(/^Compound interest .*\.png$/), path);
  expect(write).toHaveBeenLastCalledWith(attachment.path, expect.anything());
  expect(Array.from(new Uint8Array(write.mock.calls[1][1]).slice(0, 4))).toEqual([137, 80, 78, 71]);
  expect(link).toHaveBeenLastCalledWith(attachment, path);
  expect(contents).toBe('# Compound interest\n\n![[Images/Test.png]]\n\n    Editor 15 h\n');
});

it('waits for the final document and closes a reviewed snapshot when the user edits a control', async () => {
  await renderer.renderContent(host, widgetFence, { widgets: true });
  const [frame] = widgetFrames();
  postFromFrame(frame, { claudianWidget: 1, type: 'ready' });
  const view = within(host);
  const review = view.getByRole<HTMLButtonElement>('button', { name: 'Review widget result' });
  expect(review.disabled).toBe(true);
  postFromFrame(frame, { claudianWidget: 1, type: 'rendered' });
  review.click();
  postFromFrame(frame, { claudianWidget: 1, type: 'result', text: 'Old result' });
  expect(view.getByText('Old result')).toBeDefined();
  postFromFrame(frame, { claudianWidget: 1, type: 'state', values: [2] });
  expect(view.queryByText('Old result')).toBeNull();
  expect(review.getAttribute('aria-expanded')).toBe('false');
});
