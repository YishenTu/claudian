import { App } from 'obsidian';
const actualModule0 = await import('fs');
const actualModule1 = await import('os');
const actualModule2 = await import('path');

const fs = actualModule0;
const os = actualModule1;
const path = actualModule2;

import {
  expandHomePath,
  getVaultPath,
  normalizePathForVault,
  translateMsysPath,
} from '@/utils/path';

// Adapter shape is deliberately variable: these cases exercise wrapped/malformed host adapters.
function appWithAdapter(adapter: unknown): App {
  const app = new App();
  Object.defineProperty(app.vault, 'adapter', { value: adapter, configurable: true });
  return app;
}

describe('getVaultPath', () => {
  it('returns basePath when adapter exposes the property directly', () => {
    const mockApp = appWithAdapter({ basePath: '/Users/test/my-vault' });

    expect(getVaultPath(mockApp)).toBe('/Users/test/my-vault');
  });

  it('returns basePath for wrapped adapters that fail `in` checks', () => {
    const adapter = new Proxy(
      { basePath: '/Users/test/wrapped-vault' },
      {
        has: () => false,
      },
    );

    expect('basePath' in adapter).toBe(false);
    expect(getVaultPath(appWithAdapter(adapter))).toBe('/Users/test/wrapped-vault');
  });

  it('returns null when adapter does not expose a string basePath', () => {
    expect(getVaultPath(appWithAdapter({}))).toBeNull();
    expect(getVaultPath(appWithAdapter({ basePath: 123 }))).toBeNull();
  });

  it('returns null when adapter is undefined', () => {
    expect(getVaultPath(appWithAdapter(undefined))).toBeNull();
  });

  it('preserves empty and platform-specific base paths', () => {
    expect(getVaultPath(appWithAdapter({ basePath: '' }))).toBe('');
    expect(getVaultPath(appWithAdapter({ basePath: '/Users/test/My Obsidian Vault' }))).toBe(
      '/Users/test/My Obsidian Vault',
    );
    expect(getVaultPath(appWithAdapter({ basePath: 'C:\\Users\\test\\vault' }))).toBe(
      'C:\\Users\\test\\vault',
    );
  });
});

describe('expandHomePath', () => {
  it('expands ~ to home directory', () => {
    expect(expandHomePath('~')).toBe(os.homedir());
  });

  it('expands ~/ prefix', () => {
    const result = expandHomePath('~/Documents');
    expect(result).toBe(path.join(os.homedir(), 'Documents'));
  });

  it('expands nested ~/path', () => {
    const result = expandHomePath('~/a/b/c');
    expect(result).toBe(path.join(os.homedir(), 'a', 'b', 'c'));
  });

  it('returns non-tilde path unchanged', () => {
    expect(expandHomePath('/usr/local/bin')).toBe('/usr/local/bin');
  });

  it('does not expand ~ in middle of path', () => {
    expect(expandHomePath('/some/~/path')).toBe('/some/~/path');
  });

  it('expands $VAR format environment variables', () => {
    const original = process.env.TEST_EXPAND_VAR;
    process.env.TEST_EXPAND_VAR = '/custom/path';
    try {
      const result = expandHomePath('$TEST_EXPAND_VAR/bin');
      expect(result).toBe('/custom/path/bin');
    } finally {
      if (original === undefined) delete process.env.TEST_EXPAND_VAR;
      else process.env.TEST_EXPAND_VAR = original;
    }
  });

  it('expands ${VAR} format environment variables', () => {
    const original = process.env.TEST_EXPAND_VAR2;
    process.env.TEST_EXPAND_VAR2 = '/another/path';
    try {
      const result = expandHomePath('${TEST_EXPAND_VAR2}/lib');
      expect(result).toBe('/another/path/lib');
    } finally {
      if (original === undefined) delete process.env.TEST_EXPAND_VAR2;
      else process.env.TEST_EXPAND_VAR2 = original;
    }
  });

  it('expands %VAR% format environment variables', () => {
    const original = process.env.TEST_EXPAND_PCT;
    process.env.TEST_EXPAND_PCT = '/pct/path';
    try {
      const result = expandHomePath('%TEST_EXPAND_PCT%/dir');
      expect(result).toBe('/pct/path/dir');
    } finally {
      if (original === undefined) delete process.env.TEST_EXPAND_PCT;
      else process.env.TEST_EXPAND_PCT = original;
    }
  });

  it('preserves unmatched variable patterns', () => {
    delete process.env.NONEXISTENT_VAR_12345;
    expect(expandHomePath('$NONEXISTENT_VAR_12345/bin')).toBe('$NONEXISTENT_VAR_12345/bin');
    expect(expandHomePath('%NONEXISTENT_VAR_12345%/bin')).toBe('%NONEXISTENT_VAR_12345%/bin');
  });

  it('expands ~\\ backslash prefix', () => {
    const result = expandHomePath('~\\Documents');
    expect(result).toBe(path.join(os.homedir(), 'Documents'));
  });
});

