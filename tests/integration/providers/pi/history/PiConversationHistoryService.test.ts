// @test-ci {"native":true}
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { testTime } from '@test/helpers/testClock';

import type { Conversation } from '@/core/types';
import { PiConversationHistoryService } from '@/providers/pi/history/PiConversationHistoryService';

function createConversation(sessionFile: string): Conversation {
  return {
    createdAt: 1,
    id: 'conv-1',
    messages: [],
    providerId: 'pi',
    providerState: { sessionFile, sessionId: 's1' },
    sessionId: 's1',
    title: 'Pi',
    lastActivityAt: 1,
  };
}

const temporaryDirectories: string[] = [];

async function createTempDirectory(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.rm(directory, { recursive: true, force: true })));
});

async function writeConfiguredHistory(sessionFile: string, cwd: string): Promise<string> {
  const nativeContent = [
    { type: 'session', version: 3, id: 's1', cwd, timestamp: testTime() },
    { type: 'message', id: 'configured-user', parentId: null, timestamp: testTime(),
      message: { role: 'user', content: [{ type: 'text', text: 'Read the configured history' }] } },
    { type: 'message', id: 'configured-assistant', parentId: 'configured-user', timestamp: testTime({ seconds: 1 }),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Configured history is intact' }], stopReason: 'stop' } },
  ].map(entry => JSON.stringify(entry)).join('\n');
  await fs.mkdir(path.dirname(sessionFile), { recursive: true });
  await fs.writeFile(sessionFile, nativeContent);
  return nativeContent;
}

const describePosix = process.platform === 'win32' ? describe.skip : describe;

describe('PiConversationHistoryService', () => {
  it('hydrates a native partial reply and its terminal provider failure', async () => {
    const dir = await createTempDirectory('pi-failed-history-');
    const sessionFile = path.join(dir, 'session.jsonl');
    const transcript = [
      { type: 'message', id: 'u1', message: { role: 'user', content: 'Review this' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: {
        role: 'assistant', stopReason: 'error', errorMessage: 'Provider quota exceeded', content: [
          { type: 'thinking', thinking: 'Inspecting the input' },
          { type: 'text', text: 'Partial answer' },
        ],
      } },
    ].map(entry => JSON.stringify(entry)).join('\n');
    await fs.writeFile(sessionFile, transcript);
    const conversation = createConversation(sessionFile);

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(conversation, null));

    expect(conversation.messages[1]).toMatchObject({
      content: 'Partial answer\n\n**Error:** Provider quota exceeded',
      contentBlocks: [
        { type: 'thinking', content: 'Inspecting the input' },
        { type: 'text', content: 'Partial answer' },
        { type: 'text', content: '\n\n**Error:** Provider quota exceeded' },
      ],
    });
    expect(await fs.readFile(sessionFile, 'utf8')).toBe(transcript);
  });

  it('hydrates from providerState sessionFile', async () => {
    const dir = await createTempDirectory('pi-history-');
    const sessionFile = path.join(dir, 'session.jsonl');
    await fs.writeFile(sessionFile, JSON.stringify({
      id: 'u1',
      message: { content: 'Hello', role: 'user' },
      type: 'entry',
    }));
    const conversation = createConversation(sessionFile);
    const service = new PiConversationHistoryService();

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages).toHaveLength(1);
    expect(conversation.messages[0]).toMatchObject({
      content: 'Hello',
      role: 'user',
    });
  });

  it.each([
    ['win32', 'windows', 'Native Windows home'],
    ['linux', 'posix', 'POSIX home'],
  ] as const)('reads the native %s home when HOME and USERPROFILE differ', async (hostPlatform, selected, expectedText) => {
    const root = await createTempDirectory('pi-platform-home-');
    const homes = { windows: path.join(root, 'windows'), posix: path.join(root, 'posix') };
    const files = { windows: path.join(homes.windows, '.pi', 'agent', 'sessions', 's1.jsonl'),
      posix: path.join(homes.posix, '.pi', 'agent', 'sessions', 's1.jsonl') };
    try {
      for (const [kind, file] of Object.entries(files)) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, [
          { type: 'model_change', id: 'model', provider: 'anthropic', modelId: kind === 'windows' ? 'native-model' : 'posix-model' },
          { type: 'message', id: 'u1', parentId: 'model', message: { role: 'user', content: kind === 'windows' ? 'Native Windows home' : 'POSIX home' } },
        ].map(entry => JSON.stringify(entry)).join('\n'));
      }
      const service = new PiConversationHistoryService();
      const context = { environment: { HOME: homes.posix, USERPROFILE: homes.windows }, hostPlatform };
      const conversation = createConversation(files.windows);
      const hydrated = await service.hydrateConversationHistory(conversation, null, context);
      if (!hydrated.messages) throw new Error('Expected native history messages');
      expect(hydrated.messages.map(message => message.content)).toEqual([expectedText]);
      expect(hydrated.providerState?.sessionFile).toBe(files[selected]);
      expect(await service.recoverConversationModelSelection(conversation, null, context))
        .toBe(selected === 'windows' ? 'pi:anthropic/native-model' : 'pi:anthropic/posix-model');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('recovers the last Pi model on the persisted active branch', async () => {
    const dir = await createTempDirectory('pi-model-history-');
    const sessionFile = path.join(dir, 'session.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({
        id: 'model-1',
        modelId: 'gpt-5.4-mini',
        provider: 'openai-codex',
        type: 'model_change',
      }),
      JSON.stringify({
        id: 'model-2',
        modelId: 'gpt-5.5',
        parentId: 'model-1',
        provider: 'openai-codex',
        type: 'model_change',
      }),
    ].join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.providerState = {
      leafEntryId: 'model-2',
      sessionFile,
      sessionId: 's1',
    };

    await expect(new PiConversationHistoryService()
      .recoverConversationModelSelection?.(conversation, null))
      .resolves.toBe('pi:openai-codex/gpt-5.5');
  });

  // Pi restores a virtual model's model_change over the physical models that answered for it.
  it.each([
    ['the registered virtual selection', 'pi-virtual', 'pi:router/auto'],
    ['the physical model when the selection is not virtual', 'openai-responses', 'pi:openai/gpt-x'],
  ])('recovers %s', async (_name, routerApi, expected) => {
    const dir = await createTempDirectory('pi-virtual-model-');
    const sessionFile = path.join(dir, 'session.jsonl');
    await fs.writeFile(sessionFile, [
      { type: 'session', version: 3, id: 's1', cwd: dir },
      { type: 'model_change', id: 'change', parentId: null, provider: 'router', modelId: 'auto' },
      { type: 'message', id: 'u1', parentId: 'change', message: { role: 'user', content: 'Hello' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: {
        role: 'assistant', api: 'openai-responses', provider: 'openai', model: 'gpt-x', content: [], stopReason: 'stop',
      } },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.providerState = { leafEntryId: 'a1', sessionFile, sessionId: 's1' };
    const model = (provider: string, id: string, api: string) => ({
      api, encodedId: `pi:${provider}/${id}`, id, input: ['text'], label: id, provider, reasoning: false, thinkingLevels: ['off'],
    });

    await expect(new PiConversationHistoryService().recoverConversationModelSelection?.(conversation, null, {
      config: { discoveredModels: [model('router', 'auto', routerApi), model('openai', 'gpt-x', 'openai-responses')] },
      environment: { PI_CODING_AGENT_SESSION_DIR: dir },
    })).resolves.toBe(expected);
  });

  it('leaves model recovery unresolved when the persisted leaf is missing', async () => {
    const dir = await createTempDirectory('pi-missing-model-leaf-');
    const sessionFile = path.join(dir, 'session.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({
        id: 'model-1',
        modelId: 'gpt-5.4-mini',
        provider: 'openai-codex',
        type: 'model_change',
      }),
      JSON.stringify({
        id: 'model-2',
        modelId: 'gpt-5.5',
        parentId: 'model-1',
        provider: 'openai-codex',
        type: 'model_change',
      }),
    ].join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.providerState = {
      leafEntryId: 'missing-leaf',
      sessionFile,
      sessionId: 's1',
    };

    await expect(new PiConversationHistoryService()
      .recoverConversationModelSelection?.(conversation, null))
      .resolves.toBeNull();
  });

  it('rejects an out-of-root metadata path and re-resolves by logical session id', async () => {
    const home = await createTempDirectory('pi-history-home-');
    const outside = await createTempDirectory('pi-history-outside-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const trustedFile = path.join(trustedDir, 's1.jsonl');
    const outsideFile = path.join(outside, 's1.jsonl');
    await fs.writeFile(trustedFile, JSON.stringify({
      id: 'trusted',
      message: { content: 'Trusted', role: 'user' },
      type: 'entry',
    }));
    await fs.writeFile(outsideFile, JSON.stringify({
      id: 'outside',
      message: { content: 'Outside', role: 'user' },
      type: 'entry',
    }));
    const conversation = createConversation(outsideFile);
    conversation.providerState!.futureResumeCursor = { token: 'cursor-1' };

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Trusted']);
    expect(conversation.providerState).toEqual({
      futureResumeCursor: { token: 'cursor-1' },
      sessionFile: trustedFile,
      sessionId: 's1',
    });
  });

  it('hydrates trusted file-only Pi sessions without a logical session id', async () => {
    const home = await createTempDirectory('pi-history-file-only-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const sessionFile = path.join(trustedDir, 'file-only.jsonl');
    await fs.writeFile(sessionFile, JSON.stringify({
      id: 'file-only',
      message: { content: 'File only', role: 'user' },
      type: 'entry',
    }));
    const conversation = createConversation(sessionFile);
    conversation.providerState = { sessionFile };
    conversation.sessionId = null;

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['File only']);
    expect(conversation.providerState).toEqual({ sessionFile });
  });

  it('hydrates detached previous sessions without making them active resume state', async () => {
    const home = await createTempDirectory('pi-history-detached-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const sessionFile = path.join(trustedDir, 'detached.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({ type: 'session', id: 'detached-session' }),
      JSON.stringify({
        id: 'u1',
        message: { content: 'Detached history', role: 'user', timestamp: 1 },
        type: 'message',
      }),
    ].join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.providerState = {
      previousSessions: [{
        leafEntryId: 'u1',
        sessionFile,
        sessionId: 'detached-session',
      }],
    };
    conversation.sessionId = null;
    const service = new PiConversationHistoryService();

    Object.assign(conversation, await service.hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Detached history']);
    expect(service.resolveSessionIdForConversation(conversation)).toBe(sessionFile);
    expect(conversation.providerState).toEqual({
      previousSessions: [{
        leafEntryId: 'u1',
        sessionFile,
        sessionId: 'detached-session',
      }],
    });
  });

  it('hydrates previous and active Pi session segments in chronological order', async () => {
    const home = await createTempDirectory('pi-history-segments-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const previousFile = path.join(trustedDir, 'previous.jsonl');
    const activeFile = path.join(trustedDir, 'active.jsonl');
    await fs.writeFile(previousFile, [
      JSON.stringify({ type: 'session', id: 'previous-session' }),
      JSON.stringify({
        id: 'previous-user',
        message: { content: 'Previous', role: 'user', timestamp: 1 },
        type: 'message',
      }),
    ].join('\n'));
    await fs.writeFile(activeFile, [
      JSON.stringify({ type: 'session', id: 'active-session' }),
      JSON.stringify({
        id: 'active-user',
        message: { content: 'Active', role: 'user', timestamp: 2 },
        type: 'message',
      }),
    ].join('\n'));
    const conversation = createConversation(activeFile);
    conversation.providerState = {
      previousSessions: [{
        leafEntryId: 'previous-user',
        sessionFile: previousFile,
        sessionId: 'previous-session',
      }],
      sessionFile: activeFile,
      sessionId: 'active-session',
    };
    conversation.sessionId = 'active-session';

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Previous', 'Active']);
  });

  // Permission bits do not deny reads on Windows or to root.
  const describeWithFilePermissions = process.platform === 'win32' || process.getuid?.() === 0
    ? describe.skip : describe;

  describeWithFilePermissions('unreadable segments', () => {
    it('skips an unreadable previous segment while hydrating the current one', async () => {
      const dir = await createTempDirectory('pi-history-unreadable-previous-');
      const previousFile = path.join(dir, 'previous.jsonl');
      const activeFile = path.join(dir, 'active.jsonl');
      await fs.writeFile(previousFile, JSON.stringify({
        id: 'previous-user',
        message: { content: 'Previous', role: 'user', timestamp: 1 },
        type: 'message',
      }));
      await fs.writeFile(activeFile, JSON.stringify({
        id: 'active-user',
        message: { content: 'Active', role: 'user', timestamp: 2 },
        type: 'message',
      }));
      await fs.chmod(previousFile, 0o000);
      const conversation = createConversation(activeFile);
      conversation.providerState = {
        previousSessions: [{ sessionFile: previousFile, sessionId: 'previous-session' }],
        sessionFile: activeFile,
        sessionId: 's1',
      };

      try {
        const result = await new PiConversationHistoryService().hydrateConversationHistory(conversation, null);
        expect(result.messages?.map(message => message.content)).toEqual(['Active']);
      } finally {
        await fs.chmod(previousFile, 0o600);
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects hydration when the current segment exists but cannot be read', async () => {
      const dir = await createTempDirectory('pi-history-unreadable-current-');
      const previousFile = path.join(dir, 'previous.jsonl');
      const activeFile = path.join(dir, 'active.jsonl');
      await fs.writeFile(previousFile, JSON.stringify({
        id: 'previous-user',
        message: { content: 'Previous', role: 'user', timestamp: 1 },
        type: 'message',
      }));
      await fs.writeFile(activeFile, JSON.stringify({
        id: 'active-user',
        message: { content: 'Active', role: 'user', timestamp: 2 },
        type: 'message',
      }));
      await fs.chmod(activeFile, 0o000);
      const conversation = createConversation(activeFile);
      conversation.providerState = {
        previousSessions: [{ sessionFile: previousFile, sessionId: 'previous-session' }],
        sessionFile: activeFile,
        sessionId: 's1',
      };

      try {
        await expect(new PiConversationHistoryService().hydrateConversationHistory(conversation, null))
          .rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await fs.chmod(activeFile, 0o600);
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });

  it('preserves unrelated id-less messages from different session segments', async () => {
    const home = await createTempDirectory('pi-history-idless-segments-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const previousFile = path.join(trustedDir, 'previous.jsonl');
    const activeFile = path.join(trustedDir, 'active.jsonl');
    await fs.writeFile(previousFile, [
      JSON.stringify({ type: 'session', id: 'previous-session' }),
      JSON.stringify({ type: 'custom_message', content: 'Previous notice' }),
    ].join('\n'));
    await fs.writeFile(activeFile, [
      JSON.stringify({ type: 'session', id: 'active-session' }),
      JSON.stringify({ type: 'custom_message', content: 'Active notice' }),
    ].join('\n'));
    const conversation = createConversation(activeFile);
    conversation.providerState = {
      previousSessions: [{
        sessionFile: previousFile,
        sessionId: 'previous-session',
      }],
      sessionFile: activeFile,
      sessionId: 'active-session',
    };

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    expect(conversation.messages.map(message => message.contentBlocks)).toEqual([
      [{ content: 'Previous notice', type: 'task_notification' }],
      [{ content: 'Active notice', type: 'task_notification' }],
    ]);
  });

  it('builds a fork from the segment that contains the selected checkpoint', async () => {
    const home = await createTempDirectory('pi-history-fork-segment-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const previousFile = path.join(trustedDir, 'previous.jsonl');
    const activeFile = path.join(trustedDir, 'active.jsonl');
    await fs.writeFile(previousFile, [
      JSON.stringify({ type: 'session', id: 'previous-session' }),
      JSON.stringify({
        id: 'previous-assistant',
        message: { content: 'Previous', role: 'assistant', timestamp: 1 },
        type: 'message',
      }),
    ].join('\n'));
    await fs.writeFile(activeFile, [
      JSON.stringify({ type: 'session', id: 'active-session' }),
      JSON.stringify({
        id: 'active-assistant',
        message: { content: 'Active', role: 'assistant', timestamp: 2 },
        type: 'message',
      }),
    ].join('\n'));
    const providerState = {
      previousSessions: [{
        leafEntryId: 'previous-assistant',
        sessionFile: previousFile,
        sessionId: 'previous-session',
      }],
      sessionFile: activeFile,
      sessionId: 'active-session',
    };
    const conversation = createConversation(activeFile);
    conversation.providerState = providerState;
    conversation.sessionId = 'active-session';
    const service = new PiConversationHistoryService();

    Object.assign(conversation, await service.hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    await expect(service.buildForkProviderState(
      'active-session',
      'previous-assistant',
      providerState,
    )).resolves.toEqual({
      forkSource: { sessionId: 'previous-session', resumeAt: 'previous-assistant' },
      forkSourceSessionFile: previousFile,
    });
    await expect(service.buildForkProviderState(
      'active-session',
      'active-assistant',
      providerState,
    )).resolves.toEqual({
      forkSource: { sessionId: 'active-session', resumeAt: 'active-assistant' },
      forkSourceSessionFile: activeFile,
    });
  });

  it('builds a fork from the newest segment with the checkpoint entry, reading each segment back from its end', async () => {
    const dir = await createTempDirectory('pi-history-fork-search-');
    const line = (record: Record<string, unknown>) => JSON.stringify(record);
    const files = { active: path.join(dir, 'active.jsonl'), newer: path.join(dir, 'newer.jsonl'), older: path.join(dir, 'older.jsonl') };
    // The active segment only refers to the checkpoint; a session header with its ID is not an entry.
    const activeLines = [
      line({ type: 'session', id: 'target' }),
      line({ id: 'active-user', type: 'message', message: { role: 'user', content: 'Active' } }),
      line({ id: 'active-label', parentId: 'active-user', type: 'label', targetId: 'target', label: 'kept' }),
    ];
    const newerLines = [
      line({ type: 'session', id: 'newer-session' }),
      line({ id: 'newer-user', type: 'message', message: { role: 'user', content: 'Newer, before target' } }),
      line({ id: 'target', parentId: 'newer-user', type: 'message', message: { role: 'assistant', content: 'Newer reply' } }),
      line({ id: 'newer-after', parentId: 'target', type: 'message', message: { role: 'user', content: 'After target' } }),
    ];
    const olderLines = [
      line({ type: 'session', id: 'older-session' }),
      line({ id: 'target', type: 'message', message: { role: 'assistant', content: 'Older reply' } }),
    ];
    await fs.writeFile(files.active, activeLines.join('\n'));
    await fs.writeFile(files.newer, newerLines.join('\n'));
    await fs.writeFile(files.older, olderLines.join('\n'));
    const parse = vi.spyOn(JSON, 'parse');
    try {
      await expect(new PiConversationHistoryService().buildForkProviderState('active-session', 'target', {
        previousSessions: [
          { sessionFile: files.older, sessionId: 'older-session' },
          { sessionFile: files.newer, sessionId: 'newer-session' },
        ],
        sessionFile: files.active,
        sessionId: 'active-session',
      })).resolves.toEqual({
        forkSource: { sessionId: 'newer-session', resumeAt: 'target' },
        forkSourceSessionFile: files.newer,
      });
      const parsed = (lines: string[]) => lines.filter(value => parse.mock.calls.some(([argument]) => argument === value));
      expect(parsed(activeLines)).toEqual([activeLines[0], activeLines[2]]);
      // Lines before the checkpoint stay unparsed, even one that mentions it.
      expect(parsed(newerLines)).toEqual([newerLines[2], newerLines[3]]);
      expect(parsed(olderLines)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it('finds a checkpoint further back than the end of a segment holds', async () => {
    const dir = await createTempDirectory('pi-history-fork-old-checkpoint-');
    const file = path.join(dir, 'long.jsonl');
    // More than the 8 MiB read back from the end follows the checkpoint.
    const filler = JSON.stringify({ id: 'filler', type: 'message', message: { role: 'user', content: 'x'.repeat(1024) } });
    await fs.writeFile(file, [
      JSON.stringify({ type: 'session', id: 'long-session' }),
      JSON.stringify({ id: 'target', type: 'message', message: { role: 'assistant', content: 'Early reply' } }),
      ...Array.from({ length: 9 * 1024 }, () => filler),
    ].join('\n'));

    const active = path.join(dir, 'active.jsonl');
    await fs.writeFile(active, JSON.stringify({ type: 'session', id: 'active-session' }));

    await expect(new PiConversationHistoryService().buildForkProviderState('active-session', 'target', {
      previousSessions: [{ sessionFile: file, sessionId: 'long-session' }],
      sessionFile: active,
      sessionId: 'active-session',
    })).resolves.toEqual({
      forkSource: { sessionId: 'long-session', resumeAt: 'target' },
      forkSourceSessionFile: file,
    });
  });

  it('does not probe an archived fork source that fails path identity validation', async () => {
    const vault = await createTempDirectory('pi-history-fork-vault-');
    const home = await createTempDirectory('pi-history-fork-safe-home-');
    const outside = await createTempDirectory('pi-history-fork-unsafe-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const activeFile = path.join(trustedDir, 'active.jsonl');
    const outsideFile = path.join(outside, 'previous.jsonl');
    await fs.writeFile(activeFile, [
      JSON.stringify({ type: 'session', id: 'active-session', cwd: vault }),
      JSON.stringify({ id: 'active-assistant', type: 'message', message: { role: 'assistant' } }),
    ].join('\n'));
    await fs.writeFile(outsideFile, [
      JSON.stringify({ type: 'session', id: 'previous-session', cwd: outside }),
      JSON.stringify({ id: 'target-assistant', type: 'message', message: { role: 'assistant' } }),
    ].join('\n'));
    const service = new PiConversationHistoryService();

    await expect(service.buildForkProviderState(
      'active-session',
      'target-assistant',
      {
        previousSessions: [{
          sessionFile: outsideFile,
          sessionId: 'previous-session',
        }],
        sessionFile: activeFile,
        sessionId: 'active-session',
      },
      vault,
      { environment: { HOME: home }, vaultPath: vault },
    )).resolves.toEqual({
      forkSource: { sessionId: 'active-session', resumeAt: 'target-assistant' },
      forkSourceSessionFile: activeFile,
    });
  });

  it('hydrates an archived transcript after the configured session root changes', async () => {
    const vault = await createTempDirectory('pi-history-archive-vault-');
    const oldRoot = await createTempDirectory('pi-history-archive-old-');
    const newRoot = await createTempDirectory('pi-history-archive-new-');
    const safeHome = await createTempDirectory('pi-history-archive-home-');
    const sessionFile = path.join(oldRoot, 'archived.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({ type: 'session', id: 'archived-session', cwd: vault }),
      JSON.stringify({
        id: 'archived-user',
        message: { content: 'Archived history', role: 'user', timestamp: 1 },
        type: 'message',
      }),
    ].join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.providerState = {
      previousSessions: [{
        leafEntryId: 'archived-user',
        sessionFile,
        sessionId: 'archived-session',
      }],
    };
    conversation.sessionId = null;

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      vault,
      {
        environment: {
          HOME: safeHome,
          PI_CODING_AGENT_SESSION_DIR: newRoot,
        },
      },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Archived history']);
    expect(conversation.providerState).toEqual({
      previousSessions: [{
        leafEntryId: 'archived-user',
        sessionFile,
        sessionId: 'archived-session',
      }],
    });
  });

  it('does not replace an archived path with a mismatched logical-id candidate', async () => {
    const vault = await createTempDirectory('pi-history-identity-vault-');
    const oldRoot = await createTempDirectory('pi-history-identity-old-');
    const newRoot = await createTempDirectory('pi-history-identity-new-');
    const safeHome = await createTempDirectory('pi-history-identity-home-');
    const archivedPath = path.join(oldRoot, 'archived-session.jsonl');
    const mismatchedPath = path.join(newRoot, 'archived-session.jsonl');
    await fs.writeFile(mismatchedPath, [
      JSON.stringify({ type: 'session', id: 'different-session', cwd: vault }),
      JSON.stringify({
        id: 'wrong-user',
        message: { content: 'Wrong history', role: 'user', timestamp: 1 },
        type: 'message',
      }),
    ].join('\n'));
    const conversation = createConversation(archivedPath);
    conversation.providerState = {
      previousSessions: [{
        leafEntryId: 'archived-user',
        sessionFile: archivedPath,
        sessionId: 'archived-session',
      }],
    };
    conversation.sessionId = null;

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      vault,
      {
        environment: {
          HOME: safeHome,
          PI_CODING_AGENT_SESSION_DIR: newRoot,
        },
      },
    ));

    expect(conversation.messages).toEqual([]);
    expect(conversation.providerState).toEqual({
      previousSessions: [{
        leafEntryId: 'archived-user',
        sessionFile: archivedPath,
        sessionId: 'archived-session',
      }],
    });
  });

  it('accepts a metadata path under the explicitly configured session directory', async () => {
    const configuredDir = await createTempDirectory('pi-history-configured-');
    const sessionFile = path.join(configuredDir, 'session.jsonl');
    await fs.writeFile(sessionFile, JSON.stringify({
      id: 'configured',
      message: { content: 'Configured', role: 'user' },
      type: 'entry',
    }));
    const conversation = createConversation(sessionFile);

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { PI_CODING_AGENT_SESSION_DIR: configuredDir } },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Configured']);
  });

  it.each([
    ['PI_CODING_AGENT_SESSION_DIR', '~'],
    ['PI_CODING_AGENT_SESSION_DIR', 'home-relative'],
    ['PI_CODING_AGENT_SESSION_DIR', 'file URI'],
    ['PI_CODING_AGENT_SESSION_DIR', 'relative'],
    ['PI_CODING_AGENT_DIR', '~'],
    ['PI_CODING_AGENT_DIR', 'home-relative'],
    ['PI_CODING_AGENT_DIR', 'file URI'],
    ['PI_CODING_AGENT_DIR', 'relative'],
  ] as const)('hydrates native %s using %s syntax without rewriting history', async (key, syntax) => {
    const root = await createTempDirectory('pi-local-syntax-');
    const home = path.join(root, 'home');
    const vault = path.join(root, 'launch-vault');
    const metadataCwd = path.join(root, 'header-vault');
    const directory = syntax === '~' ? home
      : syntax === 'home-relative' ? path.join(home, 'custom directory')
        : syntax === 'file URI' ? path.join(root, 'Pi Sessions % # 日本語')
          : path.join(vault, 'custom-sessions');
    const value = syntax === 'file URI' ? pathToFileURL(directory).href
      : syntax === 'home-relative' ? (process.platform === 'win32' ? '~\\custom directory' : '~/custom directory')
        : syntax === 'relative' ? './custom-sessions' : syntax;
    const sessionFile = key === 'PI_CODING_AGENT_DIR'
      ? path.join(directory, 'sessions', `--${vault.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`, 's1.jsonl')
      : path.join(directory, 's1.jsonl');
    const nativeContent = await writeConfiguredHistory(sessionFile, metadataCwd);
    const result = await new PiConversationHistoryService().hydrateConversationHistory(
      createConversation(sessionFile), vault,
      { environment: { HOME: home, USERPROFILE: home, [key]: value } },
    );

    expect(result.messages?.map(({ id, role, content }) => ({ id, role, content }))).toEqual([
      { id: 'configured-user', role: 'user', content: 'Read the configured history' },
      { id: 'configured-assistant', role: 'assistant', content: 'Configured history is intact' },
    ]);
    expect(result.providerState?.sessionFile).toBe(sessionFile);
    expect(result.providerState?.sessionId).toBe('s1');
    expect(await fs.readFile(sessionFile, 'utf8')).toBe(nativeContent);
  });

  it.each(['metadata locator', 'logical session ID'] as const)(
    'hydrates a package-selected config directory from its %s', async locator => {
      const root = await createTempDirectory('pi-package-store-');
      const home = path.join(root, 'home');
      const vault = path.join(root, 'vault');
      const packageDir = path.join(root, 'native-package');
      await fs.mkdir(packageDir, { recursive: true });
      await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ piConfig: { configDir: '.pi-work' } }));
      const sessionFile = path.join(home, '.pi-work', 'agent', 'sessions', 'vault', 's1.jsonl');
      const nativeContent = await writeConfiguredHistory(sessionFile, vault);
      const conversation = createConversation(sessionFile);
      if (locator === 'logical session ID') conversation.providerState = { sessionId: 's1' };

      const result = await new PiConversationHistoryService().hydrateConversationHistory(conversation, vault,
        { environment: { HOME: home, USERPROFILE: home, PI_PACKAGE_DIR: packageDir } });

      expect(result.messages?.map(message => message.content)).toEqual([
        'Read the configured history', 'Configured history is intact',
      ]);
      expect(await fs.readFile(sessionFile, 'utf8')).toBe(nativeContent);
    },
  );

  it('keeps hydrating the default home store after PI_CODING_AGENT_DIR selects another agent directory', async () => {
    const root = await createTempDirectory('pi-default-store-');
    const home = path.join(root, 'home');
    const vault = path.join(root, 'vault');
    const sessionFile = path.join(home, '.pi', 'agent', 'sessions', '--vault--', 's1.jsonl');
    await writeConfiguredHistory(sessionFile, vault);

    const result = await new PiConversationHistoryService().hydrateConversationHistory(createConversation(sessionFile), vault, {
      environment: { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: path.join(root, 'agent') },
    });

    expect(result.messages?.map(message => message.content)).toEqual([
      'Read the configured history', 'Configured history is intact',
    ]);
  });

  // Pi reads `sessionDir` from user settings and from the vault's own `.pi/settings.json`.
  it.each([
    ['user', 'home-relative', 'metadata locator'],
    ['user', 'relative', 'logical session ID'],
    ['agent-directory', 'home-relative', 'metadata locator'],
    ['vault', 'relative', 'metadata locator'],
    ['vault', 'home-relative', 'logical session ID'],
  ] as const)('hydrates a session under the sessionDir from %s settings (%s syntax, %s)', async (scope, syntax, locator) => {
    const root = await createTempDirectory('pi-settings-store-');
    const home = path.join(root, 'home');
    const vault = path.join(root, 'vault');
    const agentDir = path.join(root, 'agent');
    const settingsFile = scope === 'vault' ? path.join(vault, '.pi', 'settings.json')
      : scope === 'agent-directory' ? path.join(agentDir, 'settings.json')
        : path.join(home, '.pi', 'agent', 'settings.json');
    const sessionDir = syntax === 'relative' ? './vault-sessions' : '~/configured-sessions';
    await fs.mkdir(path.dirname(settingsFile), { recursive: true });
    // Pi strips a UTF-8 BOM from settings files.
    await fs.writeFile(settingsFile, `\uFEFF${JSON.stringify({ sessionDir, theme: 'dark' })}`);
    const directory = syntax === 'relative' ? path.join(vault, 'vault-sessions') : path.join(home, 'configured-sessions');
    const sessionFile = path.join(directory, '--vault--', 's1.jsonl');
    const nativeContent = await writeConfiguredHistory(sessionFile, vault);
    const conversation = createConversation(sessionFile);
    if (locator === 'logical session ID') conversation.providerState = { sessionId: 's1' };

    const result = await new PiConversationHistoryService().hydrateConversationHistory(conversation, vault, {
      environment: { HOME: home, USERPROFILE: home, ...(scope === 'agent-directory' ? { PI_CODING_AGENT_DIR: agentDir } : {}) },
    });

    expect(result.messages?.map(message => message.content)).toEqual([
      'Read the configured history', 'Configured history is intact',
    ]);
    expect(await fs.readFile(sessionFile, 'utf8')).toBe(nativeContent);
  });

  // The store Pi writes to wins an ID lookup over an old copy elsewhere: a configured sessionDir over the
  // home default, and without an override the home default over a vault-local store.
  it.each([
    ['configured sessionDir', 'default store', true, 'vault/vault-sessions/--vault--', 'home/.pi/agent/sessions/--vault--'],
    ['default store', 'vault-local copy', false, 'home/.pi/agent/sessions/--vault--', 'vault/.pi/agent/sessions'],
  ] as const)('finds a session by ID in the %s before an old %s', async (_store, _stale, configured, liveDir, staleDir) => {
    const root = await createTempDirectory('pi-store-order-');
    const home = path.join(root, 'home');
    const vault = path.join(root, 'vault');
    if (configured) {
      await fs.mkdir(path.join(vault, '.pi'), { recursive: true });
      await fs.writeFile(path.join(vault, '.pi', 'settings.json'), JSON.stringify({ sessionDir: './vault-sessions' }));
    }
    await writeConfiguredHistory(path.join(root, liveDir, 's1.jsonl'), vault);
    const staleFile = path.join(root, staleDir, 's1.jsonl');
    await fs.mkdir(path.dirname(staleFile), { recursive: true });
    await fs.writeFile(staleFile, [
      { type: 'session', version: 3, id: 's1', cwd: vault, timestamp: testTime() },
      { type: 'message', id: 'stale-user', parentId: null, timestamp: testTime(), message: { role: 'user', content: 'Stale copy' } },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    const conversation = createConversation(staleFile);
    conversation.providerState = { sessionId: 's1' };

    const result = await new PiConversationHistoryService().hydrateConversationHistory(conversation, vault, {
      environment: { HOME: home, USERPROFILE: home },
    });

    expect(result.messages?.map(message => message.content)).toEqual([
      'Read the configured history', 'Configured history is intact',
    ]);
  });

  it('anchors relative configured roots to the context launch vault when no explicit vault is supplied', async () => {
    const root = await createTempDirectory('pi-context-syntax-');
    const vault = path.join(root, 'context-launch-vault');
    const sessionFile = path.join(vault, 'custom-sessions', 's1.jsonl');
    const nativeContent = await writeConfiguredHistory(sessionFile, path.join(root, 'different-header-vault'));
    const result = await new PiConversationHistoryService().hydrateConversationHistory(
      createConversation(sessionFile), null,
      { vaultPath: vault, environment: { HOME: path.join(root, 'home'), PI_CODING_AGENT_SESSION_DIR: './custom-sessions' } },
    );

    expect(result.messages?.map(message => message.content)).toEqual([
      'Read the configured history', 'Configured history is intact',
    ]);
    expect(result.providerState?.sessionFile).toBe(sessionFile);
    expect(await fs.readFile(sessionFile, 'utf8')).toBe(nativeContent);
  });

  it('finds a logical session in the normalized agent sessions tree', async () => {
    const root = await createTempDirectory('pi-logical-syntax-');
    const vault = path.join(root, 'vault');
    const home = path.join(root, 'home');
    const sessionFile = path.join(home, 'custom agent', 'sessions', `--${vault.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`, 's1.jsonl');
    const nativeContent = await writeConfiguredHistory(sessionFile, vault);
    const conversation = createConversation(sessionFile);
    conversation.providerState = { sessionId: 's1' };
    const result = await new PiConversationHistoryService().hydrateConversationHistory(
      conversation, vault,
      { environment: { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: '~/custom agent' } },
    );

    expect(result.messages?.map(message => message.content)).toEqual([
      'Read the configured history', 'Configured history is intact',
    ]);
    expect(result.providerState).toEqual({ sessionId: 's1' });
    expect(await fs.readFile(sessionFile, 'utf8')).toBe(nativeContent);
  });

  it.each(['outside sibling', 'agent outside sessions', 'malformed file URI'] as const)(
    'does not add trust for %s', async scenario => {
      const root = await createTempDirectory('pi-syntax-trust-');
      const home = path.join(root, 'home');
      const configured = path.join(root, 'configured');
      const sessionFile = scenario === 'agent outside sessions'
        ? path.join(configured, 's1.jsonl') : path.join(root, 'configured-sibling', 's1.jsonl');
      const nativeContent = await writeConfiguredHistory(sessionFile, root);
      const key = scenario === 'agent outside sessions' ? 'PI_CODING_AGENT_DIR' : 'PI_CODING_AGENT_SESSION_DIR';
      const value = scenario === 'malformed file URI' ? 'file:///%ZZ' : pathToFileURL(configured).href;
      const result = await new PiConversationHistoryService().hydrateConversationHistory(
        createConversation(sessionFile), null,
        { environment: { HOME: home, USERPROFILE: home, [key]: value } },
      );

      expect(result.messages).toEqual([]);
      // History reads never change the binding, even when its path is not trusted.
      expect(result.providerState?.sessionFile).toBe(sessionFile);
      expect(await fs.readFile(sessionFile, 'utf8')).toBe(nativeContent);
    },
  );

  describePosix('literal POSIX filenames', () => {
    it('keeps tilde-backslash and dollar syntax literal in relative POSIX directories', async () => {
      const vault = await createTempDirectory('pi-literal-directory-');
      const home = path.join(vault, 'home');
      const sessionFile = path.join(vault, '~\\$PI_LITERAL', 's1.jsonl');
      const nativeContent = await writeConfiguredHistory(sessionFile, vault);
      const result = await new PiConversationHistoryService().hydrateConversationHistory(
        createConversation(sessionFile), vault,
        { environment: { HOME: home, PI_LITERAL: 'expanded', PI_CODING_AGENT_SESSION_DIR: '~\\$PI_LITERAL' } },
      );

      expect(result.messages?.map(message => message.content)).toEqual([
        'Read the configured history', 'Configured history is intact',
      ]);
      expect(result.providerState?.sessionFile).toBe(sessionFile);
      expect(await fs.readFile(sessionFile, 'utf8')).toBe(nativeContent);
    });

    it.each(['sessions', 'sessions\\literal'])('hydrates a literal backslash filename under configured %s', async rootName => {
      const tempDir = await createTempDirectory('pi-history-posix-');
      try {
        const configuredDir = path.join(tempDir, rootName);
        const safeHome = path.join(tempDir, 'home');
        await fs.mkdir(configuredDir);
        await fs.mkdir(safeHome);
        const sessionFile = path.join(configuredDir, 'turn\\notes.jsonl');
        const nativeContent = JSON.stringify({
          id: 'literal-backslash-user',
          message: { content: 'History from a literal backslash filename', role: 'user' },
          type: 'message',
        });
        await fs.writeFile(sessionFile, nativeContent);
        const conversation = createConversation(sessionFile);
        conversation.providerState = { sessionFile };
        conversation.sessionId = null;

        expect((await fs.stat(sessionFile)).isFile()).toBe(true);
        const result = await new PiConversationHistoryService().hydrateConversationHistory(
          conversation,
          null,
          { environment: { HOME: safeHome, PI_CODING_AGENT_SESSION_DIR: configuredDir } },
        );

        expect(result.messages).toHaveLength(1);
        expect(result.messages?.[0]).toMatchObject({
          content: 'History from a literal backslash filename', role: 'user',
        });
        expect(result.providerState).toEqual({ sessionFile });
        expect(await fs.readFile(sessionFile)).toEqual(Buffer.from(nativeContent));
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('does not trust a vault-local session root that is a symlink outside the vault', async () => {
    if (process.platform === 'win32') return;

    const vault = await createTempDirectory('pi-history-vault-');
    const outside = await createTempDirectory('pi-history-symlink-target-');
    const safeHome = await createTempDirectory('pi-history-safe-home-');
    const agentDir = path.join(vault, '.pi', 'agent');
    await fs.mkdir(agentDir, { recursive: true });
    await fs.symlink(outside, path.join(agentDir, 'sessions'));
    const outsideFile = path.join(outside, 's1.jsonl');
    await fs.writeFile(outsideFile, JSON.stringify({
      id: 'outside',
      message: { content: 'Outside', role: 'user' },
      type: 'entry',
    }));
    const conversation = createConversation(outsideFile);

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      vault,
      { environment: { HOME: safeHome } },
    ));

    expect(conversation.messages).toEqual([]);
  });

  it('builds pending fork state from source session metadata', async () => {
    const dir = await createTempDirectory('pi-history-fork-state-');
    const sessionFile = path.join(dir, 'session.jsonl');
    const sourceFile = path.join(dir, 'source.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({ id: 'checkpoint', type: 'message', message: { role: 'assistant' } }),
    ].join('\n'));
    await fs.writeFile(sourceFile, [
      JSON.stringify({ type: 'session', id: 'source-session' }),
      JSON.stringify({ id: 'checkpoint', type: 'message', message: { role: 'assistant' } }),
    ].join('\n'));
    const service = new PiConversationHistoryService();
    const conversation = createConversation(sessionFile);
    conversation.providerState = {
      forkSource: { sessionId: 'source-session', resumeAt: 'assistant-1' },
      forkSourceSessionFile: sourceFile,
    };
    conversation.sessionId = null;

    expect(service.isPendingForkConversation(conversation)).toBe(true);
    expect(service.resolveSessionIdForConversation(conversation)).toBe('source-session');
    await expect(service.buildForkProviderState('s1', 'checkpoint', {
      sessionFile,
    })).resolves.toEqual({
      forkSource: { sessionId: 's1', resumeAt: 'checkpoint' },
      forkSourceSessionFile: sessionFile,
    });
    await expect(service.buildForkProviderState('source-session', 'checkpoint', {
      forkSource: { sessionId: 'source-session', resumeAt: 'assistant-1' },
      forkSourceSessionFile: sourceFile,
    })).resolves.toEqual({
      forkSource: { sessionId: 'source-session', resumeAt: 'checkpoint' },
      forkSourceSessionFile: sourceFile,
    });
  });

  it('resolves file-only Pi sessions as fork sources', async () => {
    const dir = await createTempDirectory('pi-history-file-fork-');
    const sessionFile = path.join(dir, 'session.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({ type: 'session', id: 'file-session' }),
      JSON.stringify({ id: 'checkpoint', type: 'message', message: { role: 'assistant' } }),
    ].join('\n'));
    const service = new PiConversationHistoryService();
    const conversation = createConversation(sessionFile);
    conversation.providerState = { sessionFile };
    conversation.sessionId = null;

    expect(service.resolveSessionIdForConversation(conversation)).toBe(sessionFile);
    await expect(service.buildForkProviderState(sessionFile, 'checkpoint', {
      sessionFile,
    })).resolves.toEqual({
      forkSource: { sessionId: sessionFile, resumeAt: 'checkpoint' },
      forkSourceSessionFile: sessionFile,
    });
  });

  it('hydrates pending forks from the source session truncated at the checkpoint', async () => {
    const dir = await createTempDirectory('pi-history-fork-');
    const sessionFile = path.join(dir, 'source.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({ type: 'session', id: 'source-session' }),
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'First' } }),
      JSON.stringify({ id: 'a1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
      JSON.stringify({ id: 'u2', type: 'message', message: { role: 'user', content: 'Later' } }),
    ].join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.messages = [];
    conversation.providerState = {
      forkSource: { sessionId: 'source-session', resumeAt: 'a1' },
      forkSourceSessionFile: sessionFile,
    };
    conversation.sessionId = null;
    const service = new PiConversationHistoryService();

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages.map(message => message.content)).toEqual(['First', 'Done']);
  });

  // Pending forks saved before replies were checkpointed at their last result name the calling assistant entry.
  it('hydrates a pending fork saved at a reply that ended on tool results with those results', async () => {
    const dir = await createTempDirectory('pi-history-legacy-fork-');
    const sessionFile = path.join(dir, 'source.jsonl');
    await fs.writeFile(sessionFile, [
      { type: 'session', version: 3, id: 'source-session' },
      { id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'Read the note' } },
      { id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'one.md' } },
      ] } },
      { id: 'r1', parentId: 'a1', type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'one' }] } },
    ].map(entry => JSON.stringify(entry)).join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.messages = [];
    conversation.providerState = { forkSource: { sessionId: 'source-session', resumeAt: 'a1' }, forkSourceSessionFile: sessionFile };
    conversation.sessionId = null;

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(conversation, null));

    expect(conversation.messages[1].toolCalls?.map(call => [call.id, call.status, call.result])).toEqual([['c1', 'completed', 'one']]);
  });

  it('replaces an untrusted pending-fork path with the resolved local source', async () => {
    const home = await createTempDirectory('pi-history-fork-home-');
    const outside = await createTempDirectory('pi-history-fork-outside-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const trustedFile = path.join(trustedDir, 'source-session.jsonl');
    const outsideFile = path.join(outside, 'source-session.jsonl');
    const trustedContent = [
      JSON.stringify({ type: 'session', id: 'source-session' }),
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'Trusted' } }),
      JSON.stringify({ id: 'a1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
    ].join('\n');
    await fs.writeFile(trustedFile, trustedContent);
    await fs.writeFile(outsideFile, trustedContent.replace('Trusted', 'Outside'));
    const conversation = createConversation(outsideFile);
    conversation.providerState = {
      forkSource: { sessionId: 'source-session', resumeAt: 'a1' },
      forkSourceSessionFile: outsideFile,
    };
    conversation.sessionId = null;

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Trusted', 'Done']);
    expect(conversation.providerState).toEqual({
      forkSource: { sessionId: 'source-session', resumeAt: 'a1' },
      forkSourceSessionFile: trustedFile,
    });
  });

  it('sanitizes a pending-fork path even when messages are already hydrated', async () => {
    const home = await createTempDirectory('pi-history-fork-loaded-home-');
    const outside = await createTempDirectory('pi-history-fork-loaded-outside-');
    const trustedDir = path.join(home, '.pi', 'agent', 'sessions');
    await fs.mkdir(trustedDir, { recursive: true });
    const trustedFile = path.join(trustedDir, 'source-session.jsonl');
    const outsideFile = path.join(outside, 'source-session.jsonl');
    await fs.writeFile(trustedFile, JSON.stringify({ type: 'session', id: 'source-session' }));
    await fs.writeFile(outsideFile, JSON.stringify({ type: 'session', id: 'source-session' }));
    const conversation = createConversation(outsideFile);
    conversation.messages = [{
      content: 'Already loaded',
      id: 'loaded',
      role: 'user',
      timestamp: 1,
    }];
    conversation.providerState = {
      forkSource: { sessionId: 'source-session', resumeAt: 'a1' },
      forkSourceSessionFile: outsideFile,
    };
    conversation.sessionId = null;

    Object.assign(conversation, await new PiConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: home } },
    ));

    expect(conversation.messages.map(message => message.content)).toEqual(['Already loaded']);
    expect(conversation.providerState).toEqual({
      forkSource: { sessionId: 'source-session', resumeAt: 'a1' },
      forkSourceSessionFile: trustedFile,
    });
  });

  it('does not hydrate pending forks when the checkpoint is missing', async () => {
    const dir = await createTempDirectory('pi-history-fork-missing-');
    const sessionFile = path.join(dir, 'source.jsonl');
    await fs.writeFile(sessionFile, [
      JSON.stringify({ type: 'session', id: 'source-session' }),
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'First' } }),
      JSON.stringify({ id: 'a1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
      JSON.stringify({ id: 'u2', type: 'message', message: { role: 'user', content: 'Later' } }),
    ].join('\n'));
    const conversation = createConversation(sessionFile);
    conversation.messages = [];
    conversation.providerState = {
      forkSource: { sessionId: 'source-session', resumeAt: 'missing-checkpoint' },
      forkSourceSessionFile: sessionFile,
    };
    conversation.sessionId = null;
    const service = new PiConversationHistoryService();

    Object.assign(conversation, await service.hydrateConversationHistory(conversation, null));

    expect(conversation.messages).toEqual([]);
  });


  describe('readNativeHistoryRevision', () => {
    const line = (id: string, content: string) => `${JSON.stringify({ type: 'message', id, message: { role: 'user', content } })}\n`;

    it('changes when the live session file is appended or rewritten', async () => {
      const dir = await createTempDirectory('pi-revision-');
      const sessionFile = path.join(dir, 'session.jsonl');
      await fs.writeFile(sessionFile, line('u1', 'Hello'));
      const service = new PiConversationHistoryService();
      const conversation = createConversation(sessionFile);

      const initial = await service.readNativeHistoryRevision(conversation, null);
      expect(initial).not.toBeNull();
      expect(await service.readNativeHistoryRevision(conversation, null)).toBe(initial);

      await fs.appendFile(sessionFile, line('u2', 'Continued in the Pi CLI'));
      const appended = await service.readNativeHistoryRevision(conversation, null);
      expect(appended).not.toBeNull();
      expect(appended).not.toBe(initial);

      const { mtime, size } = await fs.stat(sessionFile);
      await fs.writeFile(sessionFile, 'x'.repeat(size));
      await fs.utimes(sessionFile, mtime, new Date(mtime.getTime() + 5_000));
      const rewritten = await service.readNativeHistoryRevision(conversation, null);
      expect(rewritten).toEqual(expect.any(String));
      expect(rewritten).not.toBe(appended);
    });

    it('is null without a live native session file', async () => {
      const dir = await createTempDirectory('pi-revision-');
      const sourceFile = path.join(dir, 'source.jsonl');
      await fs.writeFile(sourceFile, line('u1', 'Source'));
      const service = new PiConversationHistoryService();
      const unbound = createConversation(sourceFile);
      unbound.sessionId = null;
      unbound.providerState = { previousSessions: [{ sessionFile: sourceFile, sessionId: 'old' }] };
      const pendingFork = createConversation(sourceFile);
      pendingFork.sessionId = null;
      pendingFork.providerState = { forkSource: { sessionId: 'source', resumeAt: 'u1' }, forkSourceSessionFile: sourceFile };

      expect(await service.readNativeHistoryRevision(unbound, null)).toBeNull();
      expect(await service.readNativeHistoryRevision(pendingFork, null)).toBeNull();
      expect(await service.readNativeHistoryRevision(createConversation(path.join(dir, 'missing.jsonl')), null)).toBeNull();
    });
  });
});

