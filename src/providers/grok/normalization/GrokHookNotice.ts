/** Grok words a Stop hook's block this way; Claudian shows that block's feedback as its own Stop hook entry. */
const STOP_CONTINUATION_PREFIX = '↩ Stop blocked by ';
/** Grok's name for a hook a client such as Claudian registered: Claudian shows what its own hooks did. */
const CLIENT_HOOK = /\bby client:/u;
/** Grok's mark for a hook that refused the user's prompt. */
const WARNING_PREFIX = '⚠';

export interface GrokHookNotice {
  readonly level: 'info' | 'warning';
  readonly message: string;
}

/**
 * What one of the user's hooks reported, as Grok shows it, from a `hook_annotation` update (both builds): a hook's
 * `systemMessage`, a denied tool call, or a refused prompt. Null for any other update.
 */
export function getGrokHookNotice(update: unknown): GrokHookNotice | null {
  if (typeof update !== 'object' || update === null) return null;
  const { message, sessionUpdate } = update as { message?: unknown; sessionUpdate?: unknown };
  if (sessionUpdate !== 'hook_annotation' || typeof message !== 'string') return null;
  const text = message.trim();
  if (!text || text.startsWith(STOP_CONTINUATION_PREFIX) || CLIENT_HOOK.test(text)) return null;
  return text.startsWith(WARNING_PREFIX)
    ? { level: 'warning', message: text.slice(WARNING_PREFIX.length).trim() }
    : { level: 'info', message: text };
}

/** Whether a `hook_execution` update reports a UserPromptSubmit hook refusing the prompt, which Grok then never records. */
export function isGrokPromptRefusal(update: unknown): boolean {
  if (typeof update !== 'object' || update === null) return false;
  const { event_name: eventName, runs, sessionUpdate } = update as { event_name?: unknown; runs?: unknown; sessionUpdate?: unknown };
  return sessionUpdate === 'hook_execution' && eventName === 'user_prompt_submit' && Array.isArray(runs)
    && runs.some(run => (run as { status?: { blocked?: unknown } } | null)?.status?.blocked === true);
}
