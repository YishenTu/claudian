import * as fs from 'node:fs/promises';

import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { DEFAULT_CLAUDIAN_SETTINGS } from '@test/helpers/defaultSettings';
import { createProjectsFake, projectRecord } from '@test/helpers/features/chat/ProjectsFake';
import { testDate } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { RoleService } from '@/app/roles/RoleService';
import { RoleStore } from '@/app/roles/RoleStore';
import { ROLES_PATH } from '@/core/bootstrap/storagePaths';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { resolveSessionInstructions } from '@/features/chat/execution/projectInstructions';
import { claudeProviderRegistration } from '@/providers/claude/registration';

registerProviderModules([claudeProviderRegistration]);

const vaults: DesktopVault[] = [];

afterEach(async () => {
  await Promise.all(vaults.splice(0).map(vault => vault.dispose()));
});

async function createVault(): Promise<DesktopVault> {
  const vault = await DesktopVault.create();
  vaults.push(vault);
  return vault;
}

describe('RoleStore and RoleService', () => {
  it('persists one JSON file per role, skips broken records, supports update/reorder/archive/delete, and notifies listeners', async () => {
    const vault = await createVault();
    const brokenPath = `${ROLES_PATH}/broken.json`;
    const mismatchPath = `${ROLES_PATH}/mismatch.json`;
    await vault.write(brokenPath, '{"id": "broken"');
    await vault.write(mismatchPath, JSON.stringify({
      id: 'wrong-id',
      name: 'Mismatch',
      instructions: 'Do not load',
      providerId: 'claude',
      model: 'opus',
      createdAt: testDate().getTime(),
    }));

    const store = new RoleStore(vault.files);
    const initialLoad = await store.load();
    expect(initialLoad.records).toEqual([]);
    expect(initialLoad.invalidCount).toBe(2);

    const service = new RoleService(initialLoad.records, { store });
    const changed = vi.fn();
    service.onChanged(changed);

    const alpha = await service.create({
      name: 'Backend Architect',
      description: 'Systems and concurrency',
      instructions: 'Keep invariants explicit.',
      providerId: 'claude',
      model: 'opus',
      reasoning: 'high',
      permissionMode: 'plan',
      icon: 'server',
      color: 'blue',
    });
    const beta = await service.create({
      name: 'Writer',
      instructions: 'Write clearly.',
      providerId: 'codex',
      model: 'openai-codex/gpt-5',
    });

    expect(service.list().map(record => record.id)).toEqual([alpha.id, beta.id]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await vault.read(`${ROLES_PATH}/${alpha.id}.json`))).toMatchObject({
      id: alpha.id,
      name: 'Backend Architect',
      providerId: 'claude',
      model: 'opus',
      reasoning: 'high',
      permissionMode: 'plan',
      color: 'blue',
    });

    await service.reorder([beta.id, alpha.id]);
    expect(service.list().map(record => record.id)).toEqual([beta.id, alpha.id]);

    await service.update(alpha.id, {
      name: 'Lead Architect',
      reasoning: null,
      permissionMode: null,
      icon: null,
      color: null,
    });
    const updatedAlpha = service.get(alpha.id);
    expect(updatedAlpha).toMatchObject({
      name: 'Lead Architect',
      providerId: 'claude',
      model: 'opus',
    });
    expect(updatedAlpha?.reasoning).toBeUndefined();
    expect(updatedAlpha?.permissionMode).toBeUndefined();
    expect(updatedAlpha?.icon).toBeUndefined();
    expect(updatedAlpha?.color).toBeUndefined();

    await service.setArchived(beta.id, true);
    expect(service.get(beta.id)?.isArchived).toBe(true);

    const reloaded = await new RoleStore(vault.files).load();
    expect(reloaded.invalidCount).toBe(2);
    const reloadedService = new RoleService(reloaded.records, { store });
    expect(reloadedService.list().map(record => ({ id: record.id, isArchived: record.isArchived }))).toEqual([
      { id: beta.id, isArchived: true },
      { id: alpha.id, isArchived: false },
    ]);
    await reloadedService.dispose();

    await service.delete(beta.id);
    expect(service.get(beta.id)).toBeNull();
    await expect(fs.stat(vault.resolve(`${ROLES_PATH}/${beta.id}.json`))).rejects.toThrow();
    // Broken / mismatched files are left untouched on disk.
    expect(await vault.read(brokenPath)).toBe('{"id": "broken"');
    await service.dispose();
  });

  it('enforces live role assignment in ConversationRepository and prepends role instructions ahead of project instructions', async () => {
    const vault = await createVault();
    const store = new RoleStore(vault.files);
    const roles = new RoleService([], { store });
    const reviewer = await roles.create({
      name: 'Code Reviewer',
      description: 'Read-only spec auditor',
      instructions: 'Check edge cases first.',
      providerId: 'claude',
      model: 'opus',
    });
    const archivedRole = await roles.create({
      name: 'Retired Role',
      instructions: 'Ignored',
      providerId: 'claude',
      model: 'sonnet',
    });
    await roles.setArchived(archivedRole.id, true);

    const project = projectRecord({
      id: 'proj-1',
      name: 'Core Platform',
      instructions: 'Respect module boundaries.',
    });
    const projects = createProjectsFake([project]);

    const persistence = {
      metadataReader: {} as never,
      saveMetadata: vi.fn().mockResolvedValue(undefined),
      deleteCurrentMetadata: vi.fn().mockResolvedValue(undefined),
      assignMetadataToDevice: vi.fn().mockResolvedValue(undefined),
    };
    const settings = structuredClone(DEFAULT_CLAUDIAN_SETTINGS);
    const repository = new ConversationRepository({
      providers: ProviderRegistry,
      providerSettings: ProviderSettingsCoordinator,
      getSettings: () => settings,
      getVaultPath: () => vault.root,
      persistence,
      onConversationDeleted: async () => undefined,
      projects,
      roles,
    });
    repository.replaceAll([]);

    const createdWithLiveRole = await repository.create({
      providerId: 'claude',
      projectId: project.id,
      roleId: reviewer.id,
    });
    expect(createdWithLiveRole.roleId).toBe(reviewer.id);

    const createdWithArchivedRole = await repository.create({
      providerId: 'claude',
      roleId: archivedRole.id,
    });
    expect(createdWithArchivedRole.roleId).toBeUndefined();

    const instructions = resolveSessionInstructions(projects, createdWithLiveRole, roles);
    expect(instructions).toBeDefined();
    expect(instructions!).toContain('You are acting in the role **Code Reviewer**.');
    expect(instructions!).toContain('Role responsibility: Read-only spec auditor');
    expect(instructions!).toContain('Check edge cases first.');
    expect(instructions!).toContain('Respect module boundaries.');
    expect(instructions!.indexOf('### Role Instructions')).toBeLessThan(
      instructions!.indexOf('Respect module boundaries.'),
    );

    await expect(repository.setRole(createdWithArchivedRole.id, archivedRole.id))
      .rejects.toThrow(`Unknown role: ${archivedRole.id}`);
    await repository.setRole(createdWithArchivedRole.id, reviewer.id);
    expect(repository.getMetadataSync(createdWithArchivedRole.id)?.roleId).toBe(reviewer.id);

    await repository.setRole(createdWithLiveRole.id, null);
    expect(repository.getMetadataSync(createdWithLiveRole.id)?.roleId).toBeUndefined();
    const projectOnlyInstructions = resolveSessionInstructions(
      projects,
      repository.getMetadataSync(createdWithLiveRole.id),
      roles,
    );
    expect(projectOnlyInstructions).toContain('Respect module boundaries.');
    expect(projectOnlyInstructions).not.toContain('## Role');

    await roles.dispose();
  });
});
