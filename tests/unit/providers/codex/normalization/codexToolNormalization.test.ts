import {
  decodeCodexExecEnvelope,
  isCodexToolOutputError,
  normalizeCodexMCPToolCall,
  normalizeCodexMCPToolState,
  normalizeCodexToolCall,
  normalizeCodexToolInput,
  normalizeCodexToolName,
  normalizeCodexToolResult,
  parseCodexArguments,
  stringifyCodexToolOutput,
} from '@/providers/codex/normalization/codexToolNormalization';

it('renders non-JSON tool outputs without losing primitive values or throwing on circular records', () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(stringifyCodexToolOutput(circular)).toBe('[Unserializable value]');
  expect(stringifyCodexToolOutput(BigInt(42))).toBe('42');
  expect(stringifyCodexToolOutput({ ok: true })).toBe('{"ok":true}');
  expect(stringifyCodexToolOutput([{ text: 'first' }, { text: 'second' }])).toBe('firstsecond');
  expect(stringifyCodexToolOutput([
    { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2VCeXRlcw==' },
  ])).toBe('');
  expect(stringifyCodexToolOutput([
    { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2VCeXRlcw==' },
    { type: 'output_file', name: 'a.txt' },
  ])).toBe('[{"type":"output_file","name":"a.txt"}]');
});

describe('normalizeCodexToolName', () => {
  it.each(['claudian_list_destinations', 'claudian_send_message', 'claudian_list_profiles', 'claudian_create_session'])('normalizes the session namespace for %s', name => {
    expect(normalizeCodexToolName(`claudian_sessions__${name}`)).toBe(name);
    expect(normalizeCodexToolName(name)).toBe(name);
  });

  it.each([
    ['command_execution', 'Bash'],
    ['shell_command', 'Bash'],
    ['exec_command', 'Bash'],
    ['update_plan', 'TodoWrite'],
    ['request_user_input', 'AskUserQuestion'],
    ['view_image', 'Read'],
    ['web_search', 'WebSearch'],
    ['web_search_call', 'WebSearch'],
    ['file_change', 'apply_patch'],
  ])('maps %s to %s', (raw, expected) => {
    expect(normalizeCodexToolName(raw)).toBe(expected);
  });

  it.each([
    'apply_patch',
    'write_stdin',
    'spawn_agent',
    'send_input',
    'wait',
    'wait_agent',
    'resume_agent',
    'close_agent',
  ])('preserves native tool %s', (name) => {
    expect(normalizeCodexToolName(name)).toBe(name);
  });

  it.each([
    ['custom_tool', 'custom_tool'],
    ['constructor', 'constructor'],
    ['__proto__', '__proto__'],
    ['toString', 'toString'],
    [' Constructor ', ' Constructor '],
  ])('passes through unknown tool name %j as its literal string %j', (raw, expected) => {
    expect(typeof normalizeCodexToolName(raw)).toBe('string');
    expect(normalizeCodexToolName(raw)).toBe(expected);
  });

  it('returns "tool" for undefined', () => {
    expect(normalizeCodexToolName(undefined)).toBe('tool');
  });
});

describe('normalizeCodexToolInput', () => {
  it('normalizes exec_command to { command }', () => {
    const result = normalizeCodexToolInput('exec_command', { command: 'ls -la' });
    expect(result).toEqual({ command: 'ls -la' });
  });

  it('normalizes shell_command with cmd to { command }', () => {
    const result = normalizeCodexToolInput('shell_command', { cmd: 'pwd' });
    expect(result).toEqual({ command: 'pwd' });
  });

  it('normalizes update_plan to TodoWrite-compatible todos', () => {
    const result = normalizeCodexToolInput('update_plan', {
      plan: [
        { id: '1', title: 'Fix bug', status: 'completed' },
        { id: '2', title: 'Run tests', status: 'in_progress' },
      ],
    });

    expect(result.todos).toEqual([
      { id: '1', content: 'Fix bug', activeForm: 'Fix bug', status: 'completed' },
      { id: '2', content: 'Run tests', activeForm: 'Run tests', status: 'in_progress' },
    ]);
  });

  it('normalizes update_plan with step field (real Codex format)', () => {
    const result = normalizeCodexToolInput('update_plan', {
      plan: [
        { step: 'Gather requirements', status: 'in_progress' },
        { step: 'Write code', status: 'pending' },
        { step: 'Deploy', status: 'pending' },
      ],
    });

    expect(result.todos).toEqual([
      { id: '', content: 'Gather requirements', activeForm: 'Gather requirements', status: 'in_progress' },
      { id: '', content: 'Write code', activeForm: 'Write code', status: 'pending' },
      { id: '', content: 'Deploy', activeForm: 'Deploy', status: 'pending' },
    ]);
  });

  it('normalizes request_user_input questions', () => {
    const result = normalizeCodexToolInput('request_user_input', {
      questions: [{
        question: 'Update tests?',
        id: 'q1',
        options: [
          { label: 'Yes', description: 'Update tests too' },
          { label: 'No', description: 'Leave tests alone' },
        ],
        multi_select: true,
      }],
    });

    expect(result.questions).toEqual([
      {
        question: 'Update tests?',
        id: 'q1',
        header: 'Q1',
        options: [
          { label: 'Yes', description: 'Update tests too' },
          { label: 'No', description: 'Leave tests alone' },
        ],
        multiSelect: true,
      },
    ]);
  });

  it('normalizes shell command arrays into a single command string', () => {
    const result = normalizeCodexToolInput('shell', {
      command: ['bash', '-lc', 'git log -1 --stat'],
    });
    expect(result).toEqual({ command: 'bash -lc git log -1 --stat' });
  });

  it('normalizes view_image path to file_path', () => {
    const result = normalizeCodexToolInput('view_image', { path: '/tmp/img.png' });
    expect(result.file_path).toBe('/tmp/img.png');
  });

  it('normalizes web_search_call with action.query', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: { query: 'obsidian api' },
    });
    expect(result).toEqual({ actionType: 'search', query: 'obsidian api' });
  });

  it('normalizes web_search with query', () => {
    const result = normalizeCodexToolInput('web_search', { query: 'test' });
    expect(result).toEqual({ actionType: 'search', query: 'test' });
  });

  it('normalizes web_search_call open_page actions', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: { type: 'open_page', url: 'https://example.com/docs' },
    });
    expect(result).toEqual({ actionType: 'open_page', url: 'https://example.com/docs' });
  });

  it('normalizes web_search_call find_in_page actions', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: {
        type: 'find_in_page',
        url: 'https://example.com/docs',
        pattern: 'tools',
      },
    });
    expect(result).toEqual({
      actionType: 'find_in_page',
      url: 'https://example.com/docs',
      pattern: 'tools',
    });
  });

  it('deduplicates web_search queries and preserves the primary query', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: {
        type: 'search',
        query: 'obsidian plugin API',
        queries: ['obsidian plugin API', 'obsidian plugin API', 'obsidian docs'],
      },
    });
    expect(result).toEqual({
      actionType: 'search',
      query: 'obsidian plugin API',
      queries: ['obsidian plugin API', 'obsidian docs'],
    });
  });

  it('preserves apply_patch input', () => {
    const input = { patch: '*** Update File: foo.ts\n...', changes: [{ path: 'foo.ts', kind: 'update' }] };
    const result = normalizeCodexToolInput('apply_patch', input);
    expect(result).toEqual(input);
  });

  it('normalizes raw apply_patch input into patch text', () => {
    const result = normalizeCodexToolInput('apply_patch', {
      raw: '*** Begin Patch\n*** Update File: foo.ts\n*** End Patch',
    });
    expect(result).toEqual({
      patch: '*** Begin Patch\n*** Update File: foo.ts\n*** End Patch',
    });
  });

  it('preserves spawn_agent input', () => {
    const input = { message: 'Do something', agent_type: 'code-writer' };
    const result = normalizeCodexToolInput('spawn_agent', input);
    expect(result).toEqual(input);
  });
});

