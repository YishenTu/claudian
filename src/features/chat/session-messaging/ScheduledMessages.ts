import type { MailboxFile, NewSessionRecipient, TimedMessage } from '@/core/messaging/MailboxFile';

/** The message was sent or removed since the user last saw it. */
export class ScheduledMessageGoneError extends Error {
  constructor() { super('The scheduled message was already sent or removed'); }
}

/** Rechecks the clock this often, since timers stop while the computer sleeps. */
const MAX_TIMER_MS = 60_000;
/** How late a message may still go out, so one that comes due during a restart is not lost. */
const MAX_DELAY_MS = 10 * 60_000;

/** Its time passed while Obsidian was closed or the computer slept, so it is dropped instead of sent. */
export function isMissed({ at }: TimedMessage): boolean {
  return Date.parse(at) < missedBefore().getTime();
}

/** What was due earlier than this is too late to send. */
export function missedBefore(): Date { return new Date(Date.now() - MAX_DELAY_MS); }

/** Owns when timed messages go out. The mailbox file is their only copy; sending one belongs to `send`. */
export class ScheduledMessages {
  /** Nothing scheduled, waiting for the next time, or sending the ones that are due, one at a time. */
  private schedule:
    | { phase: 'idle' }
    | { phase: 'waiting'; timer: number }
    | { phase: 'sending'; id: string } = { phase: 'idle' };

  constructor(private readonly deps: {
    readonly shutdown: AbortSignal;
    getMailbox(): MailboxFile;
    /**
     * Sends a due message, or drops and reports one that is missed or cannot be sent. Either way it is no longer
     * scheduled, except after shutdown.
     */
    send(message: TimedMessage): Promise<void>;
    onChanged(): void;
  }) {}

  /** The first due first, without one that is being sent. Throws while the file cannot be read. */
  list(): TimedMessage[] {
    const sending = this.schedule.phase === 'sending' ? this.schedule.id : undefined;
    return this.deps.getMailbox().scheduled.filter(message => message.id !== sending);
  }

  /** Rewrite pending destinations together without restarting the timer or sending a due run mid-update. */
  updateDestinations(rewrite: (run: TimedMessage) => NewSessionRecipient | undefined): void {
    for (const run of this.list()) {
      if (!('newSession' in run)) continue;
      const newSession = rewrite(run);
      if (newSession) this.deps.getMailbox().save({ ...run, newSession });
    }
  }

  /** Throws once its sending has started, when it already belongs to its recipient's queue under this id, or it was removed. */
  get(id: string): TimedMessage {
    const message = this.list().find(candidate => candidate.id === id);
    if (!message) throw new ScheduledMessageGoneError();
    return message;
  }

  /** Adds a message, or replaces the one with its id. */
  add(message: TimedMessage): void {
    this.deps.getMailbox().save(message);
    this.changed();
  }

  sendNow(id: string): void {
    this.add({ ...this.get(id), at: new Date().toISOString() });
  }

  remove(id: string): void {
    this.get(id);
    this.deps.getMailbox().remove([id]);
    this.changed();
  }

  /** Sends what is due, then waits for the next one. A call while that runs is covered by it. */
  async sendDue(): Promise<void> {
    if (this.schedule.phase === 'sending' || this.deps.shutdown.aborted) return;
    this.stop();
    try {
      // Read again each time: the user may change the ones behind while one is being sent.
      for (let next = this.nextDue(); next; next = this.nextDue()) {
        this.schedule = { phase: 'sending', id: next.id };
        this.deps.onChanged();
        await this.deps.send(next);
        if (this.deps.shutdown.aborted) break;
      }
      this.schedule = { phase: 'idle' };
    } catch {
      // The file cannot be read or written now; the messages are still in it, and listed again.
      this.schedule = { phase: 'idle' };
      this.deps.onChanged();
    }
    this.wait();
  }

  /** Shutdown lets a message being sent settle. */
  stop(): void {
    if (this.schedule.phase !== 'waiting') return;
    window.clearTimeout(this.schedule.timer);
    this.schedule = { phase: 'idle' };
  }

  private changed(): void {
    this.deps.onChanged();
    void this.sendDue();
  }

  private nextDue(): TimedMessage | null {
    const next = this.deps.getMailbox().scheduled[0];
    return next && Date.parse(next.at) <= Date.now() ? next : null;
  }

  private wait(): void {
    if (this.deps.shutdown.aborted) return;
    let delay = 0;
    try {
      const next = this.deps.getMailbox().scheduled[0];
      if (!next) return;
      delay = Date.parse(next.at) - Date.now();
    } catch { /* The file cannot be read now; look again later. */ }
    const day = new Date().toDateString();
    const timer = window.setTimeout(() => {
      // Lists name days as today and tomorrow.
      if (new Date().toDateString() !== day) this.deps.onChanged();
      void this.sendDue();
    }, delay > 0 ? Math.min(delay, MAX_TIMER_MS) : MAX_TIMER_MS);
    this.schedule = { phase: 'waiting', timer };
  }
}
