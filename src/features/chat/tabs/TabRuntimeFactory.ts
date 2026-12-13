import type {
  PublishedTabRuntimeRef,
  TabRuntimeCleanup,
  TabRuntimeControllerBundle,
  TabRuntimeCore,
  TabRuntimeFactoryOptions,
} from '@/features/chat/tabs/runtime/TabRuntimeConstruction';
import { buildTabRuntimeControllers } from '@/features/chat/tabs/runtime/TabRuntimeControllers';
import { buildTabRuntimeCore } from '@/features/chat/tabs/runtime/TabRuntimeCore';
import { buildTabRuntimeInputBindings } from '@/features/chat/tabs/runtime/TabRuntimeInputBindings';
import { buildTabRuntimePorts } from '@/features/chat/tabs/runtime/TabRuntimePorts';
import { buildTabRuntimeUI } from '@/features/chat/tabs/runtime/TabRuntimeUI';
import {
  registerTabRuntimeResourceOwner,
  type TabRuntimeCleanupFailure,
  type TabRuntimeResourceOwner,
} from '@/features/chat/tabs/TabLifecycle';
import { applyProviderUIGating, refreshTabProviderUI } from '@/features/chat/tabs/tabProviderUI';
import type { AssembledTabRuntime, TabUIComponents } from '@/features/chat/tabs/types';

/** The factory is the only public entry to runtime construction, including its option type. */
export type { TabRuntimeFactoryOptions };

interface CleanupEntry {
  readonly cleanup: TabRuntimeCleanup;
  readonly resource: string;
}

class RuntimeResourceOwner implements TabRuntimeResourceOwner {
  private state:
    | { phase: 'assembling' | 'sealed'; entries: CleanupEntry[] }
    | { phase: 'disposing'; promise: Promise<readonly TabRuntimeCleanupFailure[]> }
    = { phase: 'assembling', entries: [] };

  register(resource: string, cleanup: TabRuntimeCleanup): void {
    if (this.state.phase !== 'assembling') {
      throw new Error(`Cannot acquire ${resource} after tab runtime assembly`);
    }
    this.state.entries.push({ cleanup, resource });
  }

  seal(): void {
    if (this.state.phase === 'assembling') this.state.phase = 'sealed';
  }

  dispose(): Promise<readonly TabRuntimeCleanupFailure[]> {
    if (this.state.phase === 'disposing') return this.state.promise;
    this.seal();
    const promise = this.#disposeEntries(this.state.entries.splice(0));
    this.state = { phase: 'disposing', promise };
    return promise;
  }

  async #disposeEntries(entries: CleanupEntry[]): Promise<readonly TabRuntimeCleanupFailure[]> {
    const failures: TabRuntimeCleanupFailure[] = [];
    for (const entry of entries.reverse()) {
      try {
        await entry.cleanup();
      } catch (error) {
        failures.push({ error, resource: entry.resource });
      }
    }
    return failures;
  }
}

export class TabRuntimeConstructionError extends Error {
  readonly rollbackFailures: readonly TabRuntimeCleanupFailure[];

  constructor(cause: unknown, rollbackFailures: readonly TabRuntimeCleanupFailure[]) {
    const resources = rollbackFailures.map(failure => failure.resource).join(', ');
    super(`Tab runtime construction failed and rollback also failed: ${resources}`, { cause });
    this.name = 'TabRuntimeConstructionError';
    this.rollbackFailures = rollbackFailures;
  }
}

function createPublishedTabRuntimeRef(): PublishedTabRuntimeRef {
  let publishedRuntime: AssembledTabRuntime | null = null;
  return {
    requirePublished: () => {
      if (!publishedRuntime) {
        throw new Error('Tab runtime callback invoked before assembly completed');
      }
      return publishedRuntime;
    },
    current: () => publishedRuntime,
    publish: (runtime) => {
      if (publishedRuntime) {
        throw new Error('Tab runtime was published more than once');
      }
      publishedRuntime = runtime;
    },
  };
}

function composeTabRuntime(
  core: TabRuntimeCore,
  ui: TabUIComponents,
  controllerBundle: TabRuntimeControllerBundle,
): AssembledTabRuntime {
  const ports = buildTabRuntimePorts(core.dom, ui, controllerBundle, () => runtime);
  const runtime: AssembledTabRuntime = {
    session: core.session,
    get id() {
      return core.id;
    },
    get lifecycleState() {
      return core.lifecycleState;
    },
    get hydrationState() {
      return core.hydrationState;
    },
    get draftModel() {
      return core.draftModel;
    },
    get label() {
      return core.session.label ?? undefined;
    },
    get providerId() {
      return core.providerId;
    },
    get conversationId() {
      return core.conversationId;
    },
    executionCoordinator: core.executionCoordinator,
    providerCatalogResolver: core.providerCatalogResolver,
    captureReviewableSettlement: core.captureReviewableSettlement,
    state: core.state,
    controllers: controllerBundle.controllers,
    services: core.services,
    ui,
    dom: core.dom,
    renderer: controllerBundle.renderer,
    ...ports,
  };
  return runtime;
}

function assembleTabRuntime(
  options: TabRuntimeFactoryOptions,
  resourceOwner: RuntimeResourceOwner,
): AssembledTabRuntime {
  const context = {
    ...options,
    registerCleanup: (resource: string, cleanup: TabRuntimeCleanup) => resourceOwner.register(resource, cleanup),
  };
  const runtimeRef = createPublishedTabRuntimeRef();
  const core = buildTabRuntimeCore(context);
  const ui = buildTabRuntimeUI(core, context, runtimeRef);
  const controllerBundle = buildTabRuntimeControllers(core, ui, context, runtimeRef);
  buildTabRuntimeInputBindings(core, ui, controllerBundle.controllers, context, runtimeRef);
  const runtime = composeTabRuntime(core, ui, controllerBundle);
  registerTabRuntimeResourceOwner(runtime, resourceOwner);
  runtimeRef.publish(runtime);
  core.session.runtime.model.attach(controllerBundle.presentation);
  resourceOwner.register('tab session presentation', () => core.session.runtime.peekModel?.detach(controllerBundle.presentation));

  refreshTabProviderUI(runtime);
  applyProviderUIGating(runtime, options.plugin);
  return runtime;
}

/** Creates a structurally complete tab runtime or rolls back every acquired resource. */
export async function createTabRuntime(
  options: TabRuntimeFactoryOptions,
): Promise<AssembledTabRuntime> {
  const conversationId = options.initialState ? options.initialState.conversationId : options.conversation?.id;
  // A cached session whose native history changed elsewhere is dropped first, so this tab loads it fresh.
  // Without one to check, assembly stays synchronous up to its attachment reservation.
  const revalidation = conversationId ? options.plugin.sessionRuntimes.revalidate(conversationId) : null;
  if (revalidation) await revalidation;
  const resourceOwner = new RuntimeResourceOwner();

  try {
    const runtime = assembleTabRuntime(options, resourceOwner);
    resourceOwner.seal();
    return runtime;
  } catch (error) {
    const rollbackFailures = await resourceOwner.dispose();
    if (rollbackFailures.length > 0) {
      throw new TabRuntimeConstructionError(error, rollbackFailures);
    }
    throw error;
  }
}
