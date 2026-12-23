import { isRTL } from '@/utils/textDirection';

/** Pointer travel before a press on a row becomes a drag, so clicks still reach the row. */
const DRAG_THRESHOLD_PX = 4;
const SORTING_CLASS = 'claudian-live-sorting';
const ITEM_CLASS = 'claudian-live-sort-item';
const LIFTED_CLASS = 'claudian-live-sort-lifted';
const FOLDED_CLASS = 'claudian-live-sort-folded';
const SPACER_CLASS = 'claudian-live-sort-spacer';
/** How much of a neighbour the dragged card's leading edge covers before the neighbour moves away. */
const DISPLACE_FRACTION = 0.3;

/** The direction a list lays out and sorts along. */
export type SortAxis = 'x' | 'y';

/** A viewport position or a distance in both directions. */
interface Point {
  readonly x: number;
  readonly y: number;
}

/** Where a dropped item lands relative to the item it is dropped on. */
export type SortPlacement = 'before' | 'after';

/** A sortable item; items sort only among those of the same group in the same list. */
export interface LiveSortRow {
  readonly id: string;
  readonly group?: string;
}

export interface LiveListSorterDeps {
  /**
   * Saves the dragged item next to the target, reporting its own failure; the sorter holds the dropped layout until
   * it settles.
   */
  onDrop(id: string, targetId: string, placement: SortPlacement): Promise<void>;
  /** A drag began; hover-only presentation should close. */
  onDragStart?(): void;
  /** Row controls that keep their own pointer behavior. */
  ignoreSelector?: string;
  /**
   * Layout direction of the list; vertical by default. A `grid` wraps equally sized items, without folded elements,
   * in a list that does not scroll itself.
   */
  axis?: SortAxis | 'grid';
  /**
   * Which items the dragged one sorts among, when that depends on what is dragged: the whole `block`, only the
   * item's `row`, or null to leave it out. By default, items of the same group take part as blocks.
   */
  peerExtent?(dragged: LiveSortRow, peer: LiveSortRow): 'block' | 'row' | null;
  /** False while presses on rows should not start a drag. */
  canStart?(): boolean;
}

/** An item's row and the elements under it that fold away while it is dragged. */
interface SortEntry {
  readonly row: LiveSortRow;
  readonly block: readonly [HTMLElement, ...HTMLElement[]];
}

/** An item's extent along the sort axis. */
interface SortSpan {
  readonly start: number;
  readonly size: number;
}

/** Where the items were at lift. */
type SortLayout = LineLayout | GridLayout;

interface LineLayout {
  readonly kind: 'line';
  /**
   * The list's viewport start and scroll position at lift, so scrolling it or any ancestor keeps the row under the
   * pointer.
   */
  readonly listStart: number;
  readonly startScroll: number;
  readonly dragged: SortSpan;
  /** Matches the lift's `others`. */
  readonly others: readonly SortSpan[];
  /** Space between consecutive items, which a displaced item moves across along with the dragged height. */
  readonly gap: number;
  readonly minOffset: number;
  readonly maxOffset: number;
}

interface GridLayout {
  readonly kind: 'grid';
  /** Item positions by index in the group, the dragged item included. */
  readonly slots: readonly Point[];
  /** The list's viewport position, so scrolling an ancestor keeps the item under the pointer. */
  readonly listAt: Point;
}

interface SortLift {
  readonly list: HTMLElement;
  /** Holds the folded members' height at the end of the list's content while they are folded. */
  readonly spacer: HTMLElement | null;
  /** The other items of the dragged one's group, in list order. */
  readonly others: readonly SortEntry[];
  readonly draggedIndex: number;
  readonly layout: SortLayout;
  targetIndex: number;
}

interface SortGesture {
  readonly entry: SortEntry;
  readonly doc: Document;
  readonly axis: AxisGeometry;
  /** Pointer position at the press. */
  readonly start: Point;
  /** The latest pointer position, which a scroll re-applies with the pointer held still. */
  last: Point;
  readonly cleanup: () => void;
}

type SortState =
  | { phase: 'idle' }
  | { phase: 'pressed'; gesture: SortGesture }
  | { phase: 'dragging'; gesture: SortGesture; lift: SortLift; render?: () => void }
  | { phase: 'settling'; render?: () => void };

/**
 * The single owner of live sorting in one rendered list. Pressing a row and moving lifts it to follow the pointer,
 * while the other items of its group slide aside to open the slot it would take; the elements under a row fold away
 * while it is dragged. List renders wait while an item is lifted and until its new order is saved, so neither the
 * gesture nor the dropped layout is torn down midway.
 */
