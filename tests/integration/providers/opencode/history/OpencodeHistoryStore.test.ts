import { testDate } from '@test/helpers/testClock';

import { encodeRecoveryPrompt } from '@/core/prompt/recoveryPrompt';
import { encodeSessionMessage } from '@/core/session-tools/sessionMessageEnvelope';
import {
  createOpencodeHydrationDiagnosticMessage,
  mapOpencodeNativeMessages,
} from '@/providers/opencode/history/OpencodeHistoryStore';

it('preserves Windows paths as literal code in hydration diagnostics', () => {
  const message = createOpencodeHydrationDiagnosticMessage({
    databasePath: String.raw`C:\Users\cylix\.local\share\opencode\opencode.db`,
    reason: 'Invalid OpenCode history response.',
    sessionId: 'ses-bad',
  });
  expect(message).toMatchObject({ id: 'opencode-hydration-error-session-ses-bad', role: 'assistant' });
  expect(message.content).toBe([
    '```text',
    'Failed to hydrate OpenCode session.',
    'provider: OpenCode',
    'sessionId: ses-bad',
    String.raw`databasePath: C:\Users\cylix\.local\share\opencode\opencode.db`,
    'reason: Invalid OpenCode history response.',
    '```',
  ].join('\n'));
});

describe('mapOpencodeNativeMessages', () => {
  it('keeps native control entries as turn boundaries and file tool content as raw output', () => {
    const fileContent = [{ type: 'text', text: '/vault' }, { type: 'file', uri: 'file:///vault/report.txt', mime: 'text/plain' }];
    const messages = mapOpencodeNativeMessages([
      { id: 'z-user', type: 'user', text: 'Current prompt', time: { created: 1000 } },
      { id: 'a-assistant', type: 'assistant', time: { created: 2000, completed: 5000 }, content: [
        { type: 'reasoning', text: 'Think', time: { created: 2000, completed: 3000 } },
        { type: 'tool', id: 'call-shell', name: 'shell', state: { status: 'completed', input: { command: 'pwd' }, content: fileContent } },
        { type: 'text', text: 'Done' },
      ] },
      { id: 'idle', type: 'idle', time: { created: 5000 } },
      { id: 'b-assistant', type: 'assistant', time: { created: 6000 }, content: [{ type: 'text', text: 'Separate turn' }] },
      { id: 'model', type: 'model-switched', model: { providerID: 'test', id: 'second' }, time: { created: 7000 } },
    ]);
    expect(messages.map(({ content }) => content)).toEqual(['Current prompt', 'Done', 'Separate turn']);
    expect(messages[1]).toMatchObject({
      durationSeconds: 3,
      contentBlocks: [{ type: 'thinking', content: 'Think', durationSeconds: 1 }, { type: 'tool_use', toolId: 'call-shell' }, { type: 'text', content: 'Done' }],
      toolCalls: [{ name: 'Bash', input: { command: 'pwd' }, status: 'completed', result: '/vault', providerPayload: {
        rawOutput: { content: fileContent },
      } }],
    });
  });

  it('maps stored OpenCode messages into Claudian chat messages', () => {
    const toolState = {
      input: { filePath: 'notes/today.md' },
      output: 'read ok',
      status: 'completed',
    };
    const messages = mapOpencodeNativeMessages([
      {
        id: 'msg-user',
        type: 'user',
        text: 'Summarize this\n\n<linked_content path="notes/today.md" />',
        time: { created: 1_000 },
      },
      {
        id: 'msg-assistant',
        type: 'assistant',
        time: { created: 2_000, completed: 4_000 },
        content: [
          {
            text: 'Thinking...',
            time: { start: 2_000, end: 3_000 },
            type: 'reasoning',
          },
          {
            id: 'tool-1',
            name: 'read',
            state: toolState,
            type: 'tool',
          },
          {
            text: 'Done.',
            type: 'text',
          },
        ],
      },
    ]);

    expect(messages).toEqual([
      {
        assistantMessageId: undefined,
        content: 'Summarize this',
        id: 'msg-user',
        role: 'user',
        timestamp: 1_000,
        userMessageId: 'msg-user',
      },
      {
        assistantMessageId: 'msg-assistant',
        content: 'Done.',
        contentBlocks: [
          { content: 'Thinking...', durationSeconds: 1, type: 'thinking' },
          { toolId: 'tool-1', type: 'tool_use' },
          { content: 'Done.', type: 'text' },
        ],
        durationSeconds: 2,
        completedAt: 4_000,
        id: 'msg-assistant',
        role: 'assistant',
        timestamp: 2_000,
        toolCalls: [{
          id: 'tool-1',
          input: { file_path: 'notes/today.md' },
          name: 'Read',
          providerPayload: { rawInput: toolState.input, rawName: 'read', rawOutput: toolState },
          result: 'read ok',
          resultFormat: 'plain',
          status: 'completed',
        }],
      },
    ]);
  });

  it('replays a persisted late unknown tool title without remapping it', () => {
    const messages = mapOpencodeNativeMessages([
      { id: 'msg-user-future', type: 'user', text: 'Use future tool', time: { created: 1_000 } },
      {
        id: 'msg-assistant-future',
        type: 'assistant',
        time: { created: 2_000, completed: 3_000 },
        content: [{
          id: 'tool-future',
          name: 'future_tool',
          state: {
            input: { command: 'pwd', opaque: ['future'] },
            output: 'Concise result',
            status: 'completed',
          },
          type: 'tool',
        }],
      },
    ]);

    expect(JSON.parse(JSON.stringify(messages))[1].toolCalls[0]).toMatchObject({
      id: 'tool-future',
      input: { command: 'pwd', opaque: ['future'] },
      name: 'future_tool',
      result: 'Concise result',
      status: 'completed',
    });
  });

  it('rehydrates user file image parts', () => {
    const messages = mapOpencodeNativeMessages([
      {
        id: 'msg-user',
        type: 'user',
        text: 'What is in this image?',
        time: { created: 1_000 },
        files: [{
          filename: 'screenshot.png',
          mime: 'image/png',
          url: 'data:image/png;base64,aGVsbG8=',
        }],
      },
    ]);

    expect(messages[0]).toMatchObject({
      content: 'What is in this image?',
      images: [{
        data: 'aGVsbG8=',
        id: 'opencode-img-msg-user-0',
        mediaType: 'image/png',
        name: 'screenshot.png',
        size: 5,
        source: 'paste',
      }],
      role: 'user',
    });
  });

  it('hydrates stored question tools with resolved answers', () => {
    const toolState = {
      input: {
        questions: [{
          header: 'Deploy',
          id: 'deploy',
          options: [
            { description: 'Ship the change', label: 'Yes' },
            { description: 'Hold the deploy', label: 'No' },
          ],
          question: 'Deploy now?',
        }],
      },
      metadata: {
        answers: [['Yes']],
      },
      output: 'User has answered your questions.',
      status: 'completed',
    };
    const messages = mapOpencodeNativeMessages([
      {
        id: 'msg-assistant',
        type: 'assistant',
        time: { created: 2_000, completed: 4_000 },
        content: [{ id: 'tool-question', name: 'question', state: toolState, type: 'tool' }],
      },
    ]);

    expect(messages).toEqual([
      {
        assistantMessageId: 'msg-assistant',
        content: '',
        contentBlocks: [
          { toolId: 'tool-question', type: 'tool_use' },
        ],
        durationSeconds: 2,
        completedAt: 4_000,
        id: 'msg-assistant',
        role: 'assistant',
        timestamp: 2_000,
        toolCalls: [{
          id: 'tool-question',
          input: {
            questions: [{
              header: 'Deploy',
              id: 'deploy',
              multiSelect: false,
              options: [
                { description: 'Ship the change', label: 'Yes' },
                { description: 'Hold the deploy', label: 'No' },
              ],
              question: 'Deploy now?',
            }],
          },
          name: 'AskUserQuestion',
          providerPayload: { rawInput: toolState.input, rawName: 'question', rawOutput: toolState },
          resolvedAnswers: {
            deploy: 'Yes',
            'Deploy now?': 'Yes',
          },
          result: 'User has answered your questions.',
          status: 'completed',
        }],
      },
    ]);
  });

  it('merges adjacent assistant fragments from one OpenCode turn', () => {
    const toolState = {
      input: {
        action: {
          query: 'Apple stock price today',
        },
      },
      output: 'Search complete',
      status: 'completed',
    };
    const messages = mapOpencodeNativeMessages([
      { id: 'msg-user', type: 'user', text: 'Search it', time: { created: 1_000 } },
      {
        id: 'msg-assistant-1',
        type: 'assistant',
        time: { created: 2_000, completed: 4_000 },
        content: [
          {
            text: 'Searching...',
            time: { start: 2_000, end: 3_000 },
            type: 'reasoning',
          },
          { id: 'tool-websearch', name: 'websearch', state: toolState, type: 'tool' },
        ],
      },
      {
        id: 'msg-assistant-2',
        type: 'assistant',
        time: { created: 4_500, completed: 7_000 },
        content: [
          {
            text: 'Summarizing...',
            time: { start: 4_500, end: 5_000 },
            type: 'reasoning',
          },
          {
            text: 'Apple is trading at $272.41.',
            type: 'text',
          },
        ],
      },
    ]);

    expect(messages).toEqual([
      {
        assistantMessageId: undefined,
        content: 'Search it',
        id: 'msg-user',
        role: 'user',
        timestamp: 1_000,
        userMessageId: 'msg-user',
      },
      {
        assistantMessageId: 'msg-assistant-2',
        content: 'Apple is trading at $272.41.',
        contentBlocks: [
          { content: 'Searching...', durationSeconds: 1, type: 'thinking' },
          { toolId: 'tool-websearch', type: 'tool_use' },
          { content: 'Summarizing...', durationSeconds: 0.5, type: 'thinking' },
          { content: 'Apple is trading at $272.41.', type: 'text' },
        ],
        durationSeconds: 5,
        completedAt: 7_000,
        id: 'msg-assistant-1',
        role: 'assistant',
        timestamp: 2_000,
        toolCalls: [{
          id: 'tool-websearch',
          input: {
            actionType: 'search',
            query: 'Apple stock price today',
          },
          name: 'WebSearch',
          providerPayload: { rawInput: toolState.input, rawName: 'websearch', rawOutput: toolState },
          result: 'Search complete',
          status: 'completed',
        }],
      },
    ]);
  });
});

