/** A pending frame; pass it to `cancelScheduledAnimationFrame` to drop it. */
export interface ScheduledAnimationFrame {
  readonly cancel: () => void;
}

type StartFrame = (targetWindow: Window, run: () => void) => () => void;

function getRendererWindow(): Window | null {
  return typeof window === 'undefined' ? null : window;
}

const startAnimationFrame: StartFrame = (targetWindow, run) => {
  if (typeof targetWindow.requestAnimationFrame === 'function') {
    const id = targetWindow.requestAnimationFrame(() => run());
    return () => targetWindow.cancelAnimationFrame(id);
  }
  const id = targetWindow.setTimeout(run, 16);
  return () => targetWindow.clearTimeout(id);
};

function schedule(callback: () => void, ownerWindow: Window | null, start: StartFrame): ScheduledAnimationFrame {
  const rendererWindow = getRendererWindow();
  const targetWindow = ownerWindow ?? rendererWindow;
  if (!targetWindow) {
    callback();
    return { cancel: () => undefined };
  }

  // A closing pop-out never runs its pending frames. Chat content that outlives the window,
  // such as zen's relocated transcript, is back in the main window by then, so finish there.
  const moveToRendererWindow = targetWindow !== rendererWindow && rendererWindow
    ? () => {
      cancelPending();
      cancelPending = start(rendererWindow, run);
    }
    : null;
  const stopWatching = () => {
    if (moveToRendererWindow) targetWindow.removeEventListener('pagehide', moveToRendererWindow);
  };
  function run(): void {
    stopWatching();
    callback();
  }
  let cancelPending = start(targetWindow, run);
  if (moveToRendererWindow) targetWindow.addEventListener('pagehide', moveToRendererWindow, { once: true });

  return {
    cancel: () => {
      stopWatching();
      cancelPending();
    },
  };
}

export function scheduleAnimationFrame(
  callback: () => void,
  ownerWindow: Window | null = getRendererWindow(),
): ScheduledAnimationFrame {
  return schedule(callback, ownerWindow, startAnimationFrame);
}

export function scheduleDelayedFrame(
  callback: () => void,
  delayMs: number,
  ownerWindow: Window | null = getRendererWindow(),
): ScheduledAnimationFrame {
  return schedule(callback, ownerWindow, (targetWindow, run) => {
    const id = targetWindow.setTimeout(run, delayMs);
    return () => targetWindow.clearTimeout(id);
  });
}

export function cancelScheduledAnimationFrame(frame: ScheduledAnimationFrame): void {
  frame.cancel();
}
