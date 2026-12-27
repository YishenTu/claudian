/**
 * Static native plugins, bundled as text and written beside the launch patch. They import only Node
 * built-ins. Prompts never appear in code: each native session reads its own prompt file once per turn, and chat agents
 * read the code-mode file at creation and at each turn start.
 */
export const DEEPSEEK_COMPATIBILITY_SOURCE = String.raw`
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'claudian-compatibility';
export const inject = ['systemPrompt', 'tools', 'sessionProjections', 'agents', 'loader'];

export function apply(ctx, config) {
  if (typeof config?.promptDirectory !== 'string' || !config.promptDirectory) {
    throw new TypeError('Claudian compatibility requires a prompt directory.');
  }
  // Claudian writes one prompt per claimed native session. A session without its own (a subagent) runs on its parent's,
  // and every session keeps the prompt its current turn started with.
  const own = id => {
    try { return readFileSync(join(config.promptDirectory, createHash('sha256').update(id).digest('hex') + '.txt'), 'utf8'); }
    catch { return undefined; }
  };
  const turnPrompts = new Map();
  const prompt = context => {
    const session = context?.agent?.session;
    if (!session) return '';
    // dsh 0.2.2 deprecates the generic projection read in favour of the owning Agent service.
    const turn = (typeof ctx.agents.turnBoundaryOf === 'function' ? ctx.agents.turnBoundaryOf(session)
      : ctx.sessionProjections.stateOf(session, 'turnBoundary'))?.lastTurn;
    const current = turnPrompts.get(session.id);
    if (current && turn !== undefined && current.turn === turn) return current.text;
    const parent = session.header?.parentSession;
    const text = own(session.id) ?? (parent === undefined ? undefined : turnPrompts.get(parent)?.text) ?? '';
    turnPrompts.set(session.id, { turn, text });
    return text;
  };
  for (const [name, order, text] of [
    ['deployment:persona-prefix', 'DEPLOYMENT_PERSONA_PREFIX', prompt],
    ['deployment:persona-suffix', 'DEPLOYMENT_PERSONA_SUFFIX', ''],
    ['harness:identity', 'HARNESS_IDENTITY', ''],
    ['harness:source', 'HARNESS_SOURCE', ''],
    ['app:web-surface', 'WEB_SURFACE', ''],
    ['ui:deliverable-file-references', 'DELIVERABLE_FILE_REFERENCES', ''],
  ]) {
    ctx.effect(() => ctx.systemPrompt.section({
      name, order: ctx.systemPrompt.getSectionOrder(order), text,
      interpolate: false, complete: false,
    }), 'claudian.compatibility.section()');
  }
  // Cordis accepts only a disposer or nothing as the resolved result.
  return Promise.all([
    config.listAgents === true && mountListAgents(ctx),
    config.readOnlySkills === true && mountReadOnlySkills(ctx),
    presentTools(ctx, config),
  ]).then(() => undefined);
}

// Native publishes a skill catalog even when the skill tool is hidden. Filter only the built-in
// reminder after native resolves project overrides. A name exclusion also disables explicit /skill loads.
async function mountReadOnlySkills(ctx) {
  const tool = await ctx.loader.import('@deepseek-ai/dsh-tool-skill');
  ctx.inject(['skills'], scope => {
    const skills = scope.skills;
    const local = scope.isolate('skills');
    local.provide('skills', {
      get: skills.get.bind(skills),
      list: skills.list.bind(skills),
      async snapshot(options) {
        const catalog = await skills.snapshot(options);
        return { ...catalog, skills: catalog.skills.filter(skill => skill.provider !== 'dsh-cua' || skill.name !== 'computer-use') };
      },
    });
    local.plugin(tool);
  });
}

// dsh 0.2.2 registers list_agents with the subagent control plugin; 0.2.1 ships it as a separate entry.
async function mountListAgents(ctx) {
  const listAgents = await ctx.loader.import('@deepseek-ai/dsh-tool-subagent-control/list-agents').catch(error => {
    if (error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return undefined;
    throw error;
  });
  if (listAgents) ctx.plugin(listAgents);
}

// The first step captures tools immediately after running status, before a new registry plugin can
// activate. Mount roots synchronously. Older releases use scoped executors or presentAs().
async function loadToolPresenter(ctx, allow) {
  if (typeof ctx.tools.presentAs === 'function') return scope => mode => scope.tools.presentAs(mode);
  const registry = typeof ctx.tools.setRoot === 'function';
  const prefix = registry ? '@deepseek-ai/dsh-tool-registry-' : '@deepseek-ai/dsh-tool-executor-';
  const [native, ptc] = await Promise.all(['native', 'ptc'].map(name => ctx.loader.import(prefix + name)));
  if (!registry) return scope => mode => scope.plugin(mode === 'native' ? native : ptc).dispose;
  // restrict() masks inherited tools only. On registry-based releases, Computer Use registers directly on each agent.
  // Apply the same auxiliary policy to the root used for both model declarations and dispatch.
  const DirectTools = allow === undefined ? native.NativeToolRegistry : class extends native.NativeToolRegistry {
    get(name, scope) { return allow.includes(name) ? super.get(name, scope) : undefined; }
    getAll(scope) { return super.getAll(scope).filter(tool => allow.includes(tool.name)); }
  };
  return scope => {
    // PTC listeners live on the agent scope, so remount the same registry on each return to code mode.
    let code;
    return mode => {
      if (mode === 'native') return scope.tools.setRoot(new DirectTools());
      code ??= new ptc.PtcToolRegistry(scope, { name: 'run_code', host: 'bound' });
      return code.mountRoot();
    };
  };
}

async function presentTools(ctx, config) {
  const createPresenter = await loadToolPresenter(ctx, config.allow);
  const declared = new WeakMap();
  const present = (agent, mode) => {
    const current = declared.get(agent);
    if (current?.mode === mode) return;
    const mount = current?.mount ?? createPresenter(agent.ctx);
    current?.dispose();
    declared.set(agent, { mode, mount, dispose: mount(mode) });
  };
  if (config.allow !== undefined) {
    // Native registers Computer Use instructions separately from the tool, in the agent's own scope.
    ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const prompt = await next();
      prompt.sections = prompt.sections.filter(section => section.name !== 'computer-use:dsh-cua');
      return prompt;
    });
    ctx.on('agent/created', ({ agent }) => {
      present(agent, 'native');
      agent.ctx.tools.restrict({ allow: config.allow });
    });
    return;
  }
  const preference = () => {
    try { return readFileSync(config.codeModeFile, 'utf8') === 'both' ? 'both' : 'native'; } catch { return 'native'; }
  };
  ctx.on('agent/created', ({ agent }) => present(agent, preference()));
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'running') present(agent, preference()); });
}
`;