it('restores OpenCode output plus reasoning across tool steps', () => {
  const messages = mapOpencodeNativeMessages([
    { id: 'u', type: 'user', text: 'Work', time: { created: 1000 } },
    { id: 'a', type: 'assistant', time: { created: 1200, completed: 2000 },
      finish: 'tool-calls', tokens: { output: 20, reasoning: 80 }, content: [{ type: 'text', text: 'Text' }] },
    { id: 'final', type: 'assistant', time: { created: 2500, completed: 3500 },
      finish: 'stop', tokens: { output: 10, reasoning: 15 }, content: [{ type: 'text', text: 'Text' }] },
  ]);
  expect(messages.at(-1)?.turnStats).toEqual({ outputTokens: 125, durationMs: 2500 });
});

it('omits OpenCode throughput if any step lacks usage', () => {
  const messages = mapOpencodeNativeMessages([
    { id: 'u', type: 'user', text: 'Work', time: { created: 1000 } },
    { id: 'a', type: 'assistant', time: { created: 1200, completed: 2000 }, content: [] },
    { id: 'final', type: 'assistant', time: { created: 2500, completed: 3500 },
      finish: 'stop', tokens: { output: 10, reasoning: 15 }, content: [{ type: 'text', text: 'Done' }] },
  ]);
  expect(messages.at(-1)?.turnStats).toBeUndefined();
});


