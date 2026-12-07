import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import askUserQuestion from '@test/fixtures/providers/grok/extensions/ask-user-question.json';
import compactCompleted from '@test/fixtures/providers/grok/runtime/compaction-completed.json';
import stopHookBlocked from '@test/fixtures/providers/grok/runtime/stop-hook-blocked.json';
import turnCompleted from '@test/fixtures/providers/grok/runtime/turn-completed.json';
import { capturedSelectionPrompt, capturedSelections } from '@test/helpers/capturedSelections';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { GrokNativeProcess } from '@test/helpers/providers/grok/GrokNativeProcess';
import { createGrokVersionRunner, GROK_UNIFIED_VERSION, legacyGrokCLIBuild } from '@test/helpers/providers/grok/GrokVersionRunner';
import { writeGrokCatalog } from '@test/helpers/providers/grokSettings';
import { grokWSLToolUpdates } from '@test/helpers/providers/grokWSLTools';
import { NativeRPCError } from '@test/helpers/providers/NativeRPCTestProcess';
import { testDate } from '@test/helpers/testClock';
import { readWSLExec } from '@test/helpers/WSLLaunch';
import { WSLProcessFixture } from '@test/helpers/WSLProcessFixture';
import spawn from 'cross-spawn';

import type { ProviderExecutionEvent, ProviderExecutionRequest, ProviderExecutionSession,
  ProviderInteractionPort, ProviderSessionConfig } from '@/core/execution';
import { isRewindableExecutionSession } from '@/core/execution';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ClaudianSettings } from '@/core/types';
import { GrokExecutionBackend, type GrokExecutionBackendOptions } from '@/providers/grok/execution/GrokExecutionBackend';
import { GrokSessionLeases } from '@/providers/grok/execution/GrokSessionLeases';
import { encodeGrokSessionCwd } from '@/providers/grok/history/GrokHistoryPathResolver';
import { GrokCLIBuildDetector } from '@/providers/grok/runtime/GrokCLIBuildDetector';
import { updateGrokProviderSettings } from '@/providers/grok/settings';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

interface GrokProcessFactory { create(): GrokNativeProcess; }
const sessions: ProviderExecutionSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.dispose()));
  vi.mocked(spawn).mockReset();
});

function createBackend(host: ProviderHost, options: { processFactory: GrokProcessFactory; sessionLeases?: GrokSessionLeases }) {
  vi.mocked(spawn).mockImplementation(() => options.processFactory.create().child);
  const backend = new GrokExecutionBackend(host.getRuntimeHost('grok'), { cliBuild: legacyGrokCLIBuild(), sessionLeases: options.sessionLeases });
  return {
    createSession(config: ProviderSessionConfig) {
      const session = backend.createSession(config);
      sessions.push(session);
      return session;
    },
  };
}

async function createGrokHost(model = 'grok-4', settings: Partial<ClaudianSettings> = {}) {
  const { host } = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => 'grok' },
    settings: { ...settings, model: `grok/${model}`, providerConfigs: { grok: { enabled: true, visibleModels: [model, 'grok-3'] } } },
  });
  writeGrokCatalog(host.settings, { defaultModelId: model, fingerprint: 'fixture', refreshedAt: 1,
    models: [{ rawId: 'grok-3', displayName: 'Grok 3', supportsReasoning: false, reasoningEfforts: [] },
      { rawId: model, displayName: model, supportsReasoning: true, reasoningEfforts: [] }] });
  return host;
}

const interactionPort: ProviderInteractionPort = {
  askUserQuestion: vi.fn(),
  dismissInteraction: vi.fn(),
  requestApproval: vi.fn(),
};

// A host-absolute Vault root: native Windows normalizes a bare POSIX path to `\tmp\vault`.
const vaultRoot = path.resolve('/tmp/vault');

const sessionConfig: ProviderSessionConfig = {
  interactionPort,
  lifecycle: 'persistent',
  nativePersistence: 'enabled',
  resumeSeed: {
    providerSessionId: 'session-existing',
    providerState: { sessionDirectory: '/tmp/grok-session' },
  },
  workingDirectory: vaultRoot,
};

