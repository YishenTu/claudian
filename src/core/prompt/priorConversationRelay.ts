import type { ProviderId } from '@/core/providers/types';
import { type ChatMessage, isCanonicalUserMessage } from '@/core/types';
import { sliceAtCodeUnitLimit } from '@/utils/strings';

import { getUserDisplayText } from './promptContext';

export const DEFAULT_PRIOR_RELAY_MAX_CHARS = 32_000;
const MAX_TOOL_SUMMARIES_PER_TURN = 6;
const TRUNCATED_SUFFIX = '\n...(truncated)';

export interface PriorConversationRelayOptions {
  readonly maxChars?: number;
  readonly resolveRoleName?: (roleId: string | undefined) => string | undefined;
  readonly resolveProviderName?: (providerId: ProviderId | undefined) => string | undefined;
}

interface RelayTurn {
  readonly user: ChatMessage;
  readonly responses: ChatMessage[];
}

function splitRelayTurns(messages: readonly ChatMessage[]): RelayTurn[] {
  const turns: RelayTurn[] = [];
  for (const message of messages) {
    if (message.isRebuiltContext || message.isInterrupt) continue;
    if (message.role === 'user' && message.displayContent === '' && !message.images?.length) continue;
    if (isCanonicalUserMessage(message)) {
      turns.push({ user: message, responses: [] });
      continue;
    }
    if (message.role === 'assistant') {
      turns.at(-1)?.responses.push(message);
    }
  }
  return turns;
}

function collectAssistantAttribution(
  responses: readonly ChatMessage[],
  options: PriorConversationRelayOptions,
): string {
  const source = responses.find(item => item.responderRoleId || item.responderModel || item.responderProviderId);
  if (!source) return '';
  const parts: string[] = [];
  const roleName = options.resolveRoleName?.(source.responderRoleId);
  if (roleName) parts.push(roleName);
  if (source.responderModel) parts.push(source.responderModel);
  const providerName = options.resolveProviderName?.(source.responderProviderId) ?? source.responderProviderId;
  if (providerName) parts.push(providerName);
  return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
}

function collectAssistantBody(responses: readonly ChatMessage[]): string {
  const toolLines: string[] = [];
  const textParts: string[] = [];

  for (const response of responses) {
    for (const toolCall of response.toolCalls ?? []) {
      if (toolLines.length >= MAX_TOOL_SUMMARIES_PER_TURN) break;
      const status = toolCall.status ?? 'completed';
      toolLines.push(`[Tool ${toolCall.name} status=${status}]`);
    }

    if (response.contentBlocks?.length) {
      for (const block of response.contentBlocks) {
        if (block.type === 'text' && block.content.trim()) {
          textParts.push(block.content.trim());
        }
      }
    } else if (response.content.trim()) {
      textParts.push(response.content.trim());
    }
  }

  const combined = [...toolLines, ...textParts].filter(Boolean).join('\n');
  return combined || '(no text reply)';
}

function formatRelayTurn(
  turn: RelayTurn,
  turnNumber: number,
  options: PriorConversationRelayOptions,
): string {
  const userLines = [`[Turn ${turnNumber} · User]`];
  if (turn.user.linkedContentPath) {
    userLines.push(`[Linked: ${turn.user.linkedContentPath}]`);
  }
  const userText = getUserDisplayText(turn.user).trim();
  userLines.push(userText || '(attachment/empty)');

  if (turn.responses.length === 0) {
    return userLines.join('\n');
  }

  const attribution = collectAssistantAttribution(turn.responses, options);
  const assistantHeader = `[Turn ${turnNumber} · Assistant${attribution}]`;
  const assistantBody = collectAssistantBody(turn.responses);
  return `${userLines.join('\n')}\n\n${assistantHeader}\n${assistantBody}`;
}

/**
 * Formats prior-segment turns into a chronological handoff digest bounded by `maxChars`,
 * preserving the newest turns verbatim and noting any older omitted turns.
 */
export function formatPriorConversationRelay(
  messages: readonly ChatMessage[],
  options: PriorConversationRelayOptions = {},
): string {
  const turns = splitRelayTurns(messages);
  if (turns.length === 0) return '';

  const maxChars = Math.max(256, options.maxChars ?? DEFAULT_PRIOR_RELAY_MAX_CHARS);
  const formatted = turns.map((turn, index) => formatRelayTurn(turn, index + 1, options));

  // Reserve room for an omission notice unless every turn fits cleanly within maxChars.
  const totalUnboundedLength = formatted.reduce(
    (sum, block, idx) => sum + block.length + (idx > 0 ? 2 : 0),
    0,
  );
  if (totalUnboundedLength <= maxChars) {
    return formatted.join('\n\n');
  }

  const noticeSample = `[Earlier turns 1..${turns.length} omitted to fit context budget; recent turns preserved below]\n\n`;
  const available = Math.max(200, maxChars - noticeSample.length);
  const kept: string[] = [];
  let used = 0;

  for (let index = formatted.length - 1; index >= 0; index -= 1) {
    const block = formatted[index];
    const separator = kept.length > 0 ? 2 : 0;
    if (kept.length === 0 && block.length > available) {
      const limit = Math.max(128, available - TRUNCATED_SUFFIX.length);
      kept.unshift(`${sliceAtCodeUnitLimit(block, limit)}${TRUNCATED_SUFFIX}`);
      break;
    }
    if (used + separator + block.length > available) {
      break;
    }
    kept.unshift(block);
    used += separator + block.length;
  }

  const omittedCount = formatted.length - kept.length;
  if (omittedCount <= 0) {
    return kept.join('\n\n');
  }
  const notice = `[Earlier turns 1..${omittedCount} omitted to fit context budget; recent turns preserved below]`;
  return `${notice}\n\n${kept.join('\n\n')}`;
}