it('marks a v2 turn whose idle outcome is interrupted as interrupted', () => {
  const created = testDate().getTime();
  const entries = [
    { id: 'u1', type: 'user', time: { created }, text: 'Run the shell command' },
    { id: 'a1', type: 'assistant', time: { created: created + 1_000, streamed: created + 2_000, completed: created + 9_000 },
      content: [
        { type: 'text', text: 'Running it.' },
        { type: 'tool', id: 'shell', name: 'shell', state: { status: 'error', input: { command: 'sleep 60' },
          error: { type: 'aborted', message: 'Tool execution interrupted' } } },
      ],
      finish: 'error', rawFinish: 'tool_calls', error: { type: 'aborted', message: 'Step interrupted' },
      tokens: { output: 5 } },
    { id: 'idle1', type: 'idle', time: { created: created + 9_500 }, outcome: 'interrupted' },
    { id: 'u2', type: 'user', time: { created: created + 20_000 }, text: 'Never mind' },
    { id: 'idle2', type: 'idle', time: { created: created + 20_500 }, outcome: 'interrupted' },
    { id: 'u3', type: 'user', time: { created: created + 30_000 }, text: 'Say hi' },
    { id: 'a3', type: 'assistant', time: { created: created + 31_000, completed: created + 33_000 },
      content: [{ type: 'text', text: 'Hi' }], finish: 'stop' },
    { id: 'idle3', type: 'idle', time: { created: created + 33_500 }, outcome: 'succeeded' },
  ];
  const messages = mapOpencodeNativeMessages(entries);

  expect(messages.map(({ role, content, isInterrupt, durationSeconds, completedAt, turnStats }) => (
    { role, content, isInterrupt, durationSeconds, completedAt, turnStats }))).toEqual([
    { role: 'user', content: 'Run the shell command' },
    { role: 'assistant', content: 'Running it.', isInterrupt: true },
    { role: 'user', content: 'Never mind' },
    // Stopped before any output: a bare marker, as the live Stop renders it.
    { role: 'assistant', content: '', isInterrupt: true },
    { role: 'user', content: 'Say hi' },
    { role: 'assistant', content: 'Hi', durationSeconds: 2, completedAt: created + 33_000 },
  ].map(message => ({ isInterrupt: undefined, durationSeconds: undefined, completedAt: undefined, turnStats: undefined, ...message })));
  expect(messages[1].toolCalls).toEqual([expect.objectContaining({ id: 'shell', status: 'error' })]);
});

