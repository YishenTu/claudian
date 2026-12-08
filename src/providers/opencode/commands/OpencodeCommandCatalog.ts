import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';

export class OpencodeCommandCatalog extends RuntimeCommandCatalog {
  constructor() {
    super({
      dropdownConfig: {
        // Discovery chains internal step bounds with fallbacks.
        discoveryTimeoutMs: 'provider-owned',
        providerId: 'opencode',
        refreshOnOpen: true,
        triggerChars: ['/'],
      },
    });
  }
}