/** Registers only Claudian's session tools; the Host owns routing and the execution session owns policy/lifetime. */
export const DEEPSEEK_SESSIONS_SOURCE = String.raw`
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

export const name = 'claudian-sessions';
export const inject = ['tools', 'loader'];

export async function apply(ctx, config) {
  if (typeof config?.endpointFile !== 'string' || !Array.isArray(config.tools)) {
    throw new TypeError('Claudian sessions requires an endpoint file and tool specs.');
  }
  const { defineTool } = await ctx.loader.import('@deepseek-ai/dsh-tools');
  for (const spec of config.tools) {
    ctx.tools.register(defineTool({
      name: spec.name,
      description: spec.description,
      parameters: Object.fromEntries(Object.entries(spec.inputSchema.properties).map(([key, value]) =>
        [key, { ...value, ...(spec.inputSchema.required?.includes(key) ? { required: true } : {}) }])),
      // Mailbox admission answers immediately; there is no wait for the recipient's turn.
      timeoutMs: 60_000,
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          text: { type: 'string', required: true }, isError: { type: 'boolean', required: true },
        } },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        exec.signal.throwIfAborted();
        const callerNativeId = exec.agent?.id;
        if (typeof callerNativeId !== 'string' || !callerNativeId) throw new Error('Unbound Claudian session tool caller.');
        // Read on every call: an endpoint replacement never restarts the shared native Host.
        const route = JSON.parse(await readFile(config.endpointFile, 'utf8'));
        if (typeof route.url !== 'string' || typeof route.routeId !== 'string') throw new Error('Claudian session tools are unavailable.');
        const body = { tool: spec.name, args, callerNativeId };
        let result;
        if (process.env.CLAUDIAN_DEEPSEEK_SESSION_RELAY) {
          const descriptor = JSON.parse(process.env.CLAUDIAN_DEEPSEEK_SESSION_RELAY);
          // The endpoint file remains authoritative, including after an atomic route replacement.
          result = await callRelay({ ...descriptor, env: { ...descriptor.env,
            CLAUDIAN_SESSION_TOOL_URL: route.url, CLAUDIAN_SESSION_TOOL_ROUTE: route.routeId,
          } }, body, exec.signal);
        } else {
          const response = await fetch(route.url, {
            method: 'POST', headers: { 'Content-Type': 'application/json', [config.routeHeader]: route.routeId },
            body: JSON.stringify(body), signal: exec.signal,
          });
          if (!response.ok) throw new Error('Claudian session tool endpoint returned HTTP ' + response.status);
          result = await response.json();
        }
        if (typeof result?.text !== 'string' || typeof result?.isError !== 'boolean') throw new Error('Invalid Claudian session tool result.');
        if (result.isError) throw new Error(result.text);
        return result;
      },
    }));
  }
}

function callRelay(descriptor, body, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(descriptor.command, descriptor.args, {
      env: { ...process.env, ...descriptor.env }, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const finish = (error, result) => {
      if (output === null) return;
      output = null;
      signal.removeEventListener('abort', abort);
      // EOF cancels the relay's pending HTTP call. Keep stdin open until response, abort or exit.
      child.stdin.end();
      if (error) reject(error); else resolve(result);
    };
    const abort = () => finish(new Error('Claudian session tool cancelled.'));
    child.on('error', () => finish(new Error('Could not start the WSL session tool relay. Check Windows PowerShell interop.')));
    child.stdin.on('error', () => finish(new Error('WSL session tool relay input closed.')));
    child.on('close', () => finish(new Error('WSL session tool relay exited without a response.')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (output === null) return;
      output += chunk;
      const newline = output.indexOf('\n');
      if (newline < 0) return;
      try { finish(undefined, JSON.parse(output.slice(0, newline))); }
      catch { finish(new Error('Invalid WSL session tool relay response.')); }
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    else child.stdin.write(JSON.stringify(body) + '\n');
  });
}

`;

