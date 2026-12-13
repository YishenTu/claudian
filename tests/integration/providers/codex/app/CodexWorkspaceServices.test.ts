import { TEST_CODEX_CATALOG, TEST_CODEX_MODEL } from '@test/helpers/codexModels';
import { CodexRuntimeHarness } from '@test/helpers/providers/codex/CodexRuntimeHarness';
import { createCodexWorkspaceHarness } from '@test/helpers/providers/codex/CodexWorkspaceHarness';
import { testClock } from '@test/helpers/testClock';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { codexProviderRegistration } from '@/providers/codex/registration';
import { getCodexProviderSettings } from '@/providers/codex/settings';

registerProviderModules([claudeProviderRegistration, codexProviderRegistration]);

const mockNative = new CodexRuntimeHarness();
vi.mock('cross-spawn', () => ({ default: vi.fn(() => mockNative.createProcess()) }));

const fixtures: Awaited<ReturnType<typeof createCodexWorkspaceHarness>>[] = [];
async function create(config: Record<string, unknown> = {}) {
  const fixture = await createCodexWorkspaceHarness(config);
  fixture.resolveCliPath.mockResolvedValue('/native/codex');
  fixtures.push(fixture);
  return fixture;
}
const wireModel = {
  id: TEST_CODEX_MODEL, model: TEST_CODEX_MODEL, displayName: 'GPT-5.5', description: 'Native model',
  supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Deep' }], defaultReasoningEffort: 'high',
  serviceTiers: [], defaultServiceTier: null, inputModalities: ['text', 'image'], isDefault: true,
};
beforeEach(() => {
  const clock = testClock();
  vi.spyOn(Date, 'now').mockImplementation(() => clock().getTime());
  mockNative.reset(); mockNative.autoReconcile = true;
  mockNative.requestOverride = (process, rpc) => {
    if (rpc.method !== 'model/list') return false;
    process.respond(rpc.id, { data: [wireModel], nextCursor: null });
    return true;
  };
});
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.dispose())); vi.restoreAllMocks(); });

it('defers discovery until refresh, persists native metadata and keeps explicit selected IDs', async () => {
  const h = await create({ discoveredModels: [], visibleModels: ['retired-model', TEST_CODEX_MODEL] });
  expect(mockNative.processes).toEqual([]);
  expect(h.saves).toEqual([]);
  await h.services.modelCatalog!.refresh({ force: true });
  expect(mockNative.processes).toHaveLength(1);
  expect(mockNative.processes[0].requests.filter(rpc => rpc.method === 'model/list')).toHaveLength(1);
  expect(getCodexProviderSettings(h.settings).discoveredModels).toEqual([{
    model: TEST_CODEX_MODEL, displayName: 'GPT-5.5', description: 'Native model',
    supportedReasoningEfforts: [{ value: 'high', description: 'Deep' }], defaultReasoningEffort: 'high',
    serviceTiers: [], defaultServiceTier: null, inputModalities: ['text', 'image'], isDefault: true,
  }]);
  expect(getCodexProviderSettings(h.settings).visibleModels).toEqual(['retired-model', TEST_CODEX_MODEL]);
  expect(h.settings.model).toBe(`openai-codex/${TEST_CODEX_MODEL}`);
  expect(h.saves).toHaveLength(1);
  expect(getCodexProviderSettings(h.saves[0]).discoveredModels).toEqual(getCodexProviderSettings(h.settings).discoveredModels);
  expect(getCodexProviderSettings(await h.settingsStorage.load()).discoveredModels).toEqual(getCodexProviderSettings(h.settings).discoveredModels);
});

it('publishes real selection normalization even when native catalog metadata is unchanged', async () => {
  const h = await create();
  await h.services.modelCatalog!.refresh({ force: true });
  h.saves.length = 0; h.notifications.length = 0;
  await expect(h.services.modelCatalog!.refresh({ force: true })).resolves.toEqual({ changed: false });
  expect(h.saves).toEqual([]); expect(h.notifications).toEqual([]);
  h.settings.model = TEST_CODEX_MODEL;
  await expect(h.services.modelCatalog!.refresh({ force: true })).resolves.toEqual({ changed: true });
  expect(h.settings.model).toBe(`openai-codex/${TEST_CODEX_MODEL}`);
  expect(h.saves).toHaveLength(1);
  expect(h.notifications).toEqual(['codex']);
});

