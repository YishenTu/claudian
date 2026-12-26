import { WSLProcessFixture } from '@test/helpers/WSLProcessFixture';
import spawn from 'cross-spawn';

import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import { LoopbackSessionToolServer } from '@/core/session-tools/LoopbackSessionToolServer';
import { CodexSessionToolServer } from '@/providers/codex/runtime/CodexSessionToolServer';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let endpoint: LoopbackSessionToolServer;

beforeEach(() => {
  endpoint = new LoopbackSessionToolServer();
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  vi.stubEnv('SystemRoot', 'C:\\Windows');
  vi.mocked(spawn).mockImplementation(new WSLProcessFixture().spawn);
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  await endpoint.close();
});

const wslLaunch = () => buildTargetLaunchSpec({
  target: { method: 'wsl', platformFamily: 'unix', platformOs: 'linux', distroName: 'Ubuntu' },
  hostCwd: 'C:\\vault', command: 'codex', args: ['app-server'], env: {},
});

it('reaches the host from a WSL thread through the Windows relay, with the route only in its environment', async () => {
  const server = new CodexSessionToolServer(endpoint, async () => ({ isError: false, text: '' }));
  const { mcp_servers: servers } = await server.threadConfig(wslLaunch()) as { mcp_servers: Record<string, { env: Record<string, string> }> };
  const { env, ...entry } = servers.claudian_sessions;
  expect(entry).toMatchObject({ command: '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', env_vars: ['WSL_INTEROP'] });
  expect(entry).not.toHaveProperty('url');
  expect(env.CLAUDIAN_SESSION_TOOL_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(env.CLAUDIAN_SESSION_TOOL_ROUTE).not.toBe('');
  expect(JSON.stringify(entry)).not.toContain(env.CLAUDIAN_SESSION_TOOL_ROUTE);
  server.dispose();
});

it('stops waiting for a relay that Codex never reports, and does not wait for it again', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const server = new CodexSessionToolServer(endpoint, async () => ({ isError: false, text: '' }));
  await server.threadConfig(wslLaunch());
  const { signal } = new AbortController();
  const waited = server.waitForRelay(signal);
  deadline.abort();
  await waited;
  timeout.mockReturnValue(new AbortController().signal);
  await server.waitForRelay(signal);
  expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
  timeout.mockRestore();
  server.dispose();
});
