import { TOOL_CLAUDIAN_LIST_PROFILES } from '@/core/tools/toolNames';

export const DELEGATION_GUIDANCE = `When session tools are available, prefer Claudian sessions for delegation so the user can see, steer and resume the work. Reserve native subagents, if any, for quick lookups and operations that require them.

When delegating, honor explicit profile or model requests. Otherwise check \`${TOOL_CLAUDIAN_LIST_PROFILES}\` and choose the most specific available match by description. If none fits, use the delegation fallback without asking the user to pick a model.`;

export const SCHEDULING_GUIDANCE = 'Use Claudian’s scheduler by default. Use the harness’s scheduler, if any, only when the user explicitly requests it. Use a delayed agent message for a wait you initiate yourself.';