export class LiveListSorter {
  #entries: SortEntry[] = [];
  /** Rows already listening for presses; a row attached again only replaces its entry. */
  readonly #listening = new WeakSet<HTMLElement>();
  #state: SortState = { phase: 'idle' };

  constructor(private readonly deps: LiveListSorterDeps) {}

  /** An item is lifted, or its drop is still saving. */
  get isDragging(): boolean {
    return this.#state.phase === 'dragging' || this.#state.phase === 'settling';
  }

  /** Holds a list render while an item is dragged, running the latest one when the drag ends. */
  deferRender(render: () => void): boolean {
    if (this.#state.phase !== 'dragging' && this.#state.phase !== 'settling') return false;
    this.#state.render = render;
    return true;
  }

  /** Starts a list render; rows from the previous render are gone, so a press on one is dropped. */
  beginRender(): void {
    this.#endGesture();
    this.#entries = [];
  }

  /**
   * Makes an item sortable by pressing its row (`block[0]`). Attaching a row that is already sortable replaces its
   * entry, so a list that keeps its row nodes across renders re-registers them instead of rebuilding them.
   */
  attach(block: readonly [HTMLElement, ...HTMLElement[]], row: LiveSortRow): void {
    const rowEl = block[0];
    this.#entries = this.#entries.filter(entry => entry.block[0] !== rowEl);
    this.#entries.push({ row, block });
    for (const el of block) el.classList.add(ITEM_CLASS);
    if (this.#listening.has(rowEl)) return;
    this.#listening.add(rowEl);
    const { ignoreSelector } = this.deps;
    // Popout windows have their own Element constructor.
    const ElementConstructor = rowEl.ownerDocument.defaultView?.Element ?? Element;
    rowEl.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.#state.phase !== 'idle') return;
      if (this.deps.canStart && !this.deps.canStart()) return;
      if (ignoreSelector && event.target instanceof ElementConstructor && event.target.closest(ignoreSelector)) return;
      const entry = this.#entries.find(candidate => candidate.block[0] === rowEl);
      if (entry) this.#press(entry, event);
    });
  }

  /** Stops sorting a row that left the list; a press on it ends. */
  detach(rowEl: HTMLElement): void {
    this.#entries = this.#entries.filter(entry => entry.block[0] !== rowEl);
    const state = this.#state;
    if ((state.phase === 'pressed' || state.phase === 'dragging') && state.gesture.entry.block[0] === rowEl) {
      this.#cancel();
    }
  }

