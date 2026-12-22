import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { pathToFileURL } from 'node:url';

// A deterministic external Pi RPC peer that loads the generated launch extensions.
if (process.argv.includes('--version')) { process.stdout.write('pi 1.1.0\n'); process.exit(0); }
const root = process.env.CLAUDIAN_TEST_PI_ROOT;
const args = process.argv.slice(2);
const sessionIndex = args.indexOf('--session');
const noSession = args.includes('--no-session');
const sessionFile = noSession ? null : sessionIndex < 0 ? path.join(root, 'source.jsonl') : args[sessionIndex + 1];
const memoryRecords = [];
const contextsFile = path.join(root, 'contexts.jsonl');
const pendingDialogs = new Map();
const write = record => process.stdout.write(JSON.stringify(record) + '\n');
const respond = (request, data) => write({ type: 'response', id: request.id, command: request.type, success: true, data });
const readRecords = file => file === null ? memoryRecords : fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  : [];
let leafId = readRecords(sessionFile).filter(record => record.id && record.type !== 'session').at(-1)?.id ?? null;
let cancelTree = false;
// Tree faults strike after native navigation, when the extension reports where it moved.
let treeFault = null;
let nextReply = null;
let queueNextSteer = false;
const commands = new Map();
const tools = new Map();
const toolControllers = new Map();
let dialogCounter = 0;
let startupToolAttempted = false;
for (let extensionIndex = 0; extensionIndex < args.length; extensionIndex++) {
  if (args[extensionIndex] !== '--extension') continue;
  const sdkDir = path.join(path.dirname(args[extensionIndex + 1]), 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ type: 'module', main: 'index.js' }));
  fs.copyFileSync(new URL('./PiSessionManager.mjs', import.meta.url), path.join(sdkDir, 'index.js'));
  // The generated extensions are plain JavaScript; older Linux fixture Node versions need .mjs.
  const moduleFile = args[extensionIndex + 1] + '.mjs';
  fs.copyFileSync(args[extensionIndex + 1], moduleFile);
  const extension = await import(pathToFileURL(moduleFile).href);
  extension.default({
    registerCommand: (name, command) => commands.set(name, command),
    registerTool: tool => tools.set(tool.name, tool),
    appendEntry: customType => {
      const entry = { type: 'custom', customType, id: `anchor-${Date.now()}`, parentId: leafId };
      fs.appendFileSync(sessionFile, JSON.stringify(entry) + '\n');
      leafId = entry.id;
    },
  });
}
const extensionContext = {
  isIdle: () => true,
  sessionManager: {
    getLeafId: () => leafId,
    getSessionId: () => readRecords(sessionFile)[0]?.id,
    getSessionFile: () => sessionFile,
    getEntry: id => readRecords(sessionFile).find(record => record.id === id),
  },
  navigateTree: async id => {
    if (cancelTree) return { cancelled: true };
    if (id === leafId) return { cancelled: false };
    const entry = readRecords(sessionFile).find(record => record.id === id);
    if (!entry) throw new Error('Missing tree entry');
    leafId = entry.message?.role === 'user' || entry.type === 'custom_message' ? entry.parentId : entry.id;
    return { cancelled: false };
  },
  switchSession: async (file, options) => {
    if (cancelTree) return { cancelled: true };
    leafId = readRecords(file).at(-1)?.id ?? null;
    await options?.withSession?.(extensionContext);
    return { cancelled: false };
  },
  ui: {
    input: (title, placeholder, options = {}) => new Promise(resolve => {
      const id = `tool-dialog-${++dialogCounter}`;
      const finish = value => {
        pendingDialogs.delete(id);
        options.signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      const abort = () => finish(undefined);
      if (options.signal?.aborted) return abort();
      pendingDialogs.set(id, { finish });
      options.signal?.addEventListener('abort', abort, { once: true });
      write({ type: 'extension_ui_request', id, method: 'input', title, placeholder });
    }),
    setStatus: (statusKey, statusText) => {
      const reply = JSON.parse(statusText);
      if (treeFault && reply.cancelled === false && reply.leafId === treeFault.leafId) {
        const { kind } = treeFault;
        treeFault = null;
        if (kind === 'lose-reply') process.exit(18);
        // An unreadable transcript makes the client's history read fail until the test restores access.
        fs.chmodSync(sessionFile, 0o000);
      }
      write({ type: 'extension_ui_request', method: 'setStatus', statusKey, statusText });
    } },
};

// Start consuming stdin only once extension loading has finished.
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  const request = JSON.parse(line);
  switch (request.type) {
    case 'get_state': {
      if (process.env.CLAUDIAN_TEST_PI_STARTUP_TOOL === '1' && !startupToolAttempted) {
        startupToolAttempted = true;
        const tool = tools.get('claudian_send_message');
        write({ type: 'tool_execution_start', toolCallId: 'startup', toolName: tool.name, args: { sessionId: 'recipient', text: 'Too early' } });
        void tool.execute('startup', { sessionId: 'recipient', text: 'Too early' }, new AbortController().signal, undefined, extensionContext).then(result => {
          fs.writeFileSync(path.join(root, 'startup-tool.json'), JSON.stringify(result));
          write({ type: 'tool_execution_end', toolCallId: 'startup', toolName: tool.name, result });
        });
      }
      const [header] = readRecords(sessionFile);
      respond(request, {
        sessionId: header?.id ?? 'pi-source',
        sessionFile: process.env.CLAUDIAN_TEST_PI_MISMATCH === '1' ? path.join(root, 'wrong.jsonl') : sessionFile,
        pid: process.pid,
      });
      break;
    }
    case 'fixture_launch': {
      const promptFile = args[args.indexOf('--system-prompt') + 1];
      respond(request, { cwd: process.cwd(), args, promptFile, prompt: args.includes('--system-prompt') ? fs.readFileSync(promptFile, 'utf8') : null,
        sessionDir: process.env.PI_CODING_AGENT_SESSION_DIR, customValue: process.env.PI_FIXTURE_VALUE });
      break;
    }
    case 'get_available_models': respond(request, { models: [{ id: 'fixture', name: 'Fixture', provider: 'test', input: ['text'], reasoning: false, contextWindow: 1000 }] }); break;
    case 'get_commands': respond(request, { commands: [...commands.keys()].map(name => ({ name, source: 'extension' })) }); break;
    case 'fixture_tree_cancel': cancelTree = request.cancel; respond(request, {}); break;
    case 'fixture_tree_fault': treeFault = { kind: request.kind, leafId: request.leafId }; respond(request, {}); break;
    case 'fixture_queue_steer': queueNextSteer = true; respond(request, {}); break;
    case 'fixture_hold_next':
      nextReply = request.userOnly === true ? 'user-only' : 'held';
      respond(request, {});
      break;
    case 'set_model':
    case 'set_thinking_level':
      respond(request, {}); break;
    case 'get_session_stats': {
      const byId = new Map(readRecords(sessionFile).map(record => [record.id, record]));
      let usage;
      for (let id = leafId; id && byId.has(id); id = byId.get(id).parentId) {
        const message = byId.get(id).message;
        if (message?.role === 'assistant' && message.usage) { usage = message.usage; break; }
      }
      respond(request, { contextUsage: { tokens: usage ? usage.input + usage.output : null, contextWindow: 200000 } });
      break;
    }
    case 'fixture_fail':
      respond(request, {});
      write({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Fixture failure' } });
      write({ type: 'agent_end' });
      write({ type: 'agent_settled' });
      break;
    case 'steer':
    case 'prompt': {
      if (request.type === 'steer' && queueNextSteer) {
        queueNextSteer = false;
        respond(request, { disposition: 'queued' });
        break;
      }
      if (request.message?.startsWith('replay:')) {
        // Writes captured native events and leaves the run open, as while a tool is still executing.
        respond(request, { disposition: 'started' });
        write({ type: 'agent_start' });
        process.stdout.write(fs.readFileSync(new URL(request.message.slice('replay:'.length), import.meta.url), 'utf8'));
        break;
      }
      const commandName = request.message?.split(' ')[0]?.slice(1);
      if (request.message?.startsWith('/') && commands.has(commandName)) {
        await commands.get(commandName).handler(request.message.slice(commandName.length + 2), extensionContext);
        respond(request, { disposition: 'handled' });
        break;
      }
      const reply = nextReply ?? (request.message === 'fixture:hold' ? 'held' : 'complete');
      nextReply = null;
      const records = readRecords(sessionFile);
      const byId = new Map(records.map(record => [record.id, record]));
      const activeIds = [];
      for (let id = leafId; id && byId.has(id); id = byId.get(id).parentId) activeIds.unshift(id);
      const ordinal = readRecords(contextsFile).length + 1;
      fs.appendFileSync(contextsFile, JSON.stringify({
        file: sessionFile, ...(noSession ? { text: request.message, images: request.images ?? [] } : {}), ids: activeIds.filter(id => byId.get(id).type === 'message'),
      }) + '\n');
      const entries = [
        { type: 'message', id: `pi-user-${ordinal}`, parentId: leafId,
          message: { role: 'user', content: request.message } },
        { type: 'message', id: `pi-assistant-${ordinal}`, parentId: `pi-user-${ordinal}`,
          message: { role: 'assistant', usage: { input: ordinal * 1000, output: 10 }, content: [{ type: 'text', text: `Reply ${ordinal}` }] } },
      ];
      if (reply === 'user-only') entries.pop();
      leafId = entries.at(-1).id;
      if (noSession) memoryRecords.push(...entries);
      else fs.appendFileSync(sessionFile, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
      respond(request, { disposition: request.type === 'steer' ? 'queued' : 'started' });
      write({ type: 'agent_start' });
      write({ type: 'message_update', assistantMessageEvent: { text_delta: `Reply ${ordinal}` } });
      if (reply === 'complete') {
        write({ type: 'agent_end' });
        write({ type: 'agent_settled' });
      }
      break;
    }
    case 'fixture_tools': respond(request, { tools: [...tools.values()].map(({ name, parameters }) => ({ name, parameters })) }); break;
    case 'fixture_tool': {
      const tool = tools.get(request.name);
      if (!tool) { respond(request, { isError: true, content: [{ type: 'text', text: 'Tool not registered' }] }); break; }
      const controller = new AbortController();
      toolControllers.set(request.toolCallId, controller);
      write({ type: 'tool_execution_start', toolCallId: request.toolCallId, toolName: tool.name, args: request.args });
      // Like Pi RPC, keep reading stdin while the extension waits for its UI response.
      void tool.execute(request.toolCallId, request.args, controller.signal, undefined, extensionContext).then(result => {
        write({ type: 'tool_execution_end', toolCallId: request.toolCallId, toolName: tool.name, result, isError: result.isError });
        respond(request, result);
      }).finally(() => toolControllers.delete(request.toolCallId));
      break;
    }
    case 'fixture_tool_end':
      toolControllers.get(request.toolCallId)?.abort();
      respond(request, {});
      break;
    case 'fixture_private_input':
      pendingDialogs.set(request.dialogId, request);
      write({ type: 'extension_ui_request', id: request.dialogId, method: 'input', title: 'claudian-session-tools', placeholder: JSON.stringify(request.payload) });
      break;
    case 'fixture_emit': write(request.event); respond(request, {}); break;
    case 'abort':
      for (const controller of toolControllers.values()) controller.abort();
      respond(request, {});
      break;
    case 'fixture_echo': respond(request, { value: request.value }); break;
    case 'fixture_extension':
      pendingDialogs.set('dialog-1', request);
      write({ type: 'extension_ui_request', id: 'dialog-1', method: 'confirm', title: 'Proceed?' });
      break;
    case 'extension_ui_response': {
      const pending = pendingDialogs.get(request.id);
      if (pending?.finish) pending.finish(request.cancelled ? undefined : request.value);
      else if (pending) { pendingDialogs.delete(request.id); respond(pending, request); }
      break;
    }
    case 'fixture_hang': write({ type: 'fixture_waiting' }); break;
    case 'fixture_exit':
      process.stderr.write('fixture requested exit\n');
      process.exit(17);
      break;
    default:
      write({ type: 'response', id: request.id, success: false, error: `Unsupported fixture command: ${request.type}` });
  }
}
