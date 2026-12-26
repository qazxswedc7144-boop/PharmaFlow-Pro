import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { db } from '@/core/db';
import { CryptoService } from '@/services/security/CryptoService';
import { BackupService as LegacyBackupService } from '@/services/backupService';
import { BackupService as ModernBackupService } from './BackupService';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: vi.fn() }
}));

vi.mock('@/shared/network/transport/unifiedTransport', () => ({
  unifiedTransport: {
    post: vi.fn(async (path: string, body: any) => {
      if (path.endsWith('/encrypt-backup')) {
        return {
          status: 'success',
          data: {
            salt: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
            iv: '0102030405060708090a0b0c',
            encrypted_data: Buffer.from(body.text, 'utf8').toString('hex'),
            version: 'test'
          }
        };
      }
      if (path.endsWith('/decrypt-backup')) {
        return {
          status: 'success',
          data: { decryptedText: Buffer.from(body.encrypted_data, 'hex').toString('utf8') }
        };
      }
      return { status: 'error', message: 'Unexpected backup transport request.' };
    })
  }
}));

const setTenant = (tenantId: string | null) => {
  vi.mocked(TokenProvider.getCurrentSession).mockReturnValue(tenantId ? ({
    isAuthenticated: true,
    token: `backup-test-token-${tenantId}`,
    tenantId,
    branchId: `branch-${tenantId}`,
    user: { id: `user-${tenantId}`, tenantId, branchId: `branch-${tenantId}`, role: 'Admin', Role: 'Admin' }
  } as any) : ({ isAuthenticated: false, token: null, tenantId: null, user: null } as any));
};
const row = (id: string, tenantId: string, name = id) => ({ id, tenantId, name, StockQuantity: 10 });
const modern = new ModernBackupService({ upload: vi.fn() } as any);
const PASSWORD = 'TenantBackup!2026';

async function seedProducts() {
  setTenant('tenant-a');
  await db.products.put(row('backup-a-row', 'tenant-a', 'Tenant A'));
  setTenant('tenant-b');
  await db.products.put(row('backup-b-row', 'tenant-b', 'Tenant B'));
  setTenant('tenant-a');
}
async function readProduct(id: string, tenantId: string) {
  setTenant(tenantId);
  return db.products.get(id);
}

