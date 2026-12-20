import { normalizeProviderCommandDiscoveryItems } from '@/core/providers/commands/ProviderCommandDiscoveryResult';
import type { ProviderCommandLoader } from '@/core/providers/types';
import { isRecord } from '@/utils/plainData';

import { readDeepSeekSkills } from '../commands/DeepSeekCommandCatalog';
import { readDeepSeekProjection } from '../history/DeepSeekJournal';
import type { DeepSeekReader } from '../remote/DeepSeekRemoteClient';
import { isSameDeepSeekHome } from '../runtime/DeepSeekHome';
import type { DeepSeekHost } from '../runtime/DeepSeekHost';
import { getDeepSeekProviderSettings } from '../settings';
import { decodeDeepSeekState, isDeepSeekAuxiliaryPreset, isDeepSeekPreset } from '../types';

const REQUIRES_SESSION = { status: 'requires-session', message: 'Send a message to load DeepSeek commands and skills for this conversation.' } as const;
/** Saved roots inspected when a blank tab looks for a catalog with its vault. */
const CATALOG_CANDIDATES = 20;

/**
 * Native skills are keyed by session cwd and preset, and `skills/list` reads saved sessions without
 * activating them. Commands need a live Agent, so `/compact` joins once the conversation binds.
 */
export function createDeepSeekCommandLoader(deepseek: DeepSeekHost): ProviderCommandLoader {
  return {
    getCacheFingerprint: settings => `deepseek:commands:${getDeepSeekProviderSettings(settings).enabled}`,
    isAvailable: settings => getDeepSeekProviderSettings(settings).enabled,
    async loadCommands({ allowIsolatedMetadataCreation, conversation, plugin, readyCommandSnapshot, signal }) {
      signal?.throwIfAborted();
      if (readyCommandSnapshot) return normalizeProviderCommandDiscoveryItems(readyCommandSnapshot);
      const cwd = plugin.workingDirectory;
      if (!allowIsolatedMetadataCreation || !cwd) return REQUIRES_SESSION;
      try {
        const saved = decodeDeepSeekState(conversation?.providerState);
        const skills = await deepseek.read(async (reader, home, execution) => {
          const own = saved && !isSameDeepSeekHome(saved.home, home, execution?.target.platformOs === 'linux' ? 'linux' : undefined) ? undefined : conversation?.sessionId ?? saved?.pendingFork?.sessionId;
          const sessionId = own ?? await findCatalogSession(reader, execution?.targetCwd ?? cwd);
          return sessionId ? readDeepSeekSkills(reader, sessionId) : undefined;
        }, signal);
        return skills ? normalizeProviderCommandDiscoveryItems(skills) : REQUIRES_SESSION;
      } catch {
        signal?.throwIfAborted();
        return { status: 'error', message: 'Could not load DeepSeek skills.', retryable: true };
      }
    },
  };
}

async function findCatalogSession(reader: DeepSeekReader, cwd: string): Promise<string | undefined> {
  const listed = await reader.call('session/list', { _request: {} });
  if (!isRecord(listed) || !Array.isArray(listed.items)) throw new Error('Malformed DeepSeek session roster.');
  const roots = listed.items.filter(isRecord)
    // Native serves no preset or cursor for a log in a format older than any Claudian session.
    .filter(row => typeof row.sessionId === 'string' && row.cwd === cwd && row.origin !== 'subagent' && row.formatStatus !== 'migration-required')
    .sort((left, right) => Number(right.updatedAt) - Number(left.updatedAt))
    .slice(0, CATALOG_CANDIDATES);
  for (const row of roots) {
    const sessionId = row.sessionId as string;
    // Both chat preset ids mount the same skill catalog; auxiliary presets mount none.
    const preset = (await readDeepSeekProjection(reader, sessionId)).values.agentPreset;
    if (isDeepSeekPreset(preset) && !isDeepSeekAuxiliaryPreset(preset)) return sessionId;
  }
  return undefined;
}
