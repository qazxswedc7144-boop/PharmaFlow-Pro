import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';

const owner = { tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a' };
vi.mock('@/core/db', () => ({
  db: {},
  getCurrentUserSession: () => ({ tenantId: owner.tenantId, userId: owner.userId, branchId: owner.branchId }),
  getTrustedSyncOwner: () => owner,
}));
vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: () => ({
    isAuthenticated: true, token: 'test-token', tenantId: owner.tenantId,
    branchId: owner.branchId, user: { id: owner.userId, tenantId: owner.tenantId },
  }) },
}));
vi.mock('./device.manager', () => ({
  DeviceManager: { getDeviceIdentity: () => ({ deviceId: 'device-test' }), registerWithServer: vi.fn().mockResolvedValue(undefined) },
}));

import { DistributedSyncEngine } from './sync.engine';

describe('PR-04 permanently failed outbox purge', () => {
  let database: Dexie;
  let engine: DistributedSyncEngine;

  afterEach(async () => {
    engine?.stop();
    if (database?.isOpen()) database.close();
  });

  it('atomically removes only permanently failed owned outbox and terminal queue pairs', async () => {
    database = new Dexie(`pr04-purge-${Math.random()}`);
    database.version(1).stores({
      syncQueue: '++id, mutationId, tenantId, userId, branchId, syncStatus',
      outbox: '++id, &mutationId, tenantId, userId, branchId, status',
      integrity_audit_logs: '&id, operationId, idempotencyKey, fingerprint, tenantId, branchId, status, startedAt',
    });
    await database.open();
    engine = new DistributedSyncEngine(database);
    await database.table('outbox').add({ mutationId: 'm-failed', tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a', status: 'FAILED' });
    await database.table('syncQueue').add({ mutationId: 'm-failed', tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a', syncStatus: 'REJECTED' });
    await database.table('outbox').add({ mutationId: 'm-retrying', tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a', status: 'RETRYING' });
    await database.table('syncQueue').add({ mutationId: 'm-retrying', tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a', syncStatus: 'RETRY_PENDING' });

    const result = await (engine as any).purgePermanentlyFailedMutations();

    expect(result).toEqual({ deletedOutboxCount: 1, deletedQueueCount: 1 });
    expect(await database.table('outbox').toArray()).toHaveLength(1);
    expect((await database.table('outbox').toArray())[0].mutationId).toBe('m-retrying');
    expect((await database.table('syncQueue').toArray()).map((row: any) => row.mutationId)).toEqual(['m-retrying']);
    expect(await database.table('integrity_audit_logs').count()).toBe(1);
  });

  it('fails closed rather than deleting a failed outbox paired with an active queue row', async () => {
    database = new Dexie(`pr04-active-pair-${Math.random()}`);
    database.version(1).stores({
      syncQueue: '++id, mutationId, tenantId, userId, branchId, syncStatus',
      outbox: '++id, &mutationId, tenantId, userId, branchId, status',
      integrity_audit_logs: '&id, operationId, idempotencyKey, fingerprint, tenantId, branchId, status, startedAt',
    });
    await database.open();
    engine = new DistributedSyncEngine(database);
    await database.table('outbox').add({ mutationId: 'm-active', tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a', status: 'FAILED' });
    await database.table('syncQueue').add({ mutationId: 'm-active', tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a', syncStatus: 'PENDING' });

    await expect((engine as any).purgePermanentlyFailedMutations()).rejects.toThrow(/FAIL_CLOSED|ACTIVE_QUEUE_PAIR/);
    expect(await database.table('outbox').count()).toBe(1);
    expect(await database.table('syncQueue').count()).toBe(1);
    expect(await database.table('integrity_audit_logs').count()).toBe(0);
  });

  it('wakes the sync engine on SYNC_WAKEUP and removes the listener on stop', () => {
    engine = new DistributedSyncEngine();
    const request = vi.spyOn(engine, 'requestSync').mockResolvedValue(undefined);
    engine.start();
    request.mockClear();
    window.dispatchEvent(new CustomEvent('SYNC_WAKEUP'));
    expect(request).toHaveBeenCalledTimes(1);
    engine.stop();
    request.mockClear();
    window.dispatchEvent(new CustomEvent('SYNC_WAKEUP'));
    expect(request).not.toHaveBeenCalled();
    engine.start();
    request.mockClear();
    window.dispatchEvent(new CustomEvent('SYNC_WAKEUP'));
    expect(request).toHaveBeenCalledTimes(1);
  });
});