describe('P0-01 tenant-scoped backup and restore', () => {
  beforeAll(async () => { await db.ensureOpen(); });
  beforeEach(async () => {
    setTenant('tenant-a');
    await db.products.delete('backup-a-row').catch(() => {});
    await db.systemBackups.delete('backup-meta-a').catch(() => {});
    setTenant('tenant-b');
    await db.products.delete('backup-b-row').catch(() => {});
    await db.systemBackups.delete('backup-meta-b').catch(() => {});
    setTenant('tenant-a');
  });
  afterAll(async () => {
    setTenant('tenant-a');
    await db.products.delete('backup-a-row').catch(() => {});
    await db.systemBackups.delete('backup-meta-a').catch(() => {});
    setTenant('tenant-b');
    await db.products.delete('backup-b-row').catch(() => {});
    await db.systemBackups.delete('backup-meta-b').catch(() => {});
    vi.mocked(TokenProvider.getCurrentSession).mockReset();
  });

  it('backup metadata records are isolated by tenant in Dexie', async () => {
    const record = (id: string, tenantId: string) => ({
      id, tenantId, backupName: id, backupType: 'MANUAL', createdAt: new Date().toISOString(),
      createdBy: `user-${tenantId}`, dataSnapshot: '{}', status: 'SUCCESS',
      sizeInKB: 1, checksumHash: 'test', restoreTested: false, systemVersion: 'test'
    });
    setTenant('tenant-a');
    await db.systemBackups.put(record('backup-meta-a', 'tenant-a') as any);
    setTenant('tenant-b');
    await db.systemBackups.put(record('backup-meta-b', 'tenant-b') as any);
    setTenant('tenant-a');
    const visible = await db.systemBackups.toArray();
    expect(visible.some((item: any) => item.id === 'backup-meta-a')).toBe(true);
    expect(visible.some((item: any) => item.id === 'backup-meta-b')).toBe(false);
    await expect(db.systemBackups.get('backup-meta-b')).rejects.toThrow(/FAIL_CLOSED/);
  });

  it('legacy export contains Tenant A rows and excludes Tenant B rows', async () => {
    await seedProducts();
    const exported = await LegacyBackupService.exportDatabase();
    expect(exported.tenantId).toBe('tenant-a');
    expect(exported.tables.products).toEqual([expect.objectContaining({ id: 'backup-a-row', tenantId: 'tenant-a' })]);
    expect(exported.tables.products.some((item: any) => item.tenantId === 'tenant-b')).toBe(false);
  });

  it('modern export contains Tenant A rows and excludes Tenant B rows', async () => {
    const backup = await modern.createLocalBackup({
      products: [row('backup-a-row', 'tenant-a'), row('backup-b-row', 'tenant-b')]
    }, PASSWORD);
    const payload = JSON.parse(CryptoService.decrypt(JSON.parse(backup.data), PASSWORD));
    expect(backup.metadata.tenantId).toBe('tenant-a');
    expect(payload.products).toEqual([expect.objectContaining({ id: 'backup-a-row', tenantId: 'tenant-a' })]);
    expect(payload.products.some((item: any) => item.tenantId === 'tenant-b')).toBe(false);
  }, 15000);

  it('legacy restore replaces only Tenant A rows and preserves Tenant B rows', async () => {
    await seedProducts();
    const backupBlob = await LegacyBackupService.exportBackupToFile(PASSWORD);
    setTenant('tenant-a');
    await db.products.put(row('backup-a-row', 'tenant-a', 'Tenant A changed'));
    await LegacyBackupService.restoreBackup(backupBlob, PASSWORD);
    expect((await readProduct('backup-a-row', 'tenant-a'))?.name).toBe('Tenant A');
    expect((await readProduct('backup-b-row', 'tenant-b'))?.name).toBe('Tenant B');
  });

  it('modern restore replaces only Tenant A rows and preserves Tenant B rows', async () => {
    await seedProducts();
    const backup = await modern.createLocalBackup({ products: [row('backup-a-row', 'tenant-a', 'Tenant A backup')] }, PASSWORD);
    setTenant('tenant-a');
    await db.products.put(row('backup-a-row', 'tenant-a', 'Tenant A changed'));
    const restored = await modern.restoreBackup(backup.blob!, PASSWORD);
    expect(restored.success).toBe(true);
    expect((await readProduct('backup-a-row', 'tenant-a'))?.name).toBe('Tenant A backup');
    expect((await readProduct('backup-b-row', 'tenant-b'))?.name).toBe('Tenant B');
  }, 20000);

  it('rejects Tenant B legacy backup inside Tenant A session without changing either tenant', async () => {
    await seedProducts();
    setTenant('tenant-b');
    const backup = await LegacyBackupService.exportBackupToFile(PASSWORD);
    setTenant('tenant-a');
    await expect(LegacyBackupService.restoreBackup(backup, PASSWORD)).rejects.toThrow(/FAIL_CLOSED/);
    expect((await readProduct('backup-a-row', 'tenant-a'))?.name).toBe('Tenant A');
    expect((await readProduct('backup-b-row', 'tenant-b'))?.name).toBe('Tenant B');
  });

  it('rejects Tenant B modern backup inside Tenant A session without changing either tenant', async () => {
    setTenant('tenant-b');
    const backup = await modern.createLocalBackup({ products: [row('backup-b-row', 'tenant-b')] }, PASSWORD);
    setTenant('tenant-a');
    await expect(modern.restoreBackup(backup.blob!, PASSWORD)).rejects.toThrow(/FAIL_CLOSED/);
    expect(await readProduct('backup-a-row', 'tenant-a')).toBeUndefined();
    expect(await readProduct('backup-b-row', 'tenant-b')).toBeUndefined();
  }, 20000);

  it('rejects legacy export and restore when the authenticated tenant session is absent', async () => {
    setTenant(null);
    await expect(LegacyBackupService.exportDatabase()).rejects.toThrow(/FAIL_CLOSED/);
    await expect(LegacyBackupService.restoreBackup(new Blob(['invalid']), PASSWORD)).rejects.toThrow(/FAIL_CLOSED/);
  });

  it('rejects modern export and restore when the authenticated tenant session is absent', async () => {
    setTenant(null);
    await expect(modern.createLocalBackup({ products: [] }, PASSWORD)).rejects.toThrow(/FAIL_CLOSED/);
    await expect(modern.restoreBackup(new Blob(['invalid']), PASSWORD)).rejects.toThrow(/FAIL_CLOSED/);
  });
});
