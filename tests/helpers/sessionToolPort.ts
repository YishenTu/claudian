import type { ProviderSessionToolPort } from '@/core/execution';

function unexpected(): never {
  throw new Error('Unexpected session tool call');
}

/** Override just the operations the native peer should reach. */
export const unconfiguredSessionTools: ProviderSessionToolPort = {
  list: unexpected, listProfiles: unexpected, read: unexpected, send: unexpected, create: unexpected,
  listTasks: unexpected, manageTask: unexpected, context: unexpected, inbox: unexpected,
};
