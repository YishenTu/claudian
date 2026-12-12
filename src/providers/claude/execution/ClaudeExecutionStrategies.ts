import type {
  Options,
  Query,
  SDKMessage,
  SDKUserMessage,
  SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createSessionToolMCPServer, SESSION_TOOL_MCP_SERVER_NAME } from '@/core/session-tools/sessionToolMCP';
import type { SessionToolCallHandler } from '@/core/session-tools/sessionToolSpecs';

import { loadClaudeAgentQuery } from '../loadClaudeAgentSDK';
import { MessageChannel } from '../runtime/ClaudeMessageChannel';
import {
  buildClaudeSDKUserMessage,
  type ClaudeSDKUserMessage,
} from '../runtime/ClaudeUserMessageFactory';
import type { ClaudeEncodedExecutionRequest } from './ClaudeExecutionRequestEncoder';
import { type ClaudeSteerDelivery, ClaudeTurnInputs } from './ClaudeTurnInputs';

export interface ClaudeCommandUpdate {
  readonly commands?: SlashCommand[];
  readonly skills?: readonly string[];
}

export interface ClaudeExecutionStrategySink {
  getSessionToolHandler(signal: AbortSignal): SessionToolCallHandler | undefined;
  getProviderSessionId(): string | null;
  assertModelAvailable(model: string): void;
  bindNativeTurnInputs(inputs: ClaudeTurnInputs, queryToken: number): void;
  markNativeTurnHandedOff(queryToken: number): void;
  handleNativeMessage(message: SDKMessage, queryToken: number): Promise<void>;
  handleNativeFailure(error: unknown, queryToken: number): void;
  handleNativeEnd(queryToken: number): void;
  releaseNativeTurnFence(queryToken: number): void;
  handleNativeQueryOpened(query: Query): void;
  /** `endFollows`: the strategy reports this query's end or failure next; otherwise nothing more will. */
  handleNativeQueryClosed(query: Query, closure: { endFollows: boolean }): void;
  /** Init supplies skill names; `commands_changed` supplies commands. */
  publishCommands(query: Query, update: ClaudeCommandUpdate): void;
  publishCatalog(query: Query): void;
}

export interface ClaudeExecutionStrategy {
  startTurn(
    request: ClaudeEncodedExecutionRequest,
    queryToken: number,
  ): Promise<void>;
  /**
   * Hands a steer to the live native turn for `queryToken`; its turn inputs
   * settle `delivery`. Returns false only when nothing was handed off.
   */
  steerTurn(message: ClaudeSDKUserMessage, queryToken: number, delivery: ClaudeSteerDelivery): boolean;
  cancel(queryToken: number | null, nativeTurnHandedOff: boolean): void;
  getRewindQuery(): Query | null;
  ensureReadyForRewind(
    request: ClaudeEncodedExecutionRequest,
    queryToken: number,
  ): Promise<Query | null>;
  dispose(): Promise<void>;
}

type PersistentNativeTurnOutcome =
  | { readonly type: 'completed' }
  | { readonly type: 'failed'; readonly error: unknown };

interface PersistentNativeTurn {
  readonly inputs: ClaudeTurnInputs;
  readonly query: Query;
  readonly queryToken: number;
  readonly completion: Promise<PersistentNativeTurnOutcome>;
  settle(outcome: PersistentNativeTurnOutcome): void;
}

/** The open persistent query and what was opened with it; replaced or cleared as one. */
interface LiveQuery {
  readonly phase: 'live';
  readonly query: Query;
  readonly channel: MessageChannel;
  readonly abortController: AbortController;
  /** The configuration the process runs with, updated as dynamic settings apply. */
  config: ClaudeEncodedExecutionRequest;
}

