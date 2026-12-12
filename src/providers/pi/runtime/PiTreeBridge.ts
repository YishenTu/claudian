import { randomUUID } from 'node:crypto';

import { stringifyUnknown } from '@/utils/stringify';

import { type PiRPCRecord, PiRPCResponseError, type PiRPCTransport } from './PiRPCTransport';

export const PI_TREE_COMMAND = 'claudian-tree';
const STATUS_PREFIX = 'claudian-tree:';

/** Embedded extension; exceptional leaf restoration uses the hosting Pi SDK. */
export const PI_TREE_EXTENSION_SOURCE = String.raw`
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

// Pi keeps a relative sessionDir relative to its real working directory; Claudian holds absolute paths.
const canonical = file => {
  if (!file) return file;
  const full = resolve(file);
  try { return join(realpathSync(dirname(full)), basename(full)); } catch { return full; }
};
// Reports the session file as Claudian names it when both name the same file.
const reportedFile = (file, request) => canonical(file) === canonical(request.sessionFile) ? request.sessionFile : file;

export default function (pi) {
  let activeRequest;
  pi.registerCommand('claudian-tree', {
    description: 'Internal Claudian conversation navigation',
    handler: async (args, ctx) => {
      let request;
      // A failed restore needs a reload once the native anchor is on disk.
      let reloadContext;
      try {
        request = JSON.parse(args);
        if (typeof request.id !== 'string') return;
        if (activeRequest || (request.operation !== 'inspect' && !ctx.isIdle())) throw new Error('Pi is busy');
        activeRequest = request;
        const manager = ctx.sessionManager;
        if (manager.getSessionId() !== request.sessionId || canonical(manager.getSessionFile()) !== canonical(request.sessionFile)) {
          throw new Error('Pi session changed before tree navigation');
        }
        if (request.operation !== 'inspect') {
          const entry = manager.getEntry(request.targetId);
          if (!entry) throw new Error('Pi branch entry is missing');
          const before = entry.type === 'custom_message' || (entry.type === 'message' && entry.message.role === 'user');
          const expected = before ? entry.parentId : entry.id;
          if (request.operation === 'restore' && manager.getLeafId() === request.leafId) {
            // Preserve an incomplete turn at a directly navigable, context-free entry.
            if (before && entry.id === request.leafId) pi.appendEntry('claudian-tree-anchor');
          } else {
            if (request.operation === 'restore' && expected !== request.leafId) {
              if (!before || request.leafId !== entry.id) throw new Error('Invalid Pi branch position');
              // navigateTree(user) selects its parent. A native metadata child preserves
              // this incomplete branch without adding a message to model context.
              const { SessionManager } = await import('@earendil-works/pi-coding-agent');
              const disk = SessionManager.open(request.sessionFile);
              if (disk.getSessionId() !== request.sessionId || !disk.getEntry(entry.id)) {
                throw new Error('Pi session changed before branch restoration');
              }
              disk.branch(entry.id);
              const anchorId = disk.appendCustomEntry('claudian-tree-anchor');
              reloadContext = ctx;
              const result = await ctx.switchSession(request.sessionFile, {
                withSession: async fresh => {
                  reloadContext = fresh;
                  if (fresh.sessionManager.getLeafId() !== anchorId) {
                    const navigation = await fresh.navigateTree(anchorId, { summarize: false });
                    if (navigation.cancelled || fresh.sessionManager.getLeafId() !== anchorId) {
                      throw new Error('Pi branch restoration was interrupted');
                    }
                  }
                  fresh.ui.setStatus('claudian-tree:' + request.id, JSON.stringify({
                    cancelled: false, leafId: anchorId,
                    sessionId: fresh.sessionManager.getSessionId(), sessionFile: reportedFile(fresh.sessionManager.getSessionFile(), request)
                  }));
                }
              });
              if (result.cancelled) ctx.ui.setStatus('claudian-tree:' + request.id, JSON.stringify({ cancelled: true, reloadRequired: true }));
              return;
            }
            // Native navigateTree is a no-op when its target is the current leaf.
            if (before && manager.getLeafId() === entry.id) pi.appendEntry('claudian-tree-anchor');
            const result = await ctx.navigateTree(request.targetId, { summarize: false });
            if (result.cancelled) {
              ctx.ui.setStatus('claudian-tree:' + request.id, JSON.stringify({ cancelled: true }));
              return;
            }
            if (manager.getLeafId() !== expected) throw new Error('Pi branch position changed during navigation');
          }
        }
        ctx.ui.setStatus('claudian-tree:' + request.id, JSON.stringify({
          cancelled: false, leafId: manager.getLeafId(),
          sessionId: manager.getSessionId(), sessionFile: reportedFile(manager.getSessionFile(), request)
        }));
      } catch (error) {
        if (request && typeof request.id === 'string') {
          (reloadContext ?? ctx).ui.setStatus('claudian-tree:' + request.id, JSON.stringify({
            error: String(error.message || error), uncertain: reloadContext !== undefined,
          }));
        }
      } finally {
        if (activeRequest === request) activeRequest = undefined;
      }
    }
  });
}
`;

export function isPiTreeResponse(event: PiRPCRecord): boolean {
  return event.type === 'extension_ui_request' && event.method === 'setStatus'
    && typeof event.statusKey === 'string' && event.statusKey.startsWith(STATUS_PREFIX);
}

/** Correlate an extension result separately from RPC's prompt acceptance. */
export async function requestPiTree(
  transport: PiRPCTransport,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const catalog = await transport.request<{ commands?: Array<{ name: string }> }>('get_commands', {}, 10_000, signal);
  if (!catalog.commands?.some(command => command.name === PI_TREE_COMMAND)) {
    throw new PiRPCResponseError('claudian_tree', 'Pi conversation branching extension is unavailable.');
  }
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    let removeEvent = () => {};
    let removeClose = () => {};
    const cleanup = () => {
      window.clearTimeout(timer);
      removeEvent();
      removeClose();
      signal?.removeEventListener('abort', abort);
    };
    const fail = (error: unknown) => { cleanup(); reject(error instanceof Error ? error : new Error(String(error))); };
    const abort = () => fail(new Error('Pi tree navigation cancelled'));
    const timer = window.setTimeout(() => fail(new Error('Pi tree navigation timed out')), 10_000);
    removeClose = transport.onClose(error => fail(error ?? new Error('Pi process closed')));
    removeEvent = transport.onEvent(event => {
      if (!isPiTreeResponse(event) || event.statusKey !== STATUS_PREFIX + id) return;
      try {
        const result: unknown = JSON.parse(String(event.statusText));
        if (!result || typeof result !== 'object') throw new Error('Invalid Pi tree response');
        if ('error' in result && result.error) {
          if ('uncertain' in result && result.uncertain) throw new Error(stringifyUnknown(result.error), { cause: result.error });
          throw new PiRPCResponseError('claudian_tree', stringifyUnknown(result.error));
        }
        cleanup();
        resolve(result);
      } catch (error) { fail(error); }
    });
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    void transport.request('prompt', {
      message: '/' + PI_TREE_COMMAND + ' ' + JSON.stringify({ ...payload, id }),
    }, 10_000, signal).catch(fail);
  });
}
