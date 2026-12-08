import type * as InstallationIdentity from '@/core/device/InstallationKey';
import {
  getInstallationKey,
  isInstallationKey,
} from '@/core/device/InstallationKey';

describe('InstallationKey', () => {
  it('uses the deterministic persisted seed from shared setup without mocking identity', async () => {
    vi.resetModules();
    const identity = await import('@/core/device/InstallationKey');
    expect(window.localStorage.getItem('claudian.deviceSettingsKey')).toBe('claudian-test-installation');
    expect(identity.getInstallationKey()).toBe('device-ecada47dd9e2bec5e15fc4b4c2943be6b293b19bcc4a8c48cfd8bc571aa28065');
  });

  const valid = `device-${'a'.repeat(64)}`;

  it('accepts only the existing opaque per-installation key shape', () => {
    expect(isInstallationKey(valid)).toBe(true);
    for (const candidate of [
      undefined,
      null,
      '',
      `device-${'A'.repeat(64)}`,
      `device-${'a'.repeat(63)}`,
      `device-${'a'.repeat(65)}`,
      `../device-${'a'.repeat(64)}`,
      `device-${'g'.repeat(64)}`,
    ]) {
      expect(isInstallationKey(candidate)).toBe(false);
    }
  });
});

describe('getInstallationKey', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const storedValues = new Map<string, string>();

  beforeAll(() => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => storedValues.get(key) ?? null,
          setItem: (key: string, value: string) => storedValues.set(key, value),
        },
      },
    });
  });

  afterAll(() => {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow);
    } else {
      Reflect.deleteProperty(globalThis, 'window');
    }
  });

  it('keeps the historical installation key for a persisted device: seed', async () => {
    storedValues.set('claudian.deviceSettingsKey', 'device:legacy');
    vi.resetModules();
    try {
      const identity = await import('@/core/device/InstallationKey');
      expect(identity.getInstallationKey()).toBe('device-4f4ce3d74445ceee8c159e76a40da475ce1db9742019ba1d6f35f0142b99671b');
    } finally {
      storedValues.delete('claudian.deviceSettingsKey');
      vi.resetModules();
    }
  });

  it('returns an opaque device key instead of the system hostname', () => {
    const key = getInstallationKey();
    expect(key).toMatch(/^device-[a-f0-9]{64}$/);
    expect(key).not.toContain(':');
  });

  it('returns consistent value on repeated calls', () => {
    const first = getInstallationKey();
    const second = getInstallationKey();
    expect(first).toBe(second);
  });

  it('fails closed instead of caching a volatile key when localStorage rejects the seed', async () => {
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis.window, 'localStorage');
    const values = new Map<string, string>();
    const setItem = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error('storage unavailable');
      })
      .mockImplementation((key: string, value: string) => {
        values.set(key, value);
      });
    Object.defineProperty(globalThis.window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem,
      },
    });

    try {
      vi.resetModules();
      // Dynamic import re-evaluates the module-level device-key cache.
      const isolatedIdentity = await import('@/core/device/InstallationKey') as typeof InstallationIdentity;

      expect(() => isolatedIdentity.getInstallationKey()).toThrow('persist');
      const durableKey = isolatedIdentity.getInstallationKey();

      expect(durableKey).toMatch(/^device-[a-f0-9]{64}$/);
      expect(values.get('claudian.deviceSettingsKey')).toBeTruthy();
    } finally {
      if (originalStorage) {
        Object.defineProperty(globalThis.window, 'localStorage', originalStorage);
      }
      vi.resetModules();
    }
  });

});