function executionRequest(text = 'hello'): ProviderExecutionRequest {
  return {
    configuration: {
      permissionMode: 'normal',
      model: 'grok/grok-4',
      reasoning: 'high',
      systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Be exact.' },
    },
    input: [{ text, type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
  };
}

async function collect(events: AsyncIterable<ProviderExecutionEvent>): Promise<ProviderExecutionEvent[]> {
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

it('dismisses a pending native question when its requesting turn loses the transport', async () => {
  const native = new GrokNativeProcess();
  let promptEntered!: () => void;
  const prompted = new Promise<void>(resolve => { promptEntered = resolve; });
  native.promptImplementation = () => { promptEntered(); return new Promise(() => {}); };
  let interactionEntered!: () => void;
  const entered = new Promise<void>(resolve => { interactionEntered = resolve; });
  let questionSignal: AbortSignal | undefined;
  let finishQuestion!: () => void;
  const dismissInteraction = vi.fn();
  const port: ProviderInteractionPort = {
    requestApproval: vi.fn(), dismissInteraction,
    askUserQuestion: (request, signal) => {
      questionSignal = signal;
      interactionEntered();
      return new Promise(resolve => {
        finishQuestion = () => resolve({ interactionId: request.interactionId, answers: null });
        signal?.addEventListener('abort', finishQuestion, { once: true });
      });
    },
  };
  const session = createBackend(await createGrokHost(), {
    processFactory: { create: () => native },
  }).createSession({ ...sessionConfig, interactionPort: port });
  const events = collect(session.execute(executionRequest()).events);
  await prompted;
  const { method, params } = askUserQuestion.request;
  void native.request(method, { ...params, sessionId: 'session-existing' }).catch(() => undefined);
  await entered;

  try {
    expect(questionSignal?.aborted).toBe(false);
    native.child.kill();
    expect((await events).at(-1)).toMatchObject({ type: 'execution_error', category: 'transport' });

    expect(questionSignal?.aborted).toBe(true);
    expect(dismissInteraction).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(':question:'), 'cancelled');
  } finally {
    finishQuestion();
    await session.dispose();
  }
});

it.each(['', 'Inspect these images'])('sends native ACP image blocks with text %j', async text => {
  const native = new GrokNativeProcess();
  const session = createBackend(await createGrokHost(), {
    processFactory: { create: () => native },
  }).createSession(sessionConfig);
  try {
    const events = await collect(session.execute({
      ...executionRequest(text),
      input: [
        ...(text ? [{ type: 'text' as const, text }] : []),
        {
          type: 'image',
          image: { id: 'image-1', name: 'first.png', mediaType: 'image/png', data: 'aGVsbG8=', size: 5, source: 'paste' },
        },
        {
          type: 'image',
          image: { id: 'image-2', name: 'second.webp', mediaType: 'image/webp', data: 'd29ybGQ=', size: 5, source: 'drop' },
        },
      ],
    }).events);
    expect(events.at(-1)?.type).toBe('turn_completed');
    expect(native.promptRequests).toEqual([expect.objectContaining({
      prompt: [
        ...(text ? [{ type: 'text', text }] : []),
        { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
        { type: 'image', mimeType: 'image/webp', data: 'd29ybGQ=' },
      ],
    })]);
  } finally {
    await session.dispose();
  }
});

it.each([
  ['/compact', '/compact'],
  [' \t/CoMpAcT keep recent edits\nFocus on tests  ', '/compact keep recent edits\nFocus on tests'],
])('compacts with only explicit instructions from %j', async (text, command) => {
  const native = new GrokNativeProcess();
  const session = createBackend(await createGrokHost(), {
    processFactory: { create: () => native },
  }).createSession(sessionConfig);
  try {
    const events = await collect(session.execute({
      ...executionRequest(text),
      input: [{ type: 'text', text }, { type: 'image', image: {
        id: 'capture', name: 'capture.png', data: 'aW1hZ2U=',
        mediaType: 'image/png', size: 5, source: 'paste',
      } }],
      context: { ...capturedSelections, linkedContent: { path: 'note.md' },
        sessionReferences: [{ id: 'ref', title: 'Review', providerId: 'grok', updatedAt: 'updated' }],
      },
    }).events);
    expect(native.promptRequests).toEqual([{ _meta: { promptId: expect.any(String) }, sessionId: 'session-existing', prompt: [{ type: 'text', text: command }] }]);
    expect(events.at(-1)?.type).toBe('turn_completed');
  } finally { await session.dispose(); }
});

it.each(['auto_compact_completed', 'auto_compact_failed', 'auto_compact_cancelled'])(
  'maps native %s to a success divider only when completed', async sessionUpdate => {
    const native = new GrokNativeProcess();
    native.promptImplementation = async () => {
      const update = { ...compactCompleted.params.update, sessionUpdate };
      native.emit(update, 'extension', compactCompleted.params._meta);
      native.emit(update, 'standard', compactCompleted.params._meta);
      return { stopReason: 'end_turn' };
    };
    const session = createBackend(await createGrokHost(), {
      processFactory: { create: () => native },
    }).createSession(sessionConfig);
    try {
      const events = await collect(session.execute(executionRequest('/compact')).events);
      expect(events.filter(event => event.type === 'context_compacted')).toHaveLength(sessionUpdate === 'auto_compact_completed' ? 1 : 0);
      expect(events.at(-1)?.type).toBe('turn_completed');
    } finally { await session.dispose(); }
  },
);

it('preserves standard Grok message IDs across assistant messages', async () => {
  const native = new GrokNativeProcess();
  native.promptImplementation = async () => {
    for (const id of ['assistant-first', 'assistant-final']) {
      native.emit({
        content: { text: id, type: 'text' },
        messageId: id,
        sessionUpdate: 'agent_message_chunk',
      }, 'extension');
    }
    return { stopReason: 'end_turn' };
  };
  const session = createBackend(await createGrokHost(), {
    processFactory: { create: () => native },
  }).createSession(sessionConfig);
  try {
    const events = await collect(session.execute(executionRequest()).events);
    expect(events.filter(event => event.type === 'assistant_message_started')).toEqual([
      expect.objectContaining({ nativeAssistantId: 'assistant-first' }),
      expect.objectContaining({ nativeAssistantId: 'assistant-final' }),
    ]);
  } finally {
    await session.dispose();
  }
});

it.each(['notification', 'update'] as const)(
  'keeps per-token Grok chunks from %s metadata in one assistant message keyed by prompt ID',
  async location => {
    // Grok assigns a fresh eventId to every streamed token; only promptId is stable per turn.
    const native = new GrokNativeProcess();
    native.promptImplementation = async () => {
      ['Hello', ',', ' world'].forEach((text, index) => {
        const metadata = { eventId: `event-${index}`, promptId: 'prompt-1' };
        native.emit({
          content: { text, type: 'text' },
          sessionUpdate: 'agent_message_chunk',
          ...(location === 'update' ? { _meta: metadata } : {}),
        }, 'extension', location === 'notification' ? metadata : undefined);
      });
      return { stopReason: 'end_turn' };
    };
    const session = createBackend(await createGrokHost(), {
      processFactory: { create: () => native },
    }).createSession(sessionConfig);
    try {
      const events = await collect(session.execute(executionRequest()).events);
      expect(events.filter(event => event.type === 'assistant_message_started')).toEqual([
        expect.objectContaining({ nativeAssistantId: 'prompt-1' }),
      ]);
      expect(events.flatMap(event => (event.type === 'text_delta' ? [event.text] : [])).join(''))
        .toBe('Hello, world');
    } finally {
      await session.dispose();
    }
  },
);

it.each(['notification', 'session notification', 'response', 'metadata'] as const)(
  'emits final Grok usage from %s with the streamed context window',
  async source => {
    const fixture = turnCompleted;
    const update = fixture.params.params.update;
    const native = new GrokNativeProcess();
    native.promptImplementation = async () => {
      native.emit({ sessionUpdate: 'usage_update', size: 200_000, used: 12 });
      if (source === 'notification') native.emit(update, 'extension');
      if (source === 'session notification') {
        // Grok 1.0.77 also reports model and response progress Claudian does not show.
        native.emit({ sessionUpdate: 'model_changed', model_id: 'grok-4.5', reasoning_effort: 'high' }, 'notification');
        native.emit({ sessionUpdate: 'response_completed', usage: { input_tokens: 13766, output_tokens: 20 } }, 'notification');
        native.emit(update, 'notification');
      }
      return {
        stopReason: 'end_turn',
        ...(source === 'response' ? { usage: update.usage } : {}),
        ...(source === 'metadata' ? { _meta: { usage: update.usage } } : {}),
      };
    };
    const session = createBackend(await createGrokHost(), {
      processFactory: { create: () => native },
    }).createSession(sessionConfig);
    try {
      const events = await collect(session.execute(executionRequest()).events);
      expect(events.filter(event => event.type === 'usage_updated').at(-1)).toMatchObject({
        usage: {
          inputTokens: 10327, cacheReadInputTokens: 1280, contextTokens: 10377,
          contextWindow: 200_000, percentage: 5,
        },
      });
      expect(events.filter(event => event.type === 'notice')).toEqual([]);
    } finally {
      await session.dispose();
    }
  },
);

// Grok 1.0.77 (probed) reports a blocking Stop hook live as a `hook_execution` session notification,
// then continues the same prompt; the session-end Stop fire carries no prompt id.
it('marks a blocking Stop hook between the reply it sent back and the continued answer', async () => {
  const blocked = stopHookBlocked.params.update;
  const native = new GrokNativeProcess();
  native.promptImplementation = async () => {
    native.emit({ sessionUpdate: 'model_changed', model_id: 'grok-4.5', reasoning_effort: 'high' }, 'notification');
    native.emit({ content: { text: 'ANSWER DONE.', type: 'text' }, sessionUpdate: 'agent_message_chunk' });
    native.emit({ sessionUpdate: 'response_completed', usage: { input_tokens: 13766, output_tokens: 20 } }, 'notification');
    native.emit({ sessionUpdate: 'hook_run_started', event_name: 'stop', prompt_id: blocked.prompt_id, count: 1 }, 'notification');
    native.emit(blocked, 'notification');
    native.emit({ sessionUpdate: 'hook_annotation', message: '↩ Stop blocked by project/stop, continuing: Now run: echo checked' }, 'notification');
    native.emit({ content: { text: 'checked', type: 'text' }, sessionUpdate: 'agent_message_chunk' });
    native.emit({ ...blocked, runs: [{ name: blocked.runs[0].name, status: { status: 'success', elapsed_ms: 31 } }] }, 'notification');
    const { prompt_id: _promptId, ...shutdownFire } = blocked;
    native.emit(shutdownFire, 'notification');
    return { stopReason: 'end_turn' };
  };
  const session = createBackend(await createGrokHost(), {
    processFactory: { create: () => native },
  }).createSession(sessionConfig);
  try {
    const events = await collect(session.execute(executionRequest()).events);
    expect(events.flatMap(event => event.type === 'text_delta' ? [`text:${event.text}`]
      : event.type === 'stop_hook' ? [`stop_hook:${event.content}`] : [])).toEqual([
      'text:ANSWER DONE.', 'stop_hook:Now run: echo checked', 'text:checked',
    ]);
    // Grok's other extension updates carry nothing Claudian shows.
    expect(events.filter(event => event.type === 'notice')).toEqual([]);
  } finally {
    await session.dispose();
  }
});

it('shows what the user\'s hooks report as notices, as Grok shows them', async () => {
  // Captured on Grok 1.0.104 and 2.0.13 alike: a PreToolUse deny, a PostToolUse systemMessage, a blocked prompt.
  const native = new GrokNativeProcess();
  native.promptImplementation = async () => {
    native.emit({ sessionUpdate: 'hook_annotation', kind: 'tool_outcome',
      message: '`run_terminal_command` blocked by global/probe: probe deny: DENYME is not allowed' }, 'notification');
    native.emit({ sessionUpdate: 'hook_annotation', message: 'probe post-tool system message' }, 'notification');
    // Claudian's own hook, which Grok names after the client.
    native.emit({ sessionUpdate: 'hook_annotation', kind: 'tool_outcome', message: '`enter_plan_mode` blocked by '
      + 'client:claudian-block-plan: Plan mode is unavailable in Claudian. Continue in normal mode.' }, 'notification');
    native.emit({ content: { text: 'done', type: 'text' }, sessionUpdate: 'agent_message_chunk' });
    return { stopReason: 'end_turn' };
  };
  const session = createBackend(await createGrokHost(), { processFactory: { create: () => native } }).createSession(sessionConfig);
  const notices = (events: ProviderExecutionEvent[]) => events.flatMap(event => event.type === 'notice' ? [[event.level, event.message]] : []);

  expect(notices(await collect(session.execute(executionRequest()).events))).toEqual([
    ['info', '`run_terminal_command` blocked by global/probe: probe deny: DENYME is not allowed'],
    ['info', 'probe post-tool system message'],
  ]);

  native.promptImplementation = async () => {
    native.emit({ sessionUpdate: 'hook_annotation', message: '\u26a0 Prompt blocked by global/probe: probe block: BLOCKME prompts are blocked' }, 'notification');
    return { stopReason: 'cancelled' };
  };
  expect(notices(await collect(session.execute(executionRequest('BLOCKME')).events))).toEqual([
    ['warning', 'Prompt blocked by global/probe: probe block: BLOCKME prompts are blocked'],
  ]);
});

it('loads the fixed native session, configures model/mode, and streams correlated ACP output', async () => {
  const native = new GrokNativeProcess();
  native.promptImplementation = async () => {
    native.emit({
      content: { text: 'answer', type: 'text' },
      sessionUpdate: 'agent_message_chunk',
    });
    return { stopReason: 'end_turn' };
  };
  const processFactory: GrokProcessFactory = { create: vi.fn(() => native) };
  const backend = createBackend(await createGrokHost(), { processFactory });
  const session = backend.createSession(sessionConfig);

  const run = session.execute(executionRequest());
  const events = await collect(run.events);

  expect(native.loadRequests).toHaveLength(1);
  expect(native.modelRequests[0]).toEqual({
    _meta: { reasoningEffort: 'high' },
    modelId: 'grok-4',
    sessionId: 'session-existing',
  });
  expect(native.modeRequests[0]).toEqual({ modeId: 'default', sessionId: 'session-existing' });
  expect(native.promptRequests[0]).toMatchObject({
    prompt: [{ text: 'hello', type: 'text' }],
    sessionId: 'session-existing',
  });
  expect(events.map(event => event.type)).toEqual([
    'session_state_changed',
    'session_state_changed',
    'turn_started',
    // Grok echoes no prompt live: the run marks the prompt's own boundary.
    'user_message_started',
    'assistant_message_started',
    'text_delta',
    'session_state_changed',
    'turn_completed',
  ]);
  expect(events.every(event => event.scope.executionId === run.executionId)).toBe(true);
  expect(events.map(event => event.scope.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(events.filter(event => event.type === 'session_state_changed')).toEqual([
    expect.objectContaining({
      snapshot: expect.objectContaining({
        providerSessionId: 'session-existing',
        status: 'executing',
      }),
    }),
    expect.objectContaining({
      snapshot: expect.objectContaining({
        providerSessionId: 'session-existing',
        status: 'executing',
      }),
    }),
    expect.objectContaining({
      snapshot: expect.objectContaining({
        providerSessionId: 'session-existing',
        status: 'idle',
      }),
    }),
  ]);
  expect(session.getSnapshot()).toMatchObject({
    providerSessionId: 'session-existing',
    status: 'idle',
  });
});

it('encodes path-only Linked content without changing the Vault-root session CWD', async () => {
  const native = new GrokNativeProcess();
  const processFactory: GrokProcessFactory = { create: vi.fn(() => native) };
  const session = createBackend(
    await createGrokHost(),
    { processFactory },
  ).createSession(sessionConfig);
  const baseRequest = executionRequest('Inspect linked content');

  await collect(session.execute({
    ...baseRequest,
    context: { ...capturedSelections, sessionReferences: [{ id: 'conv-1-ref', title: 'Review', providerId: 'codex', updatedAt: 'updated' }], linkedContent: { path: 'Projects/Research' } },
  }).events);

  expect(native.loadRequests[0]?.cwd).toBe(vaultRoot);
  expect(native.promptRequests[0]?.prompt).toEqual([{
    text: 'Inspect linked content\n\n<linked_content path="Projects/Research" />\n\n' + capturedSelectionPrompt + '\n\n<context_sessions>\n<context_session title="Review" id="conv-1-ref" provider="codex" updated="updated" />\n</context_sessions>',
    type: 'text',
  }]);
  expect(JSON.stringify(native.promptRequests[0]?.prompt)).not.toMatch(
    /<(?:linked_note|current_note)\b/,
  );
});

it('loads once per native connection and quarantines session replay from live output', async () => {
  const native = new GrokNativeProcess();
  native.loadImplementation = async request => {
    native.emit({
      content: { text: 'historical replay', type: 'text' },
      sessionUpdate: 'agent_message_chunk',
    });
    return { sessionId: request.sessionId };
  };
  native.promptImplementation = async () => {
    native.emit({
      content: { text: 'live answer', type: 'text' },
      sessionUpdate: 'agent_message_chunk',
    });
    return { stopReason: 'end_turn' };
  };
  const session = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => native } },
  ).createSession(sessionConfig);

  const firstEvents = await collect(session.execute(executionRequest('first')).events);
  const secondEvents = await collect(session.execute(executionRequest('second')).events);

  expect(native.loadRequests).toHaveLength(1);
  expect(firstEvents.filter(event => event.type === 'text_delta')).toEqual([
    expect.objectContaining({ text: 'live answer' }),
  ]);
  expect(secondEvents.filter(event => event.type === 'text_delta')).toEqual([
    expect.objectContaining({ text: 'live answer' }),
  ]);
});

it('serves the commands Grok announces for the session, refreshed as it announces them again', async () => {
  const native = new GrokNativeProcess();
  const announce = (commands: Record<string, unknown>[]) => native.emit({
    availableCommands: commands, sessionUpdate: 'available_commands_update',
  }, 'standard', undefined, 'session-new');
  // Grok announces them before it answers with the session's id.
  native.newImplementation = async () => {
    announce([
      { description: 'Compress the conversation', input: null, name: 'compact' },
      { _meta: { path: '/home/me/.grok/skills/review/SKILL.md' }, description: 'Review', input: { hint: '[path]' }, name: 'review' },
    ]);
    return { sessionId: 'session-new' };
  };
  const sessionLeases = new GrokSessionLeases();
  const session = createBackend(await createGrokHost(), { processFactory: { create: () => native }, sessionLeases })
    .createSession({ ...sessionConfig, resumeSeed: undefined });
  expect(session.getCommandSnapshot?.()).toBeUndefined();

  await collect(session.execute(executionRequest('first')).events);
  expect(session.getCommandSnapshot?.()).toEqual([
    expect.objectContaining({ kind: 'command', name: 'compact' }),
    expect.objectContaining({ argumentHint: '[path]', kind: 'skill', name: 'review' }),
  ]);

  // A skill added while the session runs.
  native.promptImplementation = async () => {
    announce([{ description: 'Compress the conversation', input: null, name: 'compact' },
      { _meta: { path: '/vault/.grok/skills/notes/SKILL.md' }, description: 'Notes', input: null, name: 'notes' }]);
    return { stopReason: 'end_turn' };
  };
  let changes = 0;
  session.onEvent(event => { if (event.type === 'commands_changed') changes += 1; });
  await collect(session.execute(executionRequest('second')).events);
  expect(session.getCommandSnapshot?.()?.map(command => command.name)).toEqual(['compact', 'notes']);
  expect(changes).toBe(1);

  // A session closed for a history read announces nothing more until a send loads it again.
  expect(await sessionLeases.release('session-new')).toBe(true);
  expect(session.getCommandSnapshot?.()).toBeUndefined();
  expect(changes).toBe(2);
  await collect(session.execute(executionRequest('third')).events);
  expect(session.getCommandSnapshot?.()?.map(command => command.name)).toEqual(['compact', 'notes']);

  // They die with the process.
  const cleared = new Promise<void>(resolve => {
    session.onEvent(event => { if (event.type === 'commands_changed') resolve(); });
  });
  native.child.kill();
  await cleared;
  expect(session.getCommandSnapshot?.()).toBeUndefined();
  expect(changes).toBe(4);
});

describe('sessions Claudian does not keep', () => {
  it.each([
    ['an auxiliary query', { nativePersistence: 'disabled-if-supported' }, [{ sessionId: 'session-new' }]],
    ['an ephemeral session', { lifecycle: 'ephemeral', nativePersistence: 'provider-default' }, [{ sessionId: 'session-new' }]],
    ['a kept conversation', { nativePersistence: 'enabled' }, []],
    ['a persistent session by default', { nativePersistence: 'provider-default' }, []],
  ] as const)('deletes the session %s created once it is disposed, as other providers discard theirs', async (_label, retention, deleted) => {
    const native = new GrokNativeProcess();
    const session = createBackend(await createGrokHost(), { processFactory: { create: () => native } })
      .createSession({ ...sessionConfig, resumeSeed: undefined, ...retention });
    await collect(session.execute(executionRequest()).events);
    expect(native.deleteRequests).toEqual([]);

    await session.dispose();
    expect(native.deleteRequests).toEqual(deleted);
  });

  it('deletes the fork a side chat created, not its source, through a new process once Grok\'s has exited', async () => {
    const history = await createNativeHistory();
    const source = await history.write('session-source', 'assistant-source', 2);
    await history.write('session-forked', 'assistant-target', 5);
    const [first, cleanup] = [new GrokNativeProcess(), new GrokNativeProcess()];
    const natives = [first, cleanup];
    const session = createBackend(history.host, { processFactory: { create: () => natives.shift()! } }).createSession({
      ...sessionConfig, lifecycle: 'ephemeral', nativePersistence: 'disabled-if-supported', workingDirectory: history.vault,
      resumeSeed: { providerState: {
        forkSource: { resumeAt: 'assistant-source', sessionId: 'session-source' }, forkSourceSessionDirectory: source,
      } },
    });
    try {
      await collect(session.execute(executionRequest()).events);
      expect(first.forkCalls).toHaveLength(1);
      // As an idle side chat's process is released.
      const exited = once(first.child, 'exit');
      first.child.kill();
      await exited;

      await session.dispose();
      expect(first.deleteRequests).toEqual([]);
      expect(cleanup.deleteRequests).toEqual([{ sessionId: 'session-forked' }]);
      expect(cleanup.promptRequests).toEqual([]);
    } finally {
      await fs.rm(history.root, { recursive: true, force: true });
    }
  });
});

it('keeps one loaded connection for dynamic model changes', async () => {
  const native = new GrokNativeProcess();
  const processFactory: GrokProcessFactory = {
    create: vi.fn(() => native),
  };
  const session = createBackend(
    await createGrokHost(),
    { processFactory },
  ).createSession(sessionConfig);
  const firstRequest = executionRequest('first');
  const secondRequest: ProviderExecutionRequest = {
    ...executionRequest('second'),
    configuration: {
      ...firstRequest.configuration,
      model: 'grok/grok-3',
    },
  };

  await collect(session.execute(firstRequest).events);
  await collect(session.execute(secondRequest).events);

  expect(processFactory.create).toHaveBeenCalledTimes(1);
  expect(native.loadRequests).toHaveLength(1);
  expect(native.modelRequests.map(request => request.modelId)).toEqual([
    'grok-4',
    'grok-3',
  ]);
  expect(native.modeRequests.map(request => request.modeId)).toEqual([
    'default',
    'default',
  ]);
});

it('reconnects and loads once when load-scoped session metadata changes', async () => {
  const firstNative = new GrokNativeProcess();
  const secondNative = new GrokNativeProcess();
  const processFactory: GrokProcessFactory = {
    create: vi.fn()
      .mockReturnValueOnce(firstNative)
      .mockReturnValueOnce(secondNative),
  };
  const session = createBackend(
    await createGrokHost(),
    { processFactory },
  ).createSession(sessionConfig);
  const firstRequest = executionRequest('first');
  const secondRequest: ProviderExecutionRequest = {
    ...executionRequest('second'),
    configuration: {
      ...firstRequest.configuration,
      systemInstructions: { kind: 'explicit', purpose: 'title', instructions: 'Use the replacement policy.' },
    },
  };

  await collect(session.execute(firstRequest).events);
  await collect(session.execute(secondRequest).events);

  expect(processFactory.create).toHaveBeenCalledTimes(2);
  expect(firstNative.loadRequests).toHaveLength(1);
  expect(firstNative.shutdownCalls).toBe(1);
  expect(secondNative.loadRequests).toEqual([
    expect.objectContaining({
      _meta: expect.objectContaining({
        systemPromptOverride: 'Use the replacement policy.',
      }),
      sessionId: 'session-existing',
    }),
  ]);
});

it('sends the caller-resolved Main Agent prompt as the full Grok prompt replacement', async () => {
  const native = new GrokNativeProcess();
  const host = await createGrokHost('grok-4', { systemPrompt: 'Base system prompt', userName: 'Ada' });

  const session = createBackend(host, {
    processFactory: { create: () => native },
  }).createSession(sessionConfig);
  const base = executionRequest();
  const request = {
    ...base,
    configuration: {
      ...base.configuration,
      systemInstructions: { kind: 'main-agent' as const, instructions: 'Caller-resolved Main Agent prompt.' },
    },
  };

  await collect(session.execute(request).events);

  expect(native.loadRequests[0]?._meta?.systemPromptOverride).toBe('Caller-resolved Main Agent prompt.');
});

it('reloads with the replacement prompt when the Main Agent instructions change', async () => {
  const firstNative = new GrokNativeProcess();
  const secondNative = new GrokNativeProcess();
  const processFactory: GrokProcessFactory = {
    create: vi.fn()
      .mockReturnValueOnce(firstNative)
      .mockReturnValueOnce(secondNative),
  };
  const session = createBackend(await createGrokHost(), { processFactory }).createSession(sessionConfig);
  const withSession = (text: string, instructions: string): ProviderExecutionRequest => {
    const base = executionRequest(text);
    return {
      ...base,
      configuration: { ...base.configuration, systemInstructions: { kind: 'main-agent', instructions } },
    };
  };

  await collect(session.execute(withSession('first', 'Main Agent prompt Alpha')).events);
  await collect(session.execute(withSession('second', 'Main Agent prompt Alpha')).events);
  expect(processFactory.create).toHaveBeenCalledTimes(1);
  expect(firstNative.loadRequests[0]?._meta?.systemPromptOverride).toBe('Main Agent prompt Alpha');

  await collect(session.execute(withSession('third', 'Main Agent prompt Beta')).events);
  expect(processFactory.create).toHaveBeenCalledTimes(2);
  expect(secondNative.loadRequests[0]?._meta?.systemPromptOverride).toBe('Main Agent prompt Beta');
});

it('bootstraps canonical history only when creating a new native session', async () => {
  const native = new GrokNativeProcess();
  const session = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => native } },
  ).createSession({
    ...sessionConfig,
    resumeSeed: undefined,
  });
  const request = {
    ...executionRequest('current'),
    conversationHistory: [
      { content: 'prior question', id: 'user-prior', role: 'user' as const, timestamp: 1 },
      { content: 'prior answer', id: 'assistant-prior', role: 'assistant' as const, timestamp: 2 },
    ],
  };

  await collect(session.execute(request).events);
  await collect(session.execute(request).events);

  expect(native.newRequests).toHaveLength(1);
  expect(native.promptRequests[0]?.prompt).toEqual([
    expect.objectContaining({
      text: expect.stringContaining('prior question'),
      type: 'text',
    }),
  ]);
  expect(JSON.stringify(native.promptRequests[0]?.prompt)).toContain('prior answer');
  expect(JSON.stringify(native.promptRequests[1]?.prompt)).not.toContain('prior question');
  expect(JSON.stringify(native.promptRequests[1]?.prompt)).not.toContain('prior answer');
});

