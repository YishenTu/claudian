import { WSLProcessFixture } from '@test/helpers/WSLProcessFixture';
import spawn from 'cross-spawn';

import { buildTargetLaunchSpec } from '@/core/process/execution-target/TargetLaunchSpec';
import { LoopbackSessionToolServer } from '@/core/session-tools/LoopbackSessionToolServer';
import { CodexSessionToolServer } from '@/providers/codex/runtime/CodexSessionToolServer';

vi.mock('cross-spawn', () => ({ default: vi.fn() }));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const endpoint = new LoopbackSessionToolServer();

beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  vi.stubEnv('SystemRoot', 'C:\\Windows');
  vi.mocked(spawn).mockImplementation(new WSLProcessFixture().spawn);
});
afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  await endpoint.close();
});

it('reaches the host from a WSL thread through the Windows relay, with the route only in its environment', async () => {
  const server = new CodexSessionToolServer(endpoint, async () => ({ isError: false, text: '' }));
  const launch = buildTargetLaunchSpec({
    target: { method: 'wsl', platformFamily: 'unix', platformOs: 'linux', distroName: 'Ubuntu' },
    hostCwd: 'C:\\vault', command: 'codex', args: ['app-server'], env: {},
  });
  const { mcp_servers: servers } = await server.threadConfig(launch) as { mcp_servers: Record<string, { env: Record<string, string> }> };
  const { env, ...entry } = servers.claudian_sessions;
  expect(entry).toMatchObject({ command: '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', env_vars: ['WSL_INTEROP'] });
  expect(entry).not.toHaveProperty('url');
  expect(env.CLAUDIAN_SESSION_TOOL_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  expect(env.CLAUDIAN_SESSION_TOOL_ROUTE).not.toBe('');
  expect(JSON.stringify(entry)).not.toContain(env.CLAUDIAN_SESSION_TOOL_ROUTE);
  server.dispose();
});
