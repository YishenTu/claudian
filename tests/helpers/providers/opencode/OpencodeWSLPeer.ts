import { spawn as spawnProcess } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';

import type { createWindowsHostFS } from '@test/helpers/WindowsHostFS';
import type { WSLProcessFixture, WSLProcessRequest } from '@test/helpers/WSLProcessFixture';

export type OpencodeWSLPeerLaunch = Pick<WSLProcessRequest, 'cwd' | 'env'>;

/** OpenCode owns the native protocol peer; WSLProcessFixture owns the OS launch projection. */
export function routeOpencodeWSLPeer(native: WSLProcessFixture, cli: { command: string; peer: string }, files: ReturnType<typeof createWindowsHostFS>) {
  const launches: OpencodeWSLPeerLaunch[] = [];
  native.execute = request => {
    const local = (linux: string) => files.local(files.fromLinux(linux, request.distro));
    if (request.executable === '/bin/mkdir') {
      const directory = local(request.argv.at(-1)!);
      mkdirSync(local('/tmp'), { recursive: true });
      return spawnProcess('/bin/mkdir', [...request.argv.slice(0, -1), directory], { stdio: request.options.stdio });
    }
    if (request.executable !== cli.command || request.argv[0] !== 'serve') return undefined;
    launches.push(request);
    const config = request.env.OPENCODE_CONFIG!;
    let file = local(config);
    if (config.startsWith('/mnt/')) {
      // WSL2 sees the initial file on a Windows drive but misses host-side change notifications.
      file = path.join(path.dirname(cli.peer), 'startup.json');
      copyFileSync(local(config), file);
    }
    return spawnProcess(process.execPath, [cli.peer, ...request.argv], {
      cwd: request.cwd, env: { ...request.env, OPENCODE_CONFIG: file }, stdio: request.options.stdio,
    });
  };
  return launches;
}
