import { getEnhancedPath, parseEnvironmentVariables } from '@/core/process/env';
import type { ExecutionTarget } from '@/core/process/execution-target/types';

/** Builds a launch environment from the shared plus OpenCode-scoped environment text. */
export function buildOpencodeRuntimeEnv(
  environmentText: string,
  cliPath: string,
  inheritedEnvironment: NodeJS.ProcessEnv = process.env,
  target?: ExecutionTarget,
): NodeJS.ProcessEnv {
  const envVars = parseEnvironmentVariables(environmentText);
  return {
    ...process.env,
    ...inheritedEnvironment,
    ...envVars,
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: 'true',
    ...(target?.method === 'wsl' ? {} : { PATH: getEnhancedPath(envVars.PATH ?? (inheritedEnvironment.PATH !== process.env.PATH ? inheritedEnvironment.PATH : undefined), cliPath || undefined) }),
  };
}