  /** Cancels a lifted drag, as Escape does; returns whether one was lifted. */
  cancelDrag(): boolean {
    if (this.#state.phase !== 'dragging') return false;
    const { gesture } = this.#state;
    this.#cancel();
    // The button is still held; its release ends the cancelled drag, not a click on the row.
    swallowClickAfterRelease(gesture.doc);
    return true;
  }

  /** Ends any drag for teardown; a held render is discarded rather than run. */
  dispose(): void {
    if (this.#state.phase === 'settling') this.#state.render = undefined;
    this.#endGesture();
    this.#entries = [];
  }

  /** Cancels any drag, restoring the list as rendered. */
  #cancel(): void {
    const state = this.#state;
    this.#endGesture();
    if (state.phase === 'dragging') state.render?.();
  }

  #press(entry: SortEntry, event: PointerEvent): void {
    const doc = entry.block[0].ownerDocument;
    const win = doc.defaultView;
    const onMove = (moveEvent: PointerEvent): void => this.#move(moveEvent);
    const onUp = (): void => this.#drop();
    const onCancel = (): void => this.#cancel();
    const onScroll = (): void => {
      if (this.#state.phase === 'dragging') this.#follow(this.#state.gesture, this.#state.lift);
    };
    const onKey = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key !== 'Escape' || !this.cancelDrag()) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
    };
    doc.addEventListener('pointermove', onMove, true);
    doc.addEventListener('pointerup', onUp, true);
    doc.addEventListener('pointercancel', onCancel, true);
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('scroll', onScroll, true);
    win?.addEventListener('blur', onCancel);
    const axis = this.#axisOf(entry.block[0]);
    const gesture: SortGesture = {
      entry,
      doc,
      axis,
      start: pointOf(event),
      last: pointOf(event),
      cleanup: () => {
        doc.removeEventListener('pointermove', onMove, true);
        doc.removeEventListener('pointerup', onUp, true);
        doc.removeEventListener('pointercancel', onCancel, true);
        doc.removeEventListener('keydown', onKey, true);
        doc.removeEventListener('scroll', onScroll, true);
        win?.removeEventListener('blur', onCancel);
      },
    };
    this.#state = { phase: 'pressed', gesture };
  }

  #move(event: PointerEvent): void {
    const state = this.#state;
    if (state.phase !== 'pressed' && state.phase !== 'dragging') return;
    const { gesture } = state;
    gesture.last = pointOf(event);
    if (state.phase === 'pressed') {
      const { axis, start, last } = gesture;
      const travel = this.deps.axis === 'grid'
        ? Math.hypot(last.x - start.x, last.y - start.y)
        : Math.abs(axis.pointer(last) - axis.pointer(start));
      if (travel < DRAG_THRESHOLD_PX) return;
      const lift = this.#lift(gesture);
      if (!lift) {
        this.#endGesture();
        return;
      }
      this.#state = { phase: 'dragging', gesture, lift };
      this.deps.onDragStart?.();
    }
    event.preventDefault();
    if (this.#state.phase === 'dragging') this.#follow(gesture, this.#state.lift);
  }

  /** Moves the lifted row under the pointer and slides the others to open the slot it would take. */
  #follow(gesture: SortGesture, lift: SortLift): void {
    if (lift.layout.kind === 'grid') this.#followGrid(gesture, lift, lift.layout);
    else this.#followLine(gesture, lift, lift.layout);
  }

  #followLine(gesture: SortGesture, lift: SortLift, layout: LineLayout): void {
    const { axis } = gesture;
    const scrolled = layout.listStart - axis.start(lift.list.getBoundingClientRect())
      + axis.scroll(lift.list) - layout.startScroll;
    const travel = axis.pointer(gesture.last) - axis.pointer(gesture.start);
    const offset = clamp(travel + scrolled, layout.minOffset, layout.maxOffset);
    setOffset(gesture.entry.block, offset, axis);
    // A neighbour moves away once the card's leading edge covers part of it, so the card never rests on it.
    const start = layout.dragged.start + offset;
    const end = start + layout.dragged.size;
    const displacedBefore = layout.others.slice(0, lift.draggedIndex)
      .filter(item => start < item.start + item.size * (1 - DISPLACE_FRACTION)).length;
    const displacedAfter = layout.others.slice(lift.draggedIndex)
      .filter(item => end > item.start + item.size * DISPLACE_FRACTION).length;
    const targetIndex = lift.draggedIndex - displacedBefore + displacedAfter;
    const previousTarget = lift.targetIndex;
    lift.targetIndex = targetIndex;
    // Only the items between the previous and new target change their shift; the rest keep their transforms.
    const { draggedIndex, others } = lift;
    for (let index = Math.min(previousTarget, targetIndex); index < Math.max(previousTarget, targetIndex); index++) {
      setOffset(others[index].block, shiftOf(index, draggedIndex, targetIndex, layout.dragged.size + layout.gap), axis);
    }
  }

  /** Moves the lifted item under the pointer and the others into the slots around the nearest one. */
  #followGrid(gesture: SortGesture, lift: SortLift, { slots, listAt }: GridLayout): void {
    const { draggedIndex, others } = lift;
    const origin = slots[draggedIndex];
    const listNow = lift.list.getBoundingClientRect();
    const xs = slots.map(slot => slot.x);
    const ys = slots.map(slot => slot.y);
    const x = clamp(origin.x + gesture.last.x - gesture.start.x + listAt.x - listNow.left, Math.min(...xs), Math.max(...xs));
    const y = clamp(origin.y + gesture.last.y - gesture.start.y + listAt.y - listNow.top, Math.min(...ys), Math.max(...ys));
    moveBetween(gesture.entry.block, origin, { x, y });
    const distances = slots.map(slot => Math.hypot(slot.x - x, slot.y - y));
    const targetIndex = distances.indexOf(Math.min(...distances));
    if (targetIndex === lift.targetIndex) return;
    lift.targetIndex = targetIndex;
    others.forEach((item, index) => {
      const from = index < draggedIndex ? index : index + 1;
      const to = index < targetIndex ? index : index + 1;
      moveBetween(item.block, slots[from], slots[to]);
    });
  }

  /** Lifts the pressed item; null when it has nothing to sort among. */
  #lift(gesture: SortGesture): SortLift | null {
    const [rowEl, ...folded] = gesture.entry.block;
    const list = rowEl.parentElement;
    if (!list) return null;
    const { axis } = gesture;
    const group = this.#entries.flatMap((entry): SortEntry[] => {
      if (entry.block[0].parentElement !== list) return [];
      const extent = entry.block[0] === rowEl ? 'block' : this.#peerExtent(gesture.entry.row, entry.row);
      if (extent === null) return [];
      return [extent === 'block' ? entry : { row: entry.row, block: [entry.block[0]] }];
    });
    // Rows kept across renders register in attach order, which a reorder leaves behind their layout order.
    group.sort((a, b) => (
      a.block[0].compareDocumentPosition(b.block[0]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    ));
    // A row re-attached since the press has a new entry; one detached since then cannot lift.
    const draggedIndex = group.findIndex(entry => entry.block[0] === rowEl);
    if (group.length < 2 || draggedIndex < 0) return null;
    // Folding keeps the list's scroll height, so a list scrolled near its end is not pulled back under the pointer.
    // The space is held inside the scrolled content: padding on the list would let it grow past its section.
    const lastFolded = folded.at(-1);
    const foldedSize = lastFolded
      ? axis.end(lastFolded.getBoundingClientRect()) - axis.end(rowEl.getBoundingClientRect())
      : 0;
    let spacer: HTMLElement | null = null;
    if (foldedSize > 0) {
      spacer = list.createDiv({ cls: SPACER_CLASS, attr: { 'aria-hidden': 'true' } });
      spacer.style[axis.sizeStyle] = `${foldedSize}px`;
    }
    for (const el of folded) el.classList.add(FOLDED_CLASS);
    list.classList.add(SORTING_CLASS);
    rowEl.classList.add(LIFTED_CLASS);
    // A press on row text may have started a selection before the row lifted.
    rowEl.ownerDocument.getSelection()?.removeAllRanges();
    return {
      list,
      spacer,
      others: group.filter((_, index) => index !== draggedIndex),
      draggedIndex,
      layout: this.deps.axis === 'grid' ? measureGrid(list, group) : measureLine(list, group, draggedIndex, axis),
      targetIndex: draggedIndex,
    };
  }

  /** Positions grow in reading order, so a right-to-left row measures from its right. */
  #axisOf(rowEl: HTMLElement): AxisGeometry {
    if (this.deps.axis !== 'x') return AXES.y;
    return rowEl.parentElement && isRTL(rowEl.parentElement) ? AXES.xReversed : AXES.x;
  }

  #peerExtent(dragged: LiveSortRow, peer: LiveSortRow): 'block' | 'row' | null {
    if (this.deps.peerExtent) return this.deps.peerExtent(dragged, peer);
    return dragged.group === peer.group ? 'block' : null;
  }

  #drop(): void {
    if (this.#state.phase !== 'dragging') {
      this.#endGesture();
      return;
    }
    const { gesture, lift, render } = this.#state;
    // The release ends a drag, not a click on the row.
    swallowNextClick(gesture.doc);

    const { others, draggedIndex, layout, targetIndex } = lift;
    if (targetIndex === draggedIndex) {
      this.#cancel();
      return;
    }
    // The dragged row settles into its slot while the order saves.
    if (layout.kind === 'grid') {
      moveBetween(gesture.entry.block, layout.slots[draggedIndex], layout.slots[targetIndex]);
    } else {
      const between = targetIndex > draggedIndex
        ? layout.others.slice(draggedIndex, targetIndex)
        : layout.others.slice(targetIndex, draggedIndex);
      const distance = between.reduce((sum, item) => sum + item.size + layout.gap, 0);
      setOffset(gesture.entry.block, targetIndex > draggedIndex ? distance : -distance, gesture.axis);
    }
    gesture.entry.block[0].classList.remove(LIFTED_CLASS);
    gesture.cleanup();
    const settling: SortState = { phase: 'settling', render };
    this.#state = settling;
    const target = others[Math.min(targetIndex, others.length - 1)];
    const placement: SortPlacement = targetIndex < others.length ? 'before' : 'after';
    void this.deps.onDrop(gesture.entry.row.id, target.row.id, placement)
      .finally(() => {
        this.#state = { phase: 'idle' };
        // A failed save may publish no render, so the rows are put back before any held render replaces them.
        this.#resetLayout(gesture, lift);
        settling.render?.();
      });
  }

  #endGesture(): void {
    const state = this.#state;
    if (state.phase !== 'pressed' && state.phase !== 'dragging') return;
    this.#state = { phase: 'idle' };
    state.gesture.cleanup();
    if (state.phase === 'dragging') this.#resetLayout(state.gesture, state.lift);
  }

  #resetLayout({ entry, axis }: SortGesture, lift: SortLift): void {
    lift.list.classList.remove(SORTING_CLASS);
    entry.block[0].classList.remove(LIFTED_CLASS);
    for (const el of entry.block) el.classList.remove(FOLDED_CLASS);
    lift.spacer?.remove();
    for (const item of [entry, ...lift.others]) setOffset(item.block, 0, axis);
  }
}