it.each([true, false])('applies a v2 interruption to the whole turn across compaction (output after compaction: %s)', after => {
  const created = testDate().getTime();
  const messages = mapOpencodeNativeMessages([
    { id: 'u1', type: 'user', time: { created }, text: 'Long task' },
    { id: 'a1', type: 'assistant', time: { created: created + 1_000, completed: created + 5_000 }, content: [{ type: 'text', text: 'Before compaction.' }] },
    { id: 'compact', type: 'compaction', time: { created: created + 6_000 }, status: 'completed', summary: 'Internal summary' },
    ...(after ? [{ id: 'a2', type: 'assistant', time: { created: created + 7_000, completed: created + 9_000 }, content: [{ type: 'text', text: 'After compaction.' }] }] : []),
    { id: 'idle', type: 'idle', time: { created: created + 9_500 }, outcome: 'interrupted' },
  ]);
  expect(messages.map(({ id, isInterrupt, durationSeconds, completedAt }) => ({ id, isInterrupt, durationSeconds, completedAt }))).toEqual([
    { id: 'u1' }, { id: 'a1' }, { id: 'compact', ...(!after ? { isInterrupt: true } : {}) }, ...(after ? [{ id: 'a2', isInterrupt: true }] : []),
  ].map(message => ({ isInterrupt: undefined, durationSeconds: undefined, completedAt: undefined, ...message })));
});

