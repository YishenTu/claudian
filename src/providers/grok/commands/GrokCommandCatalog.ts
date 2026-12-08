import { RuntimeCommandCatalog } from '@/core/providers/commands/RuntimeCommandCatalog';

export class GrokCommandCatalog extends RuntimeCommandCatalog {
  constructor() {
    super({
      dropdownConfig: {
        providerId: 'grok',
        triggerChars: ['/'],
      },
    });
  }
}
