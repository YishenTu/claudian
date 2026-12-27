import { NativePeer } from '@test/helpers/deepseek/NativePeer';
import { nativeRequest } from '@test/helpers/deepseek/NativeRequest';
import { testDate } from '@test/helpers/testClock';

import { applyDeepSeekPermission, readDeepSeekPermission } from '@/providers/deepseek/execution/DeepSeekPermissions';

let peer: NativePeer;
const time = testDate().getTime();
beforeEach(async () => { peer = new NativePeer(); await peer.open(); });
afterEach(async () => { await peer.close(); });

it('validates effective permission facts across a pinned paginated log before admission', async () => {
  peer.onCall = (method, args) => {
    if (method === 'commands/execute') return { result: { kind: 'success' } };
    if (method === 'session/projections') return { asOfSeq: 60, values: { permissions: { currentValue: 'workspace-write' } } };
    if (method === 'session/events') {
      return nativeRequest(args).beforeSeq ? { hasMore: false, records: [
        { type: 'event', event: { type: 'sandbox/mode', seq: 2, time, data: { mode: 'workspace-write' } } },
        { type: 'event', event: { type: 'approval/policy', seq: 3, time, data: { policy: 'ask' } } },
      ] } : { hasMore: true, records: [{ type: 'event', event: { type: 'turn/end', seq: 60, time, data: {} } }] };
    }
    throw new Error(`Unexpected ${method}`);
  };
  await expect(applyDeepSeekPermission(peer.client, 'root', 'normal')).resolves.toBe('normal');
  expect(peer.calls.filter(c => c.method === 'session/events').map(c => nativeRequest(c.args))).toEqual([
    { address: { kind: 'session', sessionId: 'root' }, throughSeq: 60, maxMessages: 100 },
    { address: { kind: 'session', sessionId: 'root' }, throughSeq: 60, beforeSeq: 60, maxMessages: 100 },
  ]);
  expect(peer.calls.find(c => c.method === 'commands/execute')?.args).toEqual({ agentId: 'root', line: '/permission workspace-write', submittedAttachments: [] });
  expect(peer.calls.some(c => c.method === 'session/prompt')).toBe(false);
});

const facts = (mode: string, policy: string) => [
  { type: 'event', event: { type: 'sandbox/mode', seq: 2, time, data: { mode } } },
  { type: 'event', event: { type: 'approval/policy', seq: 3, time, data: { policy } } },
];
const incompatible = /missing or incompatible with the canonical native presets/;

it.each([
  // Native read-back would confirm the preset, so only the command outcome rejects it.
  { name: 'a nested command error', outcome: 'error', records: facts('workspace-write', 'ask'), message: /could not select permission preset workspace-write/ },
  { name: 'facts redefined behind the preset label', outcome: 'success', records: facts('danger-full-access', 'never'), message: incompatible },
  { name: 'missing facts', outcome: 'success', records: [], message: incompatible },
])('rejects $name instead of trusting preset labels or RPC success', async ({ outcome, records, message }) => {
  peer.onCall = method => {
    if (method === 'commands/execute') return { result: { kind: outcome } };
    if (method === 'session/projections') return { asOfSeq: 5, values: { permissions: { currentValue: 'workspace-write' } } };
    if (method === 'session/events') return { hasMore: false, records };
    throw new Error(`Unexpected ${method}`);
  };
  await expect(applyDeepSeekPermission(peer.client, 'root', 'normal')).rejects.toThrow(message);
});

it('reports unavailable native sessions without using activating follow', async () => {
  peer.onCall = () => null;
  await expect(readDeepSeekPermission(peer.client, 'root')).rejects.toThrow(/native session is missing/);
  expect(peer.calls.map(call => call.method)).toEqual(['session/projections']);
});

it('refuses a resumed session whose profile does not mount native permission presets', async () => {
  // dsh leaves `permissions` out and records no facts, also when its shell executor does not confine commands.
  peer.onCall = method => {
    if (method === 'session/projections') return { kind: 'sequenced', asOfSeq: 0, values: { agentPreset: 'claudian' } };
    if (method === 'session/events') return { hasMore: false, records: [{ type: 'event', event: { type: 'session/end-seed', seq: 0, time, data: {} } }] };
    throw new Error(`Unexpected ${method}`);
  };
  await expect(readDeepSeekPermission(peer.client, 'root')).rejects.toThrow(/permission presets plugin is not active/);
});