it('parses cursor history records only once per hydration', async () => {
  const dir = await createTempDirectory('pi-cursor-cost-');
  const sessionFile = path.join(dir, 'session.jsonl');
  const line = JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'hello' } });
  await fs.writeFile(sessionFile, line);
  const conversation = createConversation(sessionFile);
  conversation.providerState!.treeCursor = { targetId: 'u1', leafId: 'u1', appendId: 'u1' };
  const parse = vi.spyOn(JSON, 'parse');
  try {
    const result = await new PiConversationHistoryService().hydrateConversationHistory(conversation, null);
    expect(result.messages?.[0].content).toBe('hello');
    expect(parse.mock.calls.filter(([value]) => value === line)).toHaveLength(1);
  } finally {
    parse.mockRestore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it.each([
  { appended: 'continues the saved leaf', parent: 'a1', shows: ['Hello', 'Hi', 'From the CLI', 'CLI reply'], leaf: 'a2' },
  { appended: 'branches from an earlier entry', parent: 'u1', shows: ['Hello', 'Hi'], leaf: 'a1' },
])('follows entries appended outside Claudian only when the saved leaf $appended', async ({ parent, shows, leaf }) => {
  const dir = await createTempDirectory('pi-appended-');
  const sessionFile = path.join(dir, 'session.jsonl');
  const entry = (id: string, parentId: string | null, role: 'user' | 'assistant', text: string) => `${JSON.stringify({
    type: 'message', id, parentId, message: role === 'user' ? { role, content: text } : { role, content: [{ type: 'text', text }] },
  })}\n`;
  await fs.writeFile(sessionFile, entry('u1', null, 'user', 'Hello') + entry('a1', 'u1', 'assistant', 'Hi'));
  const conversation = createConversation(sessionFile);
  conversation.providerState!.leafEntryId = 'a1';
  // The Pi CLI continued the session file Claudian last left at `a1`.
  await fs.appendFile(sessionFile, entry('u2', parent, 'user', 'From the CLI') + entry('a2', 'u2', 'assistant', 'CLI reply'));

  const history = await new PiConversationHistoryService().hydrateConversationHistory(conversation, null);
  expect(history.messages?.map(message => message.content)).toEqual(shows);
  expect(history.providerState?.leafEntryId).toBe(leaf);
});
