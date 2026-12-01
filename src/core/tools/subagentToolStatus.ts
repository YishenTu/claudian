import type { SubagentInfo, ToolCallInfo } from '@/core/types';

/** The status of the call that ran an agent: a stopped agent's call did not complete. */
export function subagentToolStatus(status: SubagentInfo['status']): ToolCallInfo['status'] {
  return status === 'cancelled' ? 'error' : status;
}
