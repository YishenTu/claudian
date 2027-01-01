import type { ProviderSessionToolPort } from '@/core/execution';
import type { TargetLaunchSpec } from '@/core/process/execution-target/types';
import type { CodexAppServerConnection } from '@/providers/codex/runtime/CodexAppServerRuntime';
import { CodexDynamicToolRegistry } from '@/providers/codex/runtime/CodexDynamicToolRegistry';
import type { CodexRPCTransport } from '@/providers/codex/runtime/CodexRPCTransport';
import type { CodexRuntimeContext } from '@/providers/codex/runtime/CodexRuntimeContext';
import { createCodexSessionTools } from '@/providers/codex/runtime/CodexSessionTools';
import type { CodexThreadObserver, CodexThreadScope } from '@/providers/codex/runtime/CodexThreadScope';
import { createCodexWorkspaceDependencyTool } from '@/providers/codex/runtime/CodexWorkspaceDependencyTool';

export interface CodexSessionConnectionHost {
  readonly workingDirectory: string;
  /** Routes the attached thread scope's native traffic. */
  readonly observer: CodexThreadObserver;
  /** The attached app-server generation exited on its own. */
  onExit(): void;
  /** The attached generation stopped accepting new work and may be releasable. */
  onRetired(): void;
  /** The attachment is gone; state scoped to it (loaded threads, tools) is invalid. */
  onRelease(): void;
}

/**
 * One session's attachment to a generation of the provider-owned shared
 * app-server: its thread scope, client-hosted dynamic tools, and path mapping.
 * The runtime owns the process; releasing detaches the scope, never the server.
 */
interface Attachment {
  readonly connection: CodexAppServerConnection;
  readonly scope: CodexThreadScope;
  readonly runtimeContext: CodexRuntimeContext;
  readonly detachListeners: () => void;
  readonly tools: CodexDynamicToolRegistry;
}

export class CodexSessionConnection {
  #state:
    | { phase: 'detached' }
    | { phase: 'attached'; attachment: Attachment }
    | { phase: 'releasing'; pending: Promise<void> } = { phase: 'detached' };

  get #attachment(): Attachment | null {
    return this.#state.phase === 'attached' ? this.#state.attachment : null;
  }

  constructor(
    private readonly host: CodexSessionConnectionHost,
    private readonly sessionTools?: ProviderSessionToolPort,
  ) {}

  get transport(): CodexRPCTransport | null {
    return this.#attachment?.connection.transport ?? null;
  }

  // Codex 0.124 added both strict turn grants and thread/approveGuardianDeniedAction.
  get supportsReviewGrants(): boolean {
    return this.#atLeastMinorVersion(124);
  }

  // Earlier versions queue an idle grant in memory until the next turn.
  get persistsIdleReviewGrants(): boolean {
    return this.#atLeastMinorVersion(136);
  }

  // Codex 0.143 added multi_agent_mode_hint_text. Earlier versions reject unknown feature keys.
  get supportsMultiAgentModeHint(): boolean {
    return this.#atLeastMinorVersion(143);
  }

  #atLeastMinorVersion(minor: number): boolean {
    const agent = this.#attachment?.runtimeContext.initializeResult.userAgent ?? '';
    const version = /^\S+?\/(\d+)\.(\d+)\.\d+/.exec(agent);
    return !!version && (Number(version[1]) > 0 || Number(version[2]) >= minor);
  }

  get scope(): CodexThreadScope | null {
    return this.#attachment?.scope ?? null;
  }

  get dynamicToolRegistry(): CodexDynamicToolRegistry {
    const attachment = this.#attachment;
    if (!attachment) throw new Error('Codex thread scope is detached.');
    return attachment.tools;
  }

  get launchSpec(): TargetLaunchSpec | undefined {
    return this.#attachment?.connection.launchSpec;
  }

  get pathMapper(): TargetLaunchSpec['pathMapper'] | undefined {
    return this.launchSpec?.pathMapper;
  }

  get sessionsDirHost(): string | null | undefined {
    return this.#attachment?.runtimeContext.sessionsDirHost;
  }

  get hasBackgroundWork(): boolean {
    return this.#attachment?.scope.hasBackgroundWork ?? false;
  }

  isAttachedTo(connection: CodexAppServerConnection): boolean {
    return this.#attachment?.connection === connection;
  }

  /** Attached to a live generation whose threads still own native work. */
  isDraining(): boolean {
    const attachment = this.#attachment;
    return Boolean(attachment?.connection.isAlive() && attachment.scope.hasWork);
  }

  /** Attached to a retired generation that no longer owns native work. */
  isReleasable(): boolean {
    const attachment = this.#attachment;
    return Boolean(attachment?.connection.isRetired() && !attachment.scope.hasWork);
  }

  /** Settles an in-flight detachment before another attachment may start. */
  async settleRelease(): Promise<void> {
    if (this.#state.phase === 'releasing') await this.#state.pending;
  }

  /**
   * Attaches to an initialized generation. The caller keeps its acquisition
   * lease until this resolves; the thread scope retains its own.
   */
  async attach(connection: CodexAppServerConnection): Promise<CodexDynamicToolRegistry> {
    const runtimeContext = await connection.initialized;
    const tools = new CodexDynamicToolRegistry();
    tools.register(createCodexWorkspaceDependencyTool(runtimeContext));
    if (this.sessionTools) {
      for (const tool of createCodexSessionTools(this.sessionTools)) tools.register(tool);
    }
    const scope = connection.createThreadScope(this.host.observer);
    const offExit = connection.onExit(() => {
      if (this.#attachment?.connection === connection) this.host.onExit();
    });
    const offRetire = connection.onRetired(() => this.host.onRetired());
    this.#state = {
      phase: 'attached',
      attachment: { connection, detachListeners: () => { offExit(); offRetire(); }, runtimeContext, scope, tools },
    };
    return tools;
  }

  /** Detaches the thread scope; it keeps native cleanup ownership until closure. */
  release(): Promise<void> {
    if (this.#state.phase === 'releasing') return this.#state.pending;
    const attachment = this.#attachment;
    this.#state = { phase: 'detached' };
    attachment?.detachListeners();
    this.host.onRelease();
    const pending = attachment?.scope.detach() ?? Promise.resolve();
    this.#state = { phase: 'releasing', pending };
    const clear = () => {
      if (this.#state.phase === 'releasing' && this.#state.pending === pending) this.#state = { phase: 'detached' };
    };
    void pending.then(clear, clear);
    return pending;
  }

  /** The vault directory as the app-server sees it. */
  targetWorkingDirectory(): string {
    const launchSpec = this.launchSpec;
    if (!launchSpec) return this.host.workingDirectory;
    return launchSpec.pathMapper.toTargetPath(this.host.workingDirectory) ?? launchSpec.targetCwd;
  }

  toTargetPath(hostPath: string | null): string | null {
    if (!hostPath) return null;
    return this.pathMapper?.toTargetPath(hostPath) ?? hostPath;
  }

  toHostPath(targetPath: string | null | undefined): string | null {
    if (!targetPath) return null;
    return this.pathMapper?.toHostPath(targetPath) ?? targetPath;
  }
}