export class ClaudePersistentExecutionStrategy
implements ClaudeExecutionStrategy {
  #connection: LiveQuery | { phase: 'idle' | 'disposed' } = { phase: 'idle' };
  /** Outlives its query: disposal waits for the consumer to unwind. */
  private consumerPromise: Promise<void> | null = null;
  #turn: { phase: 'preparing'; queryToken: number } | { phase: 'active'; turn: PersistentNativeTurn } | null = null;

  // Non-persistent context cannot be restored, even after its live query is gone.
  private hasNonPersistentContext = false;

  constructor(private readonly sink: ClaudeExecutionStrategySink) {}

  get #live(): LiveQuery | null {
    return this.#connection.phase === 'live' ? this.#connection : null;
  }

  private get disposed(): boolean {
    return this.#connection.phase === 'disposed';
  }

  private get activeNativeTurn(): PersistentNativeTurn | null {
    return this.#turn?.phase === 'active' ? this.#turn.turn : null;
  }

  private get query(): Query | null {
    return this.#live?.query ?? null;
  }

  async startTurn(
    request: ClaudeEncodedExecutionRequest,
    queryToken: number,
  ): Promise<void> {
    const requestSignal = request.options.abortController?.signal;
    const priorTurn = this.activeNativeTurn;
    if (priorTurn) {
      const outcome = await priorTurn.completion;
      if (outcome.type === 'failed') {
        throw outcome.error;
      }
    }

    requestSignal?.throwIfAborted();
    const preparing = { phase: 'preparing', queryToken } as const;
    this.#turn = preparing;
    try {
      await this.#ensureQuery(request, queryToken);
      requestSignal?.throwIfAborted();
      if (!this.#live) {
        throw new Error('Claude Code persistent query is unavailable');
      }

      await this.#applyDynamicUpdates(request);
      requestSignal?.throwIfAborted();
      const live = this.#live;
      if (!live) {
        throw new Error('Claude Code persistent query is unavailable');
      }
      const message = buildClaudeSDKUserMessage(
        request.prompt,
        this.sink.getProviderSessionId() ?? '',
        request.images,
      );
      const inputs = new ClaudeTurnInputs(message.uuid);
      this.sink.bindNativeTurnInputs(inputs, queryToken);
      this.sink.assertModelAvailable(request.model);
      live.channel.enqueue(message);
      this.#turn = { phase: 'active', turn: createPersistentNativeTurn(live.query, queryToken, inputs) };
      this.hasNonPersistentContext ||= request.options.persistSession === false;
      this.sink.markNativeTurnHandedOff(queryToken);
    } finally {
      if (this.#turn === preparing) this.#turn = null;
    }
  }

  steerTurn(message: ClaudeSDKUserMessage, queryToken: number, delivery: ClaudeSteerDelivery): boolean {
    const nativeTurn = this.activeNativeTurn;
    const live = this.#live;
    if (
      !nativeTurn
      || !live
      || nativeTurn.queryToken !== queryToken
      || nativeTurn.query !== live.query
      || nativeTurn.inputs.settled
      // Recalling a queued steer restarts the process, which non-persistent context cannot survive.
      || this.hasNonPersistentContext
    ) {
      return false;
    }
    nativeTurn.inputs.addSteer(message.uuid, delivery);
    // 'next' folds at the next native boundary; 'now' would abort the running tool.
    live.channel.enqueue({ ...message, priority: 'next' });
    return true;
  }

  cancel(
    queryToken: number | null,
    nativeTurnHandedOff: boolean,
  ): void {
    if (
      !nativeTurnHandedOff
      && queryToken !== null
      && this.#turn?.phase === 'preparing' && this.#turn.queryToken === queryToken
    ) {
      void this.#closeCurrentQuery().catch(() => undefined);
      return;
    }
    const nativeTurn = this.activeNativeTurn;
    if (
      nativeTurnHandedOff
      && (
        queryToken === null
        || nativeTurn?.queryToken === queryToken
      )
    ) {
      if (nativeTurn?.inputs.hasUndeliveredSteers()) {
        // Queued sends survive a native interrupt; ending the process recalls them.
        void this.#closeCurrentQuery().catch(() => undefined);
        return;
      }
      void this.query?.interrupt().catch(() => undefined);
    }
  }

  getRewindQuery(): Query | null {
    return this.query;
  }

  async ensureReadyForRewind(
    request: ClaudeEncodedExecutionRequest,
    queryToken: number,
  ): Promise<Query | null> {
    await this.#ensureQuery(request, queryToken);
    return this.query;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    const live = this.#live;
    this.#connection = { phase: 'disposed' };
    if (live) {
      const { query } = live;
      this.#closeLive(live, false);
      this.#finishNativeTurn(query, {
        type: 'failed',
        error: new Error('Claude Code persistent query was disposed.'),
      });
      await query.interrupt().catch(() => undefined);
    }
    await this.consumerPromise?.catch(() => undefined);
    this.consumerPromise = null;
  }

  async #ensureQuery(
    request: ClaudeEncodedExecutionRequest,
    queryToken: number,
  ): Promise<void> {
    const requestSignal = request.options.abortController?.signal;
    if (this.disposed) {
      throw new Error('Claude Code persistent strategy is disposed');
    }
    if (
      this.hasNonPersistentContext
      && this.#live?.config.restartKey !== request.restartKey
    ) {
      throw new Error(
        'This non-persistent Claude Code session cannot be restored after its configuration or process changes. Start a new request.',
      );
    }
    if (this.#live && this.#live.config.restartKey !== request.restartKey) {
      await this.#closeCurrentQuery();
      requestSignal?.throwIfAborted();
    }
    if (this.query) {
      return;
    }

    const agentQuery = await loadClaudeAgentQuery();
    requestSignal?.throwIfAborted();
    if (this.disposed) {
      return;
    }
    if (this.query) {
      return;
    }
    const abortController = new AbortController();
    const messageChannel = new MessageChannel();
    const options: Options = {
      ...request.options,
      abortController,
    };
    attachSessionTools(options, this.sink, abortController.signal);
    const query = agentQuery({
      prompt: messageChannel,
      options,
    });
    this.#connection = { phase: 'live', abortController, channel: messageChannel, config: request, query };
    this.sink.handleNativeQueryOpened(query);
    this.consumerPromise = this.#consume(query, queryToken);
  }

  async #applyDynamicUpdates(
    request: ClaudeEncodedExecutionRequest,
  ): Promise<void> {
    const live = this.#live;
    if (!live) return;
    const { query } = live;
    let current = live.config;

    if (request.model !== current.model) {
      await query.setModel(request.model);
      if (this.#live !== live) return;
      live.config = current = { ...current, model: request.model };
    }
    const flagSettings: Parameters<Query['applyFlagSettings']>[0] = {
      ...(request.effort !== current.effort
        ? { effortLevel: request.effort }
        : {}),
      // null clears the flag layer so Claude Code's own setting applies again.
      ...(request.outputStyle !== current.outputStyle
        ? { outputStyle: request.outputStyle }
        : {}),
    };
    if (Object.keys(flagSettings).length > 0) {
      await query.applyFlagSettings(flagSettings);
      if (this.#live !== live) return;
      live.config = current = { ...current, effort: request.effort, outputStyle: request.outputStyle };
    }
    if (request.sdkPermissionMode !== current.sdkPermissionMode) {
      await query.setPermissionMode(request.sdkPermissionMode);
      if (this.#live !== live) return;
    }
    live.config = request;
  }

  async #consume(query: Query, queryToken: number): Promise<void> {
    try {
      for await (const message of query) {
        if (this.query !== query) {
          return;
        }
        if (message.type === 'system' && message.subtype === 'init') {
          this.sink.publishCommands(query, { skills: message.skills });
          this.sink.publishCatalog(query);
        }
        if (message.type === 'system' && message.subtype === 'commands_changed') {
          this.sink.publishCommands(query, { commands: message.commands });
        }
        const nativeTurn = this.#getNativeTurn(query);
        nativeTurn?.inputs.observe(message);
        await this.sink.handleNativeMessage(
          message,
          nativeTurn?.queryToken ?? queryToken,
        );
        if (nativeTurn?.inputs.settled) {
          this.#finishNativeTurn(query, { type: 'completed' });
        }
      }
      if (this.query === query) {
        const nativeTurn = this.#getNativeTurn(query);
        const nativeTurnToken = nativeTurn?.queryToken ?? queryToken;
        const error = new Error('Claude Code persistent query ended unexpectedly.');
        this.#detachCurrentQuery(query, true);
        this.sink.handleNativeEnd(nativeTurnToken);
        this.#finishNativeTurn(query, { type: 'failed', error });
      }
    } catch (error) {
      if (this.query === query) {
        const nativeTurn = this.#getNativeTurn(query);
        const nativeTurnToken = nativeTurn?.queryToken ?? queryToken;
        this.#detachCurrentQuery(query, true);
        this.sink.handleNativeFailure(error, nativeTurnToken);
        this.#finishNativeTurn(query, { type: 'failed', error });
      }
    }
  }

  async #closeCurrentQuery(): Promise<void> {
    const query = this.query;
    if (query) {
      this.#detachCurrentQuery(query, false);
      this.#finishNativeTurn(query, {
        type: 'failed',
        error: new Error('Claude Code persistent query was replaced.'),
      });
      await query.interrupt().catch(() => undefined);
    }
  }

  #getNativeTurn(query: Query): PersistentNativeTurn | null {
    return this.activeNativeTurn?.query === query
      ? this.activeNativeTurn
      : null;
  }

  #finishNativeTurn(
    query: Query,
    outcome: PersistentNativeTurnOutcome,
  ): void {
    const nativeTurn = this.#getNativeTurn(query);
    if (!nativeTurn) return;
    this.#turn = null;
    nativeTurn.settle(outcome);
  }

  #detachCurrentQuery(query: Query, endFollows: boolean): void {
    const live = this.#live;
    if (live?.query !== query) return;
    this.#connection = { phase: 'idle' };
    this.#closeLive(live, endFollows);
  }

  #closeLive(live: LiveQuery, endFollows: boolean): void {
    live.channel.close();
    live.abortController.abort();
    this.sink.handleNativeQueryClosed(live.query, { endFollows });
  }
}