it.each(['disabled', 'disposed'] as const)('does not discover or persist for a %s workspace catalog', async state => {
  const h = await create({ enabled: state !== 'disabled' });
  if (state === 'disposed') await h.services.dispose();
  await expect(h.services.modelCatalog!.refresh({ force: true })).resolves.toEqual({ changed: false });
  expect(getCodexProviderSettings(h.settings).discoveredModels).toEqual(TEST_CODEX_CATALOG);
  expect(mockNative.processes).toEqual([]);
  expect(h.saves).toEqual([]);
});

it('preserves the last catalog and surfaces a native discovery failure', async () => {
  const h = await create();
  mockNative.requestOverride = (process, rpc) => {
    if (rpc.method !== 'model/list') return false;
    process.stdout.write(`${JSON.stringify({ id: rpc.id, error: { code: -32601, message: 'Method not found' } })}\n`);
    return true;
  };
  await expect(h.services.modelCatalog!.refresh({ force: true })).resolves.toEqual({ changed: false, diagnostics: 'Method not found' });
  expect(getCodexProviderSettings(h.settings).discoveredModels).toEqual(TEST_CODEX_CATALOG);
  expect(h.saves).toEqual([]);
});

it('refreshes native skills on an agent-skill change without eagerly listing during construction', async () => {
  const h = await create();
  expect(mockNative.processes).toEqual([]);
  await h.services.onAgentSkillsChanged?.();
  const process = mockNative.processes[0];
  expect(process.requests.filter(rpc => rpc.method === 'skills/list').map(rpc => rpc.params)).toEqual([{ cwds: [h.vault.root], forceReload: true }]);
  expect(await h.services.commandCatalog.listDropdownEntries({})).toEqual([expect.objectContaining({ name: 'remote-skill' })]);
  expect(process.requests.filter(rpc => rpc.method === 'thread/start')).toEqual([]);
});

it('blocks metadata during a workspace transition and reads only the new native environment', async () => {
  const h = await create();
  let startMutation!: () => void;
  let finishMutation!: () => void;
  const entered = new Promise<void>(resolve => { startMutation = resolve; });
  const held = new Promise<void>(resolve => { finishMutation = resolve; });
  const transition = h.registry.runTransition(['codex'], async () => { startMutation(); await held; h.settings.providerConfigs.codex!.environmentVariables = 'KEY=new'; });
  await entered;
  const modelRefresh = h.services.modelCatalogCoordinator.refresh();
  const skillListing = h.services.commandCatalog.listDropdownEntries({});
  let settled = false;
  void Promise.all([modelRefresh, skillListing]).then(() => { settled = true; });
  try {
    await Promise.resolve();
    expect(mockNative.processes).toEqual([]);
    expect(settled).toBe(false);
    h.settings.providerConfigs.codex!.environmentVariables = 'KEY=new';
    await h.services.modelCatalogCoordinator.refresh({ providerTransitionOwner: true });
    expect(mockNative.processes).toHaveLength(1);
    expect(mockNative.processes[0].requests.filter(rpc => rpc.method === 'skills/list')).toEqual([]);
    expect(settled).toBe(false);
  } finally {
    finishMutation(); await transition;
    await Promise.all([modelRefresh, skillListing]);
  }
  expect(mockNative.processes).toHaveLength(1);
  expect(mockNative.processes[0].requests.filter(rpc => rpc.method === 'model/list')).toHaveLength(2);
  expect(await skillListing).toEqual([expect.objectContaining({ name: 'remote-skill' })]);
});

async function startHeldMetadata() {
  const h = await create();
  mockNative.requestOverride = (_process, rpc) => rpc.method === 'model/list' || rpc.method === 'skills/list';
  const settled = { models: false, skills: false };
  const models = h.services.modelCatalogCoordinator.refresh().finally(() => { settled.models = true; });
  const skills = h.services.commandCatalog.listDropdownEntries({}).catch(() => []).finally(() => { settled.skills = true; });
  const process = await mockNative.waitForRequest('model/list');
  await mockNative.waitForRequest('skills/list');
  expect(settled).toEqual({ models: false, skills: false });
  return { ...h, settled, process, outcome: Promise.all([models, skills]) };
}

it('joins native model and skill cancellation before admitting a workspace transition', async () => {
  const h = await startHeldMetadata();
  await h.registry.runTransition(['codex'], async () => {
    expect(h.settled).toEqual({ models: true, skills: true });
  });
  await h.outcome;
  mockNative.requestOverride = null;
  expect(await h.services.commandCatalog.listDropdownEntries({})).toEqual([expect.objectContaining({ name: 'remote-skill' })]);
});

