/**
 * The native dsh services Claudian's bundled compatibility plugin reaches, at each supported native version. Plugins run
 * in their own Node process, so this is plain ESM that test scripts and process fixtures import by file URL. Services the
 * plugin is not expected to use are not modeled and throw.
 *
 * - 0.2.1 declares tool presentation per scope with `tools.presentAs()`, reads turn boundaries through generic
 *   projections and ships `list_agents` as the `/list-agents` subpath entry.
 * - 0.2.2 selects presentation by mounting an executor plugin in the agent's scope, reads turn boundaries through the
 *   Agent service and registers `list_agents` with the subagent control plugin.
 * - 0.2.3-alpha.3 and 0.3.0-rc.1 expose native and PTC root registries. The first step captures its tools
 *   synchronously after running status, before a newly scheduled registry plugin activates.
 */
const registryModules = {
  '@deepseek-ai/dsh-tool-registry-native': {
    name: 'native-tool-registry',
    NativeToolRegistry: class { name = 'native-tool-registry'; },
  },
  '@deepseek-ai/dsh-tool-registry-ptc': {
    name: 'ptc-tool-registry',
    PtcToolRegistry: class {
      constructor(ctx, options) {
        this.ctx = ctx;
        this.name = options.name;
        // PtcCalls subscribes for the agent's lifetime, even while the root is unmounted.
        ctx.on('session/event', () => {});
      }
      mountRoot() { return this.ctx.tools.setRoot(this); }
    },
  },
};
const MODULES = {
  '0.2.1': { '@deepseek-ai/dsh-tool-subagent-control/list-agents': { name: 'list-agents' } },
  '0.2.2': {
    '@deepseek-ai/dsh-tool-executor-native': { name: 'native-tool-executor' },
    '@deepseek-ai/dsh-tool-executor-ptc': { name: 'ptc-tool-executor' },
  },
  '0.2.3-alpha.3': registryModules,
  '0.3.0-rc.1': registryModules,
};
const PRESENTATIONS = {
  '0.2.1': { direct: 'native', code: 'both' },
  '0.2.2': { direct: 'native-tool-executor', code: 'ptc-tool-executor' },
  '0.2.3-alpha.3': { direct: 'native-tool-registry', code: 'run_code' },
  '0.3.0-rc.1': { direct: 'native-tool-registry', code: 'run_code' },
};

const unmodeled = name => () => { throw new Error(`Native fixture does not model ${name}.`); };

export function createNativePluginHost(version) {
  if (!Object.hasOwn(MODULES, version)) throw new Error(`Unsupported native fixture version ${version}.`);
  const scoped = version === '0.2.1';
  const registries = MODULES[version] === registryModules;
  const listeners = {};
  const pendingPlugins = [];
  const sections = [];
  /** Plugins mounted in the preset's own scope. */
  const mounted = [];
  /** Per-agent presentation and tool-policy declarations, in order. */
  const log = [];
  const turns = new Map();
  const turnBoundary = session => ({ lastTurn: turns.get(session.id) });
  const ctx = {
    effect: execute => execute(),
    on: (name, listener) => { (listeners[name] ??= []).push(listener); return () => {}; },
    systemPrompt: { section: section => { sections.push(section); return () => {}; }, getSectionOrder: name => name },
    sessionProjections: { stateOf: scoped ? (session, key) => key === 'turnBoundary' ? turnBoundary(session) : undefined : unmodeled('deprecated stateOf') },
    agents: scoped ? {} : { turnBoundaryOf: turnBoundary },
    tools: scoped ? { presentAs: unmodeled('preset-scope presentAs') }
      : registries ? { setRoot: unmodeled('preset-scope setRoot') } : {},
    loader: {
      import: async specifier => {
        const module = MODULES[version][specifier];
        if (module) return module;
        throw Object.assign(new Error(`Package subpath is not defined by exports: ${specifier}`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
      },
    },
    plugin: module => { mounted.push(module.name); return { dispose: unmodeled('disposing a preset plugin') }; },
  };
  const agent = (id, { parent } = {}) => {
    const tools = { restrict: ({ allow }) => { log.push(`${id} allow ${allow.join(',')}`); } };
    let current;
    const present = name => {
      current = name;
      log.push(`${id} present ${name}`);
      return () => { current = undefined; log.push(`${id} dispose ${name}`); };
    };
    if (scoped) tools.presentAs = present;
    if (registries) tools.setRoot = registry => present(registry.name);
    const plugin = module => {
      const activate = () => present(module.name === 'ptc-tool-registry' ? 'run_code' : module.name);
      if (!registries) return { dispose: activate() };
      let dispose;
      pendingPlugins.push(() => { dispose = activate(); });
      return { dispose: () => pendingPlugins.push(dispose) };
    };
    return {
      id,
      captureTools: () => current,
      session: { id, header: { id, ...(parent ? { parentSession: parent } : {}) } },
      ctx: scoped ? { tools } : {
        tools, plugin,
        on(name, listener) { log.push(`${id} observe ${name}`); return ctx.on(name, listener); },
      },
    };
  };
  return {
    ctx, sections, mounted, log, agent,
    /** Each plugin's apply result, which Cordis accepts only as a disposer or nothing. */
    apply: async (plugin, config) => {
      const result = await plugin.apply(ctx, config);
      if (result !== undefined && typeof result !== 'function') throw new Error(`Invalid Cordis effect: ${JSON.stringify(result)}`);
    },
    emit: (name, payload) => {
      for (const listener of listeners[name] ?? []) listener(payload);
      // The first step sees the current registry before deferred plugin changes take effect.
      if (name === 'agent/status' && payload.status === 'running') {
        log.push(`${payload.agent.id} captured ${payload.agent.captureTools()}`);
      }
      for (const apply of pendingPlugins.splice(0)) apply();
    },
    setTurn: (sessionId, turn) => { turns.set(sessionId, turn); },
    /** Presentation labels this version records for direct tools and for code mode. */
    presentation: PRESENTATIONS[version],
  };
}
