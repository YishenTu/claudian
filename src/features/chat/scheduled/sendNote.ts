import { formatNextRun, formatTimeUntil } from '@/features/chat/scheduled/scheduleDates';
import type { SendTimePicker } from '@/features/chat/scheduled/SendTimePicker';
import { t } from '@/i18n/i18n';
import { nextToolbarId } from '@/shared/toolbar/ToolbarMenu';

/** Says beside a letter's time when it goes out. The returned function updates it, and tells whether that time has passed. */
export function createSendNote(rowEl: HTMLElement, picker: SendTimePicker, isPaused: boolean): () => boolean {
  const note = rowEl.createDiv({ cls: 'claudian-inbox-note' });
  const textEl = note.createSpan();
  const errorEl = note.createSpan({ cls: 'claudian-letter-error', attr: { role: 'alert', id: nextToolbarId('send-error') } });
  return () => {
    const { at, immediate, repeat } = picker;
    const hasPassed = !immediate && at.getTime() <= Date.now();
    textEl.setText(immediate || hasPassed ? ''
      : !repeat ? t('chat.scheduled.sendsIn', { when: formatTimeUntil(at) })
        : isPaused ? t('chat.scheduled.paused') : formatNextRun(at));
    const error = hasPassed ? t('chat.scheduled.passed') : '';
    // Set only when it changes, since setting it announces it again.
    if (errorEl.textContent !== error) errorEl.setText(error);
    picker.setError(hasPassed ? errorEl.id : null);
    return hasPassed;
  };
}
