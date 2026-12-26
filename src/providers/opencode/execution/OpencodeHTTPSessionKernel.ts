import { randomUUID } from 'node:crypto';

import { parseCompactCommand } from '@/core/commands/compactCommand';
import { NO_NATIVE_HISTORY_EVIDENCE, PendingInteractionLedger, type ProviderApprovalChoice, type ProviderBackgroundTask, resolveApprovalChoice } from '@/core/execution';
import type { ExecutionTarget } from '@/core/process/execution-target/types';
import type { SessionToolInvocation } from '@/core/session-tools/invokeSessionTool';
import { isSessionTool } from '@/core/tools/toolNames';
import type { TurnStats } from '@/core/types';
import { t } from '@/i18n/i18n';
import { filterMarkdownTextTokens } from '@/utils/markdownTextTokens';
import { isRecord } from '@/utils/plainData';

import { OpencodeHistoryEvidence } from '../history/OpencodeHistoryEvidence';
import { forkOpencodeHTTPSession } from '../history/OpencodeSessionFork';
import { type OpencodeTurnSelector, readOpencodeTurnStats } from '../history/OpencodeTurnStats';
import { OpencodeHTTPError, type OpencodeHTTPEvent, pollOpencodeUntil } from '../http/OpencodeHTTPClient';
import { projectOpencodeFormQuestions } from '../http/OpencodeHTTPForms';
import { loadOpencodeNativeModels, type OpencodeNativeModel } from '../http/OpencodeNativeModelCatalog';
import type { OpencodeServerLease, OpencodeServerService } from '../http/OpencodeServerService';
import { OpencodeShellOutput } from '../http/OpencodeShellOutput';
import { formatOpencodeShellReport, readOpencodeSubagentReport } from '../normalization/opencodeSyntheticReports';
import { normalizeOpencodeToolInput, normalizeOpencodeToolName, normalizeOpencodeToolResult, normalizeOpencodeToolResultDetails } from '../normalization/opencodeToolNormalization';
import type { OpencodePrompt } from '../runtime/buildOpencodePrompt';
import { resolveOpencodeSessionLaunch } from '../runtime/OpencodeBindingDatabase';
import { AUX_AGENT_IDS, OPENCODE_BUILD_AGENT_ID } from '../runtime/OpencodeExecutionAgents';
import { opencodeTaskResultInterpreter } from '../runtime/OpencodeTaskResultInterpreter';
import { classifyOpencodeLaunch, OpencodeChildLedger } from '../subagents/OpencodeChildLedger';
import { OpencodeBackgroundJobs } from './OpencodeBackgroundJobs';
import {
  type OpencodeKernelConnectOptions,
  type OpencodeModelLookup,
  type OpencodeNativeOutput,
  type OpencodeNativeSessionInfo,
  type OpencodePromptResult,
  type OpencodePromptRun,
  type OpencodeSessionKernel,
  type OpencodeSessionKernelOptions,
  OpencodeSessionMissingError,
} from './OpencodeSessionContract';
import type { OpencodeSessionPersistence } from './OpencodeSessionPersistence';

/** OpenCode 2.5 was measured serving an empty catalog for up to 50 s after its server was ready. */
const OPENCODE_EMPTY_CATALOG_TIMEOUT_MS = 60_000;
/** A listed catalog lacking the model may still change, but a stale saved row must not wait as long. */
const OPENCODE_MODEL_LISTING_TIMEOUT_MS = 5_000;

type PendingPrompt = {
  sessionTools?: SessionToolInvocation;
  autoApprove: boolean;
  toolController: AbortController;
  resolve: (value: { stopReason: 'end_turn' | 'cancelled'; userMessageId?: string }) => void;
  reject: (error: Error) => void;
  error?: Error;
  // An execution can idle while an admitted inbox input waits to start it again.
  run: 'waiting' | 'running' | 'idle';
} & (
  // Output can announce the user boundary before the HTTP admission response arrives.
  | { kind: 'prompt'; inputId: string; announced: boolean; admission?: { userMessageId?: string } }
  | { kind: 'command'; userMessageId?: string }
  | { kind: 'compact'; inputId: string }
);

/** Admitted inputs stay owned until native delivery or recall, including compaction controls. */
type PendingInboxInput = {
  state: { phase: 'submitted'; admission: Promise<InboxAdmission> } | { phase: 'recalling'; completion: Promise<void> };
} & (
  | { kind: 'steer'; text: string; resolve: (delivered: boolean) => void; reject: (error: Error) => void }
  | { kind: 'compact' }
);
type InboxAdmission = 'admitted' | 'refused' | 'unknown';
interface NativeModelSelection { providerID: string; id: string; variant?: string }
/**
 * A child session's runtime while it works: its tool and approval policy, interactions and progress.
 * Its spawns' lifecycle belongs to the child's ledger; the runtime retires when the child's run ends
 * with no background spawn waiting, or when a terminal report settles the last one.
 */
/** `cardId`: the root session's card that shows the child, its own spawn card or its outermost ancestor's. */
interface NativeChild { sessionTools?: SessionToolInvocation; autoApprove: boolean; toolController: AbortController; outputSessionId: string; toolCallId: string; cardId: string; turnId: string; interactionTurnId: string; progress: { startedAt: number; toolUses: number; totalTokens: number; lastToolName?: string } }
interface NativeTool { name: string; input: Record<string, unknown>; sessionId: string; output: string | null; shell?: OpencodeShellOutput }

interface NativeLaunch { target: ExecutionTarget; cliPath: string; environment: NodeJS.ProcessEnv }
/**
 * The native server connection. Disposal keeps a lease it finds so it can release it last; a lease
 * acquired after disposal began is released by the connection attempt that acquired it.
 */
type KernelConnection =
  | { readonly phase: 'new' }
  | { readonly phase: 'acquiring'; readonly ready: Promise<void> }
  | {
      readonly phase: 'connected';
      readonly ready: Promise<void>;
      readonly launch: NativeLaunch;
      readonly client: OpencodeServerLease;
      readonly profile: OpencodeKernelConnectOptions['profile'];
      agents: Record<string, string>;
      models: OpencodeNativeModel[];
    }
  | { readonly phase: 'disposed'; readonly client: OpencodeServerLease | null; readonly shutdown: Promise<void> };

