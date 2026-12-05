import { setIcon } from 'obsidian';

import type { SubagentInfo, SubagentProgress, ToolCallInfo } from '@/core/types';
import { finishedAgentStatus } from '@/features/chat/background-tasks/ChatBackgroundTask';
import type { ContentSurface } from '@/features/chat/rendering/MessageRenderer';
import { renderAgentToolCard, updateAgentToolCard } from '@/features/chat/rendering/subagents/AgentToolCard';
import type { TranscriptAgent } from '@/features/chat/rendering/subagents/transcriptAgents';
import { updateToolCallResult } from '@/features/chat/rendering/tools/ToolCallRenderer';
import { renderToolCard } from '@/features/chat/rendering/tools/toolCardDispatch';
import { cancelScheduledAnimationFrame, scheduleAnimationFrame, type ScheduledAnimationFrame } from '@/features/chat/utils/animationFrame';
import { t } from '@/i18n/i18n';
import { formatDurationMmSs } from '@/utils/date';
import { equalPlainData } from '@/utils/plainData';

export interface AgentDetailActions {
  toggleFullHeight(): void;
  /** Returns to the agent that started the open one, or to the task list. */
  back(): void;
  /** Opens an agent the open agent started, by the call that started it. */
  openNested(toolCallId: string): void;
  /** Renders content in `rootEl` as the transcript does; the view disposes it when it closes. */
  attachContent(rootEl: HTMLElement): ContentSurface;
  /** The agent a call the open agent made started, or null when the call is not an agent's. */
  resolveAgentCall(toolCall: ToolCallInfo, siblings: readonly ToolCallInfo[]): SubagentInfo | null;
}

/** What one refresh shows: the agent's runs and, while its latest run works, that run's progress. */
export interface AgentDetail {
  readonly agent: TranscriptAgent;
  readonly running: boolean;
  readonly progress: SubagentProgress | null;
  /** Descriptions of the agents that lead to this one, outermost first; empty for a top-level agent. */
  readonly trail: readonly string[];
}

let nextTitleId = 0;

/**
 * Everything a card presents, so a provider that adds presentation data (a script's nested calls,
 * search hits, images) is followed too. A started agent counts by its outcome, not its own steps;
 * expansion is the card's own state here.
 */
interface Presented {
  /** The call's own fields, copied: some providers settle a tool by editing the same record. */
  readonly call: Readonly<Record<string, unknown>>;
  readonly outcome: readonly unknown[] | null;
}

/** One tool card, with what it last showed. */
interface ToolCard {
  el: HTMLElement;
  shown: Presented;
  /** Agent cards follow the started agent's record. */
  agent: SubagentInfo | null;
}

interface RunView {
  readonly el: HTMLElement;
  readonly promptEl: HTMLElement;
  readonly promptTextEl: HTMLElement;
  readonly toolsEl: HTMLElement;
  readonly resultEl: HTMLElement;
  readonly tools: Map<string, ToolCard>;
  /** The result the run last rendered, so markdown renders once per result. */
  result: string | null;
}

/**
 * One agent's history below the task list, read the way the chat reads: each run's prompt, the
 * tools it called as the transcript's own cards, and its result. Updates in place, so expanded
 * cards and focus survive the agent's progress.
 */
export class AgentDetailView {
  readonly el: HTMLElement;
  /** Shown and pressed by the host, which owns the full-height choice. */
  readonly fullHeightEl: HTMLButtonElement;
  readonly #backEl: HTMLButtonElement;
  readonly #titleEl: HTMLElement;
  readonly #statusEl: HTMLElement;
  readonly #progressEl: HTMLElement;
  readonly #bodyEl: HTMLElement;
  readonly #runs = new Map<string, RunView>();
  readonly #content: ContentSurface;
  /** Activity waiting for the next frame; an update before then draws it instead. */
  #frame: ScheduledAnimationFrame | null = null;