describe('normalizePathForVault', () => {
  const vaultPath = path.resolve('/tmp/test-vault');

  it('normalizes raw backslashes to vault-relative forward slashes', () => {
    expect(normalizePathForVault('notes\\subfolder\\file.md', vaultPath)).toBe('notes/subfolder/file.md');
  });

  it('preserves spaces in vault-relative paths', () => {
    expect(normalizePathForVault(path.join(vaultPath, 'my notes', 'file.md'), vaultPath)).toBe('my notes/file.md');
  });

  it('returns null when the path is the vault directory', () => {
    expect(normalizePathForVault(vaultPath, vaultPath)).toBeNull();
  });

  it('returns null for null/undefined input', () => {
    expect(normalizePathForVault(null, vaultPath)).toBeNull();
    expect(normalizePathForVault(undefined, vaultPath)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(normalizePathForVault('', vaultPath)).toBeNull();
  });

  it('returns relative path for file within vault', () => {
    const fullPath = path.join(vaultPath, 'notes', 'file.md');
    const result = normalizePathForVault(fullPath, vaultPath);
    expect(result).toBe('notes/file.md');
  });

  it('returns normalized path for file outside vault', () => {
    const result = normalizePathForVault('/other/path/file.md', vaultPath);
    expect(result).toBe('/other/path/file.md');
  });

  it('handles null vaultPath', () => {
    const result = normalizePathForVault('/some/path.md', null);
    expect(result).toBe('/some/path.md');
  });
});

describe('expandHomePath - Windows environment variable formats', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('expands Windows !VAR! delayed expansion format on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const original = process.env.TEST_DELAYED;
    process.env.TEST_DELAYED = '/delayed/path';
    try {
      const result = expandHomePath('!TEST_DELAYED!/bin');
      expect(result).toBe('/delayed/path/bin');
    } finally {
      if (original === undefined) delete process.env.TEST_DELAYED;
      else process.env.TEST_DELAYED = original;
    }
  });

  it('does not expand !VAR! format on non-Windows', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const original = process.env.TEST_DELAYED2;
    process.env.TEST_DELAYED2 = '/delayed/path2';
    try {
      const result = expandHomePath('!TEST_DELAYED2!/bin');
      expect(result).toBe('!TEST_DELAYED2!/bin');
    } finally {
      if (original === undefined) delete process.env.TEST_DELAYED2;
      else process.env.TEST_DELAYED2 = original;
    }
  });

  it('expands Windows $env:VAR PowerShell format on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const original = process.env.TEST_PSVAR;
    process.env.TEST_PSVAR = '/ps/path';
    try {
      const result = expandHomePath('$env:TEST_PSVAR/bin');
      expect(result).toBe('/ps/path/bin');
    } finally {
      if (original === undefined) delete process.env.TEST_PSVAR;
      else process.env.TEST_PSVAR = original;
    }
  });

  it('does not expand $env:VAR format on non-Windows', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const original = process.env.TEST_PSVAR2;
    process.env.TEST_PSVAR2 = '/ps/path2';
    try {
      const result = expandHomePath('$env:TEST_PSVAR2/bin');
      // On non-Windows, $env is treated as a regular $VAR lookup for "env"
      // which won't match TEST_PSVAR2, so the $env: prefix persists partially
      expect(result).not.toBe('/ps/path2/bin');
    } finally {
      if (original === undefined) delete process.env.TEST_PSVAR2;
      else process.env.TEST_PSVAR2 = original;
    }
  });

  it('performs case-insensitive env lookup on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const original = process.env.MY_CI_VAR;
    process.env.MY_CI_VAR = '/ci/val';
    try {
      // %var% format uses getEnvValue which does case-insensitive search on Windows
      const result = expandHomePath('%my_ci_var%/test');
      expect(result).toBe('/ci/val/test');
    } finally {
      if (original === undefined) delete process.env.MY_CI_VAR;
      else process.env.MY_CI_VAR = original;
    }
  });
});

describe('filesystem path expansion and Windows prefixes', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('strips Windows device prefixes when platform is win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(normalizePathForVault('\\\\?\\C:\\Users\\test\\file.txt', null)).toBe('C:/Users/test/file.txt');
    expect(normalizePathForVault('\\\\?\\UNC\\server\\share\\file.txt', null)).toBe('//server/share/file.txt');
  });

  it('translates MSYS paths when platform is win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(normalizePathForVault('/c/Users/test/file.txt', null)).toBe('C:/Users/test/file.txt');
  });

  it('handles non-existent environment variables', () => {
    expect(expandHomePath('$NONEXISTENT/path')).toBe('$NONEXISTENT/path');
    expect(expandHomePath('%NONEXISTENT%/path')).toBe('%NONEXISTENT%/path');
  });

  it('handles chained home and environment variable expansions', () => {
    const envKey = 'CLAUDIAN_TEST_SUBDIR';
    const originalValue = process.env[envKey];
    process.env[envKey] = 'project';

    try {
      const result = expandHomePath(`~/$${envKey}/file.md`);
      const expected = path.join(os.homedir(), 'project', 'file.md');
      expect(result).toBe(expected);
    } finally {
      if (originalValue === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = originalValue;
      }
    }
  });

  it('handles Windows env vars with parentheses like ProgramFiles(x86)', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const originalPFx86 = process.env['ProgramFiles(x86)'];

    try {
      process.env['ProgramFiles(x86)'] = 'C:\\Program Files (x86)';
      const result = expandHomePath('%ProgramFiles(x86)%/app/file.txt');
      expect(result).toBe('C:\\Program Files (x86)/app/file.txt');
    } finally {
      if (originalPFx86 === undefined) {
        delete process.env['ProgramFiles(x86)'];
      } else {
        process.env['ProgramFiles(x86)'] = originalPFx86;
      }
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });
});