/** One execution's native HTTP session: its server lease, events, interactions and inbox. */
export class OpencodeHTTPSessionKernel implements OpencodeSessionKernel {
  private connection: KernelConnection = { phase: 'new' };
  private readonly controller = new AbortController();
  private readonly history = new OpencodeHistoryEvidence();
  /** OpenCode's automatic replies run outside any requested run; their approvals follow the latest run's mode. */
  private latestRunAutoApprove = false;
  private sessionId: string | null = null;
  private model: NativeModelSelection | null = null;
  private readonly text = new Map<string, string>();
  private readonly children = new Map<string, NativeChild>();
  /** Spawn settlement per child session, kept after its runtime retires so later spawns and reports reach it. */
  private readonly ledgers = new Map<string, OpencodeChildLedger>();
  /** Child session of each spawn by its ledger key, for a failed spawn whose result names none. */
  private readonly spawnChildren = new Map<string, string>();
  /** Prompt texts enqueued in a tracked child until delivered or cancelled, keyed by inbox id. */
  private readonly enqueuedPrompts = new Map<string, string>();
  private readonly tools = new Map<string, NativeTool>();
  private readonly previewStops = new Map<string, 'cancelled' | 'ended'>();
  private readonly globalForms = new Map<string, { settled: boolean }>();
  private readonly interactions: PendingInteractionLedger;
  private pending: PendingPrompt | null = null;
  private readonly inboxInputs = new Map<string, PendingInboxInput>();
  /** Background-shell reports waiting in the native inbox, keyed by inbox id, until they open a reply. */
  private readonly shellReports = new Map<string, string>();
  private cancellation: Promise<unknown> | null = null;
  private steerOrder: Promise<void> = Promise.resolve();
  private readonly idleWaiters = new Set<() => void>();

  private readonly backgroundJobs = new OpencodeBackgroundJobs({
    client: () => this.client,
    rootSessionId: () => this.sessionId,
    spawnCardId: childSessionId => this.children.get(childSessionId)?.cardId,
    changed: () => this.options.onBackgroundTasksChanged?.(),
  });
  constructor(private readonly options: OpencodeSessionKernelOptions, private readonly serverService: OpencodeServerService, private readonly persistence: OpencodeSessionPersistence) {
    this.interactions = new PendingInteractionLedger(options.config.interactionPort);
  }

  private get disposed(): boolean { return this.connection.phase === 'disposed'; }
  private get client(): OpencodeServerLease | null {
    return this.connection.phase === 'connected' || this.connection.phase === 'disposed' ? this.connection.client : null;
  }
  private get launch(): NativeLaunch | null {
    return this.connection.phase === 'connected' ? this.connection.launch : null;
  }

  beginNativeHistoryCheck() {
    const client = this.client;
    const id = this.sessionId;
    if (!client || !id) return NO_NATIVE_HISTORY_EVIDENCE;
    return this.history.check(client, id,
      () => !this.disposed && this.client === client && this.sessionId === id && client.isReusable());
  }

  get backgroundTasks(): readonly ProviderBackgroundTask[] { return this.backgroundJobs.tasks; }

  stopBackgroundTask(taskId: string): Promise<void> { return this.backgroundJobs.stop(taskId); }

  /** The submitted prompt's id once OpenCode admitted it, before its user boundary was announced. OpenCode keeps an admitted prompt even when an interrupt stops it before its turn starts. */
  get unannouncedPromptId(): string | undefined {
    const pending = this.pending;
    return pending?.kind === 'prompt' && !pending.announced ? pending.admission?.userMessageId : undefined;
  }

  get hasNativeWork(): boolean {
    return !this.disposed && (!!this.pending || this.children.size > 0 || this.interactions.size > 0
      || this.globalForms.size > 0 || this.inboxInputs.size > 0 || this.cancellation !== null);
  }

