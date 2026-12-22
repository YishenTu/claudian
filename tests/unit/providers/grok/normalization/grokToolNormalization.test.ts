import typedQuestion from '@test/fixtures/providers/grok/extensions/ask-user-question-typed.json';

import {
  normalizeGrokToolCall,
  normalizeGrokToolName,
  normalizeGrokToolResultDetails,
  resolveGrokRawToolName,
} from '@/providers/grok/normalization/grokToolNormalization';

describe('grokToolNormalization', () => {
  it.each(['claudian_list_destinations', 'claudian_send_message', 'claudian_list_profiles', 'claudian_create_session'])('normalizes session tool %s in live and replay shapes', name => {
    const key = `claudian_sessions__${name}`;
    const rawInput = { tool_name: key, tool_input: { text: 'hello' } };
    for (const title of ['use_tool', key]) {
      expect(normalizeGrokToolCall({ title, rawInput })).toMatchObject({
        name, input: { text: 'hello' }, rawName: title, rawInput,
      });
    }
    expect(normalizeGrokToolName('other', undefined, { type: 'MCP', server_name: 'claudian_sessions', tool_name: name })).toBe(name);
    expect(normalizeGrokToolName('use_tool', { tool_name: `other__${name}` })).toBe(`mcp__other__${name}`);
    expect(normalizeGrokToolName('use_tool', { tool_name: 'claudian_sessions__unknown' })).toBe('mcp__claudian_sessions__unknown');
  });

  it('keeps unknown tool results printable when they contain a circular record', () => {
    const output: Record<string, unknown> = {};
    output.self = output;
    expect(normalizeGrokToolCall({ title: 'unknown_tool', rawInput: {}, rawOutput: output }).output).toBe('[Unserializable value]');
  });
  it.each([
    ['run_terminal_command', 'Bash'],
    ['get_terminal_command_output', 'BashOutput'],
    ['kill_terminal_command', 'KillShell'],
    ['read_file', 'Read'],
    ['hashline_read', 'Read'],
    ['write', 'Write'],
    ['write_file', 'Write'],
    ['search_replace', 'Edit'],
    ['hashline_edit', 'Edit'],
    ['edit_notebook', 'NotebookEdit'],
    ['apply_patch', 'apply_patch'],
    ['list_dir', 'LS'],
    ['grep', 'Grep'],
    ['hashline_grep', 'Grep'],
    ['todo_write', 'TodoWrite'],
    ['web_search', 'WebSearch'],
    ['web_fetch', 'WebFetch'],
    ['ask_user_question', 'AskUserQuestion'],
    ['skill', 'Skill'],
    ['search_tool', 'ToolSearch'],
    ['enter_plan_mode', 'EnterPlanMode'],
    ['exit_plan_mode', 'ExitPlanMode'],
  ])('maps %s to the approved renderer %s', (rawName, expected) => {
    expect(normalizeGrokToolName(rawName)).toBe(expected);
  });

  it.each([
    ['constructor', 'constructor'],
    ['__proto__', '__proto__'],
    ['toString', 'toString'],
    [' Constructor ', 'Constructor'],
  ])('keeps unknown tool name %j as its trimmed literal string %j', (rawName, expected) => {
    expect(typeof normalizeGrokToolName(rawName)).toBe('string');
    expect(normalizeGrokToolName(rawName)).toBe(expected);
  });

  it.each([
    'task',
    'task_output',
    'wait_for_task',
    'kill_task',
    'spawn_subagent',
    'get_command_or_subagent_output',
    'kill_command_or_subagent',
  ])(
    'keeps task-family tool %s ordinary and raw',
    (rawName) => {
      expect(normalizeGrokToolName(rawName)).toBe(rawName);
    },
  );

  it('preserves unknown names and raw input/output losslessly', () => {
    const rawInput = { nested: { flag: true }, value: 7 };
    const rawOutput = { extra: ['a', 'b'], result: 'ok' };

    expect(normalizeGrokToolCall({
      rawInput,
      rawOutput,
      title: 'future_xai_tool',
    })).toEqual({
      input: rawInput,
      name: 'future_xai_tool',
      output: JSON.stringify(rawOutput),
      rawInput,
      rawName: 'future_xai_tool',
      rawOutput,
    });
  });

  it.each([
    ['read_file', { target_file: 'notes/readme.md' }, { file_path: 'notes/readme.md' }],
    ['hashline_read', { target_file: 'notes/readme.md' }, { file_path: 'notes/readme.md' }],
    ['list_dir', { target_directory: 'src/providers' }, { path: 'src/providers' }],
    ['skill', { name: 'commit' }, { skill: 'commit' }],
  ])('adapts %s input to its renderer contract', (rawName, rawInput, expected) => {
    const normalized = normalizeGrokToolCall({ rawInput, title: rawName });

    expect(normalized.input).toEqual(expect.objectContaining({
      ...rawInput,
      ...expected,
    }));
    expect(normalized.rawInput).toBe(rawInput);
  });

  it('adds renderer todo fields without mutating the provider payload', () => {
    const rawInput = {
      merge: false,
      todos: [{ content: 'Run tests', id: 'test', status: 'in_progress' }],
    };

    const normalized = normalizeGrokToolCall({ rawInput, title: 'todo_write' });

    expect(normalized.input.todos).toEqual([{
      activeForm: 'Run tests',
      content: 'Run tests',
      id: 'test',
      status: 'in_progress',
    }]);
    expect(normalized.rawInput).toBe(rawInput);
    expect(rawInput.todos[0]).not.toHaveProperty('activeForm');
  });

  it('aliases the observed Grok background flag for the subagent renderer', () => {
    const rawInput = { background: true, description: 'Inspect tools' };

    const normalized = normalizeGrokToolCall({ rawInput, title: 'spawn_subagent' });

    expect(normalized.input).toEqual({
      background: true,
      description: 'Inspect tools',
      run_in_background: true,
    });
    expect(normalized.rawInput).toBe(rawInput);
  });

  it('retains the raw tool name when later titles become presentation text', () => {
    expect(resolveGrokRawToolName({ provenance: 'title', rawName: 'run_terminal_command' }, {
      title: 'Execute the verification command',
    })).toEqual({ provenance: 'title', rawName: 'run_terminal_command' });
    expect(resolveGrokRawToolName(undefined, { kind: 'read', title: 'read_file' }))
      .toEqual({ provenance: 'title', rawName: 'read_file' });
    // Only registered alias titles canonicalize; prototype-key titles keep their spelling and case.
    expect(resolveGrokRawToolName(undefined, { title: 'Constructor' }))
      .toEqual({ provenance: 'title', rawName: 'Constructor' });
    expect(resolveGrokRawToolName(undefined, { title: 'constructor' }))
      .toEqual({ provenance: 'title', rawName: 'constructor' });
    expect(resolveGrokRawToolName(undefined, { title: '__proto__' }))
      .toEqual({ provenance: 'title', rawName: '__proto__' });
    expect(resolveGrokRawToolName(undefined, { title: 'toString' }))
      .toEqual({ provenance: 'title', rawName: 'toString' });
  });

  it.each([
    'spawn_subagent',
    'task',
    'get_command_or_subagent_output',
    'task_output',
    'wait_commands_or_subagents',
    'wait_for_task',
    'kill_command_or_subagent',
    'kill_task',
  ])('retains lifecycle raw name %s when a later title is presentation text', (rawName) => {
    const current = { provenance: 'title' as const, rawName };

    expect(resolveGrokRawToolName(current, {
      title: 'Human-readable lifecycle status',
    })).toEqual(current);
  });

  it('accepts the first title after a kind fallback and keeps it stable', () => {
    const kindFallback = resolveGrokRawToolName(undefined, { kind: 'execute' });
    expect(kindFallback).toEqual({ provenance: 'kind', rawName: 'execute' });

    const firstTitle = resolveGrokRawToolName(kindFallback, { title: 'future_tool' });
    expect(firstTitle).toEqual({ provenance: 'title', rawName: 'future_tool' });
    expect(resolveGrokRawToolName(firstTitle, {})).toEqual(firstTitle);
    expect(resolveGrokRawToolName(firstTitle, { title: 'Future tool complete' }))
      .toEqual(firstTitle);
  });

  it('keeps the first recognized raw title when later updates change presentation text', () => {
    const initial = resolveGrokRawToolName(undefined, { title: 'read_file' });
    const updated = resolveGrokRawToolName(initial, { title: 'run_terminal_command' });
    expect(updated).toEqual(initial);
    expect(resolveGrokRawToolName(updated, {
      title: 'Execute the verification command',
    })).toEqual(updated);
  });

  it('normalizes native free-form answers for the shared question renderer', () => {
    const input = {
      questions: [{
        multiSelect: false,
        options: [{ description: '', label: 'Proceed' }],
        question: 'How should we continue?',
      }],
    };
    const rawOutput = {
      UserAnswered: { message: 'Use the durable implementation.' },
      type: 'UserAnswered',
    };

    expect(normalizeGrokToolResultDetails(
      'ask_user_question',
      input,
      rawOutput,
    )).toEqual({
      resolvedAnswers: { 'How should we continue?': 'Use the durable implementation.' },
    });

    const jsonAnswer = '{"preference":"keep this as the answer"}';
    expect(normalizeGrokToolResultDetails(
      'ask_user_question',
      input,
      { UserAnswered: { message: jsonAnswer } },
    )?.resolvedAnswers).toEqual({
      'How should we continue?': jsonAnswer,
    });
  });

  it('shows typed "Other" answers from native structured answers, which the message reports only as notes', () => {
    expect(normalizeGrokToolResultDetails(
      'ask_user_question',
      { questions: typedQuestion.request.params.questions },
      typedQuestion.rawOutput,
    )?.resolvedAnswers).toEqual({
      'Favorite color?': 'Purple dragon (typed)',
      'Pets?': ['Cats', 'Hamsters (typed)'],
    });
  });

  it('shows typed "Other" notes from the answer message when native reports no structured answers', () => {
    const { message } = typedQuestion.rawOutput.UserAnswered;
    expect(normalizeGrokToolResultDetails(
      'ask_user_question',
      { questions: typedQuestion.request.params.questions },
      { UserAnswered: { message }, type: 'AskUserQuestion' },
    )?.resolvedAnswers).toEqual({
      'Favorite color?': 'Purple dragon (typed)',
      'Pets?': 'Cats, Hamsters (typed)',
    });
  });

  it('keeps own text and id __proto__ aliases for free-form answers', () => {
    const textAliased = normalizeGrokToolResultDetails(
      'ask_user_question',
      {
        questions: [{
          id: 'color',
          multiSelect: false,
          options: [{ description: '', label: 'Blue' }],
          question: '__proto__',
        }],
      },
      { UserAnswered: { message: 'Blue' }, type: 'UserAnswered' },
    );
    expect(Object.hasOwn(textAliased!.resolvedAnswers!, '__proto__')).toBe(true);
    expect(JSON.stringify(textAliased!.resolvedAnswers)).toBe('{"__proto__":"Blue","color":"Blue"}');

    const idAliased = normalizeGrokToolResultDetails(
      'ask_user_question',
      {
        questions: [{
          id: '__proto__',
          multiSelect: false,
          options: [{ description: '', label: 'Blue' }],
          question: 'Color?',
        }],
      },
      { UserAnswered: { message: 'Blue' }, type: 'UserAnswered' },
    );
    expect(Object.hasOwn(idAliased!.resolvedAnswers!, '__proto__')).toBe(true);
    expect(JSON.stringify(idAliased!.resolvedAnswers)).toBe('{"Color?":"Blue","__proto__":"Blue"}');
  });

  it('takes the literal message when a parsed unrelated-key payload meets a prototype-named id', () => {
    const details = normalizeGrokToolResultDetails(
      'ask_user_question',
      {
        questions: [{
          id: 'toString',
          multiSelect: false,
          options: [{ description: '', label: 'Blue' }],
          question: 'Color?',
        }],
      },
      { UserAnswered: { message: '{"other":"keep this as the answer"}' }, type: 'UserAnswered' },
    );
    expect(JSON.stringify(details!.resolvedAnswers)).toBe('{"Color?":"{\\"other\\":\\"keep this as the answer\\"}","toString":"{\\"other\\":\\"keep this as the answer\\"}"}');
  });
});