  constructor(parentEl: HTMLElement, private readonly actions: AgentDetailActions) {
    // Focusable so moving between agents leaves focus in the history.
    this.el = parentEl.createDiv({ cls: 'claudian-agent-detail', attr: { role: 'region', tabindex: '-1' } });
    this.#content = actions.attachContent(this.el);
    const headerEl = this.el.createDiv({ cls: 'claudian-agent-detail-header' });
    this.#backEl = headerEl.createEl('button', { cls: 'claudian-background-tasks-action claudian-agent-detail-back', attr: { type: 'button' } });
    setIcon(this.#backEl, 'chevron-left');
    this.#backEl.addEventListener('click', () => this.actions.back());
    const titleGroupEl = headerEl.createDiv({ cls: 'claudian-agent-detail-titles' });
    this.#titleEl = titleGroupEl.createEl('h3', { cls: 'claudian-agent-detail-title' });
    // Named by its title: Obsidian shows an aria-label as a hover tooltip.
    this.#titleEl.id = `claudian-agent-detail-title-${++nextTitleId}`;
    this.el.setAttribute('aria-labelledby', this.#titleEl.id);
    this.#statusEl = titleGroupEl.createDiv({ cls: 'claudian-agent-detail-status' });
    const actionsEl = headerEl.createDiv({ cls: 'claudian-agent-detail-actions' });
    this.fullHeightEl = actionsEl.createEl('button', {
      cls: 'claudian-background-tasks-action claudian-agent-detail-full-height',
      attr: { type: 'button', 'aria-label': t('chat.sideChat.fullHeight') },
    });
    this.fullHeightEl.addEventListener('click', () => this.actions.toggleFullHeight());
    this.#progressEl = this.el.createDiv({ cls: 'claudian-agent-detail-progress' });
    this.#bodyEl = this.el.createDiv({ cls: 'claudian-agent-detail-body' });
    // An agent card in the history opens that agent here, as one in the transcript opens it in the panel.
    this.#bodyEl.addEventListener('click', event => {
      // A pop-out window has its own Element constructor.
      const ElementConstructor = this.el.ownerDocument.defaultView?.Element ?? Element;
      const target = event.target instanceof ElementConstructor ? event.target.closest<HTMLElement>('[data-agent-open]') : null;
      if (target?.dataset.agentOpen) this.actions.openNested(target.dataset.agentOpen);
    });
  }

  /**
   * Draws the agent's activity on the next frame, reading it then through `read`, so a burst of
   * progress draws once. Opening and moving between agents update at once instead.
   */
  updateOnNextFrame(read: () => void): void {
    if (this.#frame) return;
    const view = this.el.ownerDocument.defaultView;
    if (!view) {
      read();
      return;
    }
    this.#frame = scheduleAnimationFrame(() => {
      this.#frame = null;
      read();
    }, view);
  }

  update({ agent, running, progress, trail }: AgentDetail): void {
    this.#cancelFrame();
    const latest = agent.runs[agent.runs.length - 1];
    const description = latest.info.description;
    const parent = trail[trail.length - 1];
    this.#backEl.setAttribute('aria-label', parent === undefined
      ? t('chat.backgroundTasks.backToList')
      : t('chat.backgroundTasks.backTo', { description: parent }));
    this.#titleEl.setText(description);
    this.#statusEl.setText([t(`chat.subagentUI.${running ? 'running' : finishedAgentStatus(latest.info)}`), ...agent.facts].join(' · '));
    const activity = running && progress
      ? [progress.summary ?? (progress.lastToolName ? t('chat.subagentUI.lastTool', { name: progress.lastToolName }) : ''),
        formatProgressMeta(progress)].filter(Boolean).join(' · ')
      : '';
    this.#progressEl.setText(activity);
    this.#progressEl.hidden = !activity;
    agent.runs.forEach((run, index) => this.#updateRun(run.key, run.info, index, running && run === latest));
    for (const [id, view] of this.#runs) {
      if (agent.runs.some(run => run.key === id)) continue;
      this.#content.release(view.el);
      view.el.remove();
      this.#runs.delete(id);
    }
  }

  destroy(): void {
    this.#cancelFrame();
    this.#content.dispose();
    this.el.remove();
  }

  #cancelFrame(): void {
    if (this.#frame) cancelScheduledAnimationFrame(this.#frame);
    this.#frame = null;
  }

  /** A continued agent's runs read as one conversation: each prompt, its tools, then its result. */
  #updateRun(key: string, info: SubagentInfo, index: number, live: boolean): void {
    let view = this.#runs.get(key);
    if (!view) {
      const el = this.#bodyEl.createDiv({ cls: 'claudian-agent-detail-run' });
      el.dataset.runKey = key;
      // Laid out as the main chat's messages: the prompt as the user's, the tools and result as the reply.
      const promptEl = el.createDiv({ cls: 'claudian-message claudian-message-user claudian-agent-detail-prompt' });
      const promptTextEl = promptEl.createDiv({ cls: 'claudian-message-content' });
      const replyEl = el.createDiv({ cls: 'claudian-message claudian-message-assistant' }).createDiv({ cls: 'claudian-message-content' });
      const toolsEl = replyEl.createDiv({ cls: 'claudian-agent-detail-tools' });
      const resultEl = replyEl.createDiv({ cls: 'claudian-agent-detail-result' });
      view = { el, promptEl, promptTextEl, toolsEl, resultEl, tools: new Map(), result: null };
      this.#runs.set(key, view);
    }
    // Runs keep transcript order even when one arrives between refreshes.
    placeAt(this.#bodyEl, view.el, index);
    // A blank or unavailable prompt has nothing to show.
    const prompt = info.prompt?.trim() ? info.prompt : '';
    view.promptTextEl.setText(prompt);
    view.promptEl.hidden = !prompt;
    this.#updateTools(view, info.toolCalls);
    const result = !live && info.result ? info.result : null;
    if (result === view.result) return;
    view.result = result;
    this.#content.release(view.resultEl);
    view.resultEl.empty();
    if (result) {
      const textEl = view.resultEl.createDiv({ cls: 'claudian-text-block markdown-rendered' });
      this.#content.renderMarkdown(textEl, result);
    }
  }

  #updateTools(view: RunView, toolCalls: readonly ToolCallInfo[]): void {
    const current = new Set(toolCalls.map(toolCall => toolCall.id));
    for (const [id, card] of view.tools) {
      if (current.has(id)) continue;
      card.el.remove();
      view.tools.delete(id);
    }
    toolCalls.forEach((toolCall, position) => {
      // Resolved with its siblings: a provider may settle an agent through a later call (a Codex wait).
      const agent = this.actions.resolveAgentCall(toolCall, toolCalls);
      const shown = presentedOf(toolCall, agent);
      const card = view.tools.get(toolCall.id);
      if (!card) view.tools.set(toolCall.id, this.#createCard(view.toolsEl, toolCall, agent, shown));
      else if (!presentsSame(card.shown, shown)) this.#updateCard(view, card, toolCall, agent, shown);
      // Unchanged: keep the newer references, so the next refresh compares them without a walk.
      else card.shown = shown;
      placeAt(view.toolsEl, view.tools.get(toolCall.id)!.el, position);
    });
  }

  /** Stored cards: the agent's records are the transcript's, so expanding one here must not write to them. */
  #createCard(parentEl: HTMLElement, toolCall: ToolCallInfo, agent: SubagentInfo | null, shown: Presented): ToolCard {
    const el = agent
      ? renderAgentToolCard(parentEl, agent, 'stored', toolCall)
      : renderToolCard(parentEl, toolCall, { mode: 'stored', expandFileEditsByDefault: false }).element;
    return { el, shown, agent };
  }

  #updateCard(view: RunView, card: ToolCard, toolCall: ToolCallInfo, agent: SubagentInfo | null, shown: Presented): void {
    // A file edit's stored card cannot take a later snapshot, so a changed one is drawn again.
    if (!card.el.hasClass('claudian-tool-call') || !!card.agent !== !!agent) {
      const next = this.#createCard(view.toolsEl, toolCall, agent, shown);
      card.el.replaceWith(next.el);
      Object.assign(card, next);
      return;
    }
    card.shown = shown;
    card.agent = agent;
    if (agent) updateAgentToolCard(card.el, agent, toolCall);
    else updateToolCallResult(card.el, toolCall);
  }
}

