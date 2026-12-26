#!/usr/bin/env node
// @ts-check
// One native OpenCode v2 HTTP boundary. Test scenarios supply data and faults;
// authentication, SSE framing, readiness and the stdin process lease have one owner.
const fs = require('node:fs');
const path = require('node:path');
const { setInterval, clearInterval } = require('node:timers');
const { EventEmitter, once } = require('node:events');

/** @typedef {Record<string, any>} WireObject Native JSON, including deliberately malformed scenario input. */
/** @typedef {{id: string, type: string} & WireObject} NativeMessage */
/** @typedef {{model?: {providerID: string, id: string}, time?: {created?: number, updated?: number, idle?: number}, messages: NativeMessage[]}} HistorySession */
/**
 * @typedef {object} OpencodePeerOptions
 * @property {'execution'|'workspace'|'metadata'|'history'|'retention'} scenario
 * @property {string} [version] Version-report override only; serve always models v2.
 * @property {string} [expectedDatabase] Refuse a launch against any other database.
 * @property {string} [logFile] JSONL launch/request observations.
 * @property {number} [pageSize] Maximum history page size.
 * @property {'sessions'|'checkpoint'} [historyFormat] Database JSON shape.
 * @property {boolean} [failFork] Refuse native fork requests.
 * @property {string} [forkId] Explicit child ID for scenarios asserting native identity.
 */
/** @typedef {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL, body: WireObject, route: string) => Promise<unknown>} Handler */
/** @typedef {{handle: Handler, beforeSubscribe?: (res: import('node:http').ServerResponse) => Promise<void>, afterSubscribe?: () => void, ready?: (url: string) => Promise<void>, close?: () => void}} Scenario */
/** @typedef {{options: OpencodePeerOptions, feeds: Set<import('node:http').ServerResponse>, forms: Map<string, WireObject>, emit: (type: string, data?: WireObject) => void, disconnect: () => void}} PeerContext */
/** @type {Record<string, string>} */
const env = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;

/** @returns {WireObject} */
function readConfig() {
  const base = env.OPENCODE_CONFIG ? JSON.parse(fs.readFileSync(env.OPENCODE_CONFIG, 'utf8')) : {};
  const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
  return { ...base, ...inline, plugins: [...(base.plugins || []), ...(inline.plugins || [])],
    agent: { ...base.agent, ...inline.agent }, agents: { ...base.agents, ...inline.agents } };
}
/**
 * Native lists no servers until it has loaded its configuration, then reports each one as it connects.
 * @param {import('node:http').ServerResponse} res
 */
function replyMCPServers(res) {
  const hold = env.PROCESS_LOG + '.mcp-hold', status = fs.existsSync(hold) ? fs.readFileSync(hold, 'utf8') : 'connected';
  if (status === 'unlisted') fs.writeFileSync(hold, 'pending');
  const names = status === 'unlisted' ? [] : Object.keys(readConfig().mcp?.servers ?? {});
  res.end(JSON.stringify({ data: names.map(name => ({ name, status: { status } })) }));
}
/** @returns {WireObject[]} */
function readAgents() {
  const config = readConfig();
  /** @type {WireObject[]} */
  const agents = Object.entries(config.agent || {}).map(([id, agent]) => ({ id, system: agent.prompt }))
    .concat(Object.entries(config.agents || {}).map(([id, agent]) => ({ id, ...agent })))
;
  return agents.filter(agent => !agent.disabled && !config.agents?.[agent.id]?.disabled);
}

/**
 * OpenCode v2 cursors carry ordering and cannot be combined with a new order.
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 * @param {NativeMessage[]} messages
 * @param {number} [maximumPageSize]
 */
function replyHistoryPage(res, url, messages, maximumPageSize = 200) {
  const query = url.searchParams;
  const requested = Number(query.get('limit') ?? 50), raw = query.get('cursor');
  if (!Number.isInteger(requested) || requested < 1 || requested > 200) { res.writeHead(400).end(JSON.stringify({ _tag: 'InvalidRequestError' })); return; }
  if (raw && query.has('order')) { res.writeHead(400).end(JSON.stringify({ _tag: 'InvalidCursorError', message: 'Cursor cannot be combined with order' })); return; }
  const cursor = raw ? JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) : null;
  const order = cursor ? cursor.order : query.get('order') || 'desc';
  const ordered = order === 'desc' ? [...messages].reverse() : messages;
  const start = cursor ? ordered.findIndex(message => message.id === cursor.id) + 1 : 0;
  const data = ordered.slice(start, start + Math.min(requested, maximumPageSize));
  /** @param {string} id @param {string} direction */
  const encode = (id, direction) => Buffer.from(JSON.stringify({ id, order, direction })).toString('base64url');
  res.end(JSON.stringify({ data, cursor: {
    previous: data.length ? encode(data[0].id, 'previous') : null,
    next: data.length ? encode(data[data.length - 1].id, 'next') : null,
  } }));
}

/** @param {OpencodePeerOptions} options */
function startNativePeer(options) {
  if (process.argv.includes('--version')) {
    const ready = () => {
      if (env.PROCESS_LOG) fs.appendFileSync(env.PROCESS_LOG + '.version-count', 'x');
      process.stdout.write((options.version || '2.0.14') + '\n');
    };
    if (env.PROCESS_LOG && fs.existsSync(env.PROCESS_LOG + '.version-hold')) {
      fs.writeFileSync(env.PROCESS_LOG + '.version-started', '');
      const wait = setInterval(() => { if (!fs.existsSync(env.PROCESS_LOG + '.version-hold')) { clearInterval(wait); ready(); } }, 10);
    } else ready();
    return;
  }
  if (!process.argv.includes('serve')) process.exit(3);
  if (options.expectedDatabase && env.OPENCODE_DB !== options.expectedDatabase) process.exit(3);
  if (options.scenario === 'metadata' && (!process.argv.includes('--stdio') || env.OPENCODE_DB !== env.EXPECTED_DATABASE)) process.exit(2);
  if (env.PROCESS_LOG) fs.appendFileSync(env.PROCESS_LOG, JSON.stringify({ pid: process.pid, db: env.OPENCODE_DB, generation: env.GENERATION }) + '\n');
  if (options.logFile) fs.appendFileSync(options.logFile, JSON.stringify({ launch: process.pid, path: env.PATH }) + '\n');
  /** @type {Set<import('node:http').ServerResponse>} */
  const feeds = new Set();
  /** @type {Map<string, WireObject>} */
  const forms = new Map();
  /** @type {PeerContext} */
  const context = { options, feeds, forms,
    emit(type, data = {}) {
      if (type === 'form.created') forms.set(data.form.id, data.form);
      if (type === 'form.cancelled' || type === 'form.replied') forms.delete(data.id);
      for (const feed of feeds) feed.write('data: ' + JSON.stringify({ type, data }) + '\n\n');
    },
    disconnect() { for (const feed of feeds) feed.end(); },
  };
  /** @type {Scenario} */
  const scenario = options.scenario === 'execution' ? executionScenario(context)
    : options.scenario === 'workspace' ? workspaceScenario(context)
    : options.scenario === 'metadata' ? metadataScenario(context)
    : options.scenario === 'history' ? historyScenario(context)
    : { handle: async (_req, res) => { res.writeHead(404).end(); } };
  const http = require('node:http');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const route = url.pathname;
    if (options.logFile) fs.appendFileSync(options.logFile, JSON.stringify({ method: req.method, route }) + '\n');
    if (req.headers.authorization !== 'Basic ' + Buffer.from('opencode:' + env.OPENCODE_PASSWORD).toString('base64')) { res.writeHead(403).end(); return; }
    if (options.scenario === 'metadata' && url.searchParams.get('location[directory]') !== process.cwd()) { res.writeHead(403).end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    res.setHeader('Content-Type', 'application/json');
    if (route === '/api/event') {
      await scenario.beforeSubscribe?.(res);
      if (res.destroyed) return;
      res.setHeader('Content-Type', 'text/event-stream');
      feeds.add(res); res.on('close', () => feeds.delete(res));
      res.write('data: ' + JSON.stringify({ type: 'server.connected', data: {} }) + '\n\n');
      scenario.afterSubscribe?.();
      return;
    }
    if (route === '/fixture/pid' || route === '/api/info') { res.end(JSON.stringify({ data: { pid: process.pid } })); return; }
    await scenario.handle(req, res, url, body, route);
  });
  server.listen(0, '127.0.0.1', async () => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Peer did not bind TCP');
    const url = 'http://127.0.0.1:' + address.port;
    if (scenario.ready) await scenario.ready(url);
    else process.stdout.write(JSON.stringify({ url }) + '\n');
  });
  process.stdin.resume();
  process.stdin.on('end', () => {
    // Records a lease release that a kill would skip.
    if (env.PROCESS_LOG) fs.appendFileSync(env.PROCESS_LOG + '.released', process.pid + '\n');
    scenario.close?.(); context.disconnect(); server.close();
  });
}

