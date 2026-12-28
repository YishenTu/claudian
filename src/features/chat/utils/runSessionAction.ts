import { Notice } from 'obsidian';

import { TaskNoteConflictError } from '@/core/types';
import { t } from '@/i18n/i18n';

/** Runs a session or project action, reporting any failure once as a notice. */
export function runSessionAction(action: () => unknown, failureMessage: string): void {
  void (async () => {
    try {
      await action();
    } catch (error) {
      new Notice(error instanceof TaskNoteConflictError
        ? t('chat.projects.errors.taskNoteConflict', { path: error.path })
        : failureMessage);
    }
  })();
}
