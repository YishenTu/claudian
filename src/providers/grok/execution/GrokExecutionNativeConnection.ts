import {
  type ACPClientConnection,
  type ACPJSONRPCTransport,
  ACPNativeProcess,
} from '@/providers/acp';

import { normalizeGrokCommands } from '../normalization/grokCommandNormalization';
import {
  requestGrokInterjection,
  requestGrokRewind,
  requestGrokSessionFork,
} from '../runtime/GrokExtensionRequests';
import {
  GROK_SESSION_UPDATE_NOTIFICATION_METHODS,
  GROK_TASK_NOTIFICATION_METHODS,
  GROK_WRAPPED_SESSION_NOTIFICATION_METHOD,
  parseGrokSessionNotification,
} from '../runtime/GrokSessionNotifications';
import type {
  GrokExecutionNativeConnection,
  GrokExecutionNativeCreateOptions,
} from './GrokExecutionBackend';
import { parseGrokModelUpdateState } from './GrokSessionModelMetadata';

const GROK_EXTENSION_REQUEST_METHODS = [
  'x.ai/ask_user_question',
  '_x.ai/ask_user_question',
  'x.ai/exit_plan_mode',
  '_x.ai/exit_plan_mode',
] as const;

const GROK_EXTENSION_NOTIFICATION_METHODS = [
  'x.ai/yolo_mode_changed',
  '_x.ai/yolo_mode_changed',
] as const;

const GROK_MODEL_UPDATE_NOTIFICATION_METHODS = [
  'x.ai/models/update',
  '_x.ai/models/update',
] as const;