/** @param {PeerContext} context @returns {Scenario} */
function executionScenario(context) {
const interactions = new EventEmitter();
/** @type {Map<string, () => void>} */
const promptEventReleases = new Map();
// Replies synchronize the fixture; this deadline only bounds a missing reply after a regression.
/** @param {() => boolean} predicate */
const waitForInteraction = async predicate => {
  const signal = AbortSignal.timeout(30_000);
  while (!predicate()) await once(interactions, 'changed', { signal });
};
// Like the native server, create the database it was launched with.
if (env.OPENCODE_DB && env.OPENCODE_DB !== ':memory:' && !fs.existsSync(env.OPENCODE_DB)) {
  fs.mkdirSync(path.dirname(env.OPENCODE_DB), { recursive: true });
  fs.writeFileSync(env.OPENCODE_DB, '');
}
/** @type {((steer: WireObject | null) => void) | undefined} */
let onSteer;
/** @type {string[]} */
const selectedAgents = [];
/** @type {WireObject[]} */
const selectedModels = [];
/** @type {string[]} */
let inbox = [];
/** @type {(() => void) | undefined} */
let lateChild;
/** @type {string | undefined} */
let permission;
/** @type {string | undefined} */
let grandApproval;
/** @type {WireObject | undefined} */
let form;
const readForm = () => form;
/** @type {unknown} */
let mcpAnswer;
/** @type {WireObject[]} */
let ownedForms = [];
/** @type {import('node:http').ServerResponse | undefined} */
let waiter;
// Like native idle, answers the current wait once; a later turn's wait must not reuse an ended response.
const becomeIdle = () => { idle = true; waiter?.writeHead(204).end(); waiter = undefined; };
/** @type {NativeMessage[]} */
let messages = [];
/** @type {(() => void) | undefined} */
let releaseModel;
let settleInventory = false, cancelRace = false, idle = true, turn = 0, modelRequests = 0, catalogReads = 0;
let activated = !env.ACTIVATION_DELAY_MS;
/** @type {Promise<void> | undefined} */
let activation;
// Earlier native turns, created before any prompt of this test.
for (let index = 0; index < Number(env.SEED_HISTORY || 0); index += 1) messages.push({ id: 'msg_old_' + String(index).padStart(5, '0'), type: index % 2 ? 'assistant' : 'user', time: { created: Date.now() - 60000 + index } });
/** @param {string} type @param {WireObject} data */
const emit = (type, data) => {
  const send = () => context.emit(type, { sessionID: 'ses_test', ...data });
  if (env.ECHO_EVENT_DELAY_MS && type.startsWith('session.')) setTimeout(send, Number(env.ECHO_EVENT_DELAY_MS));
  else send();
};

/**
 * A subagent spawn as OpenCode 2.3 reports it: the call returns at once and its result carries the
 * child's session with `status: 'running'`. Its prompt enters the child's inbox; a new child starts
 * running it at once, while a follow-up joining a running child is delivered when its step ends.
 * @param {string} owner @param {string} id @param {string} child @param {WireObject} input @param {string} assistantMessageID @param {boolean} [joining]
 */
const backgroundSpawn = (owner, id, child, input, assistantMessageID, joining = false, launchMetadata = true, inboxID = `prompt_${id}`) => {
  emit('session.tool.input.started', { sessionID: owner, assistantMessageID, id, name: 'subagent' });
  emit('session.tool.called', { sessionID: owner, assistantMessageID, id, input });
  emit('session.tool.progress', { sessionID: owner, assistantMessageID, id, metadata: { sessionID: child, status: 'running' } });
  emit('session.tool.success', { sessionID: owner, assistantMessageID, id, content: [{ type: 'text', text: `The subagent is working in the background (sessionID: ${child}). You will receive a <subagent> message when it goes idle, and again after each later round of work.` }], ...(launchMetadata ? { metadata: { sessionID: child, status: 'running', truncated: false } } : {}) });
  emit('session.inbox.enqueued', { sessionID: child, inboxID, item: { type: 'user', delivery: 'steer', payload: { text: String(input.prompt ?? id) } } });
  if (joining) return;
  emit('session.execution.started', { sessionID: child });
  emit('session.inbox.delivered', { sessionID: child, inboxID });
};

/**
 * A background child goes idle and OpenCode reports it to the session that spawned it. The report's
 * envelope state says whether the child still has background work (`running`) or is done.
 * @param {string} owner @param {string} child @param {'running' | 'completed' | 'error' | 'cancelled'} state @param {string} body
 */
const childIdle = (owner, child, state, body) => {
  emit(state === 'cancelled' ? 'session.execution.interrupted' : 'session.execution.succeeded', { sessionID: child });
  emit('session.inbox.enqueued', { sessionID: owner, inboxID: `report_${child}_${++reports}`, item: { type: 'synthetic', delivery: 'steer', payload: {
    text: reportText('subagent', `sessionID="${child}" state="${state}" description="worker"`, body), description: 'worker',
    metadata: { source: 'subagent', childID: child, agent: 'worker', state: state === 'running' ? 'completed' : state },
  } } });
};
let reports = 0;
/** @type {WireObject[]} */
const jobs = env.STALE_JOB === '1' ? [{ id: 'sh_old', kind: 'shell', sessionID: 'ses_test', title: 'old server', command: 'old server', shellID: 'sh_old', status: 'running', time: { started: Date.now() - 3600000 } }] : [];
/** @type {'source' | 'background-result'} */
let reportEnvelope = 'source';
/**
 * OpenCode 2.4 wraps every background report in `background-result` and names its source as `kind`.
 * @param {string} kind @param {string} attributes @param {string} body
 */
const reportText = (kind, attributes, body) => (reportEnvelope === 'background-result'
  ? `<background-result kind="${kind}" ${attributes}>\n${body}\n</background-result>`
  : `<${kind} ${attributes}>\n${body}\n</${kind}>`);

/** @type {Handler} */
const handle = async (req, res, url, body, route) => {
  if (env.REQUEST_LOG) fs.appendFileSync(env.REQUEST_LOG, req.method + ' ' + req.url + '\n');
  if (route === '/fixture/release-prompt-events') {
    const release = promptEventReleases.get(body.id);
    if (!release) { res.writeHead(409).end(); return; }
    promptEventReleases.delete(body.id);
    // The release acknowledges dispatch. Child work can itself wait for an approval.
    release();
    res.writeHead(204).end(); return;
  }
  // OpenCode's experimental job list. Rows outlive the server that ran them, still marked running.
  if (route === '/api/experimental/job') {
    // `descendants` widens a session to the child sessions its subagent jobs run.
    const sessions = new Set(url.searchParams.has('sessionID') ? [url.searchParams.get('sessionID')] : jobs.map(job => job.sessionID));
    if (url.searchParams.get('descendants') === 'true') for (const job of jobs) if (job.childSessionID && sessions.has(job.sessionID)) sessions.add(job.childSessionID);
    const status = url.searchParams.get('status');
    res.end(JSON.stringify({ data: jobs.filter(job => sessions.has(job.sessionID) && (!status || job.status === status)) })); return;
  }
  if (route.startsWith('/api/experimental/job/') && route.endsWith('/cancel')) {
    const job = jobs.find(candidate => candidate.id === decodeURIComponent(route.split('/')[4]));
    if (job?.status === 'running') {
      job.status = 'cancelled'; job.time.completed = Date.now();
      context.emit('experimental.job.updated', { info: job });
    }
    res.writeHead(204).end(); return;
  }
  if (route === '/api/agent') { res.end(JSON.stringify({ data: readAgents() })); return; }
  if (route === '/api/integration' || route === '/api/model') {
    activation ??= new Promise(resolve => setTimeout(() => { activated = true; resolve(); }, Number(env.ACTIVATION_DELAY_MS || 0)));
    if (route === '/api/integration') { await activation; res.end(JSON.stringify({ data: [] })); return; }
    catalogReads += 1;
    // Like OpenCode 2.5, an activated server can serve an empty catalog before populating it.
    if (catalogReads <= Number(env.EMPTY_CATALOG_READS || 0)) { res.end(JSON.stringify({ data: [] })); return; }
    // A catalog that lists other models before the selected one.
    const listing = catalogReads <= Number(env.PARTIAL_CATALOG_READS || 0);
    res.end(JSON.stringify({ data: activated && !listing
      ? [{ id: 'chat', providerID: 'deepseek', name: 'Chat', enabled: true, variants: (env.MODEL_VARIANTS || '').split(',').filter(Boolean).map(id => ({ id })), limit: { context: 1000 } }]
      : [{ id: 'builtin', providerID: 'opencode', name: 'Builtin', enabled: true, variants: [] }] })); return;
  }
  if (route === '/api/command') { res.end(JSON.stringify({ data: [{ name: 'review', description: 'Review' }] })); return; }
  if (route === '/api/skill') { res.end(JSON.stringify({ data: [{ id: 'writing', name: 'writing', path: '/skills/writing/SKILL.md', content: '' }, { id: 'writing.probe', name: 'writing.probe', path: '/skills/writing.probe/SKILL.md', content: '' }] })); return; }
  if (route === '/api/form') {
    const snapshot = [...ownedForms];
    if (settleInventory) {
      emit('form.cancelled', { sessionID: 'global', id: 'frm_mcp' }); mcpAnswer = 'cancelled'; interactions.emit('changed');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    res.end(JSON.stringify({ data: snapshot })); return;
  }
  if (route === '/api/session/global/form/frm_mcp/reply') { mcpAnswer = body.answer; interactions.emit('changed'); emit('form.replied', { sessionID: 'global', id: 'frm_mcp' }); res.writeHead(204).end(); return; }
  if (route === '/api/session/global/form/frm_mcp' && req.method === 'DELETE') { mcpAnswer = 'cancelled'; interactions.emit('changed'); emit('form.cancelled', { sessionID: 'global', id: 'frm_mcp' }); if (cancelRace) await new Promise(resolve => setTimeout(resolve, 30)); res.writeHead(204).end(); return; }
  if (route === '/api/mcp') { replyMCPServers(res); return; }
  if (route === '/api/session' && env.EXPECT_RESUME === '1') { res.writeHead(409).end(); return; }
  if (route === '/api/session' || (route === '/api/session/ses_test' && req.method === 'GET')) { if (body.agent) selectedAgents.push(body.agent); res.end(JSON.stringify({ data: { id: 'ses_test' } })); return; }
  if (route.endsWith('/prompt') && body.delivery === 'steer') {
    if (env.STEER_ADMISSION === 'reject') { res.writeHead(400).end(); onSteer?.(null); return; }
    inbox.push(body.id);
    res.end(JSON.stringify({ data: { id: body.id, sessionID: 'ses_test', type: 'user', payload: { text: body.text }, delivery: 'steer' } }));
    emit('session.inbox.enqueued', { inboxID: body.id, item: { type: 'user', payload: { text: body.text }, delivery: 'steer' } });
    onSteer?.(body); return;
  }
  if (route.startsWith('/api/session/ses_test/inbox/') && req.method === 'DELETE') {
    const id = decodeURIComponent(route.slice('/api/session/ses_test/inbox/'.length));
    if (env.COMPACT_QUEUED_FILE && fs.existsSync(env.COMPACT_QUEUED_FILE) && fs.readFileSync(env.COMPACT_QUEUED_FILE, 'utf8') === id) {
      fs.unlinkSync(env.COMPACT_QUEUED_FILE); emit('session.inbox.cancelled', { inboxID: id }); res.writeHead(204).end(); return;
    }
    if (!inbox.includes(id)) { res.writeHead(409).end(JSON.stringify({ _tag: 'ConflictError' })); return; }
    inbox = inbox.filter(item => item !== id);
    emit('session.inbox.cancelled', { inboxID: id }); res.writeHead(204).end(); return;
  }
  if (route.endsWith('/interrupt')) { emit('session.execution.interrupted', { reason: 'user' }); res.end(JSON.stringify({ interrupted: true })); return; }
  if (route.endsWith('/model') && env.HOLD_SECOND_MODEL && ++modelRequests === 2) {
    fs.writeFileSync(env.HOLD_SECOND_MODEL, '');
    await new Promise(resolve => { releaseModel = () => resolve(undefined); setTimeout(resolve, 1000); });
  }
  if (route.endsWith('/model') || route.endsWith('/agent')) { if (body.model) selectedModels.push(body.model); if (body.agent) selectedAgents.push(body.agent); if (env.LATE_CHILD_STAGE === 'configuration') lateChild?.(); res.writeHead(204).end(); return; }
  if (route === '/api/session/ses_grand/permission/per_grand/reply') { grandApproval = body.decision; interactions.emit('changed'); res.writeHead(204).end(); return; }
  if (route.endsWith('/permission/per_test/reply')
    || route === '/api/session/ses_test/permission/per_auto/reply'
    || route === '/api/session/ses_auto_child/permission/per_auto_child/reply') {
    permission = body.decision; interactions.emit('changed'); res.writeHead(204).end(); return;
  }
  if (route.endsWith('/form/frm_test/reply')) { form = body.answer; interactions.emit('changed'); res.writeHead(204).end(); return; }
  // Paging as observed on v2.0.32: newest first by default, limit 1..200, order-bound cursors
  // that cannot be combined with order, and a next cursor on every non-empty page.
  if (route.endsWith('/message')) {
    if (env.HOLD_HISTORY) {
      fs.writeFileSync(env.HOLD_HISTORY, '');
      // Publish the barrier before stream closure can trigger process shutdown.
      if (env.CLOSE_EVENTS_ON_HOLD === '1') context.disconnect();
      while (fs.existsSync(env.HOLD_HISTORY)) await new Promise(resolve => setTimeout(resolve, 10));
    }
    replyHistoryPage(res, url, messages); return;
  }
  if (route.endsWith('/wait')) { if (idle) res.writeHead(204).end(); else waiter = res; return; }
  if (route === '/api/session/ses_test/compact') {
    if (req.method !== 'POST' || Object.keys(body).some(key => key !== 'id')) { res.writeHead(400).end(); return; }
    if (env.COMPACT_OUTCOME === 'http-error') { res.writeHead(400).end(JSON.stringify({ message: 'Cannot compact this session' })); return; }
    const compactId = body.id ?? 'msg_compact';
    if (env.COMPACT_QUEUED_FILE) {
      const queued = env.COMPACT_QUEUED_FILE;
      fs.writeFileSync(queued + '.pending', compactId);
      fs.renameSync(queued + '.pending', queued);
      while (fs.existsSync(queued + '.hold')) await new Promise(resolve => setTimeout(resolve, 10));
      res.end(JSON.stringify({ data: { id: compactId, type: 'compaction' } })); return;
    }
    idle = false;
    const compact = () => {
      emit('session.execution.started', {});
      if (env.STALE_COMPACT_FAILURE === '1') emit('session.compaction.failed', { reason: 'manual', inputID: 'msg_old_compaction', error: { type: 'compaction.interrupted', message: 'Compaction was interrupted' } });
      emit('session.inbox.delivered', { inboxID: compactId });
      emit('session.compaction.started', { reason: 'manual', inputID: compactId });
      if (env.COMPACT_STARTED_FILE) { fs.writeFileSync(env.COMPACT_STARTED_FILE, ''); return; }
      if (env.COMPACT_OUTCOME === 'failed') emit('session.compaction.failed', { reason: 'manual', inputID: compactId, error: { message: 'Compaction model failed' } });
      else emit('session.compaction.ended', { reason: 'manual', text: 'Internal summary' });
      // A failed compaction settles its barrier, so the surrounding drain can still succeed.
      emit('session.execution.succeeded', {}); idle = true;
    };
    if (env.COMPACT_BEFORE_RESPONSE === '1') compact();
    res.end(JSON.stringify({ data: { id: compactId, type: 'compaction' } }));
    if (env.COMPACT_BEFORE_RESPONSE !== '1') setTimeout(compact, 50);
    return;
  }
  if (route.endsWith('/prompt') || route.endsWith('/command')) {
    releaseModel?.();
    if (body.text.includes('Old local history')) { res.writeHead(400).end(); return; }
    const assistantMessageID = 'msg_assistant_' + (++turn), userMessage = { id: body.id ?? 'msg_user', type: 'user', time: { created: Date.now() + Number(env.NATIVE_CLOCK_OFFSET_MS || 0) } };
    // Steering scenarios need client admission before their first steer-triggering output.
    const eventsReleased = body.text.startsWith('steer')
      ? new Promise(resolve => promptEventReleases.set(body.id, () => resolve(undefined))) : Promise.resolve();
    idle = false; res.end(JSON.stringify({ data: { id: body.id ?? 'msg_user' } }));
    if (env.COMPACT_QUEUED_FILE && fs.existsSync(env.COMPACT_QUEUED_FILE)) {
      fs.unlinkSync(env.COMPACT_QUEUED_FILE);
      emit('session.compaction.ended', { reason: 'manual', text: 'Leaked compact' });
    }
    if (env.LATE_CHILD_STAGE === 'prompt') lateChild?.();
    // Ordinary scenarios allow either HTTP/SSE arrival order. Steering waits for the client barrier.
    setImmediate(async () => {
      await eventsReleased;
      emit('session.execution.started', {});
      // Undelivered steers left in the native inbox fold into the next execution.
      for (const inboxID of inbox.splice(0)) { emit('session.inbox.delivered', { inboxID }); emit('session.text.delta', { assistantMessageID, ordinal: 9, delta: 'Leaked steer ' }); }
      emit('session.step.started', { assistantMessageID });
      // A `-2.4` scenario reports its background work in OpenCode 2.4's envelope.
      reportEnvelope = body.text.endsWith('-2.4') ? 'background-result' : 'source';
      if (body.text === 'retry') {
        emit('session.retry.scheduled', { assistantMessageID, attempt: 2, at: Date.now() + 1000, error: { type: 'provider.rate-limit', message: 'Rate limited', status: 429, retryAfterMs: 1000 } });
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: 'Recovered' });
        emit('session.execution.succeeded', {}); becomeIdle();
        return;
      }
      if (body.text === 'background-job-grandchild') {
        // A background child's own subagent finished its round while the shell it started keeps running.
        backgroundSpawn('ses_test', 'tool_child', 'ses_child', { agent: 'worker', prompt: 'Watch the build' }, assistantMessageID);
        backgroundSpawn('ses_child', 'tool_nested', 'ses_grand', { agent: 'worker', prompt: 'Tail the log' }, 'msg_child');
        const now = Date.now();
        for (const job of [
          { id: 'ses_child', kind: 'subagent', sessionID: 'ses_test', title: 'Watch the build', description: 'Watch the build', agent: 'worker', childSessionID: 'ses_child', status: 'running', time: { started: now } },
          { id: 'ses_grand', kind: 'subagent', sessionID: 'ses_child', title: 'Tail the log', description: 'Tail the log', agent: 'worker', childSessionID: 'ses_grand', status: 'completed', time: { started: now, completed: now + 2 } },
          { id: 'sh_tail', kind: 'shell', sessionID: 'ses_grand', title: 'tail -f build.log', command: 'tail -f build.log', shellID: 'sh_tail', status: 'running', time: { started: now + 1 } },
        ]) { jobs.push(job); context.emit('experimental.job.updated', { info: job }); }
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: 'Launched' });
        emit('session.execution.succeeded', {}); becomeIdle();
        return;
      }
      if (body.text === 'background-job-child') {
        // A running subagent whose child session left a shell running.
        backgroundSpawn('ses_test', 'tool_child', 'ses_child', { agent: 'worker', prompt: 'Watch the build' }, assistantMessageID);
        const now = Date.now();
        for (const job of [
          { id: 'ses_child', kind: 'subagent', sessionID: 'ses_test', title: 'Watch the build', description: 'Watch the build', agent: 'worker', childSessionID: 'ses_child', status: 'running', time: { started: now } },
          { id: 'sh_watch', kind: 'shell', sessionID: 'ses_child', title: 'npm run watch', command: 'npm run watch', shellID: 'sh_watch', status: 'running', time: { started: now + 1 } },
        ]) { jobs.push(job); context.emit('experimental.job.updated', { info: job }); }
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: 'Launched' });
        emit('session.execution.succeeded', {}); becomeIdle();
        return;
      }
      if (body.text === 'background-job') {
        // A shell that keeps running after the turn, as OpenCode lists it in its job table.
        emit('session.tool.input.started', { assistantMessageID, id: 'tool_dev', name: 'shell' });
        emit('session.tool.called', { assistantMessageID, id: 'tool_dev', input: { command: 'npm run dev', background: true } });
        const job = { id: 'sh_dev', kind: 'shell', sessionID: 'ses_test', title: 'npm run dev', command: 'npm run dev', shellID: 'sh_dev', status: 'running', time: { started: Date.now() } };
        jobs.push(job);
        context.emit('experimental.job.updated', { info: job });
        emit('session.tool.success', { assistantMessageID, id: 'tool_dev', content: [{ type: 'text', text: 'Command moved to the background (shell ID: sh_dev).' }], metadata: { status: 'running', shellID: 'sh_dev' } });
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: 'Launched' });
        emit('session.execution.succeeded', {}); becomeIdle();
        return;
      }
      if (body.text.startsWith('background-shell')) {
        const command = 'npm test';
        emit('session.tool.input.started', { assistantMessageID, id: 'tool_shell', name: 'shell' });
        emit('session.tool.called', { assistantMessageID, id: 'tool_shell', input: { command, background: true } });
        emit('session.tool.success', { assistantMessageID, id: 'tool_shell', content: [{ type: 'text', text: 'Command moved to the background (shell ID: sh_1).' }], metadata: { status: 'running', shellID: 'sh_1' } });
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: 'Launched' });
        emit('session.execution.succeeded', {});
        promptEventReleases.set(body.id, () => {
          // The exited shell's report enters the inbox and wakes the session for an automatic reply.
          context.emit('shell.exited', { id: 'sh_1', exit: 4, status: 'exited' });
          emit('session.inbox.enqueued', { inboxID: 'msg_shell_report', item: { type: 'synthetic', delivery: 'steer', payload: { text: reportText('shell', `id="sh_1" state="completed" command="${command}"`, 'ok 3 tests\n\n\nExit code: 4'), description: command, metadata: { source: 'shell', shellID: 'sh_1', state: 'completed', exit: 4 } } } });
          emit('session.execution.started', {});
          emit('session.inbox.delivered', { inboxID: 'msg_shell_report' });
          emit('session.step.started', { assistantMessageID: 'msg_background' });
          emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
          emit('session.execution.succeeded', {}); becomeIdle();
        });
        return;
      }
      if (body.text.startsWith('steer')) {
        /** @param {WireObject} steer */
        const deliver = steer => {
          inbox = inbox.filter(item => item !== steer.id);
          emit('session.inbox.delivered', { inboxID: steer.id });
          emit('session.step.started', { assistantMessageID: 'msg_steered' });
          emit('session.text.ended', { assistantMessageID: 'msg_steered', ordinal: 0, text: env.ECHO_PROMPT === '1' ? JSON.stringify(steer) : 'Saw ' + steer.text });
          emit('session.execution.succeeded', {});
        };
        onSteer = steer => {
          onSteer = undefined;
          if (!steer) { emit('session.text.ended', { assistantMessageID, ordinal: 0, text: 'Working alone' }); emit('session.execution.succeeded', {}); return; }
          if (body.text === 'steer') { emit('session.step.ended', {}); deliver(steer); }
          // The execution ended as the steer was admitted; native starts another execution for it.
          if (body.text === 'steer-late') { emit('session.execution.succeeded', {}); setTimeout(() => { emit('session.execution.started', {}); deliver(steer); }, 30); }
        };
        emit('session.text.delta', { assistantMessageID, ordinal: 0, delta: 'Working' });
        return;
      }
      if (env.ECHO_AGENTS === '1' || env.ECHO_MODELS === '1') {
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: JSON.stringify(env.ECHO_MODELS === '1' ? selectedModels.at(-1) : selectedAgents) });
        emit('session.execution.succeeded', {}); becomeIdle();
        return;
      }
      if (env.ECHO_PROMPT === '1') {
        // Native history is committed before idle; HTTP may arrive before the corresponding SSE events.
        messages = [{ id: assistantMessageID, type: 'assistant', content: [{ type: 'text', text: JSON.stringify({ route, body, ...(env.ECHO_CWD ? { cwd: process.cwd() } : {}) }) }] }];
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: JSON.stringify({ route, body, ...(env.ECHO_CWD ? { cwd: process.cwd() } : {}) }) });
        emit('session.execution.succeeded', {}); becomeIdle();
        return;
      }
      if (body.text.startsWith('mcp-form')) {
        /** @type {{id: string, sessionID: string, title: string, metadata: WireObject, fields: Array<{key: string, type: string, title: string, options: Array<{value: string, label: string}>, custom: boolean, required: boolean, default?: string, maxLength?: number}>}} */
        const nativeForm = { id: 'frm_mcp', sessionID: 'global', title: 'probe is requesting input', metadata: { kind: 'mcp-elicitation', server: 'probe', message: 'Choose a color' }, fields: [{ key: 'q0', type: (body.text.endsWith('unsupported') || body.text.endsWith('cancel-race')) ? 'external' : 'string', title: 'Color', options: [{ label: 'Blue', value: 'blue' }], custom: false, required: true }] };
        if (body.text.endsWith('values')) nativeForm.fields[0].options = [{ value: 'Blue', label: 'Red' }, { value: 'green', label: 'Blue' }];
        if (body.text.endsWith('optional')) nativeForm.fields[0].required = false;
        if (body.text.endsWith('default')) nativeForm.fields[0].default = 'blue';
        if (body.text.endsWith('constrained')) nativeForm.fields[0].maxLength = 2;
        if (body.text.endsWith('empty-multi')) nativeForm.fields[0].type = 'multiselect';
        if (body.text === 'mcp-form-late') emit('session.execution.succeeded', {});
        cancelRace = body.text.endsWith('cancel-race');
        settleInventory = body.text === 'mcp-form-settled';
        ownedForms = [nativeForm];
        emit('form.created', { form: { ...nativeForm, id: 'frm_other_location' } });
        emit('form.created', { form: nativeForm });
        await waitForInteraction(() => mcpAnswer !== undefined);
        if (settleInventory || cancelRace) await new Promise(resolve => setTimeout(resolve, 70));
        if (!mcpAnswer) emit('session.execution.failed', { error: { message: 'MCP form never settled' } });
        else { if (body.text === 'mcp-form-late') emit('session.execution.started', {}); emit('session.text.ended', { assistantMessageID, ordinal: 0, text: body.text === 'mcp-form-late' ? 'Automatic reply' : JSON.stringify(mcpAnswer) }); emit('session.execution.succeeded', {}); }
        return;
      }
      if (body.text === 'nested') {
        for (const [owner, target, id] of [['ses_test', 'ses_worker', 'tool_worker'], ['ses_worker', 'ses_grand', 'tool_nested']]) {
          emit('session.tool.input.started', { sessionID: owner, assistantMessageID, id, name: 'subagent' });
          emit('session.tool.called', { sessionID: owner, assistantMessageID, id, input: { agent: 'worker' } });
          emit('session.tool.progress', { sessionID: owner, assistantMessageID, id, metadata: { sessionID: target, status: 'running' } });
        }
        emit('session.tool.input.started', { sessionID: 'ses_grand', assistantMessageID, id: 'tool_shell', name: 'shell' });
        emit('session.tool.called', { sessionID: 'ses_grand', assistantMessageID, id: 'tool_shell', input: { command: 'pwd' } });
        // Native shell requests save the command's arity prefix for Always allow.
        emit('permission.asked', { sessionID: 'ses_grand', id: 'per_grand', action: 'shell', resources: ['pwd'], save: ['pwd *'] });
        await waitForInteraction(() => grandApproval !== undefined);
        emit(grandApproval === 'once' ? 'session.execution.succeeded' : 'session.execution.failed', { error: { message: 'Nested approval was not answered' } });
        return;
      }
      if (body.text === 'cancel') { emit('session.text.delta', { assistantMessageID, ordinal: 0, delta: 'Waiting' }); return; }
      if (body.text === 'disconnect') { context.disconnect(); return; }
      if (body.text === 'proto-form') {
        emit('form.created', { form: { id: 'frm_test', sessionID: 'ses_test', title: 'Color', fields: [{ key: '__proto__', type: 'string', title: 'Pick a color', options: [{ value: 'Blue', label: 'Blue' }] }, { key: 'toString', type: 'number', title: 'Count' }] } });
        await waitForInteraction(() => form !== undefined);
        emit('session.text.ended', { assistantMessageID, ordinal: 0, text: JSON.stringify(form === undefined ? null : form) });
        emit('session.execution.succeeded', {}); idle = true;
        return;
      }
      // Each turn asks afresh; an earlier turn's replies must not answer this one.
      permission = undefined; form = undefined;
      emit('permission.asked', { id: 'per_test', action: 'shell', resources: ['echo test'], save: ['echo *'] });
      if (body.text === 'question-wording') {
        emit('form.created', { form: { id: 'frm_test', sessionID: 'ses_test', title: 'Questions', metadata: { kind: 'question' }, fields: [{ key: 'q0', type: 'string', title: 'Color', description: 'Which color should the report use?', custom: true, options: [{ value: 'blue', label: 'Blue' }] }] } });
      }
      if (body.text !== 'slow' && body.text !== 'question-wording') emit('form.created', { form: { id: 'frm_test', sessionID: 'ses_test', title: 'Color', fields: [{ key: 'q0', type: 'string', title: 'Pick a color', options: [{ value: 'blue', label: 'Blue' }] }] } });
      await waitForInteraction(() => permission !== undefined && (form !== undefined || body.text === 'slow'));
      if (permission !== 'once' || (body.text !== 'slow' && readForm()?.q0 !== 'blue')) { emit('session.execution.failed', { error: { message: 'Interactions not answered' } }); return; }
      if (body.text.startsWith('background')) {
        // Results stored without launch metadata still name the child in the launch text.
        backgroundSpawn('ses_test', 'tool_child', 'ses_child', { agent: 'worker', prompt: 'Read notes' }, assistantMessageID, false, body.text !== 'background-text-launch');
        if (['background-followup', 'background-followup-joined', 'background-followup-intervening', 'background-followup-cancelled'].includes(body.text)) {
          // A follow-up to the running child joins its current run; one idle reports both rounds.
          backgroundSpawn('ses_test', 'tool_followup', 'ses_child', { agent: 'worker', prompt: 'Also check tags', sessionID: 'ses_child' }, assistantMessageID, true);
        }
        if (body.text === 'background-reused-id') {
          // Some models number tool calls per message, so a follow-up can reuse the first spawn's ID.
          backgroundSpawn('ses_test', 'tool_child', 'ses_child', { agent: 'worker', prompt: 'Also check tags', sessionID: 'ses_child' }, 'msg_followup', true, true, 'prompt_reused');
        }
        if (body.text === 'background-followup-joined') {
          backgroundSpawn('ses_test', 'tool_third', 'ses_child', { agent: 'worker', prompt: 'Then list links', sessionID: 'ses_child' }, assistantMessageID, true);
        }
        emit('session.tool.input.started', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'tool_read', name: 'read' });
        emit('session.tool.called', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'tool_read', input: { path: '/workspace/notes.md' } });
        emit('session.tool.success', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'tool_read', content: [{ type: 'text', text: 'Child read result' }] });
        emit('session.step.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', tokens: { input: 900, output: 200, reasoning: 100, cache: { read: 300, write: 0 } } });
        if (body.text.startsWith('background-overlap')) {
          lateChild = async () => {
            lateChild = undefined;
            if (body.text === 'background-overlap-approval') {
              permission = undefined;
              emit('permission.asked', { sessionID: 'ses_child', id: 'per_test', action: 'shell', resources: ['echo late'], save: ['echo *'] });
              await waitForInteraction(() => permission !== undefined);
              if (permission !== 'once') return;
            }
            emit('session.tool.input.started', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'late_read', name: 'read' });
            emit('session.tool.called', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'late_read', input: { path: '/workspace/late.md' } });
            emit('session.tool.success', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'late_read', content: [{ type: 'text', text: 'Late child result' }] });
            childIdle('ses_test', 'ses_child', 'completed', '');
          };
        } else promptEventReleases.set(body.id, async () => {
          if (body.text === 'background-approval' || body.text === 'background-nested') {
            const interactionSession = body.text === 'background-nested' ? 'ses_grand' : 'ses_child';
            if (body.text === 'background-nested') {
              backgroundSpawn('ses_child', 'nested', 'ses_grand', { agent: 'worker' }, 'msg_child');
              emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Child result' });
              // The child idles with its grandchild still at work.
              childIdle('ses_test', 'ses_child', 'running', 'Child result');
            }
            permission = undefined; form = undefined;
            emit('permission.asked', { sessionID: interactionSession, id: 'per_test', action: 'shell', resources: ['echo child'], save: ['echo *'] });
            emit('form.created', { form: { id: 'frm_test', sessionID: interactionSession, title: 'Child color', fields: [{ key: 'q0', type: 'string', title: 'Pick a child color', options: [{ value: 'blue', label: 'Blue' }] }] } });
            await waitForInteraction(() => permission !== undefined && form !== undefined);
            if (permission !== 'once' || readForm()?.q0 !== 'blue') return;
            if (body.text === 'background-nested') {
              childIdle('ses_child', 'ses_grand', 'completed', '');
              // The grandchild's report wakes the child for another round.
              emit('session.execution.started', { sessionID: 'ses_child' });
            }
          }
          if (body.text === 'background-followup-joined') {
            // The first prompt only read a file before the follow-up arrived, so one answer covers both;
            // the third prompt arrives after that answer and gets its own.
            emit('session.inbox.delivered', { sessionID: 'ses_child', inboxID: 'prompt_tool_followup' });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Notes and tags answer' });
            emit('session.inbox.delivered', { sessionID: 'ses_child', inboxID: 'prompt_tool_third' });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child_third', ordinal: 0, text: 'Links answer' });
            childIdle('ses_test', 'ses_child', 'completed', 'Links answer');
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          if (body.text === 'background-followup-intervening') {
            // A prompt no spawn sent reaches the child between its spawns' prompts.
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Child result' });
            emit('session.inbox.enqueued', { sessionID: 'ses_child', inboxID: 'prompt_unrelated', item: { type: 'user', delivery: 'steer', payload: { text: 'Unrelated note' } } });
            emit('session.inbox.delivered', { sessionID: 'ses_child', inboxID: 'prompt_unrelated' });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child_unrelated', ordinal: 0, text: 'Unrelated answer' });
            emit('session.inbox.delivered', { sessionID: 'ses_child', inboxID: 'prompt_tool_followup' });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child_followup', ordinal: 0, text: 'Follow-up result' });
            childIdle('ses_test', 'ses_child', 'completed', 'Follow-up result');
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          if (body.text === 'background-reused-id') {
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Child result' });
            emit('session.inbox.delivered', { sessionID: 'ses_child', inboxID: 'prompt_reused' });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child_followup', ordinal: 0, text: 'Follow-up result' });
            childIdle('ses_test', 'ses_child', 'completed', 'Follow-up result');
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          if (body.text === 'background-followup-cancelled') {
            // Cancelling the child's run reports only the prompt it took; the queued follow-up then runs.
            childIdle('ses_test', 'ses_child', 'cancelled', 'Subagent cancelled');
            emit('session.execution.started', { sessionID: 'ses_child' });
            emit('session.inbox.delivered', { sessionID: 'ses_child', inboxID: 'prompt_tool_followup' });
            emit('session.tool.input.started', { sessionID: 'ses_child', assistantMessageID: 'msg_child_followup', id: 'followup_read', name: 'read' });
            emit('session.tool.called', { sessionID: 'ses_child', assistantMessageID: 'msg_child_followup', id: 'followup_read', input: { path: '/workspace/tags.md' } });
            emit('session.tool.success', { sessionID: 'ses_child', assistantMessageID: 'msg_child_followup', id: 'followup_read', content: [{ type: 'text', text: 'Follow-up read result' }] });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child_followup', ordinal: 0, text: 'Follow-up result' });
            childIdle('ses_test', 'ses_child', 'completed', 'Follow-up result');
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          if (body.text === 'background-followup') {
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Child result' });
            emit('session.inbox.delivered', { sessionID: 'ses_child', inboxID: 'prompt_tool_followup' });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child_followup', ordinal: 0, text: 'Follow-up result' });
            childIdle('ses_test', 'ses_child', 'completed', 'Follow-up result');
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          if (body.text === 'background-nested-legacy') {
            // OpenCode 2.2 reports the child done at its first idle even while its grandchild runs; the
            // grandchild's report later lands in the child's inbox and wakes it.
            backgroundSpawn('ses_child', 'nested', 'ses_grand', { agent: 'worker' }, 'msg_child');
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Child result' });
            childIdle('ses_test', 'ses_child', 'completed', 'Child result');
            emit('session.text.ended', { sessionID: 'ses_grand', assistantMessageID: 'msg_grand', ordinal: 0, text: 'Grand result' });
            childIdle('ses_child', 'ses_grand', 'completed', 'Grand result');
            emit('session.execution.started', { sessionID: 'ses_child' });
            emit('session.execution.succeeded', { sessionID: 'ses_child' });
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          if (body.text === 'background-error') {
            // A failed child's report carries the failure, not the child's last progress text.
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Still indexing' });
            childIdle('ses_test', 'ses_child', 'error', 'Rate limit exhausted');
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          if (body.text === 'background-rerun' || body.text === 'background-rerun-legacy') {
            // The child idles while its background shell runs, then the shell's exit wakes it. OpenCode
            // 2.3 reports that idle as still running; 2.2 already reports the child completed.
            const legacy = body.text === 'background-rerun-legacy';
            emit('session.tool.input.started', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'child_shell', name: 'shell' });
            emit('session.tool.called', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'child_shell', input: { command: 'sleep 1', background: true } });
            emit('session.tool.success', { sessionID: 'ses_child', assistantMessageID: 'msg_child', id: 'child_shell', content: [{ type: 'text', text: 'Command moved to the background (shell ID: sh_child).' }], metadata: { status: 'running', shellID: 'sh_child' } });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Child waiting' });
            childIdle('ses_test', 'ses_child', legacy ? 'completed' : 'running', legacy ? 'Child waiting' : 'Child waiting\n\nBackground work still running:\n- shell (sh_child): sleep 1');
            context.emit('shell.exited', { id: 'sh_child', exit: 0, status: 'exited' });
            emit('session.execution.started', { sessionID: 'ses_child' });
            emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child_final', ordinal: 0, text: 'Child result' });
            if (legacy) emit('session.execution.succeeded', { sessionID: 'ses_child' });
            else childIdle('ses_test', 'ses_child', 'completed', 'Child result');
            emit('session.execution.started', {});
            emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
            emit('session.execution.succeeded', {});
            return;
          }
          emit('session.text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_child', ordinal: 0, text: 'Child result' });
          childIdle('ses_test', 'ses_child', 'completed', 'Child result');
          emit('session.execution.started', {});
          if (body.text === 'background-auto-child-approval') {
            // The automatic reply launches its own child, which asks outside any requested run.
            emit('session.tool.input.started', { assistantMessageID: 'msg_background', id: 'tool_auto_child', name: 'subagent' });
            emit('session.tool.called', { assistantMessageID: 'msg_background', id: 'tool_auto_child', input: { agent: 'worker' } });
            emit('session.tool.progress', { assistantMessageID: 'msg_background', id: 'tool_auto_child', metadata: { sessionID: 'ses_auto_child', status: 'running' } });
            permission = undefined;
            emit('permission.asked', { sessionID: 'ses_auto_child', id: 'per_auto_child', action: 'shell', resources: ['echo auto child'], save: ['echo *'] });
            await waitForInteraction(() => permission !== undefined);
            // Only an approval lets the work finish; a rejection leaves the reply unfinished and the test waiting.
            if (permission !== 'once') return;
            emit('session.execution.succeeded', { sessionID: 'ses_auto_child' });
            emit('session.tool.success', { assistantMessageID: 'msg_background', id: 'tool_auto_child', content: [{ type: 'text', text: 'Auto child done' }], metadata: { sessionID: 'ses_auto_child', status: 'completed' } });
          }
          if (body.text === 'background-auto-approval') {
            // OpenCode's automatic reply to a finished child asks outside any requested run.
            permission = undefined;
            emit('permission.asked', { id: 'per_auto', action: 'shell', resources: ['echo auto'], save: ['echo *'] });
            await waitForInteraction(() => permission !== undefined);
            if (permission !== 'once') return;
          }
          emit('session.text.ended', { assistantMessageID: 'msg_background', ordinal: 0, text: 'Automatic reply' });
          // A stopped automatic reply stays open until the client interrupts it.
          if (body.text !== 'background-stop') emit('session.execution.succeeded', {});
        });
      }
      emit('session.tool.input.started', { assistantMessageID, id: 'reused_tool', name: 'read' });
      emit('session.tool.called', { assistantMessageID, id: 'reused_tool', input: { path: '/workspace/notes.md' } });
      emit('session.tool.success', { assistantMessageID, id: 'reused_tool', content: [{ type: 'text', text: 'Read result' }] });
      emit('session.text.delta', { assistantMessageID, ordinal: 0, delta: 'Finished ' });
      emit('session.text.ended', { assistantMessageID, ordinal: 0, text: 'Finished review' });
      emit('session.step.ended', { tokens: { input: 100, output: 30, reasoning: 5, cache: { read: 20, write: 10 } } });
      // Native history keeps earlier turns; each turn completes 1234ms after its user entry.
      messages.push(userMessage, { id: assistantMessageID, type: 'assistant', time: { created: userMessage.time.created + 1, completed: userMessage.time.created + 1234 }, finish: 'stop', tokens: { input: 100, output: 30, reasoning: 5, cache: { read: 20, write: 10 } }, content: [{ type: 'text', text: 'Finished review' }] });
      emit('session.execution.succeeded', {}); becomeIdle();
    }); return;
  }
  res.writeHead(404).end();
};
return { handle };
}