describe('OpenCode compaction boundaries', () => {
  it.each(['completed', 'running', 'failed'].flatMap(status => ['completed', 'interrupted'].map(outcome => ({ status, outcome }))))('keeps whole-turn statistics across $status compaction with $outcome idle', ({ status, outcome }) => {
    const start = testDate().getTime();
    const messages = mapOpencodeNativeMessages([
      { id: 'u', type: 'user', text: 'Work', time: { created: start } },
      { id: 'a1', type: 'assistant', time: { created: start + 100, completed: start + 1000 },
        finish: 'tool-calls', tokens: { output: 5, reasoning: 1 }, content: [{ type: 'text', text: 'Before' }] },
      { id: 'a1-final', type: 'assistant', time: { created: start + 1000, completed: start + 1050 },
        finish: 'stop', tokens: { output: 5, reasoning: 1 }, content: [{ type: 'text', text: ' continued' }] },
      { id: 'c', type: 'compaction', status, time: { created: start + 1100 } },
      { id: 'c-again', type: 'compaction', status, time: { created: start + 1150 } },
      { id: 'a2', type: 'assistant', time: { created: start + 1200, completed: start + 3000 },
        finish: 'stop', tokens: { output: 20, reasoning: 3 }, content: [{ type: 'text', text: 'After' }] },
      { id: 'idle', type: 'idle', outcome, time: { created: start + 3100 } },
    ]);

    expect(messages.at(-1)?.turnStats).toEqual(outcome === 'completed' ? { outputTokens: 35, durationMs: 3000 } : undefined);
    expect(messages[1].turnStats).toBeUndefined();
    expect(messages.map(message => message.content)).toEqual(status === 'completed' ? ['Work', 'Before continued', '', '', 'After'] : ['Work', 'Before continued', 'After']);
    expect(messages.filter(message => message.role === 'assistant').map(message => message.turnId))
      .toEqual(status === 'completed' ? ['opencode-turn-0', 'opencode-turn-0', 'opencode-turn-0', 'opencode-turn-0'] : ['opencode-turn-0', 'opencode-turn-0']);
  });

  it('does not recover missing native usage after compaction', () => {
    const start = testDate().getTime();
    const messages = mapOpencodeNativeMessages([
      { id: 'u', type: 'user', text: 'Work', time: { created: start } },
      { id: 'a1', type: 'assistant', time: { created: start + 100, completed: start + 1000 },
        finish: 'tool-calls', content: [{ type: 'text', text: 'Before' }] },
      { id: 'c', type: 'compaction', status: 'completed', time: { created: start + 1100 } },
      { id: 'a2', type: 'assistant', time: { created: start + 1200, completed: start + 3000 },
        finish: 'stop', tokens: { output: 20, reasoning: 3 }, content: [{ type: 'text', text: 'After' }] },
    ]);

    expect(messages.at(-1)?.turnStats).toBeUndefined();
  });

  const created = testDate().getTime();
  it.each(['completed', 'running', 'failed'])('restores only completed V2 compaction (%s)', status => {
    const messages = mapOpencodeNativeMessages([
      { id: 'a1', type: 'assistant', time: { created }, content: [{ type: 'text', text: 'Before' }] },
      { id: 'compact', type: 'compaction', time: { created: created + 1 }, status, summary: 'Internal summary', recent: 'Internal context' },
      { id: 'a2', type: 'assistant', time: { created: created + 2 }, content: [{ type: 'text', text: 'After' }] },
    ]);
    expect(messages.map(message => message.id)).toEqual(status === 'completed' ? ['a1', 'compact', 'a2'] : ['a1', 'a2']);
    expect(messages.filter(message => message.id === 'compact')).toMatchObject(status === 'completed'
      ? [{ content: '', role: 'assistant', contentBlocks: [{ type: 'context_compacted' }], timestamp: created + 1 }] : []);
    expect(JSON.stringify(messages)).not.toContain('Internal');
  });
});

it('restores a background shell report as a task notification and leaves subagent reports to their cards', () => {
  const created = testDate().getTime();
  const shell = '<shell id="sh_1" state="completed" command="npm test">\nok 3 tests\n\n\nExit code: 4\n</shell>';
  const messages = mapOpencodeNativeMessages([
    { id: 'a1', type: 'assistant', time: { created }, content: [{ type: 'text', text: 'Launched.' }] },
    { id: 'idle-1', type: 'idle', time: { created: created + 1 }, outcome: 'succeeded' },
    { id: 'report', type: 'synthetic', time: { created: created + 2 }, text: shell, description: 'npm test', metadata: { source: 'shell', shellID: 'sh_1', state: 'completed', exit: 4 } },
    { id: 'child', type: 'synthetic', time: { created: created + 3 }, text: '<subagent sessionID="ses_c" state="completed" description="d">\nDone\n</subagent>', metadata: { source: 'subagent', childID: 'ses_c', state: 'completed' } },
    { id: 'a2', type: 'assistant', time: { created: created + 4 }, content: [{ type: 'text', text: 'Saw the report.' }] },
    { id: 'idle-2', type: 'idle', time: { created: created + 5 }, outcome: 'succeeded' },
  ]);
  expect(messages.map(message => message.id)).toEqual(['a1', 'report', 'a2']);
  expect(messages[1]).toMatchObject({
    role: 'assistant', content: '', timestamp: created + 2, turnId: messages[2].turnId,
    contentBlocks: [{ type: 'task_notification', content: '```sh\nnpm test\n```\n\n```text\nok 3 tests\n\n\nExit code: 4\n```' }],
  });
  expect(JSON.stringify(messages)).not.toContain('Done');
});