export class GrokExecutionNativeConnectionImpl
implements GrokExecutionNativeConnection {
  private readonly native: ACPNativeProcess;
  private readonly listeners = new Set<Parameters<GrokExecutionNativeConnection['onNotification']>[0]>();
  private readonly interjectionListeners = new Set<Parameters<NonNullable<GrokExecutionNativeConnection['onInterjection']>>[0]>();
  private readonly modeListeners = new Set<(mode: 'normal' | 'yolo') => void>();
  private readonly modelListeners = new Set<
    Parameters<NonNullable<GrokExecutionNativeConnection['onModelsChanged']>>[0]
  >();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: GrokExecutionNativeCreateOptions) {
    this.native = new ACPNativeProcess({
      launch: {
        args: options.args ?? ['agent', '--no-leader', 'stdio'],
        windowsVerbatimArguments: options.windowsVerbatimArguments,
        command: options.command,
        cwd: options.cwd,
        env: options.env,
      },
      version: options.version,
      delegate: {
        onSessionNotification: notification => this.notify(notification, 'standard'),
        requestPermission: request => options.requestPermission(request),
      },
    });
    for (const method of [
      ...GROK_SESSION_UPDATE_NOTIFICATION_METHODS,
      ...GROK_TASK_NOTIFICATION_METHODS,
      GROK_WRAPPED_SESSION_NOTIFICATION_METHOD,
    ]) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        const notification = parseGrokSessionNotification(method, params);
        if (notification) this.notify(notification, 'extension');
      }));
    }
    for (const method of ['x.ai/session/interjection', '_x.ai/session/interjection']) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        if (!isRecord(params) || typeof params.sessionId !== 'string') return;
        const notification = {
          sessionId: params.sessionId,
          ...(typeof params.interjectionId === 'string' ? { interjectionId: params.interjectionId } : {}),
        };
        for (const listener of this.interjectionListeners) listener(notification);
      }));
    }
    for (const method of GROK_EXTENSION_REQUEST_METHODS) {
      this.unsubscribers.push(this.transport.onRequest(
        method,
        params => options.requestExtension(method, params),
      ));
    }
    for (const method of ['x.ai/hooks/run', '_x.ai/hooks/run']) {
      // This client registers only plan-mode hooks. Always return a denial:
      // Grok fails open on callback errors, even during cancellation.
      this.unsubscribers.push(this.transport.onRequest(method, () => ({
        decision: 'deny',
        systemMessage: 'Plan mode is unavailable in Claudian. Continue in normal mode.',
      })));
    }
    for (const method of GROK_EXTENSION_NOTIFICATION_METHODS) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        if (!isRecord(params) || typeof params.yolo_mode !== 'boolean') return;
        const mode = params.yolo_mode ? 'yolo' : 'normal';
        for (const listener of this.modeListeners) listener(mode);
      }));
    }
    for (const method of GROK_MODEL_UPDATE_NOTIFICATION_METHODS) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        const models = parseGrokModelUpdateState(params);
        if (!models) return;
        for (const listener of this.modelListeners) listener(models);
      }));
    }
  }

  cancel(sessionId: string): void {
    this.connection.cancel({ sessionId });
  }

  async stopTask(sessionId: string, taskId: string): Promise<void> {
    await this.transport.request('_x.ai/task/kill', { sessionId, taskId });
  }

  async cancelSubagent(sessionId: string, subagentId: string): Promise<void> {
    await this.transport.request('_x.ai/subagent/cancel', { sessionId, subagentId });
  }

  removeQueuedPrompt(sessionId: string, promptId: string): void {
    this.transport.notify('_x.ai/queue/remove', { id: promptId, sessionId });
  }

  private get connection(): ACPClientConnection {
    return this.native.client;
  }

  private get transport(): ACPJSONRPCTransport {
    return this.native.transport;
  }

  flush(): Promise<void> {
    return this.native.flush();
  }

  fork: NonNullable<GrokExecutionNativeConnection['fork']> = request => (
    requestGrokSessionFork(this.transport, request)
  );

  async initialize(): Promise<void> {
    const response = await this.connection.initialize();
    const meta = isRecord(response.agentCapabilities) ? response.agentCapabilities._meta : undefined;
    const hooks = isRecord(meta) ? meta['x.ai/hooks'] : undefined;
    if (
      !isRecord(hooks)
      || !Array.isArray(hooks.blockingEvents)
      || !hooks.blockingEvents.includes('pre_tool_use')
      || !Array.isArray(hooks.decisions)
      || !hooks.decisions.includes('deny')
    ) {
      throw new Error('Grok Build does not support blocking tool hooks. Update Grok Build to the latest version.');
    }
  }

  isAlive(): boolean {
    return this.native.isAlive();
  }

  onClose(listener: (error?: Error) => void): () => void {
    return this.native.onClose(listener);
  }

  interject(
    request: Parameters<typeof requestGrokInterjection>[1],
    signal?: AbortSignal,
  ): Promise<void> {
    return requestGrokInterjection(this.transport, request, signal);
  }

  loadSession: GrokExecutionNativeConnection['loadSession'] = request => (
    this.connection.loadSession({ ...request, _meta: withPlanModeHooks(request._meta) })
  );

  loadSessionHistory: NonNullable<GrokExecutionNativeConnection['loadSessionHistory']> = request => (
    this.connection.loadSession(request)
  );

  async closeSession(sessionId: string): Promise<void> {
    await this.connection.closeSession({ sessionId });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.transport.request('_x.ai/session/delete', { sessionId });
  }

  async listCommands(
    cwd: string,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<GrokExecutionNativeConnection['listCommands']>>> {
    const response = await this.transport.request<{ commands?: unknown }>(
      '_x.ai/commands/list',
      { cwd },
      { signal, timeoutMs: 5_000 },
    );
    if (!Array.isArray(response.commands)) {
      throw new Error('Grok Build returned malformed command metadata.');
    }
    return normalizeGrokCommands(response.commands);
  }

  newSession: GrokExecutionNativeConnection['newSession'] = request => (
    this.connection.newSession({ ...request, _meta: withPlanModeHooks(request._meta) })
  );

  onNotification(
    listener: Parameters<GrokExecutionNativeConnection['onNotification']>[0],
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onInterjection(listener: Parameters<NonNullable<GrokExecutionNativeConnection['onInterjection']>>[0]): () => void {
    this.interjectionListeners.add(listener);
    return () => { this.interjectionListeners.delete(listener); };
  }

  onModeChanged(listener: (mode: 'normal' | 'yolo') => void): () => void {
    this.modeListeners.add(listener);
    return () => this.modeListeners.delete(listener);
  }

  onModelsChanged(
    listener: Parameters<NonNullable<GrokExecutionNativeConnection['onModelsChanged']>>[0],
  ): () => void {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  }

  prompt: GrokExecutionNativeConnection['prompt'] = request => (
    this.connection.prompt(request)
  );

  rewind: NonNullable<GrokExecutionNativeConnection['rewind']> = request => (
    requestGrokRewind(this.transport, request)
  );

  setMode: GrokExecutionNativeConnection['setMode'] = request => (
    this.connection.setMode(request)
  );

  setModel: GrokExecutionNativeConnection['setModel'] = request => (
    this.connection.setModel(request)
  );

  shutdown(): Promise<void> {
    return this.native.shutdown(() => {
      while (this.unsubscribers.length > 0) this.unsubscribers.pop()?.();
      this.listeners.clear();
      this.modeListeners.clear();
      this.interjectionListeners.clear();
      this.modelListeners.clear();
    });
  }

  private notify(
    notification: Parameters<Parameters<GrokExecutionNativeConnection['onNotification']>[0]>[0],
    source: 'extension' | 'standard',
  ): void {
    for (const listener of this.listeners) listener(notification, source);
  }
}

function withPlanModeHooks(meta: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return {
    ...meta,
    'x.ai/hooks': {
      PreToolUse: [{
        matcher: '^(enter_plan_mode|exit_plan_mode)$',
        hookCallbackIds: ['claudian-block-plan'],
      }],
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