/** @param {PeerContext} context @returns {Scenario} */
function workspaceScenario(context) {
const forms = context.forms, feeds = context.feeds, emit = context.emit;
let sequence = 0, commandReads = 0;
let dropStageResponse = false;
/** @type {Array<() => void> | null} */
let heldCommands = null;
const store = env.OPENCODE_DB + '.sessions.json';
const saved = env.OPENCODE_DB !== ':memory:' && fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {sessions:[],deleted:[],sequence:0};
/** @type {Map<string, WireObject>} */
const sessions = new Map(saved.sessions);
/** @type {string[]} */
const deleted = saved.deleted;
sequence = saved.sequence;
/** @type {Array<() => void> | null} */
let held = null;
// Native HTTP responses may fail or remain pending independently of SSE delivery.
/** @type {Map<string, {status: number, body: unknown}>} */
const routeErrors = new Map();
/** @type {Map<string, {pending: Array<() => void>, arrivals: Array<() => void>}>} */
const heldRoutes = new Map();
const save = () => { if (env.OPENCODE_DB !== ':memory:') fs.writeFileSync(store, JSON.stringify({sessions:[...sessions],deleted,sequence})); };
const config = readConfig, agents = readAgents;
/** @type {{initial?: WireObject[], build: WireObject} | undefined} */
let agentStartup;

/** @type {Handler} */
const handle = async (req, res, url, body, route) => {
 const parts = route.split('/'), id = parts[3];
 /** @param {unknown} data */
 const reply = data => res.end(JSON.stringify({data}));
 if (route === '/fixture/route-error') {
   if (body.status) routeErrors.set(body.route, { status: body.status, body: body.error });
   else routeErrors.delete(body.route);
   res.writeHead(204).end(); return;
 }
 if (route === '/fixture/hold-route') {
   heldRoutes.set(body.route, { pending: [], arrivals: [] }); res.writeHead(204).end(); return;
 }
 if (route === '/fixture/wait-route') {
   const held = heldRoutes.get(url.searchParams.get('route') || '');
   if (!held) { res.writeHead(409).end('Route is not held'); return; }
   const arrived = () => reply({ count: held.pending.length });
   if (held.pending.length) arrived(); else held.arrivals.push(arrived);
   return;
 }
 if (route === '/fixture/release-route') {
   const held = heldRoutes.get(body.route);
   heldRoutes.delete(body.route);
   for (const release of held?.pending || []) release();
   res.writeHead(204).end(); return;
 }
 const heldRoute = heldRoutes.get(route);
 if (heldRoute) await new Promise(resolve => {
   heldRoute.pending.push(() => resolve(undefined));
   for (const arrived of heldRoute.arrivals.splice(0)) arrived();
 });
 const fault = routeErrors.get(route);
 if (fault) { res.writeHead(fault.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(fault.body)); return; }
 if (route === '/fixture/config') return reply({ config:config(), path:env.OPENCODE_CONFIG });
 // Native names the calling session in the request metadata of every MCP tool call.
 if (route === '/fixture/session-tool') {
   const server = config().mcp?.servers?.claudian_sessions;
   if (!server) return reply({ isError: true, text: 'missing server' });
   try {
     const response = await fetch(server.url, {
       method: 'POST', headers: { 'Content-Type': 'application/json', ...server.headers },
       body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: body.list ? 'tools/list' : 'tools/call', params: body.list ? {} : {
         name: body.tool, arguments: body.args, ...(body.sessionID ? { _meta: { 'ai.opencode/sessionID': body.sessionID } } : {}),
       } }),
       ...(body.cancelAfterMs ? { signal: AbortSignal.timeout(body.cancelAfterMs) } : {}),
     });
     if (!response.ok) return reply({ isError: true, text: 'HTTP ' + response.status });
     const { result } = /** @type {WireObject} */ (await response.json());
     return reply(body.list ? { tools: result.tools.map((/** @type {WireObject} */ tool) => tool.name) } : { isError: result.isError, text: result.content[0].text });
   } catch (error) { return reply({ isError: true, text: error instanceof Error ? error.message : String(error) }); }
 }
 if (route === '/fixture/event') { emit(body.type, body.data); res.writeHead(204).end(); return; }
 if (route === '/fixture/disconnect') { for(const f of feeds) f.end(); res.writeHead(204).end(); return; }
 if (route === '/api/session/global/form/form_owned' && req.method==='DELETE') { emit('form.cancelled',{sessionID:'global',id:'form_owned'}); res.writeHead(204).end(); return; }
 // Saved provider credentials live in the native database.
 if (route === '/api/mcp') return replyMCPServers(res);
 if (route === '/api/model') return reply(env.OPENCODE_DB === ':memory:' ? [{ id:'free', providerID:'opencode', name:'Free', enabled:true, variants:[] }] : [{ id:'chat', providerID:'local', name:env.GENERATION || 'Chat ' + path.basename(env.OPENCODE_DB), enabled:true, variants:[] }]);
 if (route === '/api/form') return reply([...forms.values()]);
 if (route.startsWith('/api/experimental/session/') && route.endsWith('/wait')) return setTimeout(() => { res.writeHead(204).end(); }, 50);
 if (route === '/api/info') return reply({pid:process.pid});
 if (route === '/fixture/command-reads') return reply(commandReads);
 if (route === '/fixture/hold-commands') { heldCommands = []; res.writeHead(204).end(); return; }
 if (route === '/fixture/release-commands') { const pending = heldCommands ?? []; heldCommands = null; for (const send of pending) send(); res.writeHead(204).end(); return; }
 if (route === '/api/command') { commandReads++; const send = () => reply(fs.existsSync(env.PROCESS_LOG + '.commands') ? JSON.parse(fs.readFileSync(env.PROCESS_LOG + '.commands','utf8')) : [{ name: 'init' }]); if (heldCommands) heldCommands.push(send); else send(); return; }
 if (route === '/fixture/agent-startup') {
   agentStartup = { initial: body.initial, build: body.build };
   res.writeHead(204).end(); return;
 }
 if (route === '/api/agent') {
   // OpenCode can serve the built-ins before publishing the configured catalog.
   if (agentStartup?.initial) {
     const initial = agentStartup.initial;
     delete agentStartup.initial;
     return reply(initial);
   }
   return reply(agents().map(agent => agentStartup && agent.id === 'build' ? agentStartup.build : agent));
 }
 if (route === '/fixture/sessions') return reply({ ids:[...sessions.keys()], held:held?.length ?? 0, deleted });
 if (route === '/fixture/drop-stage-response') { dropStageResponse = true; res.writeHead(204).end(); return; }
 if (route === '/fixture/system') return reply({ sessions:Object.fromEntries([...sessions].map(([id,s]) => [id, agents().find(a => a.id === s.agent)?.system ?? null])), agents:agents().map(a => a.id) });
 if (route === '/fixture/hold-sessions') { held = []; res.writeHead(204).end(); return; }
 if (route === '/fixture/release-sessions') { const pending = held ?? []; held = null; for (const send of pending) send(); res.writeHead(204).end(); return; }
 if (route === '/api/session') { const id = 'ses_' + (++sequence); const session = {id, agent:body.agent, ...(body.location ? {location:body.location} : {})}; sessions.set(id,session); save(); if (held) { held.push(() => reply(session)); return; } return reply(session); }
 const session = sessions.get(id);
 if (!session) { res.writeHead(404).end(); return; }
 if (parts.length === 4 && req.method === 'DELETE') { sessions.delete(id); deleted.push(id); save(); res.writeHead(204).end(); return; }
 if (parts.length === 4) return reply(session);
 // A native fork copies the source's stored context into an independent child.
 if (parts[4] === 'fork') { const child={...session,id:'ses_'+(++sequence),context:[...(session.context||[])]}; sessions.set(child.id,child); save(); if (held) { held.push(() => reply(child)); return; } return reply(child); }
 if (parts[4] === 'message') { replyHistoryPage(res, url, session.rows ?? [{id:'msg_source',type:'assistant',content:[{type:'text',text:'Source reply'}]}]); return; }
 if (parts[4] === 'revert') {
  if (parts[5] === 'stage') {
   session.revert = { messageID:body.messageID, files:body.files ? [{ file:'note.md' }] : [] };
   if (dropStageResponse) { dropStageResponse = false; res.destroy(); return; }
   return reply(session.revert);
  }
  if (parts[5] === 'commit' && session.revert) {
   const index = session.rows.findIndex((/** @type {NativeMessage} */ row) => row.id === session.revert.messageID);
   session.rows.splice(index);
   session.context.splice(index);
  }
  delete session.revert;
  save();
  res.writeHead(204).end(); return;
 }
 if (parts[4] === 'agent') { session.agent=body.agent; res.writeHead(204).end(); return; }
 if (parts[4] === 'model') { session.model=body.model; save(); res.writeHead(204).end(); return; }
 if (parts[4] === 'interrupt') { emit('session.execution.interrupted',{sessionID:id}); res.writeHead(204).end(); return; }
 if (parts[4] === 'prompt' || parts[4] === 'command') {
  if (parts[4] === 'prompt') {
   // Record the native context each prompt sees before the turn joins it.
   const context = session.context = session.context || [];
   fs.appendFileSync(env.PROCESS_LOG + '.prompts', JSON.stringify({sessionID:id,context:[...context],text:body.text}) + '\n');
   session.rows ??= [];
   session.rows.push({ id:body.id, type:'user' }, { id:session.rows.length === 0 ? 'msg_source' : 'reply_' + body.id, type:'assistant', snapshot:{start:'base'} });
   context.push(body.text, 'Reply to ' + body.text); save();
  }
  reply({id:'msg_user'});
  setImmediate(()=>{
   emit('session.execution.started',{sessionID:id});
   emit('session.text.delta',{sessionID:id,assistantMessageID:'msg_'+id,ordinal:0,delta:parts[4] === 'command' ? 'Command: ' + body.name : body.text});
   if(body.text !== 'hold') emit('session.execution.succeeded',{sessionID:id});
  }); return;
 }
 res.writeHead(404).end();
};
return { handle };
}

