/** @vitest-environment jsdom */

import { axe } from '@test/helpers/accessibility';
import { startNodeInsertAnimations } from '@test/helpers/dom/nodeInsertion';
import { createPopoutDocument } from '@test/helpers/dom/popoutDocument';
import { fireEvent, within } from '@testing-library/dom';

import { NavigationController } from '@/features/chat/navigation/NavigationController';



afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });

it('stops held-key scrolling when its window blurs and waits for another keydown', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const messages = host.appendChild(document.createElement('div'));
  messages.setAttribute('role', 'region');
  messages.setAttribute('aria-label', 'Conversation transcript');
  const input = host.appendChild(document.createElement('textarea'));
  input.setAttribute('aria-label', 'Message');
  const other = document.body.appendChild(document.createElement('iframe'));
  other.title = 'Other window';
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++frameId, callback); return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const advanceFrame = () => {
    const pending = [...frames.values()]; frames.clear();
    for (const frame of pending) frame(performance.now());
  };
  const addListener = vi.spyOn(window, 'addEventListener');
  const removeListener = vi.spyOn(window, 'removeEventListener');
  const controller = new NavigationController({ getMessagesEl: () => messages, getInputEl: () => input,
    getSettings: () => ({ scrollUpKey: 'w', scrollDownKey: 's', focusInputKey: 'i' }), isStreaming: () => false });
  try {
    controller.initialize();
    input.focus();
    fireEvent.keyDown(within(host).getByRole('textbox', { name: 'Message' }), { key: 'Escape' });
    expect(document.activeElement).toBe(within(host).getByRole('region', { name: 'Conversation transcript' }));
    messages.scrollTop = 100;
    fireEvent.keyDown(messages, { key: 's' });
    expect(messages.scrollTop).toBeGreaterThan(100);
    const scrolling = messages.scrollTop;
    other.contentWindow!.dispatchEvent(new Event('blur'));
    advanceFrame();
    expect(messages.scrollTop).toBeGreaterThan(scrolling);
    window.dispatchEvent(new Event('blur'));
    const stopped = messages.scrollTop;
    advanceFrame(); advanceFrame();
    expect(messages.scrollTop).toBe(stopped);
    window.dispatchEvent(new Event('focus'));
    advanceFrame();
    expect(messages.scrollTop).toBe(stopped);
    fireEvent.keyDown(messages, { key: 's' });
    advanceFrame();
    expect(messages.scrollTop).toBeGreaterThan(stopped);
    const beforeRelease = messages.scrollTop;
    fireEvent.keyUp(document, { key: 's' });
    advanceFrame();
    expect(messages.scrollTop).toBe(beforeRelease);
    expect(await axe(host)).toHaveNoViolations();
    controller.dispose();
    const blurHandler = addListener.mock.calls.find(([type]) => type === 'blur')?.[1];
    expect(removeListener).toHaveBeenCalledWith('blur', blurHandler);
    fireEvent.keyDown(messages, { key: 's' });
    advanceFrame();
    expect(messages.scrollTop).toBe(beforeRelease);
  } finally { controller.dispose(); }
});

it('stops held-key scrolling on key release and blur in the pop-out window the transcript moves to', () => {
  const host = document.body.createDiv();
  const messages = host.createDiv();
  messages.tabIndex = -1;
  const input = host.createEl('textarea');
  const popout = createPopoutDocument();
  const popoutWindow = popout.defaultView!;
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.spyOn(popoutWindow, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++frameId, callback); return frameId;
  });
  vi.spyOn(popoutWindow, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const advanceFrame = () => {
    const pending = [...frames.values()]; frames.clear();
    for (const frame of pending) frame(performance.now());
  };
  const controller = new NavigationController({ getMessagesEl: () => messages, getInputEl: () => input,
    getSettings: () => ({ scrollUpKey: 'w', scrollDownKey: 's', focusInputKey: 'i' }), isStreaming: () => false });
  try {
    controller.initialize();
    popout.body.append(host);
    startNodeInsertAnimations(host);

    fireEvent.keyDown(messages, { key: 's' });
    advanceFrame();
    const beforeRelease = messages.scrollTop;
    expect(beforeRelease).toBeGreaterThan(0);
    fireEvent.keyUp(popout, { key: 's' });
    advanceFrame(); advanceFrame();
    expect(messages.scrollTop).toBe(beforeRelease);

    fireEvent.keyDown(messages, { key: 's' });
    advanceFrame();
    const beforeBlur = messages.scrollTop;
    expect(beforeBlur).toBeGreaterThan(beforeRelease);
    popoutWindow.dispatchEvent(new popoutWindow.Event('blur'));
    advanceFrame(); advanceFrame();
    expect(messages.scrollTop).toBe(beforeBlur);
  } finally {
    controller.dispose();
    popoutWindow.frameElement!.remove();
  }
});

it('keeps one scroll loop when the held direction reverses', () => {
  const host = document.body.appendChild(document.createElement('div'));
  const messages = host.appendChild(document.createElement('div'));
  messages.tabIndex = -1;
  const input = host.appendChild(document.createElement('textarea'));
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++frameId, callback); return frameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const advanceFrame = () => {
    const pending = [...frames.values()]; frames.clear();
    for (const frame of pending) frame(performance.now());
  };
  const controller = new NavigationController({ getMessagesEl: () => messages, getInputEl: () => input,
    getSettings: () => ({ scrollUpKey: 'w', scrollDownKey: 's', focusInputKey: 'i' }), isStreaming: () => false });
  try {
    controller.initialize();
    messages.focus();
    messages.scrollTop = 1_000;
    fireEvent.keyDown(messages, { key: 's' });
    const step = messages.scrollTop - 1_000;
    expect(step).toBeGreaterThan(0);
    fireEvent.keyDown(messages, { key: 'w' });
    const reversed = messages.scrollTop;

    advanceFrame();
    expect(messages.scrollTop).toBe(reversed - step);
    advanceFrame();
    expect(messages.scrollTop).toBe(reversed - 2 * step);
  } finally { controller.dispose(); }
});
