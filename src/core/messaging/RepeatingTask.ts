import { getDeviceSchedulesPath } from '@/core/bootstrap/storagePaths';
import type { InstallationKey } from '@/core/device/InstallationKey';
import { DeviceListFile } from '@/core/messaging/DeviceListFile';
import { hasLaterRecipient, isMailboxMessage, type LaterRecipient, type SavedMessage, type ScheduledMail } from '@/core/messaging/MailboxFile';
import { isRepeatRule, type RepeatRule } from '@/core/messaging/RepeatRule';
import { isRecord } from '@/utils/plainData';

/**
 * A task that runs again and again. It is only the plan: its next run is a timed message in the mailbox, which knows
 * nothing about repeating.
 */
export type RepeatingTask = SavedMessage & LaterRecipient & {
  readonly title: string;
  readonly mail?: Extract<ScheduledMail, { kind: 'compose' }>;
  readonly repeat: RepeatRule;
  /** It has no next run until it is resumed. */
  readonly paused?: true;
};

/** This device's repeating tasks. */
export function openRepeatingTasks(vaultPath: string | null, deviceKey: InstallationKey): DeviceListFile<RepeatingTask> {
  return new DeviceListFile(vaultPath, getDeviceSchedulesPath(deviceKey), isRepeatingTask);
}

function isRepeatingTask(value: unknown): value is RepeatingTask {
  return isRecord(value) && typeof value.id === 'string' && typeof value.title === 'string'
    && (value.mail === undefined || (isRecord(value.mail) && value.mail.kind === 'compose'))
    && isRepeatRule(value.repeat) && (value.paused === undefined || value.paused === true)
    && hasLaterRecipient(value) && isMailboxMessage(value.message);
}