/** @param {PeerContext} context @returns {Scenario} */
function metadataScenario(context) {
  let reads = 0, commandReads = 0, skillReads = 0;
  /** @param {string} type */
  const emit = type => context.emit(type, {});
  if (!env.NO_CATALOG_EVENTS) fs.watchFile(env.CATALOG_FILE, { interval: 20 }, () => emit('model.updated'));
  if (!env.NO_CATALOG_EVENTS) fs.watchFile(env.CATALOG_FILE + '.providers', { interval: 20 }, () => emit('provider.updated'));
  if (!env.NO_CATALOG_EVENTS) fs.watchFile(env.CATALOG_FILE + '.commands', { interval: 20 }, () => emit('command.updated'));
  if (!env.NO_CATALOG_EVENTS) fs.watchFile(env.CATALOG_FILE + '.skills', { interval: 20 }, () => emit('skill.updated'));
  /** @param {string} suffix */
  const waitForRelease = async suffix => {
    while (fs.existsSync(env.CATALOG_FILE + suffix)) await new Promise(resolve => setTimeout(resolve, 10).unref());
  };
  let activated = !env.ACTIVATION_DELAY_MS && !fs.existsSync(env.CATALOG_FILE + '.activation-hold'), activation;

/** @type {Handler} */
const handle = async (req, res, url) => {
    if (req.method !== 'GET' || !['/api/model', '/api/command', '/api/skill', '/api/integration', '/api/provider'].includes(url.pathname)) {
      res.writeHead(405); res.end(); return;
    }
    // Provider display names are optional: without a providers file the endpoint is absent, as in older versions.
    if (url.pathname === '/api/provider') {
      if (!fs.existsSync(env.CATALOG_FILE + '.providers')) { res.writeHead(404); res.end(); return; }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ location: { directory: process.cwd() }, data: JSON.parse(fs.readFileSync(env.CATALOG_FILE + '.providers', 'utf8')) }));
      return;
    }
    activation ??= (async () => {
      await waitForRelease('.activation-hold');
      if (env.ACTIVATION_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(env.ACTIVATION_DELAY_MS)));
      activated = true;
    })();
    if (url.pathname === '/api/integration') {
      fs.writeFileSync(env.ENDPOINT_FILE + '.integration', '');
      if (env.INTEGRATION_STATUS === 'hang') {
        res.on('close', () => fs.writeFileSync(env.ENDPOINT_FILE + '.integration-aborted', ''));
        return;
      }
      if (env.INTEGRATION_STATUS) { res.writeHead(Number(env.INTEGRATION_STATUS)).end(); return; }
      await activation;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [] })); return;
    }
    if (fs.existsSync(env.CATALOG_FILE + '.invalid')) {
      res.setHeader('Content-Type', 'application/json');
      res.end('{}'); return;
    }
    if (url.pathname === '/api/command') {
      fs.writeFileSync(env.ENDPOINT_FILE + '.command-read', '');
      if (fs.existsSync(env.CATALOG_FILE + '.command-error')) {
        res.writeHead(500).end('Command catalog unavailable'); return;
      }
    }
    if (url.pathname === '/api/model' && fs.existsSync(env.CATALOG_FILE + '.error')) {
      const error = JSON.parse(fs.readFileSync(env.CATALOG_FILE + '.error', 'utf8'));
      res.writeHead(error.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(error.body)); return;
    }
    if (url.pathname === '/api/model') {
      reads++;
      fs.writeFileSync(env.ENDPOINT_FILE + '.read', String(reads));
      if (fs.existsSync(env.CATALOG_FILE + '.hang') || reads > 1 && fs.existsSync(env.CATALOG_FILE + '.hang-after-first')) {
        fs.writeFileSync(env.ENDPOINT_FILE + '.model-pending', '');
        res.on('close', () => fs.writeFileSync(env.ENDPOINT_FILE + '.model-aborted', ''));
        return;
      }
      while (fs.existsSync(env.CATALOG_FILE + '.hold')) await new Promise(resolve => setTimeout(resolve, 10));
      if (res.destroyed) return;
    }
    const catalog = JSON.parse(fs.readFileSync(env.CATALOG_FILE, 'utf8'))
      .filter(/** @param {WireObject} model */ model => activated || model.providerID !== 'opencode-go');
    // A fresh native instance loads its command catalog after its first read.
    let data = url.pathname === '/api/model'
      ? catalog
      : url.pathname === '/api/skill'
        ? (fs.existsSync(env.CATALOG_FILE + '.skills') ? JSON.parse(fs.readFileSync(env.CATALOG_FILE + '.skills', 'utf8')) : [{ id: 'writing', name: 'writing', description: 'Writing guide', path: '/skills/writing/SKILL.md', content: '' }])
        : (fs.existsSync(env.CATALOG_FILE + '.commands') ? JSON.parse(fs.readFileSync(env.CATALOG_FILE + '.commands', 'utf8')) : [{ name: 'review', description: 'Review changes' }]);
    // Older v2 instances can return empty startup snapshots before discovery completes, without events.
    const resourceReads = url.pathname === '/api/model' ? reads : url.pathname === '/api/command' ? ++commandReads : ++skillReads;
    if (resourceReads <= Number(env.EMPTY_INITIAL_READS || 0)) data = [];
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ location: { directory: process.cwd() }, data }));
};
return { handle,
  async beforeSubscribe(res) {
      fs.writeFileSync(env.ENDPOINT_FILE + '.event-pending', '');
      res.on('close', () => fs.writeFileSync(env.ENDPOINT_FILE + '.event-closed', ''));
      while (fs.existsSync(env.CATALOG_FILE + '.event-hold')) await new Promise(resolve => setTimeout(resolve, 10));
      if (res.destroyed) return;
  },
  afterSubscribe() { fs.writeFileSync(env.ENDPOINT_FILE + '.subscribed', ''); },
  async ready(url) {
    // Publish atomically: tests poll for this file and read it immediately.
    fs.writeFileSync(env.ENDPOINT_FILE + '.tmp', url);
    fs.renameSync(env.ENDPOINT_FILE + '.tmp', env.ENDPOINT_FILE);
    fs.writeFileSync(env.ENDPOINT_FILE + '.pid', String(process.pid));
    await waitForRelease('.ready-hold');
    setTimeout(() => process.stdout.write(JSON.stringify({ url: env.INVALID_READY === '1' ? 'https://example.com' : url }) + '\n'), Number(env.READY_DELAY_MS || 0));  },
  close() { for (const suffix of ['', '.providers', '.commands', '.skills']) fs.unwatchFile(env.CATALOG_FILE + suffix); },
};
}

