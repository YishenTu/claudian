import * as sdk from '@anthropic-ai/claude-agent-sdk';
import { createForkTestEnvironment, type ForkTestEnvironment } from '@test/helpers/features/chat/ProviderForkTestHarness';

import type { ProviderExecutionBackend } from '@/core/execution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { ClaudeExecutionBackend } from '@/providers/claude/execution/ClaudeExecutionBackend';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);

function createNativeClaude() {
  const sessions = new Map<string, string[]>([['claude-source', []]]);
  const launches: sdk.Options[] = [];
  const prompts: Array<{ sessionId: string; context: string[] }> = [];
  let ordinal = 0;
  vi.spyOn(sdk, 'query').mockImplementation(({ prompt, options }) => {
    const config = options!;
    launches.push(config);
    const generator = async function* () {
      let sessionId = config.resume ?? 'claude-source';
      if (config.forkSession) {
        const source = sessions.get(sessionId)!;
        const checkpoint = source.indexOf(config.resumeSessionAt!);
        if (checkpoint < 0) throw new Error('Fork checkpoint not found');
        sessionId = 'claude-child';
        sessions.set(sessionId, source.slice(0, checkpoint + 1));
      }
      if (typeof prompt === 'string') throw new Error('Expected streaming SDK input');
      for await (const input of prompt) {
        if (input.type !== 'user') throw new Error('Expected an SDK user message');
        const context = sessions.get(sessionId)!;
        prompts.push({ sessionId, context: [...context] });
        const id = `claude-assistant-${++ordinal}`;
        yield { type: 'system', subtype: 'init', session_id: sessionId };
        yield {
          type: 'assistant', uuid: id, session_id: sessionId,
          message: { id: `msg-${ordinal}`, role: 'assistant', content: [{ type: 'text', text: `Reply ${ordinal}` }], usage: { input_tokens: 10, output_tokens: 5 } },
        };
        context.push(id);
        // A prompt can leave a background shell running in the source process, or end the one it left.
        const text = typeof input.message.content === 'string' ? input.message.content : '';
        if (/in the background/.test(text)) {
          yield { type: 'system', subtype: 'task_started', session_id: sessionId, task_id: 'server', run_id: 'run-1',
            tool_use_id: `toolu-${ordinal}`, task_type: 'local_bash', description: 'Dev server', is_backgrounded: true };
          yield { type: 'system', subtype: 'background_tasks_changed', session_id: sessionId,
            tasks: [{ task_id: 'server', run_id: 'run-1', task_type: 'local_bash', description: 'Dev server' }] };
        } else if (/Stop the server/.test(text)) {
          yield { type: 'system', subtype: 'background_tasks_changed', session_id: sessionId, tasks: [] };
        }
        yield { type: 'result', subtype: 'success', session_id: sessionId, result: `Reply ${ordinal}`, is_error: false,
          duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 5 } };
      }
    };
    return Object.assign(generator(), {
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      applyFlagSettings: async () => undefined,
      setMcpServers: async () => ({ added: [], removed: [], errors: {} }),
      supportedCommands: async () => [],
      getContextUsage: async () => ({ rawMaxTokens: 200_000 }),
      // Catalog write-back is best-effort; this fixture reports none.
      initializationResult: async () => { throw new Error('No catalog in this fixture'); },
    }) as unknown as ReturnType<typeof sdk.query>;
  });
  return { sessions, launches, prompts };
}

describe('Claude fork integration', () => {
  let env: ForkTestEnvironment;
  beforeEach(async () => {
    env = await createForkTestEnvironment();
  });
  afterEach(async () => { await env.dispose(); vi.restoreAllMocks(); });

  it('resumes at the live SDK UUID in a new session and preserves the source and accepted input prefix', async () => {
    const native = createNativeClaude();
    const backend = new ClaudeExecutionBackend(env.host.getRuntimeHost('claude'));
    const source = await env.open(backend);
    const selected = await env.send(source, 'Remember apples');
    await env.send(source, 'Remember pears');
    expect(selected.assistantMessageId).toBe('claude-assistant-1');
    const child = await env.fork(source, selected);
    expect(child?.messages).toHaveLength(2);
    const fork = await env.open(backend, child!);
    await env.send(fork, 'Continue here');
    expect(native.launches.at(-1)).toMatchObject({ resume: 'claude-source', resumeSessionAt: 'claude-assistant-1', forkSession: true });
    // A persisted fork keeps the parent's file-history snapshots, which the source-alive marker would skip.
    expect(native.launches.at(-1)?.env?.CLAUDE_CODE_RESUME_SOURCE_ALIVE).toBeUndefined();
    expect(native.prompts.at(-1)).toEqual({ sessionId: 'claude-child', context: ['claude-assistant-1'] });
    expect(env.repository.getMetadataSync(child!.id)!.sessionId).toBe('claude-child');
    expect(native.sessions.get('claude-source')).toEqual(['claude-assistant-1', 'claude-assistant-2']);
    await env.send(source, 'Keep original going');
    expect(native.prompts.at(-1)).toEqual({ sessionId: 'claude-source', context: ['claude-assistant-1', 'claude-assistant-2'] });
  });

  it('tells a persisted fork its source is alive only while the source runs background work its fork point launched', async () => {
    const native = createNativeClaude();
    // The registered backend shares one index across every Claude session, as separate tabs do.
    const backend = (): ProviderExecutionBackend => ProviderRegistry.createExecutionBackend(env.host, 'claude');
    const source = await env.open(backend());
    const beforeServer = await env.send(source, 'Remember apples');
    const serverStarted = await env.send(source, 'Start a server in the background');
    const forkAt = async (message: typeof beforeServer, text: string) => {
      const child = await env.fork(source, message);
      await env.send(await env.open(backend(), child!), text);
      expect(native.launches.at(-1)).toMatchObject({ resumeSessionAt: message.assistantMessageId, forkSession: true });
      return native.launches.at(-1)?.env?.CLAUDE_CODE_RESUME_SOURCE_ALIVE;
    };

    // Without the marker Claude Code would tell the fork the still-running server it shows launched has stopped.
    expect(await forkAt(serverStarted, 'Continue after the server')).toBe('1');
    // A fork point before the launch shows no server, so the fork keeps the file-history snapshots the marker skips.
    expect(await forkAt(beforeServer, 'Continue before the server')).toBeUndefined();
    await env.send(source, 'Stop the server');
    expect(await forkAt(serverStarted, 'Continue once the server stopped')).toBeUndefined();
  });

  it('surfaces an unavailable SDK checkpoint without sending a child prompt or altering the source', async () => {
    const native = createNativeClaude();
    const backend = new ClaudeExecutionBackend(env.host.getRuntimeHost('claude'));
    const source = await env.open(backend);
    const selected = await env.send(source, 'Remember apples');
    const child = await env.fork(source, selected);
    native.sessions.set('claude-source', []);
    const fork = await env.open(backend, child!);
    await expect(env.send(fork, 'Cannot continue')).rejects.toThrow(/checkpoint/i);
    expect(native.sessions.get('claude-source')).toEqual([]);
    expect(native.sessions.has('claude-child')).toBe(false);
    expect(native.prompts).toHaveLength(1);
  });
});
