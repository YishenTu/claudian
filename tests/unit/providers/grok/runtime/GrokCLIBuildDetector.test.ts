import { GROK_LEGACY_VERSION, GROK_UNIFIED_VERSION } from '@test/helpers/providers/grok/GrokVersionRunner';

import { parseGrokCLIBuild } from '@/providers/grok/runtime/GrokCLIBuildDetector';

describe('parseGrokCLIBuild', () => {
  it.each([
    ['Grok Build unified', GROK_UNIFIED_VERSION, 'unified'],
    ['Grok 1.x', GROK_LEGACY_VERSION, 'legacy'],
    ['a version after a notice', `A new version of grok is available.\r\n${GROK_UNIFIED_VERSION}`, 'unified'],
    ['output without a version', 'command not found: grok\n', null],
    ['nothing', '', null],
  ])('reads %s', (_label, output, build) => {
    expect(parseGrokCLIBuild(output)).toBe(build);
  });
});