/** @param {PeerContext} context @returns {Scenario} */
function historyScenario(context) {
  const options = context.options;
  /** @type {Handler} */
  const handle = async (req, res, url, body, route) => {
    const match = /^\/api\/session\/([^/]+)(?:\/(message|fork))?$/.exec(route);
    const id = match && decodeURIComponent(match[1]);
    const state = fs.existsSync(env.OPENCODE_DB) ? JSON.parse(fs.readFileSync(env.OPENCODE_DB, 'utf8')) : {};
    const sessions = options.historyFormat === 'checkpoint' ? state.sessions : state;
    const value = id ? sessions[id] : undefined;
    if (!value || !match) {
      res.writeHead(404).end(JSON.stringify({ _tag: 'SessionNotFoundError', sessionID: id, message: 'Session not found: ' + id })); return;
    }
    /** @type {HistorySession} */
    const session = Array.isArray(value) ? { messages: value } : value;
    if (match[2] === 'message') {
      replyHistoryPage(res, url, session.messages, options.pageSize); return;
    }
    if (match[2] === 'fork' && req.method === 'POST') {
      if (options.failFork) { res.writeHead(500).end('Native fork failed'); return; }
      const boundary = body.before ? session.messages.findIndex(message => message.id === body.before) : session.messages.length;
      if (boundary < 0) { res.writeHead(400).end(); return; }
      if (options.historyFormat === 'checkpoint') state.requests.push(body);
      const child = options.forkId || 'child-' + (state.requests?.length || Object.keys(sessions).length);
      const messages = session.messages.slice(0, boundary).map((message, index) => ({ ...message, id: child + '-' + index }));
      sessions[child] = options.historyFormat === 'checkpoint' ? messages : { ...session, messages };
      // As OpenCode 2.4 records it: the copy stops before `before`, or runs through the source's last message.
      if (options.historyFormat === 'checkpoint') state.lineage = { ...state.lineage, [child]: { sessionID: id, boundary: body.before
        ? { type: 'before', messageID: body.before } : { type: 'through', messageID: session.messages.at(-1)?.id } } };
      fs.writeFileSync(env.OPENCODE_DB, JSON.stringify(state));
      res.end(JSON.stringify({ data: { id: child } })); return;
    }
    const fork = options.historyFormat === 'checkpoint' && id ? state.lineage?.[id] : undefined;
    res.end(JSON.stringify({ data: { id, ...(session.model ? { model: session.model } : {}), ...(session.time ? { time: session.time } : {}), ...(fork ? { fork } : {}) } }));
  };
  return { handle };
}

module.exports = { startNativePeer };
if (require.main === module) startNativePeer(JSON.parse(fs.readFileSync(__filename + '.json', 'utf8')));
