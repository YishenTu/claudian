/**
 * `_kiro/mcp/status` is a kiro-cli extension notification. kiro-cli 3.9.0 sends it repeatedly while
 * it connects the MCP servers configured in `~/.kiro/settings/mcp.json`, with the full server list:
 * `{ sessionId, servers: [{ name, status, failedAuthorization?, authorizationUrl?, ... }] }`.
 * A server that needs an OAuth sign-in reports `failedAuthorization: true` and the URL that signs in
 * for this kiro-cli process; its redirect targets a localhost port the process owns, so each process
 * asks again and the URL only works while that process runs.
 */
export const KIRO_MCP_STATUS_METHOD = '_kiro/mcp/status';

export interface KiroMCPServerAuthorization {
  readonly server: string;
  /** The sign-in URL while the server waits for one; null once it no longer needs a sign-in. */
  readonly authorizationUrl: string | null;
}

export interface KiroMCPStatus {
  readonly sessionId: string | null;
  readonly servers: readonly KiroMCPServerAuthorization[];
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Only an https URL becomes a link the user can open from the chat. */
function readHTTPSURL(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

export function parseKiroMCPStatus(params: unknown): KiroMCPStatus | null {
  const record = readRecord(params);
  if (!record || !Array.isArray(record.servers)) return null;
  const servers = record.servers.flatMap((value): KiroMCPServerAuthorization[] => {
    const server = readRecord(value);
    const name = typeof server?.name === 'string' ? server.name : '';
    if (!server || !name) return [];
    const authorizationUrl = server.failedAuthorization === true ? readHTTPSURL(server.authorizationUrl) : null;
    return [{ server: name, authorizationUrl }];
  });
  return { sessionId: typeof record.sessionId === 'string' ? record.sessionId : null, servers };
}
