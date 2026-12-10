import * as fs from 'fs';
import * as path from 'path';

import { runProcessProbe } from '@/core/process/ProcessProbe';

import type { CodexRuntimeContext } from './CodexRuntimeContext';

const RUNTIME_DEPENDENCY_ENV_KEYS = [
  'CODEX_RUNTIME_DEPENDENCIES',
  'CODEX_WORKSPACE_DEPENDENCIES',
  'CODEX_DEPENDENCIES',
] as const;

interface RuntimeManifest {
  bundleVersion?: unknown;
  targetPlatform?: unknown;
}

interface PackageManifest {
  version?: unknown;
}

export interface CodexWorkspaceDependencies {
  bundleVersion: string;
  artifactToolVersion: string;
  runtimeRoot: string;
  dependenciesRoot: string;
  gitExecutable: string | null;
  nodeExecutable: string;
  nodePackages: string;
  pnpmExecutable: string | null;
  pythonExecutable: string;
  pythonPackages: string;
  overrideBinaries: string;
  fallbackBinaries: string;
}

function targetPathApi(context: CodexRuntimeContext): typeof path {
  return context.launchSpec.target.platformFamily === 'windows' ? path.win32 : path.posix;
}

function normalizeTargetPath(context: CodexRuntimeContext, value: string): string {
  const targetPath = targetPathApi(context);
  return targetPath === path.posix
    ? targetPath.normalize(value.startsWith('/') ? value : value.replace(/\\/g, '/'))
    : targetPath.normalize(value);
}

function joinTargetPath(context: CodexRuntimeContext, ...parts: string[]): string {
  const targetPath = targetPathApi(context);
  return targetPath === path.posix
    ? targetPath.join(...parts.map(part => part.startsWith('/') ? part : part.replace(/\\/g, '/')))
    : targetPath.join(...parts);
}

function readEnvironmentValue(
  environment: Record<string, string>,
  key: string,
): string | undefined {
  const exact = environment[key]?.trim();
  if (exact) return exact;

  const matchingKey = Object.keys(environment).find(
    candidate => candidate.toLowerCase() === key.toLowerCase(),
  );
  const value = matchingKey ? environment[matchingKey]?.trim() : undefined;
  return value || undefined;
}

function environmentPathToTarget(
  context: CodexRuntimeContext,
  value: string,
): string | null {
  if (context.launchSpec.target.method !== 'wsl') {
    return normalizeTargetPath(context, value);
  }

  if (value.startsWith('/')) {
    return normalizeTargetPath(context, value);
  }

  const targetPath = context.launchSpec.pathMapper.toTargetPath(value);
  return targetPath ? normalizeTargetPath(context, targetPath) : null;
}

function resolveTargetHome(context: CodexRuntimeContext): string | null {
  if (context.launchSpec.target.method !== 'wsl') {
    const homeKey = context.launchSpec.target.platformFamily === 'windows'
      ? 'USERPROFILE'
      : 'HOME';
    const home = readEnvironmentValue(context.launchSpec.env, homeKey);
    if (home) return normalizeTargetPath(context, home);
  }

  const codexHome = context.codexHomeTarget;
  if (!codexHome) return null;

  const targetPath = targetPathApi(context);
  return targetPath.basename(codexHome).toLowerCase() === '.codex'
    ? targetPath.dirname(codexHome)
    : null;
}