/**
 * Claudian keeps the Host's stdin open for its whole lifetime; EOF means the owner is gone. Native runProfile's SIGTERM
 * listener runs its bounded interrupt, which a delivered signal never reaches on Windows (TerminateProcess), so it is
 * emitted in-process, once: a second interrupt forces exit.
 */
export const DEEPSEEK_LIFECYCLE_SOURCE = String.raw`
export const name = 'claudian-lifecycle';

export function apply() {
  let ended = false;
  const exit = () => {
    if (ended) return;
    ended = true;
    if (process.listenerCount('SIGTERM') > 0) process.emit('SIGTERM'); else process.exit(0);
  };
  process.stdin.on('end', exit).on('error', exit).resume();
}
`;

/** Native session ids with this prefix live only in the Host process; Claudian chooses them for ephemeral roots. */
export const DEEPSEEK_EPHEMERAL_PREFIX = 'claudian-ephemeral-';

/**
 * Keeps ephemeral sessions in Host memory. It decorates the mounted persistence backend through its public seam, so
 * every other session stays native. Ephemeral: a prefixed id, a fork that claims a Claudian-offered token for its parent
 * and checkpoint, and every child of an ephemeral session. Durable stores that index sessions (projection cache,
 * workspace membership, archive and pin sets) never record one. Attachments, image caches and oversized tool output use
 * Claudian's launch directory, removed with the Host. The ready file tells Claudian every guard is in place.
 */