it('joins metadata disposal once and unregisters its transition hook without restarting the server', async () => {
  const h = await startHeldMetadata();
  const first = h.services.dispose();
  expect(h.services.dispose()).toBe(first);
  await first;
  expect(h.settled).toEqual({ models: true, skills: true });
  expect(h.process.isAlive()).toBe(false);
  await h.registry.runTransition(['codex'], async () => undefined);
  expect(mockNative.processes).toHaveLength(1);
  await h.outcome;
});

describe('Codex read state', () => {
  it('does not launch without both a live thread and a known turn', async () => {
    const h = await create();
    await h.services.markReplyRead!({ sessionId: 'thread' }, '');
    await h.services.markReplyRead!({ sessionId: null, providerState: { forkSource: { sessionId: 'source', resumeAt: 'turn' } } }, 'turn');
    expect(mockNative.processes).toEqual([]);
  });

  const receipt = { firstUnread: { type: 'turn', turnId: 'earlier' }, revision: 'opaque' };
  const latest = { id: 'seen', status: 'completed' };

  it('rejects a receipt for another thread and releases the old server on an environment change', async () => {
    const h = await create();
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method === 'thread/read') process.respond(rpc.id, { thread: { id: 'other' }, readState: receipt });
      else if (rpc.method === 'thread/turns/list') process.respond(rpc.id, { data: [latest] });
      else if (rpc.method === 'thread/readState/update') process.respond(rpc.id, {});
      else return false;
      return true;
    };
    await h.services.markReplyRead!({ sessionId: null, providerState: { threadId: 'bound' } }, 'seen');
    const server = mockNative.processes[0];
    expect(server.requests.filter(rpc => rpc.method.startsWith('thread/'))).toMatchObject([
      { method: 'thread/read', params: { threadId: 'bound' } },
    ]);
    await h.registry.runTransition(['codex'], async () => { h.settings.providerConfigs.codex!.environmentVariables = 'KEY=new'; });
    expect(server.isAlive()).toBe(false);
  });

  it.each([
    ['latest completed reply', receipt, latest, 'read'],
    ['conflicting update', receipt, latest, 'conflict'],
    ['newer result', receipt, { ...latest, id: 'newer' }, 'skip'],
    ['unfinished reply', receipt, { ...latest, status: 'inProgress' }, 'skip'],
    ['unsupported server', undefined, latest, 'stop'],
    ['missing revision', { firstUnread: receipt.firstUnread }, latest, 'stop'],
    ['already read', { ...receipt, firstUnread: null }, latest, 'stop'],
    ['manual unread mark', { ...receipt, firstUnread: { type: 'threadStart' } }, latest, 'stop'],
  ] as const)('checks the latest turn against the receipt and never retries a conflict (%s)', async (_, readState, turn, outcome) => {
    const h = await create();
    mockNative.requestOverride = (process, rpc) => {
      if (rpc.method === 'thread/read') process.respond(rpc.id, { thread: { id: 'thread' }, readState });
      else if (rpc.method === 'thread/turns/list') process.respond(rpc.id, { data: [turn] });
      else if (rpc.method === 'thread/readState/update' && outcome === 'conflict') {
        const error = { code: -32600, message: 'read state changed', data: { reason: 'readStateConflict' } };
        process.stdout.write(`${JSON.stringify({ id: rpc.id, error })}\n`);
      } else if (rpc.method === 'thread/readState/update') {
        process.respond(rpc.id, { readState: { firstUnread: null, revision: 'next' } });
      } else return false;
      return true;
    };
    const update = h.services.markReplyRead!({ sessionId: 'thread' }, 'seen');
    const failure = await update.catch((error: Error) => error.message);
    expect(failure).toBe(outcome === 'conflict' ? 'read state changed' : undefined);
    const requests = mockNative.processes.flatMap(process => process.requests).filter(rpc => rpc.method.startsWith('thread/'));
    expect(requests.map(({ method, params }) => [method, params])).toEqual([
      ['thread/read', { threadId: 'thread', includeTurns: false }],
      ...(outcome !== 'stop' ? [['thread/turns/list', { threadId: 'thread', sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' }]] : []),
      ...(outcome === 'read' || outcome === 'conflict' ? [['thread/readState/update', { threadId: 'thread', expectedRevision: 'opaque', operation: { type: 'read' } }]] : []),
    ]);
  });
});