/** Swallows the click the browser fires for the pointer release being handled now. */
function swallowNextClick(doc: Document): void {
  const swallow = (event: MouseEvent): void => {
    event.stopPropagation();
    event.preventDefault();
  };
  doc.addEventListener('click', swallow, true);
  doc.defaultView?.setTimeout(() => doc.removeEventListener('click', swallow, true), 0);
}

/** Swallows the click of the next pointer release; a cancelled pointer fires no click, so it stops waiting. */
function swallowClickAfterRelease(doc: Document): void {
  const onUp = (): void => {
    stop();
    swallowNextClick(doc);
  };
  const stop = (): void => {
    doc.removeEventListener('pointerup', onUp, true);
    doc.removeEventListener('pointercancel', stop, true);
  };
  doc.addEventListener('pointerup', onUp, true);
  doc.addEventListener('pointercancel', stop, true);
}

/** Reads positions, sizes, scroll and transforms along one sort axis. */
interface AxisGeometry {
  pointer(point: Point): number;
  start(rect: DOMRect): number;
  end(rect: DOMRect): number;
  scroll(el: HTMLElement): number;
  readonly sizeStyle: 'height' | 'width';
  translate(offset: number): string;
}

const AXES: Record<SortAxis | 'xReversed', AxisGeometry> = {
  x: {
    pointer: point => point.x,
    start: rect => rect.left,
    end: rect => rect.right,
    scroll: el => el.scrollLeft,
    sizeStyle: 'width',
    translate: offset => `translateX(${offset}px)`,
  },
  xReversed: {
    pointer: point => -point.x,
    start: rect => -rect.right,
    end: rect => -rect.left,
    scroll: el => -el.scrollLeft,
    sizeStyle: 'width',
    translate: offset => `translateX(${-offset}px)`,
  },
  y: {
    pointer: point => point.y,
    start: rect => rect.top,
    end: rect => rect.bottom,
    scroll: el => el.scrollTop,
    sizeStyle: 'height',
    translate: offset => `translateY(${offset}px)`,
  },
};

