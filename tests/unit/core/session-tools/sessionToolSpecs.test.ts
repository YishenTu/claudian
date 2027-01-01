import { testDate } from '@test/helpers/testClock';

import { decodeSessionToolCall, SESSION_TOOL_SPECS } from '@/core/session-tools/sessionToolSpecs';
import { SESSION_TOOLS } from '@/core/tools/toolNames';

describe('session tool specs', () => {
  it.each([
    {}, { action: 'list', title: 'Unexpected' }, { action: 'list', sessionId: 'other' },
    { action: 'create', taskId: 'existing', title: 'Mistake' }, { action: 'update', title: 'New' },
    { action: 'delete', taskId: 'task', text: 'Oops' }, { action: 'resume' },
    { action: 'pause', taskId: 'task', at: 'invalid' }, { action: 'update', taskId: 'task', state: 'deleted' },
  ])('rejects an ambiguous schedule operation %j', args => {
    expect(decodeSessionToolCall('claudian_schedule', args).ok).toBe(false);
  });

  it('describe the tools with closed JSON Schema inputs and the optional-reply guidance', () => {
    expect(SESSION_TOOL_SPECS.map(spec => spec.name)).toEqual([...SESSION_TOOLS]);
    for (const spec of SESSION_TOOL_SPECS) {
      expect(spec.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    }
    expect(SESSION_TOOLS).not.toContain('claudian_list_tasks');
    expect(SESSION_TOOLS).not.toContain('claudian_manage_task');
    const schedule = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_schedule')!;
    expect(schedule.inputSchema.required).toEqual(['action']);
    expect(schedule.description).toContain('Obsidian must be open on this device');
    expect(schedule.description).toContain('claudian_send_message');
    const send = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_send_message')!;
    // Text is optional only for an interrupt that just stops; decoding enforces that.
    expect(send.inputSchema.required).toEqual(['sessionId']);
    const create = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_create_session')!;
    expect(create.inputSchema.required).toEqual(['text']);
    expect(create.inputSchema.properties.profile.description).toContain('<context_profile>');
    expect(Object.keys(create.inputSchema.properties).sort()).toEqual(['intent', 'model', 'profile', 'projectId', 'provider', 'reasoning', 'text']);
    const profiles = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_list_profiles')!;
    const context = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_context')!;
    expect(context.inputSchema.required).toEqual(['action']);
    expect(Object.keys(context.inputSchema.properties).sort()).toEqual(['action', 'name', 'path', 'title']);
    expect(profiles.inputSchema.properties).toEqual({});
    expect(profiles.description).toMatch(/permissionMode is null.*no permission modes/i);
    expect(Object.keys(send.inputSchema.properties)).toEqual(['sessionId', 'text', 'at', 'mode', 'model', 'reasoning']);
    expect(create.inputSchema.properties.projectId?.description).toContain('claudian_list_destinations with includeProjects: true');
    const intents = create.inputSchema.properties.intent?.description;
    expect(intents).toMatch(/"delegate".*current goal.*task folder/);
    expect(intents).toMatch(/"new_chat".*independent.*revisit/);
    expect(intents).toMatch(/"quick_chat".*self-contained.*task tracking/);
    expect(JSON.stringify(SESSION_TOOL_SPECS)).not.toMatch(/Experimental Chat|Quick Chat/i);
    for (const mode of ['"queue"', '"steer"', '"interrupt"']) expect(send.inputSchema.properties.mode?.description).toContain(mode);
    expect(send.description).toContain('<session_message');
    expect(send.description).toMatch(/when requested.*at your discretion/);
    expect(context.description).toMatch(/vaultPath.*project.*folderPath.*notePath.*newChatDefault/);
    expect(context.description).toContain('quick_chat');
    const inbox = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_inbox')!;
    expect(inbox.description).toContain('Only this session');
    expect(inbox.inputSchema.properties.action.description).toContain('quotedHistory');
    // Explicit new-session choices point at the listing instead of embedding a stale option list.
    for (const key of ['model', 'reasoning']) {
      expect(send.inputSchema.properties[key]?.description).toMatch(/switches that session's selection, which persists/);
    }
    for (const key of ['provider', 'model', 'reasoning']) {
      expect(create.inputSchema.properties[key]?.description).toContain('claudian_list_destinations with includeProviders: true');
    }
    const list = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_list_destinations')!;
    expect(list.inputSchema.properties.projectId?.description).toContain('project coordination');
    expect(list.inputSchema.properties).toEqual({
      includeProviders: expect.objectContaining({ type: 'boolean' }),
      limit: expect.objectContaining({ type: 'integer' }),
      projectId: expect.objectContaining({ type: 'string' }),
      query: expect.objectContaining({ type: 'string' }),
      includeArchived: expect.objectContaining({ type: 'boolean' }),
      includeProjects: expect.objectContaining({ type: 'boolean' }),
    });
    expect(list.inputSchema.required).toBeUndefined();
    // The caller can recognize its own row, and a send result names its recipient.
    expect(list.description).toMatch(/self[^.]*calling session/);
    expect(send.description).toContain('{sessionId, title, provider, status}');
    const read = SESSION_TOOL_SPECS.find(spec => spec.name === 'claudian_read_session')!;
    expect(read.inputSchema.required).toEqual(['sessionId']);
    for (const spec of [send, read]) expect(spec.inputSchema.properties.sessionId.description).toContain('participants');
    expect(context.inputSchema.properties.action.description).toContain('on this device');
    expect(context.inputSchema.properties.path.description).toContain('Task.md');
    expect(Object.keys(read.inputSchema.properties)).toEqual(['sessionId', 'beforeTurn']);
    // Mentions carry only the id, so the reader must learn where the id comes from and how to page back.
    expect(read.description).toContain('<context_session');
    expect(read.description).toMatch(/fromTurn[^.]*as beforeTurn/);
  });
});

/** A wall-clock time as an agent would write it, without an offset. */
const localTime = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

describe('decodeSessionToolCall', () => {
  it.each([
    [{}, /action/], [{ action: 'write' }, /action/],
    [{ action: 'get', sessionId: 'other' }, /sessionId/],
    [{ action: 'participants', title: 'new' }, /title/],
    [{ action: 'participants', path: '  ' }, /path/],
    [{ action: 'participants', path: 42 }, /path/],
    [{ action: 'artifacts', path: 'folder' }, /path/],
    [{ action: 'rename', title: '   ' }, /title/],
    [{ action: 'create_task' }, /name/],
    [{ action: 'create_task', name: '  ' }, /name/],
    [{ action: 'create_task', name: 'Plan', path: 'New' }, /path/],
    [{ action: 'create_task', path: 42 }, /path/],
    [{ action: 'get', name: 'Plan' }, /name/],
    [{ action: 'set_folder', path: 42 }, /path/],
    [{ action: 'set_folder', path: 'Folder', title: 'New' }, /title/],
  ] as const)('rejects mismatched chat fields %j', (args, error) => {
    expect(decodeSessionToolCall('claudian_context', args)).toEqual({ ok: false, error: expect.stringMatching(error) });
  });

  it('accepts native null placeholders on chat reads', () => {
    expect(decodeSessionToolCall('claudian_context', { action: 'participants', path: null }))
      .toEqual({ ok: true, call: { tool: 'claudian_context', args: { action: 'participants' } } });
    expect(decodeSessionToolCall('claudian_context', { action: 'get', title: null, path: null }))
      .toEqual({ ok: true, call: { tool: 'claudian_context', args: { action: 'get' } } });
  });

  it('reads a send time as local unless it carries an offset', () => {
    const at = new Date(testDate({ days: 1 }).setSeconds(0, 0));
    for (const value of [localTime(at), at.toISOString(), `${localTime(at)}:00`]) {
      expect(decodeSessionToolCall('claudian_send_message', { sessionId: 'conv-1', text: 'Hi', at: value }))
        .toEqual({ ok: true, call: { tool: 'claudian_send_message', args: { sessionId: 'conv-1', text: 'Hi', at: at.toISOString() } } });
      expect(decodeSessionToolCall('claudian_manage_task', { taskId: 'task', at: value }))
        .toEqual({ ok: true, call: { tool: 'claudian_manage_task', args: { taskId: 'task', at: at.toISOString() } } });
    }
  });

  it.each([
    ['a date without a time', { at: localTime(testDate({ days: 1 })).slice(0, 10) }, /"at" must be/],
    ['words', { at: 'tomorrow at 9' }, /"at" must be/],
    ['an impossible time', { at: `${localTime(testDate({ days: 1 })).slice(0, 10)}T25:00` }, /"at" must be/],
    ['a day the month does not have', { at: `${testDate().getFullYear() + 1}-02-30T09:00` }, /"at" must be/],
    ['a past time', { at: localTime(testDate({ days: -1 })) }, /"at" is in the past.*now/],
    ['a steer', { at: localTime(testDate({ days: 1 })), mode: 'steer' }, /"at" cannot be combined/],
    ['a model switch', { at: localTime(testDate({ days: 1 })), model: 'm' }, /"at" cannot be combined/],
    ['no recipient', { at: localTime(testDate({ days: 1 })), sessionId: null }, /"at" needs "sessionId"/],
  ])('rejects a send time with %s', (_label, args, error) => {
    const result = decodeSessionToolCall('claudian_send_message', { sessionId: 'conv-1', text: 'Hi', ...args });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(error) });
  });

  const newTask = { title: 'Greet', text: 'Hi', at: testDate({ days: 1 }).toISOString() };

  it.each([
    ['days in any order and case', { ...newTask, repeatDays: 'Fri, mon,fri' }, { ...newTask, repeat: { days: ['fri', 'mon'] } }],
    ['an interval', { ...newTask, repeatMinutes: 90 }, { ...newTask, repeat: { everyMinutes: 90 } }],
    ['days taken off', { taskId: 'task', repeatDays: 'none' }, { taskId: 'task', repeat: null }],
    ['its project taken off', { taskId: 'task', projectId: 'none' }, { taskId: 'task', projectId: null }],
    ['a state, with omitted fields sent as null', { taskId: 'task', state: 'paused', title: null, at: null }, { taskId: 'task', state: 'paused' }],
  ])('accepts a task with %s', (_label, args, expected) => {
    expect(decodeSessionToolCall('claudian_manage_task', args)).toEqual({ ok: true, call: { tool: 'claudian_manage_task', args: expected } });
  });

  it.each([
    ['no prompt or time', { title: 'Greet' }, /needs "text", "at".*"taskId"/],
    ['a state', { ...newTask, state: 'paused' }, /"state" needs "taskId"/],
    ['an unknown state', { taskId: 'task', state: 'done' }, /"active", "paused", "deleted"/],
    ['a change to a deleted task', { taskId: 'task', state: 'deleted', title: 'Bye' }, /"deleted" cannot be combined/],
    ['nothing to change', { taskId: 'task' }, /needs something to change/],
    ['an unknown day', { ...newTask, repeatDays: 'mon,weekend' }, /sun, mon, tue.*"none"/],
    ['part of a minute', { ...newTask, repeatMinutes: 0.5 }, /"repeatMinutes" must be a whole number/],
    ['both days and an interval', { ...newTask, repeatDays: 'mon', repeatMinutes: 60 }, /"repeatDays" cannot be combined/],
    ['a session and options for a new one', { ...newTask, sessionId: 'conv-1', permissionMode: 'yolo' }, /"sessionId" cannot be combined/],
    ['a profile and a permission mode', { ...newTask, profile: 'Reviewer', permissionMode: 'yolo' }, /"profile" cannot be combined/],
    ['a provider alone', { ...newTask, provider: 'codex' }, /"provider" requires "model"/],
  ])('rejects a task with %s', (_label, args, error) => {
    expect(decodeSessionToolCall('claudian_manage_task', args)).toEqual({ ok: false, error: expect.stringMatching(error) });
  });

  it('schedules only messages and tasks', () => {
    const { title: _title, ...later } = newTask;
    expect(decodeSessionToolCall('claudian_create_session', later)).toEqual({ ok: false, error: 'Unexpected argument "at".' });
    expect(decodeSessionToolCall('claudian_send_message', { sessionId: 'conv-1', ...newTask })).toEqual({ ok: false, error: 'Unexpected argument "title".' });
  });

  it.each([
    ['list with no arguments', 'claudian_list_destinations', undefined,
      { tool: 'claudian_list_destinations', args: { includeProviders: false, limit: 50 } }],
    ['list with empty arguments', 'claudian_list_destinations', {},
      { tool: 'claudian_list_destinations', args: { includeProviders: false, limit: 50 } }],
    ['list with providers and a limit', 'claudian_list_destinations', { includeProviders: true, limit: 301 },
      { tool: 'claudian_list_destinations', args: { includeProviders: true, limit: 301 } }],
    ['list with projects', 'claudian_list_destinations', { includeProjects: true },
      { tool: 'claudian_list_destinations', args: { includeProviders: false, limit: 50, includeProjects: true } }],
    ['list treating null optionals as omitted', 'claudian_list_destinations',
      { includeProviders: null, limit: null, project: null, includeProjects: null },
      { tool: 'claudian_list_destinations', args: { includeProviders: false, limit: 50 } }],
    ['list scoped to the caller\'s project', 'claudian_list_destinations', { project: true },
      { tool: 'claudian_list_destinations', args: { includeProviders: false, limit: 50, project: true } }],
    ['list with an explicit unscoped project flag', 'claudian_list_destinations', { project: false },
      { tool: 'claudian_list_destinations', args: { includeProviders: false, limit: 50 } }],
    ['send to a session', 'claudian_send_message', { sessionId: 'conv-1', text: 'Hi' },
      { tool: 'claudian_send_message', args: { sessionId: 'conv-1', text: 'Hi' } }],
    ['null intent uses the existing default', 'claudian_create_session', { text: 'Hi', intent: null },
      { tool: 'claudian_create_session', args: { text: 'Hi' } }],
    ['send to a new session with provider and model', 'claudian_send_message',
      { text: 'Hi', provider: 'codex', model: 'gpt-5' },
      { tool: 'claudian_create_session', args: { text: 'Hi', provider: 'codex', model: 'gpt-5' } }],
    ['send switching an existing session\'s model and reasoning', 'claudian_send_message',
      { sessionId: 'conv-1', text: 'Hi', model: 'gpt-5', reasoning: 'low' },
      { tool: 'claudian_send_message', args: { sessionId: 'conv-1', text: 'Hi', model: 'gpt-5', reasoning: 'low' } }],
    ['send to a new session with model and reasoning', 'claudian_send_message',
      { text: 'Hi', model: 'gpt-5', reasoning: 'low' },
      { tool: 'claudian_create_session', args: { text: 'Hi', model: 'gpt-5', reasoning: 'low' } }],
    ['send to a new session in another project', 'claudian_send_message', { text: 'Hi', projectId: 'project-2' },
      { tool: 'claudian_create_session', args: { text: 'Hi', projectId: 'project-2' } }],
    ['send treating null optionals as omitted', 'claudian_send_message',
      { sessionId: null, text: 'Hi', provider: null, model: null, reasoning: null, projectId: null },
      { tool: 'claudian_create_session', args: { text: 'Hi' } }],
    ['read the latest turns', 'claudian_read_session', { sessionId: 'conv-1', beforeTurn: null },
      { tool: 'claudian_read_session', args: { sessionId: 'conv-1' } }],
    ['read earlier turns', 'claudian_read_session', { sessionId: 'conv-1', beforeTurn: 4 },
      { tool: 'claudian_read_session', args: { sessionId: 'conv-1', beforeTurn: 4 } }],
    ['a queue send as the default mode', 'claudian_send_message', { sessionId: 'conv-1', text: 'Hi', mode: 'queue' },
      { tool: 'claudian_send_message', args: { sessionId: 'conv-1', text: 'Hi' } }],
    ['a steer', 'claudian_send_message', { sessionId: 'conv-1', text: 'Also check X', mode: 'steer' },
      { tool: 'claudian_send_message', args: { sessionId: 'conv-1', text: 'Also check X', mode: 'steer' } }],
    ['an interrupt with a message and a switch', 'claudian_send_message',
      { sessionId: 'conv-1', text: 'Do Y instead', mode: 'interrupt', model: 'm', reasoning: 'low' },
      { tool: 'claudian_send_message', args: { sessionId: 'conv-1', text: 'Do Y instead', mode: 'interrupt', model: 'm', reasoning: 'low' } }],
    ['an interrupt that only stops', 'claudian_send_message', { sessionId: 'conv-1', mode: 'interrupt', text: null },
      { tool: 'claudian_send_message', args: { sessionId: 'conv-1', mode: 'interrupt' } }],
  ])('decodes %s', (_label, name, args, call) => {
    expect(decodeSessionToolCall(name, args)).toEqual({ ok: true, call });
  });

  it.each([
    ['an unknown tool', 'send_message', { text: 'Hi' }, /unknown session tool/i],
    ['non-object arguments', 'claudian_send_message', '{"text":"Hi"}', /arguments must be an object/i],
    ['array arguments', 'claudian_list_destinations', [], /arguments must be an object/i],
    ['unexpected list arguments', 'claudian_list_destinations', { sessionId: 'x' }, /unexpected argument "sessionId"/i],
    ['a non-boolean includeProviders', 'claudian_list_destinations', { includeProviders: 'true' }, /"includeProviders" must be a boolean/],
    ['a non-boolean archive flag', 'claudian_list_destinations', { includeArchived: 1 }, /includeArchived/],
    ['a blank project filter', 'claudian_list_destinations', { projectId: ' ' }, /projectId/],
    ['a non-string title filter', 'claudian_list_destinations', { query: true }, /query/],
    ['a zero limit', 'claudian_list_destinations', { limit: 0 }, /"limit" must be a positive integer/],
    ['a profile filter', 'claudian_list_profiles', { name: 'x' }, /unexpected argument/i],
    ['unknown creation intent', 'claudian_create_session', { text: 'Hi', intent: 'worker' }, /intent.*delegate.*new_chat.*quick_chat/],
    ['a creation intent on a send', 'claudian_send_message', { text: 'Hi', intent: 'quick_chat' }, /unexpected argument/i],
    ['a missing task', 'claudian_create_session', { profile: 'x' }, /text/],
    ['a profile with a provider', 'claudian_create_session', { text: 'x', profile: 'x', provider: 'claude' }, /profile/],
    ['a profile with a model', 'claudian_create_session', { text: 'x', profile: 'x', model: 'm' }, /profile/],
    ['a profile with reasoning', 'claudian_create_session', { text: 'x', profile: 'x', reasoning: 'high' }, /profile/],
    ['a profile on a send', 'claudian_send_message', { sessionId: 's', text: 'x', profile: 'x' }, /unexpected argument/i],
    ['a fractional limit', 'claudian_list_destinations', { limit: 2.5 }, /"limit" must be a positive integer/],
    ['a string limit', 'claudian_list_destinations', { limit: '10' }, /"limit" must be a positive integer/],
    ['a non-boolean project', 'claudian_list_destinations', { project: 'true' }, /"project" must be a boolean/],
    ['a numeric project', 'claudian_list_destinations', { project: 1 }, /"project" must be a boolean/],
    ['a non-boolean includeProjects', 'claudian_list_destinations', { includeProjects: 'yes' }, /"includeProjects" must be a boolean/],
    ['an empty projectId', 'claudian_send_message', { text: 'Hi', projectId: ' ' }, /"projectId" must be a non-empty string/],
    ['projectId for an existing session', 'claudian_send_message', { sessionId: 'conv-1', text: 'Hi', projectId: 'project-2' },
      /"projectId" applies only when "sessionId" is omitted/],
    ['unexpected send arguments', 'claudian_send_message', { text: 'Hi', to: 'x' }, /unexpected argument "to"/i],
    ['missing text', 'claudian_send_message', { sessionId: 'conv-1' }, /"text" must be a non-empty string/],
    ['blank text', 'claudian_send_message', { text: '  \n' }, /"text" must be a non-empty string/],
    ['a non-string session id', 'claudian_send_message', { sessionId: 7, text: 'Hi' }, /"sessionId" must be a non-empty string/],
    ['an empty provider', 'claudian_send_message', { text: 'Hi', provider: '' }, /"provider" must be a non-empty string/],
    ['provider for an existing session', 'claudian_send_message', { sessionId: 'conv-1', text: 'Hi', provider: 'codex' },
      /"provider" applies only when "sessionId" is omitted/],
    ['provider with model for an existing session', 'claudian_send_message',
      { sessionId: 'conv-1', text: 'Hi', provider: 'claude', model: 'm' }, /"provider" applies only when "sessionId" is omitted/],
    ['an empty reasoning', 'claudian_send_message', { text: 'Hi', reasoning: ' ' }, /"reasoning" must be a non-empty string/],
    ['a provider without a model', 'claudian_send_message', { text: 'Hi', provider: 'codex' }, /"provider" requires "model"/],
    ['a provider with only reasoning', 'claudian_send_message', { text: 'Hi', provider: 'codex', reasoning: 'high' }, /"provider" requires "model"/],
    ['a read without a session', 'claudian_read_session', {}, /"sessionId" must be a non-empty string/],
    ['a read with a blank session', 'claudian_read_session', { sessionId: ' ' }, /"sessionId" must be a non-empty string/],
    ['a read before turn zero', 'claudian_read_session', { sessionId: 'conv-1', beforeTurn: 0 }, /"beforeTurn" must be a positive integer/],
    ['a fractional beforeTurn', 'claudian_read_session', { sessionId: 'conv-1', beforeTurn: 1.5 }, /"beforeTurn" must be a positive integer/],
    ['unexpected read arguments', 'claudian_read_session', { sessionId: 'conv-1', limit: 3 }, /unexpected argument "limit"/i],
    ['an unknown mode', 'claudian_send_message', { sessionId: 'conv-1', text: 'Hi', mode: 'now' }, /"mode" must be "queue", "steer" or "interrupt"/],
    ['a steer without text', 'claudian_send_message', { sessionId: 'conv-1', mode: 'steer' }, /"text" must be a non-empty string/],
    ['a blank interrupt text', 'claudian_send_message', { sessionId: 'conv-1', mode: 'interrupt', text: ' ' }, /"text" must be a non-empty string/],
    ['a steer to a new session', 'claudian_send_message', { text: 'Hi', mode: 'steer' }, /"steer" and "interrupt" need "sessionId"/],
    ['an interrupt of a new session', 'claudian_send_message', { mode: 'interrupt' }, /"steer" and "interrupt" need "sessionId"/],
    ['a steer with a model switch', 'claudian_send_message', { sessionId: 'conv-1', text: 'Hi', mode: 'steer', model: 'm' },
      /"model" and "reasoning" cannot be used with "steer"/],
    ['a stop-only interrupt with a reasoning switch', 'claudian_send_message', { sessionId: 'conv-1', mode: 'interrupt', reasoning: 'low' },
      /"model" and "reasoning" need "text"/],
  ])('rejects %s', (_label, name, args, error) => {
    const result = decodeSessionToolCall(name, args);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(error);
  });
});
