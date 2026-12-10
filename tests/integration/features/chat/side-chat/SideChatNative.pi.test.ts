// @test-ci {"inputs":["tests/fixtures/providers/pi/**"]}
import '@/providers';

const actualModule0 = (await vi.importActual<{ default: typeof spawn }>('cross-spawn')).default;
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));
import { createForkTestEnvironment, type ForkTestEnvironment } from '@test/helpers/features/chat/ProviderForkTestHarness';
import spawn from 'cross-spawn';

import { PiExecutionBackend } from '@/providers/pi/execution/PiExecutionBackend';

import { traceSideChild } from './SideChatNativeTracer';


async function readRecords(file: string) {
  return (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}

async function createNativePi(env: ForkTestEnvironment) {
  const sourceFile = path.join(env.root, 'source.jsonl');
  await fs.writeFile(sourceFile, JSON.stringify({ cwd: env.root, id: 'pi-source', type: 'session', version: 3 }) + '\n');
  const realSpawn = actualModule0;
  vi.mocked(spawn).mockImplementation((_command, args = [], options = {}) => realSpawn(
    process.execPath,
    [path.resolve('tests/fixtures/providers/pi/PiSessionProcess.mjs'), ...args],
    { ...options, env: { ...options.env, CLAUDIAN_TEST_PI_MISMATCH: '0', CLAUDIAN_TEST_PI_ROOT: env.root } },
  ));
  return {
    backend: new PiExecutionBackend(env.host.getRuntimeHost('pi')),
    contexts: () => readRecords(path.join(env.root, 'contexts.jsonl')),
    sourceFile,
  };
}

describe('Pi side-chat native child', () => {
  let env: ForkTestEnvironment;
  beforeEach(async () => { env = await createForkTestEnvironment(); });
  afterEach(async () => { await env.dispose(); vi.mocked(spawn).mockReset(); });

  it('forks the parent natively and sends only the side chat input', async () => {
    const native = await createNativePi(env);
    const source = await env.open(native.backend);
    const checkpoint = await env.send(source, 'Remember A');
    await env.send(source, 'Remember A2');
    const filesBefore = await fs.readdir(env.root);
    const sourceBytes = await fs.readFile(native.sourceFile, 'utf8');
    const conversationsBefore = env.repository.list().map(conversation => conversation.id);

    const child = await traceSideChild(env, source, checkpoint, native.backend);
    expect(await child!.send('Also remember B')).toMatchObject({ terminal: 'turn_completed' });
    const forkFiles = (await fs.readdir(env.root)).filter(name => !filesBefore.includes(name));
    expect(forkFiles).toEqual([expect.stringMatching(/\.jsonl$/)]);
    const forkFile = path.join(env.root, forkFiles[0]);
    // The child runs on its own native file, inheriting the source up to the checkpoint only.
    expect((await native.contexts()).at(-1)).toEqual({ file: forkFile, ids: ['pi-user-1', 'pi-assistant-1'] });
    const userPrompts = async () => (await readRecords(forkFile))
      .filter(record => record.message?.role === 'user')
      .map(record => record.message.content);
    expect(await userPrompts()).toEqual(['Remember A', 'Also remember B']);

    // A changed tool profile needs a new process, which resumes the fork file rather than the source.
    expect(await child!.send('Use A and B', { kind: 'read-only' })).toMatchObject({ terminal: 'turn_completed' });
    expect((await native.contexts()).at(-1)).toEqual({
      file: forkFile, ids: ['pi-user-1', 'pi-assistant-1', 'pi-user-3', 'pi-assistant-3'],
    });
    expect(await userPrompts()).toEqual(['Remember A', 'Also remember B', 'Use A and B']);
    expect(await fs.readFile(native.sourceFile, 'utf8')).toBe(sourceBytes);
    expect(env.repository.list().map(conversation => conversation.id)).toEqual(conversationsBefore);

    await env.send(source, 'Continue main');
    expect((await native.contexts()).at(-1)).toEqual({
      file: native.sourceFile,
      ids: ['pi-user-1', 'pi-assistant-1', 'pi-user-2', 'pi-assistant-2'],
    });
    await child!.dispose();
  });

  it('fails without sending when the native source checkpoint disappears', async () => {
    const native = await createNativePi(env);
    const source = await env.open(native.backend);
    const checkpoint = await env.send(source, 'Remember A');
    const [header] = await readRecords(native.sourceFile);
    const contextsBefore = await native.contexts();
    const child = await traceSideChild(env, source, checkpoint, native.backend, {
      beforeStart: async () => { await fs.writeFile(native.sourceFile, JSON.stringify(header) + '\n'); },
    });
    const filesBefore = await fs.readdir(env.root);
    const turn = await child!.send('Continue from the capture');
    expect(turn).toMatchObject({ accepted: false, terminal: 'execution_error', errorMessage: expect.stringContaining('Pi fork checkpoint not found') });
    expect(await native.contexts()).toEqual(contextsBefore);
    expect(await fs.readdir(env.root)).toEqual(filesBefore);
    expect(await readRecords(native.sourceFile)).toEqual([header]);
    await child!.dispose();
  });
});