function setOffset(block: readonly HTMLElement[], offset: number, axis: AxisGeometry): void {
  for (const el of block) el.style.transform = offset === 0 ? '' : axis.translate(offset);
}

function pointOf(event: PointerEvent): Point {
  return { x: event.clientX, y: event.clientY };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Shows a grid item laid out at `from` as if it were at `to`. */
function moveBetween(block: readonly HTMLElement[], from: Point, to: Point): void {
  const moved = from.x !== to.x || from.y !== to.y;
  for (const el of block) el.style.transform = moved ? `translate(${to.x - from.x}px, ${to.y - from.y}px)` : '';
}

function measure(entry: SortEntry, axis: AxisGeometry): SortSpan {
  const visible = entry.block.filter(el => !el.classList.contains(FOLDED_CLASS));
  const start = axis.start(visible[0].getBoundingClientRect());
  const end = axis.end(visible[visible.length - 1].getBoundingClientRect());
  return { start, size: end - start };
}

function measureLine(
  list: HTMLElement,
  group: readonly SortEntry[],
  draggedIndex: number,
  axis: AxisGeometry,
): LineLayout {
  const spans = group.map(entry => measure(entry, axis));
  const dragged = spans[draggedIndex];
  const first = spans[0];
  const last = spans[spans.length - 1];
  return {
    kind: 'line',
    listStart: axis.start(list.getBoundingClientRect()),
    startScroll: axis.scroll(list),
    dragged,
    others: spans.filter(span => span !== dragged),
    gap: Math.max(0, spans[1].start - (first.start + first.size)),
    minOffset: first.start - dragged.start,
    maxOffset: (last.start + last.size) - (dragged.start + dragged.size),
  };
}

function measureGrid(list: HTMLElement, group: readonly SortEntry[]): GridLayout {
  const at = (el: HTMLElement): Point => {
    const { left, top } = el.getBoundingClientRect();
    return { x: left, y: top };
  };
  return { kind: 'grid', slots: group.map(({ block }) => at(block[0])), listAt: at(list) };
}

/** How far another item moves to open the dragged one's slot: by the dragged pitch, toward its origin. */
function shiftOf(index: number, draggedIndex: number, targetIndex: number, pitch: number): number {
  if (index >= draggedIndex && index < targetIndex) return -pitch;
  if (index < draggedIndex && index >= targetIndex) return pitch;
  return 0;
}