describe('relative Vault paths', () => {

  it('returns vault-relative path for relative input inside vault', () => {
    expect(normalizePathForVault('notes/a.md', '/vault')).toBe('notes/a.md');
  });
});

describe('Vault boundary edge cases', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps a path that traverses out of the vault absolute', () => {
    expect(normalizePathForVault('/vault/../secrets.txt', '/vault')).toBe('/secrets.txt');
  });

  it('handles non-existent paths via fallback resolution', () => {
    vi.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(normalizePathForVault('/vault/nonexistent/path.md', '/vault')).toBe('nonexistent/path.md');
  });

  it('does not treat symlink escapes for non-existent targets as inside the vault', () => {
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
      const s = String(p);
      return s === '/' || s === '/vault' || s === '/vault/export';
    });

    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockImplementation((p) => {
      const s = String(p);
      if (s === '/') return '/';
      if (s === '/vault') return '/vault';
      if (s === '/vault/export') return '/tmp/export';
      throw new Error('ENOENT');
    });
    Object.assign(fs.realpathSync, { native: realpathSpy });

    expect(normalizePathForVault('/vault/export/newfile.txt', '/vault')).toBe('/vault/export/newfile.txt');
  });
});

describe('Windows separator normalization', () => {
  const originalPlatform = process.platform;
  const originalSep = path.sep;
  const originalIsAbsolute = path.isAbsolute;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    Object.defineProperty(path, 'sep', { value: '\\', writable: true });
    vi.spyOn(path, 'isAbsolute').mockImplementation((p) => {
      const value = String(p);
      return /^[A-Za-z]:[\\/]/.test(value) || originalIsAbsolute(value);
    });
    vi.spyOn(path, 'relative').mockImplementation((from, to) => path.win32.relative(from, to));

    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockImplementation((p) => String(p));
    Object.assign(fs.realpathSync, { native: realpathSpy });
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    Object.defineProperty(path, 'sep', { value: originalSep, writable: true });
    vi.restoreAllMocks();
  });

  it('resolves vault-relative paths after slash normalization', () => {
    expect(normalizePathForVault('C:\\Users\\test\\vault\\note.md', 'C:\\Users\\test\\vault')).toBe('note.md');
  });

  it('matches the vault case-insensitively', () => {
    expect(normalizePathForVault('c:\\users\\test\\vault\\note.md', 'C:\\Users\\test\\vault')).toBe('note.md');
  });
});

describe('MSYS translation across simulated platforms', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  describe('on Windows', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
    });

    it('should translate MSYS drive paths to Windows paths', () => {
      expect(translateMsysPath('/c/Users/test')).toBe('C:\\Users\\test');
      expect(translateMsysPath('/d/Projects/vault')).toBe('D:\\Projects\\vault');
    });

    it('should handle uppercase drive letters', () => {
      expect(translateMsysPath('/C/Users/test')).toBe('C:\\Users\\test');
    });

    it('should handle root drive paths', () => {
      expect(translateMsysPath('/c')).toBe('C:\\');
      expect(translateMsysPath('/c/')).toBe('C:\\');
    });

    it('should not translate non-MSYS absolute paths', () => {
      expect(translateMsysPath('/home/user')).toBe('/home/user');
      expect(translateMsysPath('/tmp/file.txt')).toBe('/tmp/file.txt');
    });

    it('should not translate Windows native paths', () => {
      expect(translateMsysPath('C:\\Users\\test')).toBe('C:\\Users\\test');
    });

    it('should not translate relative paths', () => {
      expect(translateMsysPath('./file.txt')).toBe('./file.txt');
      expect(translateMsysPath('../parent/file.txt')).toBe('../parent/file.txt');
    });
  });

  describe('on Unix', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
    });

    it('should not translate any paths', () => {
      expect(translateMsysPath('/c/Users/test')).toBe('/c/Users/test');
      expect(translateMsysPath('/home/user')).toBe('/home/user');
    });
  });
});

vi.mock('fs', async () => ({ ...await vi.importActual<typeof import('fs')>('fs') }));

vi.mock('os', async () => ({ ...await vi.importActual<typeof import('os')>('os') }));

vi.mock('path', async () => ({ ...await vi.importActual<typeof import('path')>('path') }));