function presentedOf(toolCall: ToolCallInfo, agent: SubagentInfo | null): Presented {
  const { subagent: _record, isExpanded: _expanded, ...call } = toolCall;
  return { call, outcome: agent && [agent.status, agent.result, agent.description] };
}

/**
 * Whether a card already shows `next`. Fields the record still shares compare by identity, so a
 * refresh walks no payload; a field the provider replaced compares by content, since a recovered
 * record arrives copied but unchanged. Streams change a call by assigning its fields, never by
 * editing a field's nested data in place, which a shared reference would hide.
 */
function presentsSame(shown: Presented, next: Presented): boolean {
  const keys = new Set([...Object.keys(shown.call), ...Object.keys(next.call)]);
  for (const key of keys) if (!equalPlainData(shown.call[key], next.call[key])) return false;
  return equalPlainData(shown.outcome, next.outcome);
}

function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return t('chat.subagentUI.tokens', { value: tokens });
  const thousands = tokens / 1000;
  const value = thousands >= 100 ? String(Math.round(thousands)) : thousands.toFixed(1).replace(/\.0$/, '');
  return t('chat.subagentUI.compactTokens', { value });
}

function formatProgressMeta(progress: SubagentProgress): string {
  const parts: string[] = [];
  if (progress.toolUses !== undefined) {
    parts.push(t(progress.toolUses === 1 ? 'chat.subagentUI.toolUse' : 'chat.subagentUI.toolUses', { count: progress.toolUses }));
  }
  if (progress.totalTokens) parts.push(formatTokenCount(progress.totalTokens));
  if (progress.durationMs) parts.push(formatDurationMmSs(Math.round(progress.durationMs / 1000)));
  return parts.join(' · ');
}

/** Moves a row only when it is out of place: moving a row that holds focus would drop it. */
function placeAt(parentEl: HTMLElement, el: HTMLElement, position: number): void {
  const at = parentEl.children[position] ?? null;
  if (at !== el) parentEl.insertBefore(el, at);
}
