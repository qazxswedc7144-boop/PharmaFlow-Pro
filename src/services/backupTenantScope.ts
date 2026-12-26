import { db, getTrustedSyncOwner, isTenantScopedTable } from '@/core/db';

export interface BackupTenantScope {
  tenantId: string;
  userId: string;
  branchId?: string;
}

export function requireBackupTenantScope(expectedTenantId?: string): BackupTenantScope {
  const owner = getTrustedSyncOwner();
  const tenantId = typeof owner?.tenantId === 'string' ? owner.tenantId.trim() : '';
  const userId = typeof owner?.userId === 'string' ? owner.userId.trim() : '';
  if (!tenantId || !userId) {
    throw new Error('FAIL_CLOSED: Backup export/restore requires an authenticated tenant session.');
  }
  if (expectedTenantId !== undefined && expectedTenantId !== tenantId) {
    throw new Error('FAIL_CLOSED: Backup tenant does not match the authenticated tenant session.');
  }
  return { tenantId, userId, branchId: owner?.branchId };
}

export function assertBackupTenantScope(scope: BackupTenantScope): void {
  const current = requireBackupTenantScope(scope.tenantId);
  if (current.userId !== scope.userId || current.branchId !== scope.branchId) {
    throw new Error('FAIL_CLOSED: Backup session identity changed during the operation.');
  }
}

export function isTenantScopedBackupTable(tableName: string, rows?: any[]): boolean {
  let table: any;
  try { table = db.table(tableName); } catch { table = null; }
  return isTenantScopedTable(table) || Boolean(Array.isArray(rows) && rows.some(row =>
    row && typeof row === 'object' && Object.prototype.hasOwnProperty.call(row, 'tenantId')
  ));
}

export function filterBackupRowsForTenant(tableName: string, rows: any[], scope: BackupTenantScope): any[] {
  // A store without an enforceable tenant classification is not safe to export
  // through a tenant-scoped backup. Preserve only rows with a verified owner.
  if (!isTenantScopedBackupTable(tableName, rows)) return [];
  return rows.filter(row => row && row.tenantId === scope.tenantId &&
    (!['syncQueue', 'sync_queue', 'outbox'].includes(tableName) || row.userId === scope.userId));
}

export function validateBackupTenantRows(tables: Record<string, any[]>, scope: BackupTenantScope): void {
  for (const [tableName, rows] of Object.entries(tables)) {
    if (!Array.isArray(rows) || !isTenantScopedBackupTable(tableName, rows)) continue;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || typeof row !== 'object' || row.tenantId !== scope.tenantId) {
        throw new Error(`FAIL_CLOSED: Backup row ownership mismatch in '${tableName}' at index ${index}; expected tenant '${scope.tenantId}'.`);
      }
      if (['syncQueue', 'sync_queue', 'outbox'].includes(tableName) && row.userId !== scope.userId) {
        throw new Error(`FAIL_CLOSED: Backup sync row owner mismatch in '${tableName}'.`);
      }
    }
  }
}

export function validateBackupTenantManifest(snapshot: any, scope: BackupTenantScope): void {
  const declaredTenantId = snapshot?.metadata?.tenantId ?? snapshot?.tenantId;
  if (typeof declaredTenantId !== 'string' || declaredTenantId !== scope.tenantId) {
    throw new Error('FAIL_CLOSED: Backup manifest tenantId is missing or does not match the authenticated tenant.');
  }
  if (snapshot?.metadata?.tenantId !== undefined && snapshot.metadata.tenantId !== scope.tenantId) {
    throw new Error('FAIL_CLOSED: Backup metadata tenantId does not match the authenticated tenant.');
  }
  if (snapshot?.tenantId !== undefined && snapshot.tenantId !== scope.tenantId) {
    throw new Error('FAIL_CLOSED: Backup payload tenantId does not match the authenticated tenant.');
  }
  const tables = snapshot?.tables && typeof snapshot.tables === 'object' ? snapshot.tables : snapshot;
  validateBackupTenantRows(tables, scope);
}

export async function deleteTenantBackupRows(table: any, scope: BackupTenantScope): Promise<number> {
  const tenantIndexes = table.schema?.indexes || [];
  // Use where('tenantId') only when Dexie has a direct single-key index.
  // Compound tenant indexes are still scoped, but require the guarded key fallback below.
  const hasTenantIndex = tenantIndexes.some((index: any) => index?.keyPath === 'tenantId');
  if (hasTenantIndex) {
    let collection = table.where('tenantId').equals(scope.tenantId);
    if (['syncQueue', 'sync_queue', 'outbox'].includes(table.name)) {
      collection = collection.filter((row: any) => row?.userId === scope.userId);
    }
    // Collection.delete() keeps the tenant predicate attached to the deletion
    // and Dexie's deleting hook aborts the encompassing transaction on failure.
    return await collection.delete();
  }

  // Legacy tenant-scoped stores without a tenantId index use a guarded key fallback.
  const rows = await table.toArray();
  const keys = rows.filter((row: any) => row?.tenantId === scope.tenantId &&
    (!['syncQueue', 'sync_queue', 'outbox'].includes(table.name) || row?.userId === scope.userId))
    .map((row: any) => {
      const keyPath = table.schema?.primKey?.keyPath;
      if (typeof keyPath === 'string') return row[keyPath];
      if (Array.isArray(keyPath)) return keyPath.map((part: string) => row[part]);
      return row?.id ?? row?.ID ?? row?.key;
    }).filter((key: any) => key !== undefined && key !== null);
  if (keys.length) await table.bulkDelete(keys);
  return keys.length;
}