describe('normalizeCodexToolCall', () => {
  it('unwraps exec envelopes containing exec_command as Bash', () => {
    const command = 'rg -n "TODO" src';
    const source = `const r = await tools.exec_command({cmd:${JSON.stringify(command)},workdir:"/vault"}); text(r.output);`;

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'Bash',
      input: { command },
    });
  });

  it('unwraps exec envelopes containing apply_patch as a native patch', () => {
    const patch = '*** Begin Patch\n*** Update File: note.md\n@@\n-old\n+new\n*** End Patch';
    const source = `const patch = ${JSON.stringify(patch)};\ntext(await tools.apply_patch(patch));`;

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'apply_patch',
      input: { patch },
    });
  });

  it('preserves exec when an envelope contains multiple nested tool calls', () => {
    const source = [
      'const first = await tools.exec_command({cmd:"pwd"});',
      'const second = await tools.exec_command({cmd:"ls"});',
      'text(first.output + second.output);',
    ].join('\n');

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('decodes every supported tool from a multi-call exec envelope', () => {
    const source = [
      'const first = await tools.exec_command({cmd:"pwd"});',
      'const second = await tools.exec_command({cmd:"ls"});',
      'text(first.output);',
      'text(second.output);',
    ].join('\n');

    expect(decodeCodexExecEnvelope({ raw: source })).toEqual([
      { name: 'Bash', input: { command: 'pwd' } },
      { name: 'Bash', input: { command: 'ls' } },
    ]);
  });

  it('decodes static view_image calls from an exec envelope', () => {
    const source = [
      'const first = await tools.view_image({path:"/tmp/first.png",detail:"original"});',
      'image(first.image_url);',
      'const second = await tools.view_image({path:"/tmp/second.png",detail:"high"});',
      'image(second.image_url);',
    ].join('\n');

    expect(decodeCodexExecEnvelope({ raw: source })).toEqual([
      {
        name: 'Read',
        input: { path: '/tmp/first.png', detail: 'original', file_path: '/tmp/first.png' },
      },
      {
        name: 'Read',
        input: { path: '/tmp/second.png', detail: 'high', file_path: '/tmp/second.png' },
      },
    ]);
  });

  it('decodes static update_plan calls from an exec envelope', () => {
    const source = [
      'const result = await tools.update_plan({',
      '  explanation:"Starting work",',
      '  plan:[{step:"Inspect files",status:"in_progress"}]',
      '});',
      'text(result);',
    ].join('\n');

    expect(decodeCodexExecEnvelope({ raw: source })).toEqual([{
      name: 'TodoWrite',
      input: {
        todos: [{
          id: '',
          content: 'Inspect files',
          activeForm: 'Inspect files',
          status: 'in_progress',
        }],
      },
    }]);
  });

  it('preserves exec when another nested tool accompanies exec_command', () => {
    const source = [
      'await tools.update_plan({plan:[]});',
      'const result = await tools.exec_command({cmd:"pwd"});',
      'text(result.output);',
    ].join('\n');

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('preserves exec when unsupported tools access accompanies exec_command', () => {
    const source = [
      'await tools["update_plan"]({plan:[]});',
      'const result = await tools.exec_command({cmd:"pwd"});',
      'text(result.output);',
    ].join('\n');

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('ignores tool-like text inside command string literals', () => {
    const command = 'rg -n "tools.exec_command(" src';
    const source = `const result = await tools.exec_command({cmd:${JSON.stringify(command)}}); text(result.output);`;

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'Bash',
      input: { command },
    });
  });

  it('does not unwrap tool-like text that is never invoked', () => {
    const source = 'const example = \'tools.exec_command({cmd:"pwd"})\'; text(example);';

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('does not read cmd from a later argument', () => {
    const source = 'const options = {}; const result = await tools.exec_command(options, {cmd:"pwd"}); text(result.output);';

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });
});

describe('Codex MCP normalization helpers', () => {
  it('names an MCP tool after its server and reads string or object arguments', () => {
    const call = { name: 'mcp__filesystem__read_file', input: { path: 'README.md' } };
    expect(normalizeCodexMCPToolCall('filesystem', 'read_file', '{"path":"README.md"}')).toEqual(call);
    expect(normalizeCodexMCPToolCall('filesystem', 'read_file', { path: 'README.md' })).toEqual(call);
    // Only Claudian's own server provides session tools.
    expect(normalizeCodexMCPToolCall('other', 'claudian_send_message', {})).toEqual({ name: 'mcp__other__claudian_send_message', input: {} });
  });

  it('normalizes MCP completed state with structured text results', () => {
    expect(normalizeCodexMCPToolState(
      'completed',
      { content: [{ text: 'line 1' }, { text: 'line 2' }] },
      undefined,
    )).toEqual({
      isError: false,
      result: 'line 1\nline 2',
    });
  });

  it('keeps MCP structured content when the result also carries text', () => {
    expect(normalizeCodexMCPToolState(
      'completed',
      {
        content: [{ type: 'text', text: 'Action completed.' }],
        structuredContent: { content: 'use std::collections::HashMap;\n' },
      },
      undefined,
    )).toEqual({
      isError: false,
      result: 'Action completed.\n\n{\n  "content": "use std::collections::HashMap;\\n"\n}',
    });
  });

  it('keeps text-only MCP results unchanged', () => {
    expect(normalizeCodexMCPToolState('completed', { content: [{ text: 'hit' }] }, undefined).result).toBe('hit');
  });

  it('keeps structured-only MCP results unchanged', () => {
    expect(normalizeCodexMCPToolState(
      'completed',
      { content: [], structuredContent: { matches: ['vault note'], count: 1 } },
      undefined,
    ).result).toBe('{\n  "matches": [\n    "vault note"\n  ],\n  "count": 1\n}');
  });

  it('drops an empty structured payload instead of adding an empty object', () => {
    expect(normalizeCodexMCPToolState(
      'completed',
      { content: [{ type: 'text', text: 'Action completed.' }], structuredContent: {} },
      undefined,
    ).result).toBe('Action completed.');
  });

  it('normalizes MCP failed state with error text', () => {
    expect(normalizeCodexMCPToolState(
      'failed',
      undefined,
      'Permission denied',
    )).toEqual({
      isError: true,
      result: 'Permission denied',
    });
  });
});

describe('normalizeCodexToolResult', () => {
  it('strips only the script envelope while preserving arbitrary script output', () => {
    const output = '{"output":"keep this object","count":2}\nOutput:\nkeep this label';
    expect(normalizeCodexToolResult('exec', `Script completed\nWall time 0.1 seconds\nOutput:\n${output}`)).toBe(output);
    expect(normalizeCodexToolResult('exec', output)).toBe(output);
  });

  it('unwraps JSON { output: "..." } for Bash', () => {
    const result = normalizeCodexToolResult('Bash', '{"output":"hello world"}');
    expect(result).toBe('hello world');
  });

  it('strips Output:\\n prefix for Bash', () => {
    const result = normalizeCodexToolResult('Bash', 'Exit code: 0\nOutput:\nfile.txt');
    expect(result).toBe('file.txt');
  });

  it('unwraps JSON and then strips Output prefix', () => {
    const result = normalizeCodexToolResult('Bash', '{"output":"Exit code: 0\\nOutput:\\nresult"}');
    expect(result).toBe('result');
  });

  it('keeps code-mode script values literal unless they are a unified exec result', () => {
    for (const literal of ['{"output":"literal","exit_code":7}', 'Exit code: 0\nOutput:\nfile.txt']) {
      expect(normalizeCodexToolResult('Bash', `Script completed\nWall time 0.1 seconds\nOutput:\n${literal}`)).toBe(literal);
    }
  });

  it('does not modify non-terminal tool results', () => {
    const result = normalizeCodexToolResult('apply_patch', '{"output":"something"}');
    expect(result).toBe('{"output":"something"}');
  });

  it('normalizes write_stdin results', () => {
    const result = normalizeCodexToolResult('write_stdin', '{"output":"done"}');
    expect(result).toBe('done');
  });

  it('passes through empty strings', () => {
    expect(normalizeCodexToolResult('Bash', '')).toBe('');
  });
});

describe('isCodexToolOutputError', () => {
  it('recognizes script failures even after a successful nested command', () => {
    expect(isCodexToolOutputError('Script failed\nWall time 0.1 seconds\nOutput:\nProcess exited with code 0\nScript error: fixture failure')).toBe(true);
  });

  it('detects non-zero exit code', () => {
    expect(isCodexToolOutputError('Exit code: 1\nOutput:\nerror')).toBe(true);
  });

  it('detects "Process exited with code" format', () => {
    expect(isCodexToolOutputError('Process exited with code 127')).toBe(true);
  });

  it('returns false for exit code 0', () => {
    expect(isCodexToolOutputError('Exit code: 0\nOutput:\nok')).toBe(false);
  });

  it('returns false when no exit code pattern', () => {
    expect(isCodexToolOutputError('Search complete')).toBe(false);
  });

  it('detects Error: prefix', () => {
    expect(isCodexToolOutputError('Error: permission denied')).toBe(true);
  });

  it('detects lowercase error: prefix', () => {
    expect(isCodexToolOutputError('error: file not found')).toBe(true);
  });

  it('detects JSON error wrapper', () => {
    expect(isCodexToolOutputError('{"error":"not found"}')).toBe(true);
  });

  it('does not false-positive on normal output mentioning error', () => {
    expect(isCodexToolOutputError('Fixed the error in line 5')).toBe(false);
  });
});

describe('parseCodexArguments', () => {
  it('parses valid JSON object', () => {
    expect(parseCodexArguments('{"command":"ls"}')).toEqual({ command: 'ls' });
  });

  it('wraps non-object JSON', () => {
    expect(parseCodexArguments('"hello"')).toEqual({ value: 'hello' });
  });

  it('wraps unparseable string', () => {
    expect(parseCodexArguments('not json')).toEqual({ raw: 'not json' });
  });

  it('returns empty object for undefined', () => {
    expect(parseCodexArguments(undefined)).toEqual({});
  });
});

it.each(['spawn_agent', 'followup_task', 'send_message', 'send_input'])('omits encrypted %s task messages from display inputs', name => {
  expect(normalizeCodexToolInput(name, { target: 'helper', message: 'gAAAAAEncryptedPrompt==' }))
    .toEqual({ target: 'helper' });
  expect(normalizeCodexToolInput(name, { message: 'Readable task.' })).toEqual({ message: 'Readable task.' });
});
