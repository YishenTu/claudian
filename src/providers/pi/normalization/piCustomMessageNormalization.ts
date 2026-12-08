import { piMessageText } from './piMessageText';
import { parsePiPeepsResults } from './PiPeepsSubagents';

/**
 * Display text of an extension custom message (`pi.sendMessage`), shared by live output and
 * history replay so both render the same notification. Empty means nothing to display.
 */
export function getPiCustomMessageDisplayText(message: Record<string, unknown>): string {
  if (message.display === false) return '';
  const text = piMessageText(message.content);
  // Peeps prefixes each result with a model-facing `[Peeps automated result — <runId> — <status>]` line.
  const body = parsePiPeepsResults(message)?.map(result => result.text).join('\n\n');
  return body?.trim() ? body : text;
}
