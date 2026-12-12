// @test-ci {"inputs":["tests/fixtures/providers/grok/runtime/models-list.json","tests/fixtures/providers/grok/runtime/models-list-byok.json","tests/fixtures/providers/grok/runtime/GrokModelCatalogProcess.mjs"]}
import { ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import spawn from 'cross-spawn';

import { GrokModelDiscoveryService, SpawnGrokCatalogCommandRunner } from '@/providers/grok/runtime/GrokModelDiscoveryService';

const fixture = path.resolve('tests/fixtures/providers/grok/runtime/GrokModelCatalogProcess.mjs');
let children: ChildProcess[];
let onWaiting: (() => void) | undefined;

async function makeService(scenario = '', timeoutMs = 2_000): Promise<GrokModelDiscoveryService> {
  const host = (await createProviderHostFixture({ settings: {
      providerConfigs: { grok: {
        enabled: true,
        environmentVariables: `GROK_CATALOG_SCENARIO=${scenario}`,
      } },
    }, overrides: { workingDirectory: process.cwd(), getResolvedProviderCliPath: async () => 'fixture-grok' } })).host;
  return new GrokModelDiscoveryService(host.getRuntimeHost('grok'), { modelCommandTimeoutMs: timeoutMs });
}

beforeEach(() => {
  children = [];
  onWaiting = undefined;
  vi.mocked(spawn).mockImplementation((_command, args, options) => {
    const child = nodeSpawn(process.execPath, [fixture, ...(args ?? [])], options ?? {});
    children.push(child);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('fixture/waiting')) onWaiting?.();
    });
    return child;
  });
});

afterEach(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  vi.mocked(spawn).mockReset();
});

function expectProcessesClosed(): void {
  expect(children.length).toBeGreaterThan(0);
  expect(children.every(child => child.exitCode !== null || child.signalCode !== null)).toBe(true);
}

it('discovers distinct native effort menus without a chat session and closes the process', async () => {
  const result = await (await makeService()).discoverCatalog();

  expect(result).toMatchObject({
    kind: 'completed',
    defaultModelId: 'grok-4.6',
    models: [
      expect.objectContaining({
        rawId: 'grok-4.6', displayName: 'Grok 4.6', defaultReasoningEffort: 'high',
        reasoningMetadataResolved: true,
        supportsReasoning: true,
        reasoningEfforts: [
          expect.objectContaining({ value: 'xhigh', label: 'Extra High Effort' }),
          expect.objectContaining({ value: 'high', label: 'High Effort' }),
          expect.objectContaining({ value: 'medium', label: 'Medium Effort' }),
          expect.objectContaining({ value: 'low', label: 'Low Effort' }),
        ],
      }),
      expect.objectContaining({
        rawId: 'grok-4.5', defaultReasoningEffort: 'high', reasoningMetadataResolved: true,
        reasoningEfforts: [
          expect.objectContaining({ value: 'high' }),
          expect.objectContaining({ value: 'medium' }),
          expect.objectContaining({ value: 'low' }),
        ],
      }),
    ],
  });
  expectProcessesClosed();
});

it.each(['unsupported', 'malformed', 'extension-error'])(
  'falls back to CLI model discovery after %s and closes both processes', async scenario => {
    const result = await (await makeService(scenario)).discoverCatalog();

    expect(result).toMatchObject({
      kind: 'completed', defaultModelId: 'legacy-model',
      models: [{ rawId: 'legacy-model', reasoningEfforts: [] }],
    });
    expect(JSON.stringify(result)).not.toContain('private provider diagnostic');
    expectProcessesClosed();
  },
);

it('terminates an oversized catalog once even when more output arrives before close', async () => {
  const stdout = new PassThrough();
  const kill = vi.fn(() => true);
  const child = Object.assign(new ChildProcess(), { stdout, kill });
  vi.mocked(spawn).mockReturnValueOnce(child);
  const result = new SpawnGrokCatalogCommandRunner().run({
    command: 'fixture-grok', args: ['models'], cwd: process.cwd(), env: {}, timeoutMs: 2_000,
  });

  stdout.write(Buffer.alloc(512 * 1024 + 1));
  expect(kill).toHaveBeenCalledWith('SIGKILL');
  stdout.end('trailing output');
  child.emit('close', null, 'SIGKILL');
  await expect(result).resolves.toEqual({ exitCode: null, stdout: '', termination: 'output-limit' });
  expect(kill).toHaveBeenCalledTimes(1);
});

it('preserves an authoritative empty catalog', async () => {
  expect(await (await makeService('empty')).discoverCatalog()).toMatchObject({
    kind: 'completed', models: [],
  });
  expectProcessesClosed();
});

it.each(['hang-initialize', 'hang-list'])(
  'cancels %s without falling back and closes the process', async scenario => {
    const controller = new AbortController();
    onWaiting = () => controller.abort();

    expect(await (await makeService(scenario)).discoverCatalog(controller.signal)).toMatchObject({
      kind: 'completed', models: [], diagnostics: 'Grok Build models command was cancelled',
    });
    expectProcessesClosed();
  },
);

it.each(['hang-initialize', 'hang-list'])(
  'times out %s, closes the process, and uses the legacy catalog', async scenario => {
    expect(await (await makeService(scenario, 200)).discoverCatalog()).toMatchObject({
      kind: 'completed', models: [{ rawId: 'legacy-model' }],
    });
    expectProcessesClosed();
  },
);

it('distinguishes configurable Grok 4.7 reasoning from non-reasoning API-key models', async () => {
  expect(await (await makeService('byok')).discoverCatalog()).toMatchObject({
    kind: 'completed',
    models: [
      { rawId: 'grok-4.20-0309-non-reasoning', reasoningMetadataResolved: true, reasoningEfforts: [], supportsReasoning: false },
      {
        rawId: 'grok-4.7', reasoningMetadataResolved: true, defaultReasoningEffort: 'high',
        reasoningEfforts: [
          expect.objectContaining({ value: 'low' }),
          expect.objectContaining({ value: 'medium' }),
          expect.objectContaining({ value: 'high' }),
          expect.objectContaining({ value: 'xhigh' }),
        ],
      },
    ],
  });
  expectProcessesClosed();
});
