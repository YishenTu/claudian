/** @vitest-environment jsdom */
import { createEvent, fireEvent } from '@testing-library/dom';

import { DisplayPreview } from '@/features/settings/DisplayPreview';

const PANE_TOP = 40;
const HEADING = 100;
const ROW = 60;
const PICTURES = 180;

/**
 * A pane with a heading, the pictures and ten rows, laid out as a browser would: the pictures take space only while
 * shown, and stay at the pane's top once scrolled to it. jsdom has no layout of its own.
 */
function setup(scrollTop: number) {
  const pane = document.body.createDiv();
  onTestFinished(() => pane.remove());
  let top = scrollTop;
  Object.defineProperty(pane, 'scrollTop', { get: () => top, set: (value: number) => { top = Math.max(0, value); } });
  const place = (el: HTMLElement, y: () => number) => {
    el.getBoundingClientRect = () => new DOMRect(0, y(), 500, 0);
  };
  place(pane, () => PANE_TOP);
  const section = pane.createDiv();
  const preview = new DisplayPreview(section, pane);
  const picturesEl = section.firstElementChild as HTMLElement;
  const height = () => picturesEl.hidden ? 0 : PICTURES;
  Object.defineProperty(picturesEl, 'offsetHeight', { configurable: true, get: height });
  place(picturesEl, () => Math.max(PANE_TOP, PANE_TOP + HEADING - top));
  const rows = Array.from({ length: 10 }, (_, index) => {
    const rowEl = section.createDiv();
    rowEl.createEl('button', { text: `Option ${index}` });
    place(rowEl, () => PANE_TOP + HEADING + height() + index * ROW - top);
    preview.track({
      option: 'enableZenMode', name: `Option ${index}`, rowEl,
      getStates: () => ({ states: [[false, 'Off'], [true, 'On']], current: true }),
    });
    return rowEl;
  });
  return {
    pane, picturesEl, rows,
    pictured: () => picturesEl.hidden ? null : picturesEl.firstElementChild!.textContent,
    focus: (index: number) => rows[index].querySelector('button')!.focus(),
    y: (index: number) => rows[index].getBoundingClientRect().top,
    /** Leaves the row and the section around it, as a browser reports it. */
    leave: (index: number, clientY: number) => {
      for (const el of [rows[index], section]) fireEvent.mouseLeave(el, { relatedTarget: document.body, clientY });
    },
  };
}

it.each([
  ['a row with room above it stays', 0, 5],
  ['a row the pictures would cover moves just below them', 0, 0],
  ['a row stays in a scrolled pane', 200, 7],
  ['a covered row returns to its place in a scrolled pane', 200, 3],
])('keeps the pointed row in view: %s', (_case, scrollTop, index) => {
  const { pane, picturesEl, rows, y, leave } = setup(scrollTop);
  const before = y(index);
  fireEvent.mouseEnter(rows[index]);
  expect(picturesEl.hidden).toBe(false);
  expect(y(index)).toBe(Math.max(before, PANE_TOP + PICTURES));
  leave(index, 600);
  expect(picturesEl.hidden).toBe(true);
  expect(y(index)).toBe(before);
  expect(pane.scrollTop).toBe(scrollTop);
});

it('keeps what is above the pictures under a pointer that moves up to it', () => {
  const { pane, rows, leave } = setup(0);
  fireEvent.mouseEnter(rows[5]);
  // The reader scrolls back up to the heading, then points at it.
  pane.scrollTop = 20;
  leave(5, PANE_TOP + 10);
  expect(pane.scrollTop).toBe(20);
});

it('follows the options once the reader has scrolled, instead of returning', () => {
  const { pane, rows, y, leave } = setup(200);
  fireEvent.mouseEnter(rows[3]);
  pane.scrollTop += 300;
  const before = y(9);
  leave(3, 600);
  expect(y(9)).toBe(before);
});

/** The movement a browser reports for a pointer that moved, which jsdom leaves out. */
function movePointer(el: HTMLElement): void {
  const event = createEvent.mouseMove(el);
  Object.defineProperty(event, 'movementX', { value: 4 });
  fireEvent(el, event);
}

it('keeps the focused option pictured until the pointer moves', () => {
  const { rows, pictured, focus, leave } = setup(0);
  fireEvent.mouseEnter(rows[6]);
  focus(2);
  expect(pictured()).toBe('Option 2');
  // Focus scrolls the pane, which moves other rows under a pointer at rest.
  fireEvent.mouseEnter(rows[7]);
  fireEvent.mouseMove(rows[7]);
  expect(pictured()).toBe('Option 2');
  leave(7, 600);
  expect(pictured()).toBe('Option 2');
  movePointer(rows[7]);
  expect(pictured()).toBe('Option 7');
  leave(7, 600);
  expect(pictured()).toBeNull();
});

it('stays closed under a pointer at rest after focus leaves the options', () => {
  const { pane, rows, pictured, focus } = setup(0);
  const outside = pane.createEl('button', { text: 'Outside' });
  focus(0);
  outside.focus();
  expect(pictured()).toBeNull();
  fireEvent.mouseEnter(rows[3]);
  expect(pictured()).toBeNull();
  movePointer(rows[3]);
  expect(pictured()).toBe('Option 3');
});

it('gives way when the window becomes too short for the pictures, and returns with the room', () => {
  const { pane, picturesEl, rows, pictured, leave } = setup(200);
  fireEvent.mouseEnter(rows[3]);
  const opened = pane.scrollTop;
  expect(opened).not.toBe(200);
  const tooShort = () => {
    picturesEl.style.display = 'none';
    Object.defineProperty(picturesEl, 'offsetHeight', { configurable: true, get: () => 0 });
  };
  tooShort();
  // Leaving must not undo a move that made room for pictures no longer there.
  leave(3, 600);
  expect(pane.scrollTop).toBe(opened);

  fireEvent.mouseEnter(rows[4]);
  expect(pictured()).toBeNull();
  picturesEl.style.display = '';
  fireEvent.mouseEnter(rows[5]);
  expect(pictured()).toBe('Option 5');
  tooShort();
  fireEvent.mouseEnter(rows[6]);
  expect(pictured()).toBeNull();
});
