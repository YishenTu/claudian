import type { ProviderSessionToolPort } from '@/core/execution';
import { invokeSessionTool, type SessionToolInvocation } from '@/core/session-tools/invokeSessionTool';
import { isSessionTool, SESSION_TOOLS, TOOL_CLAUDIAN_LIST_TASKS, TOOL_CLAUDIAN_MANAGE_TASK } from '@/core/tools/toolNames';

import type { DynamicToolCallParams, DynamicToolCallResponse } from './codexAppServerTypes';
import type { CodexDynamicToolRegistration } from './CodexDynamicToolRegistry';

export const CODEX_SESSION_TOOL_NAMESPACE = 'claudian_sessions';

export function isCodexSessionTool(namespace: string | null | undefined, name: string): boolean {
  return namespace === CODEX_SESSION_TOOL_NAMESPACE && isSessionTool(name);
}

export async function invokeCodexSessionTool(
  params: DynamicToolCallParams,
  invocation: SessionToolInvocation,
): Promise<DynamicToolCallResponse> {
  const result = await invokeSessionTool(params.tool, params.arguments, invocation);
  return { success: !result.isError, contentItems: [{ type: 'inputText', text: result.text }] };
}

/** Answers threads that started before session tools moved to MCP and still carry them as dynamic tools. */
export function createCodexSessionTools(port: ProviderSessionToolPort): CodexDynamicToolRegistration[] {
  return [...SESSION_TOOLS, TOOL_CLAUDIAN_LIST_TASKS, TOOL_CLAUDIAN_MANAGE_TASK].map(name => ({
    includeInThreadStart: false,
    namespace: CODEX_SESSION_TOOL_NAMESPACE,
    tool: { name },
    handler: (params, context) => invokeCodexSessionTool(params, { ...context, port }),
  }));
}