export const DEEPSEEK_EPHEMERAL_SOURCE = String.raw`
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const name = 'claudian-ephemeral';
export const inject = ['sessionPersistence'];

const PREFIX = '${DEEPSEEK_EPHEMERAL_PREFIX}';

class MemoryHandle {
  #closed = false;
  constructor(entry, access) { this.entry = entry; this.access = access; }
  get id() { return this.entry.header.id; }
  get header() { return this.entry.header; }
  get inheritedEventCount() { return this.entry.inheritedEventCount; }
  #open() { if (this.#closed) throw new Error('Ephemeral session "' + this.id + '" handle is closed.'); }
  async read(offset = 0, length) {
    this.#open();
    const end = length === undefined ? undefined : offset + length;
    return { eventState: 'detached', events: this.entry.events.slice(offset, end).map(event => structuredClone(event)) };
  }
  async append(events) {
    this.#open();
    if (this.access !== 'write') throw new Error('Ephemeral session "' + this.id + '" handle is read-only.');
    this.entry.add(events);
  }
  async flush() { this.#open(); }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    if (this.entry.writer === this) this.entry.writer = undefined;
  }
  async [Symbol.asyncDispose]() { await this.close(); }
}

class MemoryEntry {
  writer = undefined;
  events = [];
  constructor(header, inheritedEventCount) { this.header = header; this.inheritedEventCount = inheritedEventCount; }
  // A fork's log starts with its inherited seed at seq 0. Handle appends and live events overlap; the log stays
  // contiguous by seq.
  add(events) {
    for (const event of events) {
      const next = this.events.length;
      if (event.seq < next) continue;
      if (event.seq > next) throw new Error('Ephemeral session "' + this.header.id + '" expected event ' + next + ', got ' + event.seq + '.');
      this.events.push(structuredClone(event));
    }
  }
}

export function apply(ctx, config) {
  if (!['stateFile', 'readyFile', 'spillRoot', 'attachmentRoot'].every(key => typeof config?.[key] === 'string' && config[key])) {
    throw new TypeError('Claudian ephemeral sessions require state, readiness, spill and attachment paths.');
  }
  const ready = { persistence: false, forkGuard: false, projectionGuard: false, workspaceGuard: false, spillGuard: false, attachmentGuard: false };
  const report = () => {
    const temporary = config.readyFile + '.tmp';
    writeFileSync(temporary, JSON.stringify(ready), { mode: 0o600 });
    // Windows refuses a replacement while a reader or scanner briefly holds the file; apply is synchronous.
    for (let attempt = 1; ; attempt++) {
      try { renameSync(temporary, config.readyFile); return; } catch (error) {
        if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt);
      }
    }
  };
  const memory = new Map();
  const claimed = new Set();
  // Claudian owns the state file and offers one token per fork; this process only remembers which it claimed.
  const claimFork = (parent, inheritedEventCount) => {
    let forks;
    try { forks = JSON.parse(readFileSync(config.stateFile, 'utf8')).forks; } catch { return false; }
    const offer = Array.isArray(forks) && forks.find(fork => fork.parent === parent && fork.atSeq + 1 === inheritedEventCount && !claimed.has(fork.token));
    if (!offer) return false;
    claimed.add(offer.token);
    return true;
  };
  // dsh 0.2.1 names a fork's source in its header; 0.2.2 omits it for ordinary forks, so session/fork scopes its source.
  const forking = new AsyncLocalStorage();
  const isEphemeral = (header, inheritedEventCount) => {
    if (header.id.startsWith(PREFIX)) return true;
    const parent = header.parentSession ?? forking.getStore();
    return parent !== undefined && (memory.has(parent) || (header.origin === undefined && claimFork(parent, inheritedEventCount)));
  };

  const backend = ctx.get('sessionPersistence');
  const original = { create: backend.create, open: backend.open, stat: backend.stat };
  Object.assign(backend, {
    async create(header, options) {
      if (!isEphemeral(header, options?.inheritedEventCount ?? 0)) return original.create.call(backend, header, options);
      options?.signal?.throwIfAborted();
      if (memory.has(header.id)) throw new Error('Ephemeral session "' + header.id + '" already exists.');
      const entry = new MemoryEntry(structuredClone(header), options?.inheritedEventCount ?? 0);
      // dsh 0.3 supplies the entire seed. In 0.4 only the marker and any synthetic closers follow the parent cut.
      const source = options?.parentSource;
      if (source?.events) entry.add(source.events);
      else if (source) {
        // Observe live or cold history without taking the parent's writer. A running parent may already be ahead.
        const parent = await ctx.get('sessionQuery').observeSession(source.sessionId, { projectionMode: 'none', signal: options.signal });
        try { entry.add(await parent.data.readEvents(0, source.endSeq)); }
        finally { parent[Symbol.dispose](); }
        entry.add(source.continuation);
      }
      memory.set(header.id, entry);
      return entry.writer = new MemoryHandle(entry, 'write');
    },
    async open(id, access, options) {
      const entry = memory.get(id);
      if (!entry) return original.open.call(backend, id, access, options);
      if (access !== 'write') return new MemoryHandle(entry, 'read');
      if (entry.writer) throw new Error('Ephemeral session "' + id + '" is already owned.');
      return entry.writer = new MemoryHandle(entry, 'write');
    },
    async stat(id, options) {
      const entry = memory.get(id);
      if (!entry) return original.stat.call(backend, id, options);
      return { header: entry.header, revision: 'memory:' + entry.events.length, eventCount: entry.events.length };
    },
  });
  ctx.effect(() => () => { Object.assign(backend, original); }, 'claudian.ephemeral.persistence');
  // The backend routes live events only to its own handles.
  ctx.on('session/event', (session, event) => {
    const entry = memory.get(session.id);
    if (entry?.writer) entry.add([event]);
  });
  ready.persistence = true;
  report();

  const wrap = (target, key, wrapper, guardCtx, label) => {
    const previous = target[key];
    target[key] = wrapper(previous);
    guardCtx.effect(() => () => { target[key] = previous; }, label);
  };
  // rc.2's public attachment API has no owner argument. RPC admission/reads use their explicit session id; tool and
  // model operations use native's async Agent initiator. Neither changes the process-wide native store's roots.
  ctx.inject(['attachments', 'agents', 'sessionController', 'loader'], async guardCtx => {
    const [{ LocalAttachmentStore }, { DeepSeekUploadIndex }] = await Promise.all([
      guardCtx.loader.import('@deepseek-ai/dsh-attachment-local'), guardCtx.loader.import('@deepseek-ai/dsh-llm-deepseek'),
    ]);
    const store = guardCtx.attachments;
    if (!(store instanceof LocalAttachmentStore)) return;
    const temporary = new LocalAttachmentStore(guardCtx.isolate('attachments'), {
      dshHome: config.attachmentRoot, ...store.imageLimits,
      normalizedImageMaxPixels: store.normalizationPolicy.maxPixels,
      normalizedImageMaxDimension: store.normalizationPolicy.maxDimension,
      normalizedImageMaxBytes: store.normalizationPolicy.maxBytes,
      imageCompressionConcurrency: store.imageCompressionConcurrency,
    });
    const admission = new AsyncLocalStorage();
    const ephemeral = () => memory.has(admission.getStore() ?? guardCtx.agents.currentInitiator()?.id);
    for (const key of ['prompt', 'attachment']) {
      wrap(guardCtx.sessionController, key, method => function (request, ...args) {
        return admission.run(request.sessionId, () => method.call(this, request, ...args));
      }, guardCtx, 'claudian.ephemeral.attachment-' + key);
    }
    // An ephemeral fork may inherit durable references. Read those from native without copying or deleting them;
    // native's request-image implementation still puts every newly derived variant in the temporary store.
    const readNative = store.readImage.bind(store), readTemporary = temporary.readImage.bind(temporary);
    temporary.readImage = async (...args) => {
      try { return await readTemporary(...args); }
      catch (error) { if (error?.code !== 'ATTACHMENT_NOT_FOUND') throw error; return readNative(...args); }
    };
    for (const key of ['imageHostPath', 'fileHostPath']) {
      if (typeof store[key] !== 'function') continue;
      const native = store[key].bind(store), local = temporary[key].bind(temporary);
      temporary[key] = ref => { const path = local(ref); return path && existsSync(path) ? path : native(ref); };
    }
    if (typeof store.readFileStream === 'function') {
      const native = store.readFileStream.bind(store), local = temporary.readFileStream.bind(temporary);
      const path = LocalAttachmentStore.prototype.fileHostPath.bind(temporary);
      temporary.readFileStream = (...args) => existsSync(path(args[0])) ? local(...args) : native(...args);
    }
    for (const key of ['saveImage', 'saveImages', 'readImage', 'readImageRequest', 'imageHostPath',
      'saveFile', 'saveFileStream', 'readFileStream', 'fileHostPath']) {
      if (typeof store[key] !== 'function') continue;
      wrap(store, key, method => function (...args) {
        return ephemeral() ? temporary[key](...args) : method.apply(this, args);
      }, guardCtx, 'claudian.ephemeral.attachments-' + key);
    }
    // A successful Files API upload also creates a durable image index. Keep its native algorithm and locking, but
    // route ephemeral operations to a disposable index, including invalidation and quota-recovery rewrites.
    const index = new DeepSeekUploadIndex(join(config.attachmentRoot, 'uploads.json'));
    for (const key of ['get', 'commit', 'remove', 'clear']) {
      wrap(DeepSeekUploadIndex.prototype, key, method => function (...args) {
        return method.apply(ephemeral() ? index : this, args);
      }, guardCtx, 'claudian.ephemeral.uploads-' + key);
    }
    ready.attachmentGuard = true;
    report();
  });
  ctx.inject(['sessionController'], guardCtx => {
    wrap(guardCtx.sessionController, 'fork', fork => function (request, ...args) {
      return forking.run(request.sessionId, () => fork.call(this, request, ...args));
    }, guardCtx, 'claudian.ephemeral.fork');
    ready.forkGuard = true;
    report();
  });
  // The projection cache keeps one never-pruned record per session, titled with its first user message.
  ctx.inject(['storageDomain', 'sessionProjectionCache'], guardCtx => {
    const domain = guardCtx.storageDomain.get('session_projcache');
    if (!domain) { guardCtx.logger.warn('Claudian ephemeral sessions: the projection cache is not open.'); return; }
    wrap(domain.table('sessions'), 'put', put => function (key, value) {
      return memory.has(key) ? Promise.resolve() : put.call(this, key, value);
    }, guardCtx, 'claudian.ephemeral.projections');
    ready.projectionGuard = true;
    report();
  });
  // Native attaches forks to their parent's workspace; no workspace, archive or pin set may account an ephemeral session.
  ctx.inject(['storageDomain', 'workspaceRegistry'], guardCtx => {
    const domain = guardCtx.storageDomain.get('workspace');
    if (!domain) { guardCtx.logger.warn('Claudian ephemeral sessions: workspaces are not open.'); return; }
    const without = ids => ids.filter(id => !memory.has(id));
    const record = value => Array.isArray(value?.sessionIds) ? { ...value, sessionIds: without(value.sessionIds) } : value;
    const table = domain.table('workspaces');
    wrap(table, 'put', put => function (key, value) { return put.call(this, key, record(value)); }, guardCtx, 'claudian.ephemeral.workspace-put');
    wrap(table, 'update', update => function (key, fn) { return update.call(this, key, current => record(fn(current))); }, guardCtx, 'claudian.ephemeral.workspace-update');
    wrap(domain.global, 'set', set => function (value) {
      const next = { ...value };
      for (const key of ['archivedSessionIds', 'pinnedSessionIds']) if (Array.isArray(next[key])) next[key] = without(next[key]);
      return set.call(this, next);
    }, guardCtx, 'claudian.ephemeral.workspace-global');
    ready.workspaceGuard = true;
    report();
  });
  // Native spills oversized tool output to a temporary root it sweeps only after 30 days.
  ctx.inject(['spillStore'], guardCtx => {
    wrap(guardCtx.get('spillStore'), 'saveText', saveText => async function (input) {
      if (!memory.has(input.owner.sessionId)) return saveText.call(this, input);
      mkdirSync(config.spillRoot, { recursive: true, mode: 0o700 });
      const path = join(config.spillRoot, randomBytes(6).toString('hex') + '-' + String(input.suggestedName).replace(/[^A-Za-z0-9._-]/g, '_'));
      writeFileSync(path, input.content, { mode: 0o600, flag: 'wx' });
      return { locator: path, bytes: Buffer.byteLength(input.content, 'utf8'), retrievalHint: 'Use read with offset/limit, or grep this path to search within it.' };
    }, guardCtx, 'claudian.ephemeral.spill');
    ready.spillGuard = true;
    report();
  });
}
`;
