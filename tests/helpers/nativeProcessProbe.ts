import type { MockInstance } from 'vitest';

import * as ProcessProbe from '@/core/process/ProcessProbe';

/**
 * Importing this module keeps probes real but raises their default deadline to 30 seconds, under the shared test
 * timeout. Windows CI can stall process starts past the production default, which these suites do not test.
 * Explicit probe deadlines still apply.
 */
const runProcessProbe = ProcessProbe.runProcessProbe;
let probe: MockInstance;
beforeEach(() => {
  probe = vi.spyOn(ProcessProbe, 'runProcessProbe').mockImplementation((options, timeoutMs = 30_000) => runProcessProbe(options, timeoutMs));
});
afterEach(() => probe.mockRestore());
