import { onTestFinished } from 'vitest';

/**
 * Opt-in scheduling for lifecycle tests that make no frame-rate, layout or geometry claim.
 * Each callback runs on the next macrotask, with the owning window's performance timestamp.
 * Call separately for each window (including a popout's document.defaultView).
 */
export function useNextTaskAnimationFrames(target: Window = window): () => void {
  const pending = new Set<number>();
  return installAnimationFrames(target, {
    request: (callback) => {
      const handle = target.setTimeout(() => {
        pending.delete(handle);
        callback.call(target, target.performance.now());
      }, 0);
      pending.add(handle);
      return handle;
    },
    cancel: (handle) => {
      if (pending.delete(handle)) target.clearTimeout(handle);
    },
    dispose: () => {
      for (const handle of pending) target.clearTimeout(handle);
      pending.clear();
    },
  });
}

/** Frames a window requested, held until the test draws them. */
export interface HeldAnimationFrames {
  /** Runs the frames requested so far, in request order; frames they request wait for the next call. */
  release(): void;
}

/**
 * Holds every frame a window requests until the test releases it, for tests that order work done
 * before a frame against what the frame draws. Restores the window when the test finishes.
 */
export function holdAnimationFrames(target: Window = window): HeldAnimationFrames {
  let nextHandle = 0;
  const pending = new Map<number, FrameRequestCallback>();
  installAnimationFrames(target, {
    request: (callback) => {
      pending.set(++nextHandle, callback);
      return nextHandle;
    },
    cancel: (handle) => { pending.delete(handle); },
    dispose: () => { pending.clear(); },
  });
  return {
    release: () => {
      const time = target.performance.now();
      for (const handle of [...pending.keys()]) {
        // A frame may cancel one requested after it.
        const callback = pending.get(handle);
        if (!callback) continue;
        pending.delete(handle);
        callback.call(target, time);
      }
    },
  };
}

function installAnimationFrames(target: Window, frames: {
  request(callback: FrameRequestCallback): number;
  cancel(handle: number): void;
  dispose(): void;
}): () => void {
  const methods = ['requestAnimationFrame', 'cancelAnimationFrame'] as const;
  const originals = methods.map(name => Object.getOwnPropertyDescriptor(target, name));
  let installed = true;
  const values = { requestAnimationFrame: frames.request, cancelAnimationFrame: frames.cancel };
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(target, name, { configurable: true, writable: true, value });
  }
  const restore = (): void => {
    if (!installed) return;
    installed = false;
    frames.dispose();
    methods.forEach((name, index) => {
      const original = originals[index];
      if (original) Object.defineProperty(target, name, original);
      else Reflect.deleteProperty(target, name);
    });
  };
  onTestFinished(restore);
  return restore;
}

/**
 * Resolves once every frame callback `target` had already scheduled has run: frames run in request order, so this
 * is a barrier for work a component deferred to the next frame.
 */
export function nextAnimationFrame(target: Window = window): Promise<void> {
  return new Promise(resolve => target.requestAnimationFrame(() => resolve()));
}