async function* resolveDependencyRoots(context: CodexRuntimeContext): AsyncGenerator<string> {
  const roots = new Set<string>();
  for (const key of RUNTIME_DEPENDENCY_ENV_KEYS) {
    const configuredPath = readEnvironmentValue(context.launchSpec.env, key);
    const targetPath = configuredPath
      ? environmentPathToTarget(context, configuredPath)
      : null;
    if (targetPath) roots.add(targetPath);
  }

  const targetHome = resolveTargetHome(context);
  if (targetHome) {
    roots.add(joinTargetPath(
      context,
      targetHome,
      '.cache',
      'codex-runtimes',
      'codex-primary-runtime',
      'dependencies',
    ));
  }

  yield* roots;

  if (context.launchSpec.target.method !== 'native-windows') return;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return;

  // The Store package name changes with the runtime version and its volume can be relocated.
  const locations = await runProcessProbe({
    command: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-Command', [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
      "Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*'",
      "| Where-Object PublisherId -eq '3k8sg7r9htsxt'",
      '| Sort-Object { [version]$_.Version } -Descending',
      '| Select-Object -ExpandProperty InstallLocation',
    ].join(' ')],
    cwd: systemRoot,
    env: process.env,
  });
  for (const location of locations?.split(/\r?\n/u) ?? []) {
    if (path.win32.isAbsolute(location)) yield path.win32.join(location, 'dependencies');
  }
}

function toHostPath(context: CodexRuntimeContext, targetPath: string): string | null {
  return context.launchSpec.pathMapper.toHostPath(targetPath);
}

