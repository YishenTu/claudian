import { spawnInputFacts } from '../../core/providers/spawnInputFacts';
import type { ProviderManagedSubagentAdapter } from '../../core/providers/types';
import { TOOL_SUBAGENT } from '../../core/tools/toolNames';

export const opencodeSubagentAdapter: ProviderManagedSubagentAdapter = {
  protocol: 'managed-agent',
  isOutputTool() {
    return false;
  },
  isSpawnTool(name) {
    return name === TOOL_SUBAGENT;
  },
  // Normalization stores the native `agent` as `subagent_type`.
  describeSpawn(toolCall) {
    return spawnInputFacts(toolCall.input, ['subagent_type']);
  },
};