it('persists pending cold-history replay across execution-session recreation', async () => {
  const firstNative = new GrokNativeProcess();
  firstNative.modelImplementation = async () => {
    throw new Error('model configuration failed before prompt handoff');
  };
  const backend = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => firstNative } },
  );
  const firstSession = backend.createSession({
    ...sessionConfig,
    resumeSeed: undefined,
  });
  const request = {
    ...executionRequest('current'),
    conversationHistory: [
      { content: 'durable prior', id: 'user-prior', role: 'user' as const, timestamp: 1 },
    ],
  };

  await collect(firstSession.execute(request).events);
  const pendingSnapshot = firstSession.getSnapshot();

  expect(pendingSnapshot).toMatchObject({
    providerSessionId: 'session-new',
    providerState: { nativeConversationContextEstablished: false },
  });
  await firstSession.dispose();

  const secondNative = new GrokNativeProcess();
  const secondSession = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => secondNative } },
  ).createSession({
    ...sessionConfig,
    resumeSeed: {
      providerSessionId: pendingSnapshot.providerSessionId,
      providerState: pendingSnapshot.providerState,
    },
  });

  await collect(secondSession.execute(request).events);

  expect(JSON.stringify(secondNative.promptRequests[0]?.prompt)).toContain('durable prior');
  expect(secondSession.getSnapshot()).toMatchObject({
    providerState: { nativeConversationContextEstablished: true },
  });
});