  whenIdle(): Promise<void> {
    if (!this.hasNativeWork) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.add(resolve));
  }

  private workChanged(): void {
    if (!this.hasNativeWork) {
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    }
    this.options.onNativeWorkChanged?.();
  }

  /** Idempotent: every caller shares the first connection attempt. */
  connect(options: OpencodeKernelConnectOptions): Promise<void> {
    if (this.connection.phase === 'disposed') return Promise.reject(new Error('OpenCode session is disposed'));
    if (this.connection.phase !== 'new') return this.connection.ready;
    const ready = this.connectInternal(options);
    this.connection = { phase: 'acquiring', ready };
    return ready;
  }

  private async connectInternal(options: OpencodeKernelConnectOptions): Promise<void> {
    const { launch, database } = await resolveOpencodeSessionLaunch(
      this.options.host, this.serverService, this.options.config.workingDirectory, this.options.databasePath,
    );
    if (this.disposed) throw new Error('OpenCode session is disposed');
    if (!database.accessible && database.recorded) {
      const refusal = new Error(`OpenCode database ${database.recorded} is not accessible with the current settings.`);
      if (options.resumeSessionId) throw new OpencodeSessionMissingError(options.resumeSessionId, refusal);
      if (this.options.forkSource) throw refusal;
    }

    const client = await this.serverService.acquire(launch.cliPath, this.options.config.workingDirectory, launch.environment, this.controller.signal, launch.target);
    if (this.connection.phase !== 'acquiring') {
      await client.dispose();
      throw new Error('OpenCode session is disposed');
    }
    this.connection = {
      phase: 'connected', ready: this.connection.ready, launch, client,
      profile: options.profile, agents: {}, models: [],
    };
    const connected = this.connection;
    client.onRetired(() => this.options.onRetired?.());
    client.onSuperseded(() => this.options.onSuperseded?.());
    await client.subscribe(event => this.handleEvent(event), error => this.fail(error), () => !this.disposed && !!this.sessionId && !!this.options.openNativeInteraction, id => this.resolveSessionTools(id));
    connected.agents = await client.registerAgents(
      [options.profile === 'managed' ? OPENCODE_BUILD_AGENT_ID : AUX_AGENT_IDS[options.profile]],
      options.systemPrompt,
    );
    connected.models = await loadOpencodeNativeModels(this.requireClient(), this.controller.signal);
    if (this.options.config.sessionTools) await client.waitForSessionTools();
  }

  async findModel(rawModelId: string): Promise<OpencodeModelLookup> {
    const connected = this.requireConnection();
    const listed = (models: readonly OpencodeNativeModel[]): OpencodeNativeModel | undefined => models.find(model => model.rawId === rawModelId);
    const model = listed(connected.models);
    if (model) return { model };
    // OpenCode can populate the catalog well after the server is ready, and lists later configuration changes.
    // The listing grace starts once the catalog lists anything, not while it is still empty.
    let listingDeadline: number | undefined;
    connected.models = await pollOpencodeUntil(
      () => loadOpencodeNativeModels(this.requireClient(), this.controller.signal),
      models => {
        if (listed(models)) return true;
        if (models.length === 0) return false;
        listingDeadline ??= Date.now() + OPENCODE_MODEL_LISTING_TIMEOUT_MS;
        return Date.now() >= listingDeadline;
      },
      OPENCODE_EMPTY_CATALOG_TIMEOUT_MS, this.controller.signal, 250,
    );
    return { model: listed(connected.models), models: connected.models };
  }

  async openSession(resumeSessionId?: string): Promise<OpencodeNativeSessionInfo> {
    const connected = this.requireConnection();
    const { launch, agents, profile } = connected;
    let sessionId: string;
    try {
      sessionId = await this.persistence.openSession(async () => {
        const client = this.requireClient();
        const fork = !resumeSessionId ? this.options.forkSource : undefined;
        if (fork) return forkOpencodeHTTPSession(client, fork.sessionId, fork.resumeAt);
        const { data } = await client.request<{ data: Record<string, unknown> }>(resumeSessionId ? `/api/session/${encodeURIComponent(resumeSessionId)}` : '/api/session',
          resumeSessionId ? {} : { method: 'POST', body: { location: { directory: client.workingDirectory }, agent: agents[profile === 'managed' ? OPENCODE_BUILD_AGENT_ID : AUX_AGENT_IDS[profile]] } });
        if (typeof data.id !== 'string' || (resumeSessionId && data.id !== resumeSessionId)) throw new Error('Invalid OpenCode session response.');
        return data.id;
      }, () => this.client?.isReusable()
        ? Promise.resolve(this.client.retain())
        : this.serverService.acquireCleanup(launch.cliPath, this.options.config.workingDirectory, launch.environment, launch.target));
    } catch (error) {
      if (resumeSessionId && error instanceof OpencodeHTTPError && error.status === 404) throw new OpencodeSessionMissingError(resumeSessionId, error);
      throw error;
    }
    this.sessionId = sessionId;
    // Jobs an earlier run left running are listed now; later changes are announced.
    this.backgroundJobs.schedule();
    await this.requireClient().refreshGlobalForms();
    return { sessionId, databasePath: connected.client.databasePath, models: connected.models };
  }

  private resolveSessionTools(nativeId: string): SessionToolInvocation | undefined {
    if (this.disposed || this.previewStops.has(nativeId)) return undefined;
    const invocation = nativeId === this.sessionId ? this.pending?.sessionTools : this.children.get(nativeId)?.sessionTools;
    return invocation;
  }

  async setAgent(sessionId: string, agent: string): Promise<void> {
    await this.requireClient().request(`/api/session/${encodeURIComponent(sessionId)}/agent`, { method: 'POST', body: { agent: this.requireConnection().agents[agent] ?? agent } });
  }

  async setModel(sessionId: string, rawModelId: string, variant?: string): Promise<void> {
    const slash = rawModelId.indexOf('/');
    if (slash < 1) throw new Error('Invalid OpenCode model selection.');
    this.model = { providerID: rawModelId.slice(0, slash), id: rawModelId.slice(slash + 1), ...(variant ? { variant } : {}) };
    await this.requireClient().request(`/api/session/${encodeURIComponent(sessionId)}/model`, { method: 'POST', body: { model: this.model } });
  }

  readTurnStats(sessionId: string, turn: OpencodeTurnSelector): Promise<TurnStats | undefined> {
    return readOpencodeTurnStats(this.requireClient(), sessionId, turn);
  }

  async prompt(sessionId: string, input: OpencodePrompt, run?: OpencodePromptRun): Promise<OpencodePromptResult> {
    if (this.pending) throw new Error('OpenCode already has an active request.');
    const { text, files, userTextLength } = input;
    const compact = parseCompactCommand(text);
    if (compact?.instructions) throw new Error('/compact does not accept arguments');
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
    // Commands and skills can change while this kernel keeps its native session and server.
    const [catalog, skills] = compact ? [null, []] : await Promise.all([
      match ? this.requireClient().request<{ data: Array<{ name: string }> }>('/api/command') : null,
      this.resolveSkillMentions(text.slice(0, userTextLength)),
    ]);
    const command = match && catalog?.data.some(command => command.name === match[1]) ? match : null;
    const skill = !command && skills.length ? skills : null;
    const previousMessage = command ? await this.latestMessage(sessionId) : undefined;
    let resolve!: PendingPrompt['resolve'];
    let reject!: PendingPrompt['reject'];
    const completion = new Promise<{ stopReason: 'end_turn' | 'cancelled'; userMessageId?: string }>((yes, no) => { resolve = yes; reject = no; });
    const toolController = new AbortController();
    const sessionTools = run ? { toolPolicy: run.toolPolicy, port: this.options.config.sessionTools, signal: AbortSignal.any([run.signal, toolController.signal, this.controller.signal]) } : undefined;
    // The approval policy is captured at admission: a later send never answers this run's requests.
    const autoApprove = this.requireConnection().profile === 'managed' && run?.autoApprove === true;
    if (run) this.latestRunAutoApprove = autoApprove;
    const pending: PendingPrompt = {
      sessionTools, autoApprove, toolController, resolve, reject, run: 'waiting',
      ...(compact ? { kind: 'compact' as const, inputId: nativeMessageId() }
        : command ? { kind: 'command' as const }
          : { kind: 'prompt' as const, inputId: nativeMessageId(), announced: false }),
    };
    this.pending = pending;
    this.previewStops.delete(sessionId);
    // A native error may arrive before the admission request resolves.
    void completion.catch(() => undefined);
    try {
      const body = pending.kind === 'compact' ? { id: pending.inputId } : {
        ...(pending.kind === 'command' ? { name: command?.[1] } : { id: pending.inputId }),
        text: command ? command[2] ?? '' : text,
        ...(files.length ? { files } : {}),
        ...(skill ? { skills: skill } : {}),
      };
      if (pending.kind === 'prompt') this.history.remember(pending.inputId, 'user');
      const admission = this.requireClient().request<{ data?: { id?: string } }>(
        `/api/session/${encodeURIComponent(sessionId)}/${pending.kind}`,
        { method: 'POST', ...(command ? { timeoutMs: 0 } : {}), body },
      );
      if (pending.kind === 'compact') this.inboxInputs.set(pending.inputId, {
        kind: 'compact', state: { phase: 'submitted', admission: inboxAdmission(admission) },
      });
      const admitted = await admission;
      // Only a prompt accepts steers. A compaction ID identifies a control item, not a user message.
      if (pending.kind === 'prompt') pending.admission = { userMessageId: admitted?.data?.id };
      if (pending.kind === 'command') {
        pending.userMessageId = admitted?.data?.id;
        if (pending.userMessageId) this.history.remember(pending.userMessageId, 'user');
      }
      // A command can complete without starting an agent loop (for example a status command).
      if (command) {
        void this.requireClient().request(`/api/experimental/session/${encodeURIComponent(sessionId)}/wait`, { method: 'POST', timeoutMs: 0 })
          .then(async () => {
            if (this.pending !== pending || pending.run !== 'waiting') return;
            // Idle HTTP responses can overtake SSE. A new assistant/idle message
            // means execution occurred: its terminal event must close the turn.
            const latest = await this.latestMessage(sessionId);
            if (this.pending !== pending || pending.run !== 'waiting') return;
            if (latest?.id !== previousMessage?.id && ['assistant', 'idle', 'compaction'].includes(String(latest?.type))) return;
            this.finish();
          }).catch(error => { if (this.pending === pending) this.fail(error); });
      }
    } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
    return completion;
  }

  /**
   * Native steers enter the session inbox and fold in at the next step
   * boundary. Delivery, not admission, is the acceptance signal: an admitted
   * steer is still recallable, and one left behind an interrupt would
   * otherwise leak into the next prompt.
   */
  async steer(sessionId: string, input: OpencodePrompt): Promise<boolean> {
    const pending = this.pending;
    if (pending?.kind !== 'prompt' || !pending.admission || pending.run === 'idle' || this.cancellation || this.disposed || sessionId !== this.sessionId) return false;
    const { text, files, userTextLength } = input;
    // Steers reach the native inbox in submission order, whatever their mention lookup costs.
    const previous = this.steerOrder;
    let release!: () => void;
    const slot = new Promise<void>(resolve => { release = resolve; });
    // A failed lookup releases its slot early, but successors still wait for its predecessors.
    this.steerOrder = previous.then(() => slot);
    let admission: Promise<InboxAdmission>;
    const id = nativeMessageId();
    try {
      const skills = await this.resolveSkillMentions(text.slice(0, userTextLength));
      await previous;
      if (this.pending !== pending || this.pending.run === 'idle' || this.cancellation || this.disposed) return false;
      // Register before admission: delivery can be announced before the HTTP response.
      this.history.remember(id, 'user');
      admission = inboxAdmission(this.requireClient().request(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
        method: 'POST', body: { id, text, ...(files.length ? { files } : {}), ...(skills.length ? { skills } : {}), delivery: 'steer' },
      }));
    } finally { release(); }
    const delivery = new Promise<boolean>((resolve, reject) => {
      this.inboxInputs.set(id, { kind: 'steer', text, resolve, reject, state: { phase: 'submitted', admission } });
    });
    const outcome = await admission;
    if (outcome === 'refused') this.settleInboxInput(id, false);
    else if (outcome === 'unknown' || this.pending !== pending) void this.recallInboxInputs();
    return delivery;
  }

  /** OpenCode attaches skills only from explicit mentions; it does not parse prompt text. */
  private async resolveSkillMentions(typed: string): Promise<NativeSkillMention[]> {
    if (!typed.includes('/')) return [];
    const catalog = await this.requireClient().request<{ data: Array<{ id: string }> }>('/api/skill')
      .catch((error: unknown) => { if (error instanceof OpencodeHTTPError && error.status === 404) return { data: [] }; throw error; });
    // Skill IDs may contain punctuation, so the longest catalog ID followed only by trailing punctuation wins.
    const ids = catalog.data.map(skill => skill.id).filter(Boolean).sort((a, b) => b.length - a.length);
    const tokens = [...typed.matchAll(SLASH_TOKEN)].map(match => ({
      index: match.index, fullMatch: match[0], name: match[1],
    }));
    return filterMarkdownTextTokens(typed, tokens).flatMap(token => {
      const id = ids.find(id => token.name.startsWith(id) && TRAILING_PUNCTUATION.test(token.name.slice(id.length)));
      if (!id) return [];
      return [{ id, mention: { start: token.index, end: token.index + id.length + 1, text: `/${id}` } }];
    });
  }

  cancel(sessionId: string): void {
    // Nothing native can run before connection or after disposal.
    if (!this.client || this.disposed) return;
    if (sessionId === this.sessionId) this.pending?.toolController.abort();
    else this.children.get(sessionId)?.toolController.abort();
    this.previewStops.set(sessionId, 'cancelled');
    for (const tool of this.tools.values()) {
      if (tool.sessionId === sessionId) {
        tool.shell?.stop();
        tool.output = null;
      }
    }
    this.cancellation ??= this.requireClient().request(`/api/session/${encodeURIComponent(sessionId)}/interrupt?resume=false`, { method: 'POST' })
      .catch(() => undefined).finally(() => { this.cancellation = null; this.workChanged(); });
  }

  dispose(): Promise<void> {
    if (this.connection.phase === 'disposed') return this.connection.shutdown;
    const ready = this.connection.phase === 'new' ? undefined : this.connection.ready;
    const client = this.client;
    const interruptions = client?.isReusable()
      ? [...new Set([...(this.sessionId ? [this.sessionId] : []), ...this.children.keys()])]
        .map(id => client.request(`/api/session/${encodeURIComponent(id)}/interrupt?resume=false`, { method: 'POST' }).catch(() => undefined))
      : [];
    // Interrupts leave undelivered inputs queued in the persistent native inbox.
    const recalls = client?.isReusable() ? this.recallInboxInputs() : undefined;
    const shutdown = Promise.all([this.cancellation, ...interruptions, recalls]).then(async () => {
      for (const id of [...this.inboxInputs.keys()]) {
        this.settleInboxInput(id, new Error('OpenCode session disposed before the steer was delivered.'));
      }
      await this.persistence.settle();
      await client?.dispose();
      // An outstanding acquisition releases its own lease when it sees the disposed state.
      await ready?.catch(() => undefined);
    });
    this.connection = { phase: 'disposed', client, shutdown };
    this.backgroundJobs.reset();
    this.workChanged();
    this.stopTools();
    this.previewStops.clear();
    this.controller.abort();
    this.interactions.dismissAll('session-disposed');
    this.pending?.reject(new Error('OpenCode session disposed.'));
    this.pending = null;
    return shutdown;
  }

  private handleEvent(event: OpencodeHTTPEvent): void {
    if (this.disposed) return;
    const data = event.data;
    this.backgroundJobs.observe(event.type);
    const form = isRecord(data.form) ? data.form : undefined;
    const nativeSessionId = String(form?.sessionID ?? data.sessionID);
    const child = this.children.get(nativeSessionId);
    if (['permission.replied', 'form.replied', 'form.cancelled'].includes(event.type)) {
      const id = String(data.requestID ?? data.id);
      const globalForm = nativeSessionId === 'global' ? this.globalForms.get(id) : undefined;
      if (globalForm) globalForm.settled = true;
      if (this.interactions.has(id) && (nativeSessionId === this.sessionId || child || (nativeSessionId === 'global' && this.globalForms.has(id)))) {
        this.interactions.abort(id, 'native-rejected');
      }
      return;
    }
    if (event.type === 'form.created' && nativeSessionId === 'global' && form) {
      void this.interactWithGlobalForm(form).catch(error => this.fail(error));
      return;
    }
    // A report settles the child it names, wherever it lands: OpenCode 2.2 delivers a grandchild's
    // report to a child it may already have reported done.
    if (event.type === 'session.inbox.enqueued') this.settleReportedChild(data.item);
    this.recordChildEntry(event.type, nativeSessionId, data);
    if (nativeSessionId !== this.sessionId && !child) return;
    if (event.type === 'session.execution.started' && this.previewStops.get(nativeSessionId) === 'ended') {
      this.previewStops.delete(nativeSessionId);
    }
    if (event.type.startsWith('session.execution.') && event.type !== 'session.execution.started') {
      this.previewStops.set(nativeSessionId, 'ended');
      this.stopTools(nativeSessionId);
    }
    const assistantMessageId = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
    const itemId = typeof data.id === 'string' ? data.id : undefined;
    const ordinal = typeof data.ordinal === 'number' ? data.ordinal : undefined;
    if ((event.type.startsWith('session.text.') || event.type.startsWith('session.reasoning.'))
      && (assistantMessageId === undefined || ordinal === undefined)) return;
    if (event.type.startsWith('session.tool.') && (assistantMessageId === undefined || itemId === undefined)) return;
    if (child) {
      if (event.type === 'session.step.ended') {
        child.progress.totalTokens += countTokens(data.tokens);
        this.emitChildProgress(child);
      }
      // A foreground child ends with its run; a background child ends with its idle report.
      const ended = event.type.startsWith('session.execution.') && event.type !== 'session.execution.started';
      if (ended && !this.ledgers.get(nativeSessionId)?.hasBackground) this.retireChild(nativeSessionId, child);
      if (!event.type.startsWith('session.tool.') && event.type !== 'permission.asked' && event.type !== 'form.created') return;
    }
    const key = `${nativeSessionId}:${assistantMessageId}:${itemId}`;
    const identity = child
      ? { toolCallId: `${nativeSessionId}:${itemId}`, toolScope: { kind: 'subagent' as const, subagentId: child.toolCallId }, parentToolCallId: child.toolCallId }
      : { toolCallId: String(data.id), toolScope: { kind: 'main' as const } };
    switch (event.type) {
      case 'session.execution.started':
        this.history.started();
        if (this.pending) this.pending.run = 'running';
        this.options.onNativeTurn?.('started', undefined, !!this.pending);
        this.announcePrompt();
        break;
      case 'session.execution.succeeded':
        // A run that never started ignores an earlier execution's end.
        if (this.pending && this.pending.run !== 'waiting' && this.inboxInputs.size > 0) this.pending.run = 'idle';
        else if (!this.pending || this.pending.run !== 'waiting') this.finish();
        break;
      case 'session.inbox.enqueued': {
        const item = isRecord(data.item) ? data.item : undefined;
        if (item?.type === 'synthetic') this.history.enqueued(String(data.inboxID), item.payload);
        // Subagent reports were settled above; shell reports open the reply they wake.
        const report = item?.type === 'synthetic' ? formatOpencodeShellReport(item.payload) : null;
        if (report) this.shellReports.set(String(data.inboxID), report);
        break;
      }
      case 'session.inbox.delivered': {
        const id = String(data.inboxID);
        this.history.delivered(id);
        // A delivered shell report opens the automatic reply it wakes.
        const report = this.shellReports.get(id);
        if (report !== undefined) {
          this.shellReports.delete(id);
          this.emit({ type: 'task_notification', content: report });
          break;
        }
        const steer = this.inboxInputs.get(id);
        if (!steer) break;
        if (steer.kind === 'steer') {
          this.announcePrompt();
          this.emit({ type: 'user_message_started', content: steer.text, nativeUserMessageId: id });
        }
        this.settleInboxInput(id, true);
        break;
      }
      case 'session.inbox.cancelled': this.settleInboxInput(String(data.inboxID), false); break;
      case 'session.execution.interrupted': if (!this.pending || this.pending.run !== 'waiting') this.finish('cancelled'); break;
      case 'session.execution.failed': this.fail(new Error(errorText(data.error))); break;
      case 'permission.asked': void this.interact(data, false, child?.interactionTurnId, this.autoApproveFor(child)).catch(error => this.fail(error)); break;
      case 'form.created': if (form) void this.interact(form, true, child?.interactionTurnId).catch(error => this.fail(error)); break;
      case 'session.step.started': {
        const id = String(data.assistantMessageID);
        this.history.remember(id, 'assistant');
        this.emit({ type: 'assistant_message_started', nativeAssistantId: id });
        break;
      }
      case 'session.text.delta': case 'session.reasoning.delta':
      case 'session.text.ended': case 'session.reasoning.ended': {
        const kind = event.type.includes('.reasoning.') ? 'thinking_delta' : 'text_delta';
        const key = `${assistantMessageId}:${ordinal}:${kind}`;
        const previous = this.text.get(key) ?? '';
        const text = typeof data.delta === 'string' ? data.delta : typeof data.text === 'string' ? data.text.slice(previous.length) : '';
        if (event.type.endsWith('.ended')) this.text.delete(key);
        else this.text.set(key, previous + text);
        if (text) this.emit({ type: kind, text });
        break;
      }
      case 'session.tool.input.started':
        this.tools.get(key)?.shell?.stop();
        this.tools.set(key, { name: String(data.name), input: {}, sessionId: nativeSessionId, output: '' });
        break;
      case 'session.tool.called': {
        const tool = this.tools.get(key);
        if (!tool) break;
        tool.input = normalizeOpencodeToolInput(tool.name, isRecord(data.input) ? data.input : {}, this.launch?.target);
        const name = normalizeOpencodeToolName(tool.name);
        this.emit({ type: 'tool_started', ...identity, name, input: tool.input, providerPayload: { rawName: tool.name, rawInput: data.input } }, child?.outputSessionId);
        if (child) {
          child.progress.toolUses += 1;
          child.progress.lastToolName = name;
          this.emitChildProgress(child);
        }
        break;
      }
      case 'session.tool.progress': {
        const tool = this.tools.get(key);
        const metadata = isRecord(data.metadata) ? data.metadata : {};
        const turnId = child?.turnId ?? this.options.getActiveTurnId();
        if (tool?.name === 'subagent' && typeof metadata.sessionID === 'string') {
          if (turnId && !this.children.has(metadata.sessionID)) {
            // Children keep their launching run's tool and approval policy, never a later run's.
            const owner = child ?? this.pending;
            const toolController = new AbortController();
            const sessionTools = owner?.sessionTools ? { ...owner.sessionTools, signal: AbortSignal.any([owner.sessionTools.signal, toolController.signal]) } : undefined;
            this.children.set(metadata.sessionID, { sessionTools, autoApprove: this.autoApproveFor(child), toolController, outputSessionId: child?.outputSessionId ?? metadata.sessionID, toolCallId: identity.toolCallId, cardId: child?.cardId ?? identity.toolCallId, turnId, interactionTurnId: child?.interactionTurnId ?? turnId, progress: { startedAt: Date.now(), toolUses: 0, totalTokens: 0 } });
          }
          this.spawnChildren.set(key, metadata.sessionID);
          this.childLedger(metadata.sessionID).spawn(key, identity.toolCallId, opencodeTaskResultInterpreter.describeTask(tool.input).prompt);
        }
        if (tool && !this.previewStops.has(nativeSessionId) && tool.output !== null && typeof metadata.shellID === 'string') {
          tool.shell ??= new OpencodeShellOutput(this.requireClient(), metadata.shellID, content => {
            if (!this.disposed && this.tools.get(key) === tool) {
              this.emit({ type: 'tool_output', ...identity, content }, child?.outputSessionId);
            }
          });
        } else if (tool && !this.previewStops.has(nativeSessionId) && !tool.shell && typeof metadata.output === 'string' && tool.output !== null) {
          if (metadata.output.startsWith(tool.output)) {
            const content = metadata.output.slice(tool.output.length);
            tool.output = metadata.output;
            if (content) this.emit({ type: 'tool_output', ...identity, content }, child?.outputSessionId);
          } else {
            // Rolling/replaced snapshots cannot be represented as append-only deltas.
            tool.output = null;
          }
        }
        break;
      }
      case 'session.tool.success': case 'session.tool.failed': {
        const tool = this.tools.get(key);
        tool?.shell?.stop();
        if (!child && event.type === 'session.tool.success' && isRecord(data.metadata)) {
          const job = tool?.name === 'shell' ? data.metadata.shellID : tool?.name === 'subagent' ? data.metadata.sessionID : undefined;
          if (typeof job === 'string') this.history.launched(job);
        }
        const content = Array.isArray(data.content) ? data.content.filter(isRecord).flatMap(item => typeof item.text === 'string' ? [item.text] : []).join('\n') : '';
        if (tool?.name === 'subagent') this.launchSpawn(tool, event.type === 'session.tool.failed', content, data.metadata, key);
        const result = normalizeOpencodeToolResult(tool?.name, content || (data.error ? errorText(data.error) : ''), { metadata: data.metadata });
        this.emit({ type: 'tool_completed', ...identity, content: result.content, isError: event.type.endsWith('.failed') || result.isError, providerPayload: { rawName: tool?.name, rawInput: tool?.input, rawOutput: { ...data, metadata: data.metadata } }, resultDetails: tool ? normalizeOpencodeToolResultDetails(tool.name, tool.input, { output: content, metadata: data.metadata }, this.launch?.target) : undefined }, child?.outputSessionId);
        this.tools.delete(key);
        break;
      }
      case 'session.retry.scheduled': {
        this.emit({ type: 'notice', level: 'warning', message: t('chat.executionNotices.providerRetry', { attempt: String(data.attempt), message: errorText(data.error) }) });
        break;
      }
      case 'session.step.ended': this.emitUsage(data.tokens); break;
      case 'session.compaction.ended': this.emit({ type: 'context_compacted' }); break;
      case 'session.compaction.failed':
        // Native compaction failures settle their barrier without failing the execution drain.
        // A new drain also settles stale compactions left by a previous process.
        if (this.pending?.kind === 'compact' && data.reason === 'manual' && data.inputID === this.pending.inputId) {
          this.pending.error = new Error(errorText(data.error));
        }
        break;
    }
  }

  private async latestMessage(sessionId: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.requireClient().request<{ data: Array<Record<string, unknown>> }>(`/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=1`);
    return response.data[0];
  }

  private async interactWithGlobalForm(form: Record<string, unknown>): Promise<void> {
    if (!isRecord(form.metadata) || form.metadata.kind !== 'mcp-elicitation' || typeof form.id !== 'string' || this.globalForms.has(form.id)) return;
    const state = { settled: false };
    this.globalForms.set(form.id, state);
    let scope: ReturnType<NonNullable<OpencodeSessionKernelOptions['openNativeInteraction']>>;
    try {
      // V2 global events omit location. The location-scoped inventory establishes ownership
      // before the server-selected interaction owner attaches UI or an answer.
      const pending = await this.requireClient().request<{ data: Array<Record<string, unknown>> }>('/api/form');
      if (this.disposed || state.settled || !pending.data.some(candidate => candidate.id === form.id && candidate.sessionID === 'global')) return;
      scope = this.options.openNativeInteraction?.();
      if (!scope) throw new Error('OpenCode MCP form has no interaction owner.');
      await this.interact(form, true, scope.turnId);
    } finally {
      scope?.close();
      this.globalForms.delete(form.id);
      this.workChanged();
    }
  }

  /** The approval mode of the run that owns native work: its child, the requested run, or for an automatic reply the latest run. */
  private autoApproveFor(child: NativeChild | undefined): boolean {
    return (child ?? this.pending)?.autoApprove ?? this.latestRunAutoApprove;
  }

  private async interact(data: Record<string, unknown>, question: boolean, childTurnId?: string, autoApprove = false): Promise<void> {
    const id = String(data.id);
    const turnId = childTurnId ?? this.options.getActiveTurnId();
    const pending = turnId ? this.interactions.begin(id) : null;
    if (!turnId || !pending) return;
    const signal = AbortSignal.any([this.controller.signal, pending.signal]);
    const identity = { interactionId: id, sessionInstanceId: this.options.sessionInstanceId, turnId };
    const route = `/api/session/${encodeURIComponent(String(data.sessionID))}/${question ? 'form' : 'permission'}/${encodeURIComponent(id)}`;
    let projectionError: unknown;
    try {
      if (question) {
        const fields = Array.isArray(data.fields) ? data.fields.filter(isRecord) : [];
        let questions;
        try { questions = projectOpencodeFormQuestions(data); }
        catch (error) {
          projectionError = error;
          await this.requireClient().request(route, { method: 'DELETE' });
          throw error;
        }
        const response = await this.options.config.interactionPort.askUserQuestion({
          ...identity, kind: 'question', input: { questions },
        }, signal);
        if (signal.aborted) return;
        if (response.interactionId !== id || !response.answers) {
          await this.requireClient().request(route, { method: 'DELETE' }); return;
        }
        const answer: Record<string, unknown> = {};
        for (const field of fields) {
          const key = String(field.key);
          const value = Object.hasOwn(response.answers, key) ? response.answers[key] : undefined;
          if (value === undefined) continue;
          Object.defineProperty(answer, key, {
            value: Array.isArray(value) ? value : field.type === 'boolean' ? value.toLowerCase() === 'true' : field.type === 'number' || field.type === 'integer' ? Number(value) : value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        await this.requireClient().request(`${route}/reply`, { method: 'POST', body: { answer } });
      } else {
        const action = typeof data.action === 'string' ? data.action : undefined;
        const toolName = normalizeOpencodeToolName(action);
        if (autoApprove || isSessionTool(toolName)) {
          await this.requireClient().request(`${route}/reply`, { method: 'POST', body: { decision: 'once' } });
          return;
        }
        const resources = Array.isArray(data.resources) ? data.resources.filter(resource => typeof resource === 'string') : [];
        const description = typeof data.message === 'string' ? data.message
          : action !== undefined ? `${action}: ${resources.join(', ')}`
            : resources.length > 0 ? t('chat.approval.permissionReason', { reason: resources.join(', ') }) : t('chat.approval.permissionRequest');
        const choices = opencodePermissionChoices(action, Array.isArray(data.save) ? data.save.filter(pattern => typeof pattern === 'string') : []);
        const response = await this.options.config.interactionPort.requestApproval({
          ...identity, kind: 'approval', toolName, input: { ...(isRecord(data.metadata) ? data.metadata : {}), resources: data.resources }, description,
          decisionOptions: choices.map(choice => choice.option),
        }, signal);
        if (signal.aborted) return;
        const reply = (response.interactionId === id ? resolveApprovalChoice(choices, response.value) : undefined) ?? 'reject';
        await this.requireClient().request(`${route}/reply`, { method: 'POST', body: { decision: reply } });
      }
    } catch (error) {
      // Native cancellation acknowledges our DELETE before its HTTP response. It must
      // not suppress the explanation for rejecting an unsupported form.
      if (projectionError || !signal.aborted) throw projectionError ?? error;
    } finally {
      this.interactions.settle(pending, 'resolved');
      this.workChanged();
    }
  }

  private childLedger(sessionId: string): OpencodeChildLedger {
    let ledger = this.ledgers.get(sessionId);
    if (!ledger) this.ledgers.set(sessionId, ledger = new OpencodeChildLedger());
    return ledger;
  }

  /** The child prompts and assistant text that settle a child's spawns, whether or not its runtime is still active. */
  private recordChildEntry(type: string, sessionId: string, data: Record<string, unknown>): void {
    const ledger = this.ledgers.get(sessionId);
    if (!ledger) return;
    const inboxId = String(data.inboxID);
    if (type === 'session.inbox.enqueued' && isRecord(data.item) && data.item.type === 'user') {
      this.enqueuedPrompts.set(inboxId, isRecord(data.item.payload) && typeof data.item.payload.text === 'string' ? data.item.payload.text : '');
    }
    const prompt = type === 'session.inbox.delivered' || type === 'session.inbox.cancelled' ? this.enqueuedPrompts.get(inboxId) : undefined;
    if (prompt !== undefined) {
      this.enqueuedPrompts.delete(inboxId);
      if (type === 'session.inbox.delivered') ledger.record({ kind: 'prompt', id: inboxId, text: prompt });
    }
    if (type === 'session.text.ended' && typeof data.assistantMessageID === 'string' && typeof data.ordinal === 'number') {
      ledger.record({ kind: 'text', messageId: data.assistantMessageID, text: String(data.text) });
    }
  }

  /**
   * A spawn's result decides its launch. One whose child still runs moves that child to the background:
   * always on 2.3, and on 2.2 when requested or detached. Spawn progress reports `running` for
   * foreground children too, so only the result decides.
   */
  private launchSpawn(spawn: NativeTool, failed: boolean, result: string, metadata: unknown, key: string): void {
    const childId = this.spawnChildren.get(key);
    this.spawnChildren.delete(key);
    const ledger = childId ? this.ledgers.get(childId) : undefined;
    if (!childId || !ledger?.launch(key, classifyOpencodeLaunch(failed, result, { rawOutput: { metadata } }, spawn.input))) return;
    const child = this.children.get(childId);
    if (!child) return;
    child.interactionTurnId = this.options.onNativeTaskStarted?.(childId, child.turnId) ?? child.interactionTurnId;
    child.outputSessionId = childId;
  }

  /** Ends the spawns a terminal idle report settles; an interim report leaves them running. */
  private settleReportedChild(item: unknown): void {
    const report = isRecord(item) && item.type === 'synthetic' ? readOpencodeSubagentReport(item.payload) : null;
    const ledger = report ? this.ledgers.get(report.childId) : undefined;
    if (!report || !ledger) return;
    const settled = ledger.report(report);
    // Only a child this kernel ran has a turn its completions belong to.
    const child = this.children.get(report.childId);
    if (!child) return;
    const ended = !ledger.hasBackground;
    settled.forEach(({ toolCallId, settlement }, index) => {
      this.options.onNativeTaskCompleted?.({
        type: 'async_subagent_completed', originatingTurnId: child.turnId, subagentId: report.childId,
        toolCallId, status: settlement.status, result: settlement.result, providerSessionId: this.sessionId ?? undefined,
      }, ended && index === settled.length - 1);
    });
    if (ended) this.retireChild(report.childId, child);
  }

  private retireChild(sessionId: string, child: NativeChild): void {
    child.toolController.abort();
    this.children.delete(sessionId);
    this.previewStops.delete(sessionId);
    this.workChanged();
  }

  private emitUsage(value: unknown): void {
    if (!isRecord(value)) return;
    const cache = isRecord(value.cache) ? value.cache : {};
    const contextWindow = this.requireConnection().models.find(model => model.id === this.model?.id && model.providerID === this.model?.providerID)?.contextWindow ?? 0;
    const inputTokens = count(value.input);
    const cacheReadInputTokens = count(cache.read);
    const cacheCreationInputTokens = count(cache.write);
    const contextTokens = countTokens(value);
    this.emit({ type: 'usage_updated', usage: {
      model: this.model ? `${this.model.providerID}/${this.model.id}` : undefined,
      inputTokens, cacheReadInputTokens, cacheCreationInputTokens, contextTokens, contextWindow,
      percentage: contextWindow > 0 ? Math.min(100, Math.max(0, Math.round(contextTokens / contextWindow * 100))) : 0,
    } });
  }

  private emit(event: OpencodeNativeOutput, childSessionId?: string): void { this.options.onNativeOutput?.(event, childSessionId); }

  /** Child activity is display-only; the card owning the child's spawn tool shows it. */
  private emitChildProgress(child: NativeChild): void {
    const { startedAt, toolUses, totalTokens, lastToolName } = child.progress;
    this.options.onNativeSubagentProgress?.({
      toolCallId: child.toolCallId, toolUses, durationMs: Date.now() - startedAt,
      ...(lastToolName ? { lastToolName } : {}), ...(totalTokens > 0 ? { totalTokens } : {}),
    });
  }
  /** Consumers treat the first user boundary as the submitted prompt, so it must precede any steer's. */
  private announcePrompt(): void {
    const pending = this.pending;
    if (pending?.kind !== 'prompt' || pending.announced) return;
    pending.announced = true;
    this.emit({ type: 'user_message_started', nativeUserMessageId: pending.inputId });
  }
  private settleInboxInput(id: string, outcome: boolean | Error): void {
    const steer = this.inboxInputs.get(id);
    if (!steer) return;
    this.inboxInputs.delete(id);
    if (steer.kind === 'steer') {
      if (outcome instanceof Error) steer.reject(outcome);
      else steer.resolve(outcome);
    }
    // A steer admitted as the native execution ended runs as another native execution of this prompt.
    if (this.pending?.run === 'idle' && this.inboxInputs.size === 0) this.finish();
    this.workChanged();
  }
  private recallInboxInputs(): Promise<unknown> {
    const client = this.disposed ? null : this.client;
    // Recall waits for admission so a DELETE cannot overtake the POST and leave input queued.
    return Promise.all([...this.inboxInputs].map(([id, input]) => {
      if (input.state.phase === 'recalling') return input.state.completion;
      const completion = input.state.admission.then(outcome => {
        if (outcome !== 'refused') return this.recallInboxInput(id, client);
        this.settleInboxInput(id, false);
      });
      input.state = { phase: 'recalling', completion };
      return completion;
    }));
  }
  private async recallInboxInput(id: string, client: OpencodeServerLease | null): Promise<void> {
    try {
      if (!client) throw new Error('OpenCode HTTP session is not connected.');
      await client.request(`/api/session/${encodeURIComponent(this.sessionId!)}/inbox/${encodeURIComponent(id)}`, { method: 'DELETE' });
      this.settleInboxInput(id, false);
    } catch (error) {
      // A conflict means native delivery or cancellation won; its event settles the steer when observed.
      this.settleInboxInput(id, new Error('OpenCode steer delivery could not be confirmed.', { cause: error }));
    }
  }
  private stopTools(sessionId?: string): void {
    for (const [key, tool] of this.tools) {
      if (sessionId !== undefined && tool.sessionId !== sessionId) continue;
      tool.shell?.stop();
      this.tools.delete(key);
    }
  }

  private finish(stopReason: 'end_turn' | 'cancelled' = 'end_turn'): void {
    const pending = this.pending;
    if (stopReason === 'end_turn' && pending?.error) { this.fail(pending.error); return; }
    pending?.toolController.abort();
    this.pending = null;
    this.stopTools(this.sessionId ?? undefined);
    void this.recallInboxInputs();
    const userMessageId = pending?.kind === 'prompt' ? pending.admission?.userMessageId
      : pending?.kind === 'command' ? pending.userMessageId : undefined;
    pending?.resolve({ stopReason, userMessageId });
    this.options.onNativeTurn?.('completed', undefined, !!pending);
    this.workChanged();
  }
  private fail(cause: unknown): void {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    if (this.disposed) return;
    const pending = this.pending;
    pending?.toolController.abort();
    this.pending = null;
    this.stopTools(this.sessionId ?? undefined);
    void this.recallInboxInputs();
    pending?.reject(error);
    this.options.onNativeTurn?.('completed', error.message, !!pending);
    if (!pending) this.options.onClosed(error);
    this.workChanged();
  }
  private requireClient(): OpencodeServerLease {
    if (!this.client || this.disposed) throw new Error('OpenCode session is not connected');
    return this.client;
  }
  private requireConnection() {
    if (this.connection.phase !== 'connected') throw new Error('OpenCode session is not connected');
    return this.connection;
  }
}

// A whitespace-delimited `/token`; paths and longer names are not mentions of a shorter ID.
const SLASH_TOKEN = /(?<!\S)\/(\S+)/g;
const TRAILING_PUNCTUATION = /^[.,;:!?)\]}"']*$/;

