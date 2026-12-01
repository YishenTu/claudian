/** @vitest-environment jsdom */
import { FullHeightLease, type LowerSurface } from '@/features/chat/state/FullHeightLease';

function setup() {
  const lease = new FullHeightLease();
  const host = document.createElement('div');
  const yields: LowerSurface[] = [];
  for (const surface of ['side-chat', 'agent-detail'] as const) {
    lease.register(surface, {
      yield: () => {
        yields.push(surface);
        lease.setOpen(surface, false);
      },
      changed: () => undefined,
    });
  }
  lease.setHost(host);
  const classes = () => [...host.classList];
  return { lease, host, yields, classes };
}

it('keeps one lower surface open, closing the other when one opens', () => {
  const { lease, yields } = setup();
  lease.setOpen('side-chat', true);
  lease.setOpen('agent-detail', true);
  expect(yields).toEqual(['side-chat']);
  lease.setOpen('side-chat', true);
  expect(yields).toEqual(['side-chat', 'agent-detail']);
});

it('lends the host to one surface at full height, only while that surface is open', () => {
  const { lease, classes } = setup();
  lease.setFullHeight('side-chat', true);
  expect(classes()).toEqual([]);
  lease.setOpen('side-chat', true);
  expect(classes()).toEqual(['claudian-chat-panel--side-chat-full-height']);

  // The history takes full height from the side chat, which it also closes.
  lease.setOpen('agent-detail', true);
  lease.setFullHeight('agent-detail', true);
  expect(lease.isFullHeight('side-chat')).toBe(false);
  expect(classes()).toEqual(['claudian-chat-panel--agent-detail-open', 'claudian-chat-panel--agent-detail-full-height']);

  // The choice outlives closing the surface and applies again when it reopens.
  lease.setOpen('agent-detail', false);
  expect(classes()).toEqual([]);
  lease.setOpen('agent-detail', true);
  expect(classes()).toEqual(['claudian-chat-panel--agent-detail-open', 'claudian-chat-panel--agent-detail-full-height']);
});

it('leaves a withdrawn host clean and applies the choice to the next one', () => {
  const { lease, host } = setup();
  lease.setOpen('agent-detail', true);
  lease.setFullHeight('agent-detail', true);
  const next = document.createElement('div');
  lease.setHost(null);
  expect(host.className).toBe('');
  expect(lease.hasHost).toBe(false);
  lease.setHost(next);
  expect(next.className).toBe('claudian-chat-panel--agent-detail-open claudian-chat-panel--agent-detail-full-height');
});

it('marks the host while the agent view covers the lower part, at any height', () => {
  const { lease, classes } = setup();
  lease.setOpen('agent-detail', true);
  expect(classes()).toEqual(['claudian-chat-panel--agent-detail-open']);
  // The side chat keeps the composer, so it leaves the lower part alone.
  lease.setOpen('side-chat', true);
  expect(classes()).toEqual([]);
});

it('applies full height only while a host can lend the space, keeping the choice for the next host', () => {
  const { lease } = setup();
  lease.setOpen('agent-detail', true);
  lease.setFullHeight('agent-detail', true);
  lease.setHost(null);
  expect(lease.isApplied('agent-detail')).toBe(false);
  expect(lease.isFullHeight('agent-detail')).toBe(true);
  lease.setHost(document.createElement('div'));
  expect(lease.isApplied('agent-detail')).toBe(true);
});
