import { Socket } from 'node:net';

import { onTestFinished } from 'vitest';

// Linux can announce readiness before Windows starts forwarding the loopback port.
export function refuseFirstWSLConnection() {
  const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementationOnce(function (this: Socket) {
    this.destroy(Object.assign(new Error('WSL port is not forwarded yet'), { code: 'ECONNREFUSED' }));
    return this;
  });
  onTestFinished(() => connect.mockRestore());
}