it('keeps the fork notice OpenCode 2.5 gives a fork\'s model out of its transcript', () => {
  const created = testDate().getTime();
  // A fork copied before the forked reply's idle entry, then its first prompt, as OpenCode 2.5.0 stores them.
  const messages = mapOpencodeNativeMessages([
    { id: 'u1', type: 'user', time: { created }, text: 'Reply with exactly: ALPHA' },
    { id: 'a1', type: 'assistant', time: { created: created + 1, completed: created + 2 }, content: [{ type: 'text', text: 'ALPHA' }] },
    { id: 'msg_fork_notice_ses_child', type: 'synthetic', time: { created: created + 3 }, description: 'Fork notice',
      text: '<fork-notice>\nThis conversation is a fork of another conversation, copied up to the previous message.\n</fork-notice>' },
    { id: 'u2', type: 'user', time: { created: created + 3 }, text: 'Reply with exactly: OK' },
    { id: 'a2', type: 'assistant', time: { created: created + 4, completed: created + 5 }, content: [{ type: 'text', text: 'OK' }] },
    { id: 'idle-2', type: 'idle', time: { created: created + 6 }, outcome: 'succeeded' },
  ]);
  expect(messages.map(message => [message.id, message.role, message.content])).toEqual([
    ['u1', 'user', 'Reply with exactly: ALPHA'], ['a1', 'assistant', 'ALPHA'], ['u2', 'user', 'Reply with exactly: OK'], ['a2', 'assistant', 'OK'],
  ]);
  expect(JSON.stringify(messages)).not.toContain('fork-notice');
});

it('keeps a shell report body intact when its command contains a redirection or quotes', () => {
  const command = 'echo "a">out.txt && cat out.txt';
  const [message] = mapOpencodeNativeMessages([
    { id: 'report', type: 'synthetic', time: { created: testDate().getTime() }, text: `<shell id="sh_1" state="completed" command="${command}">\na\n</shell>`, description: command, metadata: { source: 'shell', shellID: 'sh_1', state: 'completed', exit: 0 } },
  ]);
  expect(message.contentBlocks).toEqual([{ type: 'task_notification', content: `\`\`\`sh\n${command}\n\`\`\`\n\n\`\`\`text\na\n\`\`\`` }]);
});

it('decodes v2 session-message attribution before stripping prompt tags and preserves neutral tool names', () => {
  const text = encodeSessionMessage({ from: 'Research', sessionId: 'source', text: 'The result' });
  const messages = mapOpencodeNativeMessages([
    { id: 'user', type: 'user', text: text + '\n\n<linked_content path="note.md" />' },
    { id: 'assistant', type: 'assistant', content: [{ type: 'tool', id: 'call', name: 'claudian_send_message', state: { status: 'completed', input: {text:'Hello'}, content: [{type:'text',text:'{}'}] } }] },
  ]);
  expect(messages[0]).toMatchObject({content:'The result',sessionMessage:{from:'Research',sessionId:'source'}});
  expect(messages[1].toolCalls?.[0]).toMatchObject({name:'claudian_send_message',providerPayload:{rawName:'claudian_send_message'}});
});

it('hides replayed history in user prompts', () => {
  const replayed = encodeRecoveryPrompt('User: Earlier\n\nAssistant: Reply', 'Follow up\n\n<linked_content path="note.md" />');
  const replayOnly = encodeRecoveryPrompt('User: Earlier', null);
  const messages = mapOpencodeNativeMessages([replayed, replayOnly].map((text, index) => ({
    id: `user-${index}`, type: 'user', text, time: { created: 1_000 + index },
  })));
  expect(messages.map(message => [message.id, message.content])).toEqual([['user-0', 'Follow up']]);
});
