import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';

export class PiCommandCatalog extends RuntimeCommandCatalog {
  constructor() {
    super({
      dropdownConfig: {
        // Discovery chains internal step bounds with fallbacks.
        discoveryTimeoutMs: 'provider-owned',
        providerId: 'pi',
        triggerChars: ['/'],
      },
    });
  }
}