it('does not bootstrap canonical history when loading native context', async () => {
  const native = new GrokNativeProcess();
  const session = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => native } },
  ).createSession(sessionConfig);

  await collect(session.execute({
    ...executionRequest('current'),
    conversationHistory: [
      { content: 'native-owned prior', id: 'user-prior', role: 'user', timestamp: 1 },
    ],
  }).events);

  expect(JSON.stringify(native.promptRequests[0]?.prompt)).not.toContain('native-owned prior');
});

it('deduplicates mirrored Grok notifications', async () => {
  const native = new GrokNativeProcess();
  native.promptImplementation = async () => {
    const update = {
      content: { text: 'once', type: 'text' },
      sessionUpdate: 'agent_message_chunk',
    };
    native.emit(update, 'standard');
    native.emit(update, 'extension');
    return { stopReason: 'end_turn' };
  };
  const session = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => native } },
  ).createSession(sessionConfig);

  const events = await collect(session.execute(executionRequest()).events);

  expect(events.filter(event => event.type === 'text_delta')).toHaveLength(1);
});

it.each([
  {
    rawName: 'read_file', rawInput: { target_file: 'README.md' }, rawOutput: { bytes: 12 },
    name: 'Read', input: { file_path: 'README.md', target_file: 'README.md' },
  },
  {
    rawName: 'use_tool',
    rawInput: { tool_name: 'claudian_sessions__claudian_send_message', tool_input: { text: 'hello' } },
    rawOutput: { type: 'MCP', server_name: 'claudian_sessions', tool_name: 'claudian_send_message', output: { OkayOutput: 'queued' } },
    name: 'claudian_send_message', input: { text: 'hello' },
  },
])('normalizes live $rawName names, inputs, results, and provider payloads like replay', async ({ rawName, rawInput, rawOutput, name, input }) => {
  const native = new GrokNativeProcess();
  native.promptImplementation = async () => {
    native.emit({
      rawInput,
      sessionUpdate: 'tool_call',
      title: rawName,
      toolCallId: 'tool-read',
    });
    native.emit({
      rawOutput,
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      toolCallId: 'tool-read',
    });
    return { stopReason: 'end_turn' };
  };
  const session = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => native } },
  ).createSession(sessionConfig);

  const events = await collect(session.execute(executionRequest()).events);

  expect(events).toContainEqual(expect.objectContaining({
    input,
    name,
    providerPayload: {
      rawInput,
      rawName,
    },
    toolCallId: 'tool-read',
    type: 'tool_started',
  }));
  expect(events).toContainEqual(expect.objectContaining({
    toolCallId: 'tool-read',
    providerPayload: {
      rawInput,
      rawName,
      rawOutput,
    },
    type: 'tool_completed',
  }));
});