async function isFile(context: CodexRuntimeContext, targetPath: string): Promise<boolean> {
  const hostPath = toHostPath(context, targetPath);
  if (!hostPath) return false;
  try {
    return (await fs.promises.stat(hostPath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(context: CodexRuntimeContext, targetPath: string): Promise<boolean> {
  const hostPath = toHostPath(context, targetPath);
  if (!hostPath) return false;
  try {
    return (await fs.promises.stat(hostPath)).isDirectory();
  } catch {
    return false;
  }
}

async function readJSON<T>(
  context: CodexRuntimeContext,
  targetPath: string,
): Promise<T | null> {
  const hostPath = toHostPath(context, targetPath);
  if (!hostPath) return null;
  try {
    return JSON.parse(await fs.promises.readFile(hostPath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function expectedManifestPlatform(context: CodexRuntimeContext): string {
  switch (context.launchSpec.target.platformOs) {
    case 'macos':
      return 'darwin';
    case 'windows':
      return 'win32';
    default:
      return 'linux';
  }
}

function executableNames(
  context: CodexRuntimeContext,
  name: string,
): string[] {
  return context.launchSpec.target.platformFamily === 'windows'
    ? [`${name}.exe`, `${name}.cmd`, name]
    : [name];
}

async function findFile(
  context: CodexRuntimeContext,
  directory: string,
  names: string[],
): Promise<string | null> {
  for (const name of names) {
    const candidate = joinTargetPath(context, directory, name);
    if (await isFile(context, candidate)) return candidate;
  }
  return null;
}

async function findBundledCommand(
  context: CodexRuntimeContext,
  dependenciesRoot: string,
  name: string,
): Promise<string | null> {
  const directories = [
    joinTargetPath(context, dependenciesRoot, 'bin', 'override'),
    joinTargetPath(context, dependenciesRoot, 'bin', 'fallback'),
    joinTargetPath(context, dependenciesRoot, 'bin'),
  ];
  const names = executableNames(context, name);

  for (const directory of directories) {
    const executable = await findFile(context, directory, names);
    if (executable) return executable;
  }
  return null;
}

async function resolveCandidate(
  context: CodexRuntimeContext,
  dependenciesRoot: string,
): Promise<CodexWorkspaceDependencies | null> {
  const runtimeRoot = targetPathApi(context).dirname(dependenciesRoot);
  const manifest = await readJSON<RuntimeManifest>(
    context,
    joinTargetPath(context, runtimeRoot, 'runtime.json'),
  );
  if (
    !manifest
    || typeof manifest.bundleVersion !== 'string'
    || !manifest.bundleVersion.trim()
    || (
      typeof manifest.targetPlatform === 'string'
      && manifest.targetPlatform !== expectedManifestPlatform(context)
    )
  ) {
    return null;
  }

  const nodeRoot = joinTargetPath(context, dependenciesRoot, 'node');
  const nodePackages = joinTargetPath(context, nodeRoot, 'node_modules');
  const pythonPackages = joinTargetPath(context, dependenciesRoot, 'python');
  const overrideBinaries = joinTargetPath(context, dependenciesRoot, 'bin', 'override');
  const fallbackBinaries = joinTargetPath(context, dependenciesRoot, 'bin', 'fallback');
  const artifactManifestPath = joinTargetPath(
    context,
    nodePackages,
    '@oai',
    'artifact-tool',
    'package.json',
  );

  const nodeExecutable = await findFile(
    context,
    joinTargetPath(context, nodeRoot, 'bin'),
    executableNames(context, 'node'),
  );
  const pythonExecutable = await findFile(
    context,
    joinTargetPath(context, pythonPackages, 'bin'),
    context.launchSpec.target.platformFamily === 'windows'
      ? ['python.exe', 'python3.exe', 'python']
      : ['python3', 'python'],
  ) ?? await findFile(
    context,
    pythonPackages,
    context.launchSpec.target.platformFamily === 'windows' ? ['python.exe'] : [],
  );
  const artifactManifest = await readJSON<PackageManifest>(context, artifactManifestPath);
  const requiredDirectoriesExist = await Promise.all([
    isDirectory(context, nodePackages),
    isDirectory(context, pythonPackages),
    isDirectory(context, overrideBinaries),
    isDirectory(context, fallbackBinaries),
  ]);

  if (
    !nodeExecutable
    || !pythonExecutable
    || requiredDirectoriesExist.some(exists => !exists)
    || !artifactManifest
    || typeof artifactManifest.version !== 'string'
    || !artifactManifest.version.trim()
  ) {
    return null;
  }

  return {
    bundleVersion: manifest.bundleVersion,
    artifactToolVersion: artifactManifest.version,
    runtimeRoot,
    dependenciesRoot,
    gitExecutable: await findBundledCommand(context, dependenciesRoot, 'git'),
    nodeExecutable,
    nodePackages,
    pnpmExecutable: await findBundledCommand(context, dependenciesRoot, 'pnpm'),
    pythonExecutable,
    pythonPackages,
    overrideBinaries,
    fallbackBinaries,
  };
}

export async function resolveCodexWorkspaceDependencies(
  context: CodexRuntimeContext,
): Promise<CodexWorkspaceDependencies | null> {
  for await (const root of resolveDependencyRoots(context)) {
    const dependencies = await resolveCandidate(context, root);
    if (dependencies) return dependencies;
  }
  return null;
}

export function formatCodexWorkspaceDependencies(
  dependencies: CodexWorkspaceDependencies,
): string {
  const lines = [
    'Workspace dependencies are available for this local Claudian Codex thread.',
    '',
    '### Workspace Dependencies',
    'Use these bundled paths for sheets, slides, documents, PDFs, images, or browser automation:',
    `- Bundle version: \`${dependencies.bundleVersion}\``,
    `- Artifact tool version: \`${dependencies.artifactToolVersion}\``,
  ];

  if (dependencies.gitExecutable) {
    lines.push(`- Git executable: \`${dependencies.gitExecutable}\``);
  }
  lines.push(
    `- Node.js executable: \`${dependencies.nodeExecutable}\``,
    `- Node.js packages: \`${dependencies.nodePackages}\``,
  );
  if (dependencies.pnpmExecutable) {
    lines.push(`- pnpm executable: \`${dependencies.pnpmExecutable}\``);
  }
  lines.push(
    `- Python executable: \`${dependencies.pythonExecutable}\``,
    `- Python packages: \`${dependencies.pythonPackages}\``,
    `- Override binaries: \`${dependencies.overrideBinaries}\``,
    `- Fallback binaries: \`${dependencies.fallbackBinaries}\``,
  );

  return lines.join('\n');
}