export class ClaudeEphemeralExecutionStrategy
implements ClaudeExecutionStrategy {
  #turn:
    | { phase: 'idle' | 'disposed' }
    | { phase: 'opening'; controller: AbortController }
    | { phase: 'running'; controller: AbortController; query: Query } = { phase: 'idle' };
  // Serializes the whole call, including cleanup after the query stops accepting input.
  private turnBarrier: Promise<void> = Promise.resolve();

  constructor(private readonly sink: ClaudeExecutionStrategySink) {}

  async startTurn(
    request: ClaudeEncodedExecutionRequest,
    queryToken: number,
  ): Promise<void> {
    const turn = this.turnBarrier
      .catch(() => undefined)
      .then(() => this.#runTurn(request, queryToken));
    this.turnBarrier = turn;
    await turn;
  }

  async #runTurn(
    request: ClaudeEncodedExecutionRequest,
    queryToken: number,
  ): Promise<void> {
    if (this.#turn.phase === 'disposed') {
      throw new Error('Claude Code ephemeral strategy is disposed');
    }
    const abortController = request.options.abortController
      ?? new AbortController();
    const options: Options = {
      ...request.options,
      abortController,
    };
    const message = buildClaudeSDKUserMessage(
      request.prompt,
      this.sink.getProviderSessionId() ?? '',
      request.images,
    );
    const inputs = new ClaudeTurnInputs(message.uuid);
    this.sink.bindNativeTurnInputs(inputs, queryToken);
    const prompt = toSingleMessagePrompt(message);
    this.#turn = { phase: 'opening', controller: abortController };
    try {
      const agentQuery = await loadClaudeAgentQuery();
      abortController.signal.throwIfAborted();
      this.sink.assertModelAvailable(request.model);
      attachSessionTools(options, this.sink, abortController.signal);
      const query = agentQuery({ options, prompt });
      this.#turn = { phase: 'running', controller: abortController, query };
      this.sink.handleNativeQueryOpened(query);
      this.sink.markNativeTurnHandedOff(queryToken);
      for await (const message of query) {
        if (!this.#ownsTurn(abortController)) break;
        if (message.type === 'system' && message.subtype === 'init') {
          this.sink.publishCommands(query, { skills: message.skills });
          this.sink.publishCatalog(query);
        }
        if (message.type === 'system' && message.subtype === 'commands_changed') {
          this.sink.publishCommands(query, { commands: message.commands });
        }
        inputs.observe(message);
        await this.sink.handleNativeMessage(message, queryToken);
        if (message.type === 'result') break;
      }
    } catch (error) {
      if (this.#ownsTurn(abortController)) this.sink.handleNativeFailure(error, queryToken);
    } finally {
      if (this.#ownsTurn(abortController)) {
        if (this.#turn.phase === 'running') {
          this.sink.handleNativeQueryClosed(this.#turn.query, { endFollows: false });
        }
        this.#turn = { phase: 'idle' };
      }
      this.sink.releaseNativeTurnFence(queryToken);
    }
  }

  #ownsTurn(controller: AbortController): boolean {
    return 'controller' in this.#turn && this.#turn.controller === controller;
  }

  steerTurn(): boolean {
    // A single-message prompt closes native input after its first send.
    return false;
  }

  cancel(
    _queryToken: number | null,
    _nativeTurnHandedOff: boolean,
  ): void {
    if ('controller' in this.#turn) this.#turn.controller.abort();
    if (this.#turn.phase === 'running') void this.#turn.query.interrupt().catch(() => undefined);
  }

  getRewindQuery(): Query | null {
    return null;
  }

  ensureReadyForRewind(): Promise<Query | null> {
    return Promise.resolve(null);
  }

  async dispose(): Promise<void> {
    const turn = this.#turn;
    if (turn.phase === 'disposed') return;
    this.#turn = { phase: 'disposed' };
    if ('controller' in turn) turn.controller.abort();
    if (turn.phase === 'running') {
      this.sink.handleNativeQueryClosed(turn.query, { endFollows: false });
      await turn.query.interrupt().catch(() => undefined);
    }
    await this.turnBarrier.catch(() => undefined);
  }
}

async function* toSingleMessagePrompt(
  message: SDKUserMessage,
): AsyncGenerator<SDKUserMessage> {
  yield message;
}

function createPersistentNativeTurn(
  query: Query,
  queryToken: number,
  inputs: ClaudeTurnInputs,
): PersistentNativeTurn {
  let resolve!: (outcome: PersistentNativeTurnOutcome) => void;
  const completion = new Promise<PersistentNativeTurnOutcome>(
    (innerResolve) => {
      resolve = innerResolve;
    },
  );
  return {
    query,
    queryToken,
    inputs,
    completion,
    settle: resolve,
  };
}

/** Construct at query launch: an SDK server instance belongs to one transport. */
function attachSessionTools(options: Options, sink: ClaudeExecutionStrategySink, signal: AbortSignal): void {
  const handler = sink.getSessionToolHandler(signal);
  if (!handler) return;
  options.mcpServers = {
    ...options.mcpServers,
    [SESSION_TOOL_MCP_SERVER_NAME]: {
      type: 'sdk',
      name: SESSION_TOOL_MCP_SERVER_NAME,
      instance: createSessionToolMCPServer(handler) as unknown as McpServer,
      timeout: 60_000,
      // Supported by the pinned SDK runtime, but not yet by its public type.
      disableAutoBackground: true,
    } as NonNullable<Options['mcpServers']>[string],
  };
}