it('preserves native overwrite diffs in live Grok tool results', async () => {
  const native = new GrokNativeProcess();
  const rawInput = { content: 'new text', file_path: 'src/write.ts' };
  const rawOutput = { type: 'WriteResult' };
  native.promptImplementation = async () => {
    native.emit({
      rawInput,
      sessionUpdate: 'tool_call',
      title: 'write',
      toolCallId: 'tool-write',
    });
    native.emit({
      content: [{
        newText: 'new text',
        oldText: 'old text',
        path: 'src/write.ts',
        type: 'diff',
      }],
      rawOutput,
      sessionUpdate: 'tool_call_update',
      status: 'completed',
      toolCallId: 'tool-write',
    });
    return { stopReason: 'end_turn' };
  };
  const session = createBackend(
    await createGrokHost(),
    { processFactory: { create: () => native } },
  ).createSession(sessionConfig);

  const events = await collect(session.execute(executionRequest()).events);

  expect(events).toContainEqual(expect.objectContaining({
    toolCallId: 'tool-write',
    resultDetails: {
      diff: {
        filePath: 'src/write.ts',
        diffLines: [
          { type: 'delete', text: 'old text', oldLineNum: 1 },
          { type: 'insert', text: 'new text', newLineNum: 1 },
        ],
        stats: { added: 1, removed: 1 },
      },
    },
    providerPayload: {
      rawInput,
      rawName: 'write',
      rawOutput,
    },
    type: 'tool_completed',
  }));
});

async function createNativeHistory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-backend-history-'));
  const vault = path.join(root, 'vault');
  const host = await createGrokHost();
  updateGrokProviderSettings(host.settings, { environmentVariables: `GROK_HOME=${root}` });
  async function write(sessionId: string, assistantId: string, promptIndex: number) {
    const directory = path.join(root, 'sessions', encodeGrokSessionCwd(vault), sessionId);
    await fs.mkdir(directory, { recursive: true });
    const records = [
      { sessionUpdate: 'user_message_chunk', messageId: 'user-' + promptIndex,
        content: { type: 'text', text: 'Question' }, _meta: { promptIndex } },
      { sessionUpdate: 'agent_message_chunk', messageId: assistantId,
        content: { type: 'text', text: 'Answer' } },
      { sessionUpdate: 'turn_completed' },
    ].map(update => JSON.stringify({ method: 'session/update', params: { sessionId, update }, timestamp: testDate().getTime() / 1000 })).join('\n');
    await fs.writeFile(path.join(directory, 'updates.jsonl'), records);
    return directory;
  }
  return { root, vault, host, write };
}

it('resolves fresh-session rewind through the current target session by default', async () => {
  const history = await createNativeHistory();
  const directory = await history.write('session-new', 'assistant-fresh', 4);
  const native = new GrokNativeProcess();
  const session = createBackend(history.host, { processFactory: { create: () => native } }).createSession({
    ...sessionConfig, resumeSeed: undefined, workingDirectory: history.vault,
  });
  try {
    await collect(session.execute(executionRequest()).events);
    if (!isRewindableExecutionSession(session)) throw new Error('Expected Grok rewind capability.');
    await expect(session.previewRewind('user-1', 'assistant-fresh')).resolves.toMatchObject({ canRewind: true });
    await expect(session.rewind('user-1', 'assistant-fresh')).resolves.toMatchObject({ canRewind: true });
    expect(session.getSnapshot().providerState).toEqual({
      nativeConversationContextEstablished: true, sessionDirectory: directory,
    });
    expect(native.rewindCalls).toEqual([
      { force: false, mode: 'conversation_only', sessionId: 'session-new', targetPromptIndex: 5 },
      { force: true, mode: 'conversation_only', sessionId: 'session-new', targetPromptIndex: 5 },
    ]);
  } finally {
    await session.dispose();
    await fs.rm(history.root, { recursive: true, force: true });
  }
});

it('forks from provider-owned checkpoint metadata and loads the child with system instructions', async () => {
  const history = await createNativeHistory();
  const source = await history.write('session-source', 'assistant-source', 2);
  const child = await history.write('session-forked', 'assistant-target', 5);
  const native = new GrokNativeProcess();
  const session = createBackend(history.host, { processFactory: { create: () => native } }).createSession({
    ...sessionConfig, workingDirectory: history.vault,
    resumeSeed: { providerState: {
      forkSource: { resumeAt: 'assistant-source', sessionId: 'session-source' },
      forkSourceSessionDirectory: source, futureState: { retained: true },
    } },
  });
  try {
    const base = executionRequest();
    const events = await collect(session.execute({ ...base, configuration: {
      ...base.configuration, systemInstructions: { kind: 'main-agent', instructions: 'Keep the Grok replacement.' },
    } }).events);
    // Grok keeps the prompt a fork targets: the checkpoint's own prompt, 2.
    expect(native.forkCalls).toEqual([expect.objectContaining({ sourceSessionId: 'session-source', targetPromptIndex: 2 })]);
    expect(native.forkCalls[0]).not.toHaveProperty('_meta');
    expect(native.loadRequests).toEqual([expect.objectContaining({
      _meta: expect.objectContaining({ systemPromptOverride: 'Keep the Grok replacement.' }), sessionId: 'session-forked',
    })]);
    expect(native.newRequests).toHaveLength(0);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session_state_changed', snapshot: expect.objectContaining({
        providerStateDeletes: ['forkSource', 'forkSourceSessionDirectory'], providerSessionId: 'session-forked', status: 'executing',
      }),
    }));
    expect(events.filter(event => event.type === 'session_state_changed').at(-1)).toMatchObject({
      snapshot: { providerStateDeletes: ['forkSource', 'forkSourceSessionDirectory'], providerSessionId: 'session-forked', status: 'idle' },
    });
    expect(session.getSnapshot().providerStateDeletes).toEqual(['forkSource', 'forkSourceSessionDirectory']);
    expect(session.getSnapshot().providerStateDeletes).not.toContain('futureState');
    expect(session.getSnapshot().providerSessionId).toBe('session-forked');
    expect(session.getSnapshot().providerState).toEqual({ sessionDirectory: child });
    if (!isRewindableExecutionSession(session)) throw new Error('Expected Grok rewind capability.');
    await expect(session.previewRewind('user-target', 'assistant-target')).resolves.toMatchObject({ canRewind: true });
    await expect(session.rewind('user-target', 'assistant-target')).resolves.toMatchObject({ canRewind: true });
    expect(native.rewindCalls).toEqual([
      { force: false, mode: 'conversation_only', sessionId: 'session-forked', targetPromptIndex: 6 },
      { force: true, mode: 'conversation_only', sessionId: 'session-forked', targetPromptIndex: 6 },
    ]);
    native.promptImplementation = async () => { throw new Error('transport closed after fork'); };
    const invalidatedEvents = await collect(session.execute(executionRequest('retry')).events);
    expect(invalidatedEvents.at(-2)).toMatchObject({ snapshot: {
      providerStateDeletes: ['forkSource', 'forkSourceSessionDirectory'], providerSessionId: 'session-forked', status: 'invalidated',
    }, type: 'session_state_changed' });
    expect(native.forkCalls).toHaveLength(1);
  } finally {
    await session.dispose();
    await fs.rm(history.root, { recursive: true, force: true });
  }
});

