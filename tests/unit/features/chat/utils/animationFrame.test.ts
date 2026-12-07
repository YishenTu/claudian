import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  scheduleDelayedFrame,
} from '@/features/chat/utils/animationFrame';

describe('animationFrame scheduling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('schedules and cancels RAF on the owner window', () => {
    const callback = vi.fn();
    const ownerRequestAnimationFrame = vi.fn<(...args: Parameters<Window['requestAnimationFrame']>) => ReturnType<Window['requestAnimationFrame']>>()
      .mockReturnValue(123);
    const ownerCancelAnimationFrame = vi.fn<(...args: [number]) => void>();
    const globalRequestAnimationFrame = vi.spyOn(window, 'requestAnimationFrame');
    const globalCancelAnimationFrame = vi.spyOn(window, 'cancelAnimationFrame');
    const ownerWindow = Object.assign(new EventTarget(), {
      requestAnimationFrame: ownerRequestAnimationFrame,
      cancelAnimationFrame: ownerCancelAnimationFrame,
    }) as unknown as Window;

    scheduleAnimationFrame(callback, ownerWindow);

    expect(ownerRequestAnimationFrame).toHaveBeenCalledWith(expect.any(Function));
    expect(globalRequestAnimationFrame).not.toHaveBeenCalled();
    ownerRequestAnimationFrame.mock.calls[0][0](0);
    expect(callback).toHaveBeenCalledTimes(1);

    cancelScheduledAnimationFrame(scheduleAnimationFrame(callback, ownerWindow));

    expect(ownerCancelAnimationFrame).toHaveBeenCalledWith(123);
    expect(globalCancelAnimationFrame).not.toHaveBeenCalled();
  });

  it('schedules and clears timeout fallback on the owner window', () => {
    const callback = vi.fn();
    const ownerSetTimeout = vi.fn<(...args: Parameters<Window['setTimeout']>) => ReturnType<Window['setTimeout']>>()
      .mockReturnValue(456);
    const ownerClearTimeout = vi.fn<(...args: [number]) => void>();
    const globalSetTimeout = vi.spyOn(window, 'setTimeout');
    const globalClearTimeout = vi.spyOn(window, 'clearTimeout');
    const ownerWindow = Object.assign(new EventTarget(), {
      requestAnimationFrame: undefined,
      setTimeout: ownerSetTimeout,
      clearTimeout: ownerClearTimeout,
    }) as unknown as Window;

    const frame = scheduleAnimationFrame(callback, ownerWindow);

    expect(ownerSetTimeout).toHaveBeenCalledWith(expect.any(Function), 16);
    expect(globalSetTimeout).not.toHaveBeenCalled();

    cancelScheduledAnimationFrame(frame);

    expect(ownerClearTimeout).toHaveBeenCalledWith(456);
    expect(globalClearTimeout).not.toHaveBeenCalled();
  });

  // A closing pop-out never runs its pending frames; content that outlives it is back in the main window.
  it.each([
    ['an animation frame', (callback: () => void, win: Window) => scheduleAnimationFrame(callback, win)],
    ['a delayed frame', (callback: () => void, win: Window) => scheduleDelayedFrame(callback, 200, win)],
  ])('finishes %s on the main window once its pop-out window unloads', (_name, schedule) => {
    vi.useFakeTimers();
    try {
      const popout = Object.assign(new EventTarget(), {
        requestAnimationFrame: vi.fn(() => 7),
        cancelAnimationFrame: vi.fn(),
        setTimeout: vi.fn(() => 8),
        clearTimeout: vi.fn(),
      }) as unknown as Window;
      const callback = vi.fn();
      const cancelled = vi.fn();

      schedule(callback, popout);
      cancelScheduledAnimationFrame(schedule(cancelled, popout));
      popout.dispatchEvent(new Event('pagehide'));
      vi.advanceTimersByTime(250);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(cancelled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pop-out frame that already moved to the main window', () => {
    vi.useFakeTimers();
    try {
      const popout = Object.assign(new EventTarget(), {
        requestAnimationFrame: vi.fn(() => 7),
        cancelAnimationFrame: vi.fn(),
      }) as unknown as Window;
      const callback = vi.fn();

      const frame = scheduleAnimationFrame(callback, popout);
      popout.dispatchEvent(new Event('pagehide'));
      cancelScheduledAnimationFrame(frame);
      vi.advanceTimersByTime(250);

      expect(callback).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
