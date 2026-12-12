import { decideKiroPermission } from '@/providers/kiro/permissionModes';

describe('decideKiroPermission', () => {
  it('allows everything in yolo mode regardless of tool kind', () => {
    for (const kind of ['read', 'edit', 'delete', 'move', 'execute', 'search', null, undefined] as const) {
      expect(decideKiroPermission('yolo', kind)).toBe('allow');
    }
  });

  it('rejects mutating tool kinds outright in plan mode', () => {
    for (const kind of ['edit', 'delete', 'move', 'execute'] as const) {
      expect(decideKiroPermission('plan', kind)).toBe('reject');
    }
  });

  it('still asks for non-mutating kinds in plan mode', () => {
    for (const kind of ['read', 'search', 'fetch', 'think', 'other', null, undefined] as const) {
      expect(decideKiroPermission('plan', kind)).toBe('ask');
    }
  });

  it('always asks in normal (Safe) mode', () => {
    for (const kind of ['read', 'edit', 'delete', 'execute', null, undefined] as const) {
      expect(decideKiroPermission('normal', kind)).toBe('ask');
    }
  });

  it('asks when the permission mode is unset or unrecognized', () => {
    expect(decideKiroPermission(undefined, 'edit')).toBe('ask');
    expect(decideKiroPermission('something-else', 'edit')).toBe('ask');
  });
});
