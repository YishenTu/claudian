import type { ProviderInteractionTimeout } from '@/core/execution';
import { type ScheduledAnimationFrame, scheduleDelayedFrame } from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';

/** A mounted view observes the provider's countdown. Only native cancellation closes the prompt. */
export function mountInteractionTimeout(timeout: ProviderInteractionTimeout, root: HTMLElement, title: HTMLElement) {
  const timer = title.createSpan({ attr: { role: 'timer' } });
  let tick: ScheduledAnimationFrame | undefined;
  let phase: 'watching' | 'requesting' | 'held' | 'disposed' = 'watching';

  function held(): void {
    if (phase === 'disposed') return;
    phase = 'held';
    tick?.cancel();
    timer.remove();
  }

  function hold(): void {
    if (phase !== 'watching') return;
    phase = 'requesting';
    void timeout.hold().then(confirmed => {
      if (confirmed) held();
      else if (phase === 'requesting') phase = 'watching';
    });
  }

  const off = timeout.watch(remainingMs => {
    if (remainingMs === null) return held();
    if (phase === 'held' || phase === 'disposed') return;
    tick?.cancel();
    const end = Date.now() + remainingMs;
    const render = () => {
      const ms = Math.max(0, end - Date.now());
      timer.setText(' · ' + t('chat.questions.expiresIn', { seconds: Math.ceil(ms / 1000) }));
      if (ms > 0) tick = scheduleDelayedFrame(render, ms % 1000 || 1000, root.ownerDocument.defaultView);
    };
    render();
  });
  const events = ['pointermove', 'pointerdown', 'keydown'];
  for (const event of events) root.addEventListener(event, hold, true);
  return {
    hold,
    dispose() {
      phase = 'disposed';
      off();
      tick?.cancel();
      for (const event of events) root.removeEventListener(event, hold, true);
    },
  };
}
