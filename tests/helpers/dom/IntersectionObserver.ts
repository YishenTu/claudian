const observers = new Set<ControlledIntersectionObserver>();

/** No layout engine: targets intersect only when a test says so. */
export class ControlledIntersectionObserver implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = '0px';
  readonly scrollMargin = '0px';
  readonly thresholds = [0];
  private targets = new Set<Element>();

  constructor(private readonly callback: IntersectionObserverCallback) {}

  observe(target: Element): void {
    this.targets.add(target);
    observers.add(this);
  }

  unobserve(target: Element): void {
    this.targets.delete(target);
    if (!this.targets.size) observers.delete(this);
  }

  disconnect(): void {
    this.targets.clear();
    observers.delete(this);
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  deliver(target: Element, isIntersecting: boolean): void {
    if (this.targets.has(target)) this.callback([{ target, isIntersecting } as IntersectionObserverEntry], this);
  }

  observes(target: Element): boolean {
    return this.targets.has(target);
  }
}

export function triggerIntersection(target: Element, isIntersecting: boolean): void {
  for (const observer of [...observers]) observer.deliver(target, isIntersecting);
}

/** The observers currently watching `target`, to tell one window's observer from another's. */
export function intersectionObserversOf(target: Element): ControlledIntersectionObserver[] {
  return [...observers].filter(observer => observer.observes(target));
}

export function resetIntersectionObservers(): void {
  for (const observer of observers) observer.disconnect();
}