describe('on Grok Build unified', () => {
  /** Prompt ids Claudian sent; the replay reports them with the indices Grok numbered them by. */
  const prompts = ['prompt-a', 'prompt-b', 'prompt-c'];
  let root: string;

  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'grok-unified-checkpoints-')); });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  /** Unified keeps each session in its own store, which records the folder the session works in. */
  async function writeUnifiedSession(id: string) {
    const directory = path.join(root, 'agent-host', 'sessions', id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'meta.json'), JSON.stringify({
      latestRootBlobIdHex: 'root-1', sessionId: id, workspacePaths: ['/work/source'],
    }));
  }

  async function createUnifiedHost(sessionIds: readonly string[]) {
    const host = await createGrokHost();
    updateGrokProviderSettings(host.settings, { environmentVariables: `GROK_HOME=${root}` });
    for (const id of sessionIds) await writeUnifiedSession(id);
    return host;
  }

  /**
   * A Grok peer that replays its sessions' prompts before it answers a load, as unified does. The source's own chat
   * holds it, so no other process loads it; a fork works on it anyway, whole without a target, and keeps its ids.
   */
  function unifiedGrok(disposition = 'full'): GrokNativeProcess {
    const native = new GrokNativeProcess();
    native.forkImplementation = async params => ({
      newCwd: params.newCwd, newSessionId: params.targetPromptIndex === undefined ? 'session-copy' : 'session-forked',
      parentSessionId: params.sourceSessionId,
    });
    native.loadImplementation = async request => {
      if (request.sessionId === 'session-source') {
        throw new NativeRPCError(-32600, 'Invalid request', { code: 'held_by_other_process', message: 'session is open in another grok process' });
      }
      prompts.forEach((messageId, promptIndex) => {
        for (const update of [
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `Prompt ${promptIndex}` }, _meta: { messageId, promptIndex } },
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply ${promptIndex}` } },
        ]) native.emit(update, 'standard', { isReplay: true }, request.sessionId);
      });
      return { sessionId: request.sessionId, _meta: { 'x.ai/resumeQuality': { replay_disposition: disposition } } };
    };
    return native;
  }

  function createUnifiedBackend(host: ProviderHost, natives: GrokNativeProcess[], version: string | null = GROK_UNIFIED_VERSION) {
    for (const native of natives) vi.mocked(spawn).mockImplementationOnce(() => native.child);
    const runtimeHost = host.getRuntimeHost('grok');
    const cliBuild = new GrokCLIBuildDetector(runtimeHost, createGrokVersionRunner(version));
    const backend = new GrokExecutionBackend(runtimeHost, { cliBuild });
    return {
      createSession(config: ProviderSessionConfig) {
        const session = backend.createSession(config);
        sessions.push(session);
        return session;
      },
    };
  }

  function rewindable(session: ProviderExecutionSession) {
    if (!isRewindableExecutionSession(session)) throw new Error('Expected Grok rewind capability.');
    return session;
  }

  it('rewinds to the selected prompt, located in the replay of a reload that keeps the session\'s settings', async () => {
    const native = unifiedGrok();
    const backend = createUnifiedBackend(await createUnifiedHost(['session-existing']), [native]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root });
    try {
      await collect(session.execute(executionRequest()).events);

      await expect(rewindable(session).rewind(prompts[1], `${prompts[0]}:assistant`)).resolves.toMatchObject({ canRewind: true });
      // The first prompt has no reply before it.
      await expect(rewindable(session).rewind(prompts[0], undefined)).resolves.toMatchObject({ canRewind: true });

      // Grok drops the target prompt and every later one.
      expect(native.rewindCalls).toEqual([
        { force: true, mode: 'conversation_only', sessionId: 'session-existing', targetPromptIndex: 1 },
        { force: true, mode: 'conversation_only', sessionId: 'session-existing', targetPromptIndex: 0 },
      ]);
      expect(native.loadRequests).toHaveLength(3);
      expect(native.loadRequests[0]._meta).toMatchObject({ modelId: 'grok-4' });
      expect(native.loadRequests.slice(1).map(request => request._meta)).toEqual([native.loadRequests[0]._meta, native.loadRequests[0]._meta]);
      // The session kept its settings, so the next send needs no load.
      expect((await collect(session.execute(executionRequest('next')).events)).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(native.loadRequests).toHaveLength(3);
      expect(native.shutdownCalls).toBe(0);
    } finally {
      await session.dispose();
    }
  });

  it('sends the chat history again after a rewind to the first prompt leaves Grok none', async () => {
    const native = unifiedGrok();
    const backend = createUnifiedBackend(await createUnifiedHost(['session-existing']), [native]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root });
    try {
      await collect(session.execute(executionRequest()).events);
      const published: number[] = [];
      const unsubscribe = session.onEvent(event => {
        if (event.type === 'session_state_changed') published.push(event.snapshot.revision);
      });
      await expect(rewindable(session).rewind(prompts[0], undefined)).resolves.toMatchObject({ canRewind: true });
      unsubscribe();
      // Persistence keeps only a newer revision than any snapshot the rewind's reload published, so
      // the next prompt carries the history after a reload too.
      expect(published.length).toBeGreaterThan(0);
      expect(session.getSnapshot()).toMatchObject({
        providerState: { nativeConversationContextEstablished: false },
        revision: expect.toSatisfy((revision: number) => revision > Math.max(...published)),
      });

      await collect(session.execute({
        ...executionRequest('next'),
        conversationHistory: [{ content: 'earlier chat', id: 'user-earlier', role: 'user', timestamp: 1 }],
      }).events);

      expect(JSON.stringify(native.promptRequests.at(-1)?.prompt)).toContain('earlier chat');
    } finally {
      await session.dispose();
    }
  });

  it('gives a prompt stopped before any output its id once Grok answers it cancelled, as Grok keeps it', async () => {
    const native = unifiedGrok();
    const backend = createUnifiedBackend(await createUnifiedHost(['session-existing']), [native]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root });
    try {
      let answerCancelled!: () => void;
      native.promptImplementation = () => new Promise(resolve => { answerCancelled = () => resolve({ stopReason: 'cancelled' }); });
      native.onCancel = () => answerCancelled();
      const run = session.execute(executionRequest());
      await native.whenPrompted(1);
      run.cancel();
      const events = await collect(run.events);

      const promptId = (native.promptRequests[0]._meta as { promptId: string }).promptId;
      expect(events.filter(event => event.type === 'turn_started' || event.type === 'user_message_started')).toEqual([
        expect.objectContaining({ type: 'turn_started', accepted: true, nativeUserMessageId: promptId }),
        expect.objectContaining({ type: 'user_message_started', nativeUserMessageId: promptId }),
      ]);
      expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
      expect(native.shutdownCalls).toBe(0);
    } finally {
      await session.dispose();
    }
  });

  interface Refusal {
    backgroundTask?: boolean;
    disposition?: string;
    mode?: 'code-and-conversation' | 'conversation';
    reloads?: number;
    userMessageId?: string;
  }

  it.each<[string, Refusal]>([
    ['a prompt the replay does not hold', { userMessageId: 'prompt-gone' }],
    ['a replay Grok cut short', { disposition: 'truncated' }],
    ['a rewind that would revert files, which Grok Build unified cannot', { mode: 'code-and-conversation', reloads: 0 }],
    ['a session running background work, which a reload would end', { backgroundTask: true, reloads: 0 }],
  ])('refuses %s', async (_label, { backgroundTask = false, disposition = 'full', mode = 'conversation', reloads = 1,
    userMessageId = prompts[1] }) => {
    const native = unifiedGrok(disposition);
    if (backgroundTask) {
      native.promptImplementation = async () => {
        native.notify('_x.ai/task_backgrounded', { sessionId: 'session-existing', update: {
          sessionUpdate: 'task_backgrounded', task_id: 'task-1', command: 'sleep 60', description: 'sleeper',
        } });
        return { stopReason: 'end_turn' };
      };
    }
    const backend = createUnifiedBackend(await createUnifiedHost(['session-existing']), [native]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root });
    try {
      await collect(session.execute(executionRequest()).events);
      expect(session.getBackgroundTasks?.()).toHaveLength(backgroundTask ? 1 : 0);

      const result = await rewindable(session).rewind(userMessageId, undefined, mode);

      expect(result).toMatchObject({ canRewind: false, error: expect.any(String) });
      expect(native.rewindCalls).toEqual([]);
      expect(native.loadRequests).toHaveLength(1 + reloads);
    } finally {
      await session.dispose();
    }
  });

  it.each([
    ['a live reply, which carries its prompt\'s id', prompts[1], 1],
    ['a restored reply', `${prompts[0]}:assistant`, 0],
  ])('forks from %s at that prompt, found in a whole copy of the source its chat holds', async (_label, resumeAt, targetPromptIndex) => {
    const chat = unifiedGrok();
    const backend = createUnifiedBackend(await createUnifiedHost(['session-source']), [chat]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root,
      resumeSeed: { providerState: { forkSource: { resumeAt, sessionId: 'session-source' } } } });
    try {
      const events = await collect(session.execute(executionRequest()).events);

      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
      // Grok keeps the prompt a fork targets; the copy goes once the fork is made.
      expect(chat.forkCalls.at(-1)).toEqual({ newCwd: root, sourceCwd: root, sourceSessionId: 'session-copy', targetPromptIndex,
        newModelId: 'grok-4' });
      expect(chat.forkCalls[0]).toEqual({ newCwd: root, sourceCwd: '/work/source', sourceSessionId: 'session-source' });
      expect(chat.closeRequests).toEqual([{ sessionId: 'session-copy' }]);
      expect(chat.deleteRequests).toEqual([{ sessionId: 'session-copy' }]);
      // The copy is read as it is, without the chat's settings, which Grok would apply to its files.
      expect(chat.loadRequests.map(request => [request.sessionId, request._meta !== undefined]))
        .toEqual([['session-copy', false], ['session-forked', true]]);
      expect(session.getSnapshot()).toMatchObject({ providerSessionId: 'session-forked', providerStateDeletes: expect.arrayContaining(['forkSource']) });
    } finally {
      await session.dispose();
    }
  });

  it('shows why Grok refuses a fork', async () => {
    const chat = unifiedGrok();
    const reason = 'the session has no checkpoint before the message that follows prompt 0, so a fork can\'t end there; fork at another prompt, or fork the whole session';
    const copy = chat.forkImplementation;
    chat.forkImplementation = async params => {
      if (params.targetPromptIndex === undefined) return copy(params);
      throw new NativeRPCError(-32602, 'Invalid params', reason);
    };
    const backend = createUnifiedBackend(await createUnifiedHost(['session-source']), [chat]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root,
      resumeSeed: { providerState: { forkSource: { resumeAt: prompts[0], sessionId: 'session-source' } } } });
    try {
      const events = await collect(session.execute(executionRequest()).events);

      expect(events.at(-1)).toMatchObject({ type: 'execution_error', message: expect.stringContaining(reason) });
      expect(session.getSnapshot().providerStateDeletes ?? []).not.toContain('forkSource');
      expect(chat.closeRequests).toEqual([{ sessionId: 'session-copy' }]);
      expect(chat.deleteRequests).toEqual([{ sessionId: 'session-copy' }]);
    } finally {
      await session.dispose();
    }
  });

  it('makes no fork once its send is stopped while the source is copied, and deletes the copy', async () => {
    const chat = unifiedGrok();
    const copy = chat.forkImplementation;
    let copying!: () => void;
    const copyStarted = new Promise<void>(resolve => { copying = resolve; });
    let finishCopy!: () => void;
    const copyFinished = new Promise<void>(resolve => { finishCopy = resolve; });
    chat.forkImplementation = async params => {
      if (params.targetPromptIndex === undefined) {
        copying();
        await copyFinished;
      }
      return copy(params);
    };
    const backend = createUnifiedBackend(await createUnifiedHost(['session-source']), [chat]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root,
      resumeSeed: { providerState: { forkSource: { resumeAt: prompts[1], sessionId: 'session-source' } } } });
    try {
      const run = session.execute(executionRequest());
      const events = collect(run.events);
      await copyStarted;
      run.cancel();
      finishCopy();

      expect((await events).at(-1)).toMatchObject({ type: 'cancelled' });
      expect(chat.forkCalls.map(call => call.sourceSessionId)).toEqual(['session-source']);
      expect(chat.closeRequests).toEqual([{ sessionId: 'session-copy' }]);
      expect(chat.deleteRequests).toEqual([{ sessionId: 'session-copy' }]);
      expect(session.getSnapshot().providerSessionId).toBeUndefined();
      expect(session.getSnapshot().providerStateDeletes ?? []).not.toContain('forkSource');
    } finally {
      await session.dispose();
    }
  });

  it('neither rewinds nor forks when the CLI does not report its version', async () => {
    const native = unifiedGrok();
    const forkChat = unifiedGrok();
    const host = await createUnifiedHost(['session-existing', 'session-source']);
    const backend = createUnifiedBackend(host, [native, forkChat], null);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root });
    const fork = backend.createSession({ ...sessionConfig, workingDirectory: root,
      resumeSeed: { providerState: { forkSource: { resumeAt: prompts[1], sessionId: 'session-source' } } } });
    try {
      await collect(session.execute(executionRequest()).events);
      await expect(rewindable(session).rewind(prompts[1], undefined)).resolves.toMatchObject({ canRewind: false, error: expect.stringContaining('version') });
      expect(native.rewindCalls).toEqual([]);
      expect((await collect(fork.execute(executionRequest()).events)).at(-1)).toMatchObject({ type: 'execution_error', message: expect.stringContaining('version') });
      expect(forkChat.forkCalls).toEqual([]);
      expect(fork.getSnapshot().providerStateDeletes ?? []).not.toContain('forkSource');
    } finally {
      await session.dispose();
      await fork.dispose();
    }
  });

  it.each([
    ['the source no longer holds the checkpoint', 'prompt-gone', 'full'],
    ['Grok replays the copy only in part', prompts[1], 'truncated'],
  ])('keeps the fork seed, and deletes the copy, when %s', async (_label, resumeAt, disposition) => {
    const chat = unifiedGrok(disposition);
    const backend = createUnifiedBackend(await createUnifiedHost(['session-source']), [chat]);
    const session = backend.createSession({ ...sessionConfig, workingDirectory: root,
      resumeSeed: { providerState: { forkSource: { resumeAt, sessionId: 'session-source' } } } });
    try {
      const events = await collect(session.execute(executionRequest()).events);

      expect(events.at(-1)).toMatchObject({ type: 'execution_error' });
      expect(chat.forkCalls.map(call => call.sourceSessionId)).toEqual(['session-source']);
      expect(chat.closeRequests).toEqual([{ sessionId: 'session-copy' }]);
      expect(chat.deleteRequests).toEqual([{ sessionId: 'session-copy' }]);
      expect(session.getSnapshot().providerSessionId).toBeUndefined();
      expect(session.getSnapshot().providerStateDeletes ?? []).not.toContain('forkSource');
    } finally {
      await session.dispose();
    }
  });
});

describe('WSL installations', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let wsl: WSLProcessFixture;
  beforeEach(() => { wsl = new WSLProcessFixture(); vi.stubEnv('SystemRoot', 'C:\\Windows'); });
  afterEach(() => { Object.defineProperty(process, 'platform', platform); vi.unstubAllEnvs(); });

  async function createWSLHost(): Promise<ProviderHost> {
    const host = await createGrokHost();
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    updateGrokProviderSettings(host.settings, { installationMethod: 'wsl', wslDistroOverride: 'Ubuntu' });
    return host;
  }

  /** wsl.exe runs the Grok CLI as the shared native peer; Linux probes go to the WSL process fixture. */
  function createWSLBackend(host: ProviderHost, peers: GrokNativeProcess[], options: Partial<Omit<GrokExecutionBackendOptions, 'nativeFactory'>> = {}) {
    const launches: { command: string; args: string[]; windowsVerbatimArguments?: boolean }[] = [];
    vi.mocked(spawn).mockImplementation((command, args = [], spawnOptions = {}) => {
      if (readWSLExec({ args: [...args] }).args[3] !== 'grok') return wsl.spawn(command, args, spawnOptions);
      launches.push({ command, args: [...args], windowsVerbatimArguments: spawnOptions.windowsVerbatimArguments });
      const peer = peers[launches.length - 1];
      if (!peer) throw new Error('Unexpected Grok launch');
      return peer.child;
    });
    const backend = new GrokExecutionBackend(host.getRuntimeHost('grok'), { cliBuild: legacyGrokCLIBuild(), ...options });
    return {
      launches,
      createSession(config: ProviderSessionConfig) {
        const session = backend.createSession(config);
        sessions.push(session);
        return session;
      },
    };
  }

  it.each(['new', 'load'] as const)('uses Linux cwd and a Windows interop stdio relay for WSL %s', async mode => {
    wsl.environment = { HOME: '/home/test', GROK_HOME: '/home/test/.grok' };
    const native = new GrokNativeProcess();
    native.promptImplementation = async () => {
      for (const update of grokWSLToolUpdates) native.emit(update, 'standard', undefined, mode === 'new' ? 'session-new' : 'session-existing');
      return { stopReason: 'end_turn' };
    };
    const sessionTools = {
      list: vi.fn(async () => ({ sessions: [] })),
      send: vi.fn(async () => ({ sessionId: 'recipient', title: 'Review', provider: 'codex', status: 'queued' as const })),
      read: vi.fn(),
    };
    const backend = createWSLBackend(await createWSLHost(), [native]);
    const session = backend.createSession({
      ...sessionConfig, workingDirectory: 'C:\\vault', sessionTools,
      ...(mode === 'new' ? { resumeSeed: undefined } : {}),
    });
    const events = await collect(session.execute(executionRequest()).events);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_started', input: expect.objectContaining({ path: 'C:\\vault\\notes' }) }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', resultDetails: expect.objectContaining({ diff: expect.objectContaining({ filePath: 'C:\\vault\\note.md' }) }) }));
    const initial = mode === 'new' ? native.newRequests[0] : native.loadRequests[0];
    expect(initial.cwd).toBe('/mnt/c/vault');
    const [server] = initial.mcpServers;
    if (!('command' in server)) throw new Error('Expected a stdio relay server');
    expect(server).toMatchObject({ name: 'claudian_sessions', command: '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe' });
    expect(server).not.toHaveProperty('url');
    const routeId = server.env?.find(variable => variable.name === 'CLAUDIAN_SESSION_TOOL_ROUTE')?.value;
    expect(routeId).toBeTruthy();
    expect(JSON.stringify(server.args)).not.toContain(routeId);
    expect(JSON.stringify(wsl.requests.map(request => [request.args, request.options.env]))).not.toContain(routeId);
    expect(backend.launches).toHaveLength(1);
    expect(backend.launches[0].windowsVerbatimArguments).toBe(true);
    expect(backend.launches[0].args).toEqual(expect.arrayContaining(['--distribution', 'Ubuntu', '--cd', '/mnt/c/vault']));
    expect(readWSLExec(backend.launches[0]).args.slice(-4)).toEqual(['grok', 'agent', '--no-leader', 'stdio']);
  });

  it('forks inside the distro with Linux cwds for the child and its source', async () => {
    wsl.environment = { HOME: '/home/alice' };
    const native = new GrokNativeProcess();
    // The checkpoint index lives in the Linux store, which the test host cannot read through `\\wsl$`.
    const backend = createWSLBackend(await createWSLHost(), [native], { resolvePromptIndex: async () => 2 });
    const session = backend.createSession({ ...sessionConfig, workingDirectory: 'C:\\vault', resumeSeed: { providerState: {
      forkSource: { resumeAt: 'assistant-source', sessionId: 'session-source' },
      // A source directory whose cwd is not recorded in its path falls back to the launch cwd.
      forkSourceSessionDirectory: '\\\\wsl$\\Ubuntu\\home\\alice\\.grok\\sessions\\unrecorded\\session-source',
    } } });
    await collect(session.execute(executionRequest()).events);
    expect(native.forkCalls).toEqual([expect.objectContaining({
      newCwd: '/mnt/c/vault', sourceCwd: '/mnt/c/vault', sourceSessionId: 'session-source', targetPromptIndex: 1,
    })]);
    expect(native.loadRequests).toEqual([expect.objectContaining({ cwd: '/mnt/c/vault', sessionId: 'session-forked' })]);
  });

  it('reports rewind files and conflicts as host paths', async () => {
    wsl.environment = { HOME: '/home/alice' };
    const native = new GrokNativeProcess();
    native.rewindImplementation = async params => ({
      success: true, targetPromptIndex: params.targetPromptIndex, mode: params.mode, error: null,
      // Absolute Linux paths are the mapping premise (no native capture yet); relative paths stay literal.
      cleanFiles: ['/mnt/c/vault/clean.md', 'relative.md'], revertedFiles: ['/home/alice/notes/reverted.md'],
      conflicts: [{ conflictType: 'modified', path: '/mnt/c/vault/conflict.md' }],
    });
    const backend = createWSLBackend(await createWSLHost(), [native], { resolvePromptIndex: async () => 4 });
    const session = backend.createSession({ ...sessionConfig, workingDirectory: 'C:\\vault', resumeSeed: {
      providerSessionId: 'session-existing',
      providerState: { sessionDirectory: '\\\\wsl$\\Ubuntu\\home\\alice\\.grok\\sessions\\%2Fmnt%2Fc%2Fvault\\session-existing' },
    } });
    if (!isRewindableExecutionSession(session)) throw new Error('Expected Grok rewind capability.');
    await expect(session.previewRewind('user-target', 'assistant-target')).resolves.toEqual({
      canRewind: true,
      filesChanged: ['C:\\vault\\clean.md', 'relative.md', '\\\\wsl$\\Ubuntu\\home\\alice\\notes\\reverted.md'],
      conflicts: [{ conflictType: 'modified', path: 'C:\\vault\\conflict.md' }],
    });
    expect(native.rewindCalls).toEqual([{ force: false, mode: 'conversation_only', sessionId: 'session-existing', targetPromptIndex: 4 }]);
  });

  it.each(['execute', 'previewRewind', 'rewind'] as const)('keeps the binding across a changed WSL store for %s', async operation => {
    const host = await createWSLHost();
    const natives = [new GrokNativeProcess(), new GrokNativeProcess()];
    // Rewind indexes come from the Linux store, which the test host cannot read through `\\wsl$`.
    const options = { resolvePromptIndex: async () => 0 };
    const config = { ...sessionConfig, workingDirectory: 'C:\\vault', resumeSeed: undefined };
    wsl.environment = { HOME: '/home/alice' };
    const first = createWSLBackend(host, [natives[0]], options).createSession(config);
    await collect(first.execute(executionRequest()).events);
    const original = first.getSnapshot();
    await first.dispose();
    wsl.environment = { HOME: '/home/bob' };
    // The directory Windows resolved through `\\wsl$` on the run that created the checkpoint.
    const sessionDirectory = '\\\\wsl$\\Ubuntu\\home\\alice\\.grok\\sessions\\%2Fmnt%2Fc%2Fvault\\session-new';
    const second = createWSLBackend(host, [natives[1]], options).createSession({ ...config,
      resumeSeed: { providerSessionId: original.providerSessionId, providerState: { ...original.providerState, sessionDirectory } },
    });
    if (!isRewindableExecutionSession(second)) throw new Error('Expected Grok rewind capability.');
    if (operation === 'execute') await collect(second.execute(executionRequest()).events);
    else await second[operation]('user-target', 'assistant-target');
    expect(natives[1].newRequests).toEqual([]);
    expect(operation === 'execute' ? natives[1].loadRequests : natives[1].rewindCalls)
      .toEqual([expect.objectContaining({ sessionId: original.providerSessionId })]);
    expect(second.getSnapshot().providerSessionId).toBe(original.providerSessionId);
    expect(second.getSnapshot().providerState).not.toHaveProperty('historySessionId');
    await second.dispose();
  });
});
