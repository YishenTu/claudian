import { setIcon } from 'obsidian';

import { subagentToolStatus } from '@/core/tools/subagentToolStatus';
import { TOOL_SUBAGENT } from '@/core/tools/toolNames';
import type { SubagentInfo, ToolCallInfo } from '@/core/types';
import { renderStoredToolCall, renderToolCall, updateToolCallResult } from '@/features/chat/rendering/tools/ToolCallRenderer';
import { setToolStatus } from '@/features/chat/rendering/tools/toolStatus';
import { t } from '@/i18n/i18n';

/**
 * The call as the provider made it, with the status and result its agent's record holds; a launch
 * result is not the agent's outcome. Without the call, a neutral agent call stands in.
 */
function agentToolCall(info: SubagentInfo, toolCall?: ToolCallInfo): ToolCallInfo {
  const orphaned = info.asyncStatus === 'orphaned';
  const status = orphaned ? 'error' : subagentToolStatus(info.status);
  const result = orphaned ? info.result || t('chat.subagentUI.orphanedResult') : info.result;
  const { subagent: _subagent, ...call } = toolCall ?? {
    id: info.id,
    name: TOOL_SUBAGENT,
    input: { description: info.description, ...(info.prompt ? { prompt: info.prompt } : {}) },
  };
  return { ...call, status, ...(status !== 'running' && result !== undefined ? { result } : { result: undefined }) };
}

/**
 * The transcript's record that the conversation called an agent: an ordinary tool card whose status
 * and result follow the agent's record, and an action that opens the agent in the task panel. The
 * agent's own steps show there, not here.
 */
export function renderAgentToolCard(
  parentEl: HTMLElement, info: SubagentInfo, mode: 'live' | 'stored', toolCall?: ToolCallInfo,
): HTMLElement {
  const tool = agentToolCall(info, toolCall);
  const cardEl = mode === 'live' ? renderToolCall(parentEl, tool) : renderStoredToolCall(parentEl, tool);
  cardEl.addClass('claudian-agent-tool-call');
  if (mode === 'live' && info.status !== 'running') updateToolCallResult(cardEl, tool);
  // A sibling of the header, which is itself a button; styles place it at the header's end.
  const openEl = cardEl.createEl('button', {
    cls: 'claudian-agent-tool-open',
    attr: { type: 'button', 'aria-label': t('chat.subagentUI.openInPanel', { description: info.description }) },
  });
  openEl.dataset.agentOpen = info.id;
  setIcon(openEl, 'panel-bottom-open');
  cardEl.querySelector(':scope > .claudian-tool-header')?.after(openEl);
  showCancelled(cardEl, info);
  return cardEl;
}

/** A call's own status cannot say a stop ended its agent, so the card says so over it. */
function showCancelled(cardEl: HTMLElement, info: SubagentInfo): void {
  const statusEl = cardEl.querySelector<HTMLElement>(':scope > .claudian-tool-header .claudian-tool-status');
  if (statusEl && info.status === 'cancelled') setToolStatus(statusEl, 'cancelled', 'claudian-tool-status');
}

/** Applies a newer record to a card `renderAgentToolCard` made. */
export function updateAgentToolCard(cardEl: HTMLElement, info: SubagentInfo, toolCall?: ToolCallInfo): void {
  updateToolCallResult(cardEl, agentToolCall(info, toolCall));
  showCancelled(cardEl, info);
  // A spawn result can rename the agent after its card exists.
  cardEl.querySelector(':scope > .claudian-agent-tool-open')
    ?.setAttribute('aria-label', t('chat.subagentUI.openInPanel', { description: info.description }));
}
