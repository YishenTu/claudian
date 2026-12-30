// @test-ci {"native":true}
import { hasNativeWSL } from '@test/helpers/WSLNativeTarget';
import { createWSLDistroFixture } from '@test/helpers/WSLProcessFixture';

import {
  invalidateWSLMachineFacts,
  resolveExecutionTarget,
  resolveExecutionTargetAsync,
} from '@/core/process/execution-target/ExecutionTargetResolver';

const options = { hostPlatform: 'win32' as const, settings: { installationMethod: 'wsl' as const, wslDistroOverride: '' } };
const expected = { method: 'wsl', platformFamily: 'unix', platformOs: 'linux', distroName: 'My Ubuntu' };

it.skipIf(process.platform === 'win32')('discovers the default distro through real sync and async process boundaries and tolerates command failure', async () => {
  const fixture = await createWSLDistroFixture(Buffer.from('\uFEFF  NAME  STATE  VERSION\r\n* My Ubuntu  Running  2\r\n', 'utf16le'));
  await fixture.fail();
  expect(resolveExecutionTarget(options)).toEqual({ ...expected, distroName: undefined });
  expect(await resolveExecutionTargetAsync(options)).toEqual({ ...expected, distroName: undefined });
  await fixture.succeed();
  expect(resolveExecutionTarget(options)).toEqual(expected);
  invalidateWSLMachineFacts();
  expect(await resolveExecutionTargetAsync(options)).toEqual(expected);
});

it.skipIf(process.platform === 'win32')('runs one list command for every caller until invalidated, retrying only failures', async () => {
  const fixture = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
  await fixture.fail();
  resolveExecutionTarget(options);
  await resolveExecutionTargetAsync(options);
  expect(await fixture.invocations()).toBe(2);

  await fixture.succeed();
  // Concurrent asynchronous callers share the one in-flight command; later synchronous callers reuse its answer.
  const targets = await Promise.all([resolveExecutionTargetAsync(options), resolveExecutionTargetAsync(options)]);
  expect(targets.map(target => target.distroName)).toEqual(['Ubuntu', 'Ubuntu']);
  expect(resolveExecutionTarget(options).distroName).toBe('Ubuntu');
  expect((await resolveExecutionTargetAsync(options)).distroName).toBe('Ubuntu');
  expect(await fixture.invocations()).toBe(3);

  // `wsl --set-default` outside Claudian is seen after invalidation, not before.
  await fixture.setOutput(Buffer.from('* Fedora  Running  2', 'utf16le'));
  expect(resolveExecutionTarget(options).distroName).toBe('Ubuntu');
  invalidateWSLMachineFacts();
  expect(resolveExecutionTarget(options).distroName).toBe('Fedora');
  expect((await resolveExecutionTargetAsync(options)).distroName).toBe('Fedora');
  expect(await fixture.invocations()).toBe(4);
});

it.skipIf(process.platform === 'win32')('does not let a probe superseded by invalidation answer later lookups', async () => {
  const fixture = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
  await fixture.hold();
  const stale = resolveExecutionTargetAsync(options);
  invalidateWSLMachineFacts();
  await fixture.release();
  expect((await stale).distroName).toBe('Ubuntu');
  await fixture.setOutput(Buffer.from('* Fedora  Running  2', 'utf16le'));
  expect(resolveExecutionTarget(options).distroName).toBe('Fedora');
});

it.skipIf(process.platform === 'win32')('bounds synchronous distro discovery before a late list response', async () => {
  const fixture = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
  await fixture.delay(6_000);
  expect(resolveExecutionTarget({
    hostPlatform: 'win32', settings: { installationMethod: 'wsl', wslDistroOverride: '' },
  }).distroName).toBeUndefined();
});

it.skipIf(process.platform === 'win32')('distinguishes missing WSL discovery from a failed native launch in required CI', async () => {
  const fixture = await createWSLDistroFixture(Buffer.from('* Ubuntu  Running  2', 'utf16le'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    await fixture.fail();
    vi.stubEnv('CLAUDIAN_REQUIRE_WSL', '1');
    expect(hasNativeWSL).toThrow(/default distro/);

    // This fixture supports listing distros, but rejects execution commands.
    await fixture.succeed();
    expect(hasNativeWSL).toThrow(/\/bin\/true/);
    vi.stubEnv('CLAUDIAN_REQUIRE_WSL', undefined);
    expect(hasNativeWSL()).toBe(false);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});
