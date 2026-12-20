/** @vitest-environment jsdom */

import { fireEvent, within } from '@testing-library/dom';

import { HoverCard } from '@/shared/components/HoverCard';

let card: HoverCard;
let target: HTMLElement;
const shown = () => within(document.body).queryByRole('tooltip');

beforeEach(() => {
  vi.useFakeTimers();
  card = new HoverCard();
  target = document.body.createEl('button', { text: 'Target' });
  card.attach(target, el => { el.createSpan({ text: 'Preview' }); });
});

afterEach(() => {
  card.close();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function hover(): HTMLElement {
  fireEvent.mouseEnter(target);
  fireEvent.mouseMove(target);
  vi.advanceTimersByTime(1000);
  return shown()!;
}

it('ignores a pointer that only passes over the target', () => {
  fireEvent.mouseEnter(target);
  fireEvent.mouseMove(target);
  fireEvent.mouseLeave(target);
  vi.advanceTimersByTime(1000);
  expect(shown()).toBeNull();
  expect(hover()).not.toBeNull();
});

it('waits for the pointer to move when a target appears under it', () => {
  // A dialog closing over the target makes the browser report an enter without a move.
  fireEvent.mouseEnter(target);
  vi.advanceTimersByTime(1000);
  expect(shown()).toBeNull();
  fireEvent.mouseMove(target);
  vi.advanceTimersByTime(1000);
  expect(shown()).not.toBeNull();
});

it('stays open while the pointer moves from the target onto the card, then closes after it leaves', () => {
  const el = hover();
  fireEvent.mouseLeave(target);
  fireEvent.mouseEnter(el);
  vi.advanceTimersByTime(1000);
  expect(shown()).toBe(el);
  fireEvent.mouseLeave(el);
  vi.advanceTimersByTime(1000);
  expect(shown()).toBeNull();
});

it('replaces the preview when the pointer moves straight on to the next target', () => {
  const next = document.body.createEl('button', { text: 'Next' });
  card.attach(next, el => { el.createSpan({ text: 'Next preview' }); });
  hover();
  fireEvent.mouseLeave(target);
  fireEvent.mouseEnter(next);
  fireEvent.mouseMove(next);
  vi.advanceTimersByTime(1000);
  expect(shown()?.textContent).toBe('Next preview');
});

it.each([
  ['a scroll elsewhere', () => fireEvent.scroll(document)],
  ['a window resize', () => fireEvent(window, new Event('resize'))],
])('closes on %s', (_name, act) => {
  hover();
  expect(shown()).not.toBeNull();
  act();
  expect(shown()).toBeNull();
});