interface NativeSkillMention {
  id: string;
  mention: { start: number; end: number; text: string };
}

/** A client error is a definite native refusal. Other failures can follow successful admission. */
function inboxAdmission(request: Promise<unknown>): Promise<InboxAdmission> {
  return request.then<InboxAdmission, InboxAdmission>(
    () => 'admitted',
    error => error instanceof OpencodeHTTPError && error.status >= 400 && error.status < 500 ? 'refused' : 'unknown',
  );
}

function nativeMessageId(): string {
  return `msg_${randomUUID().replaceAll('-', '')}`;
}

/**
 * The native permission choices, in native order. Native `always` saves the request's
 * `save` patterns for the project and, without any, allows only once, so it is offered
 * only with patterns. Values stay stable for scripted answers.
 */
function opencodePermissionChoices(
  action: string | undefined,
  save: readonly string[],
): ProviderApprovalChoice<'once' | 'always' | 'reject'>[] {
  const always: ProviderApprovalChoice<'always'>[] = save.length === 0 ? [] : [{
    option: {
      label: t('chat.approval.alwaysAllow'), value: 'Always allow', decision: 'allow-always',
      description: action !== undefined && save.length === 1 && save[0] === '*'
        ? t('chat.approval.alwaysAllowActionInProject', { action })
        : t('chat.approval.alwaysAllowPatternsInProject', { patterns: save.join(', ') }),
    },
    reply: 'always',
  }];
  return [
    { option: { label: t('chat.approval.allowOnce'), value: 'Allow once', decision: 'allow' }, reply: 'once' },
    ...always,
    { option: { label: t('chat.approval.deny'), value: 'Deny', decision: 'deny' }, reply: 'reject' },
  ];
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Every token a native step processed, including cached input. */
function countTokens(value: unknown): number {
  if (!isRecord(value)) return 0;
  const cache = isRecord(value.cache) ? value.cache : {};
  return count(value.input) + count(cache.read) + count(cache.write) + count(value.output) + count(value.reasoning);
}

function errorText(error: unknown): string {
  return isRecord(error) && typeof error.message === 'string' ? error.message : typeof error === 'string' ? error : JSON.stringify(error) ?? 'OpenCode execution failed.';
}
