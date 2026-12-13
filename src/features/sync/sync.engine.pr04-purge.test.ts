import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => {
  const owner = { tenantId: 'tenant-a', userId: 'user-a', branchId: 'branch-a' };
  return {
    owner,
    getOwner: vi.fn(() => ({ ...owner })),
    getSession: vi.fn(() => ({ ...owner })),
  };
});
vi.mock('@/core/db', () => ({
  db: {},
  getCurrentUserSession: () => auth.getSession(),
  getTrustedSyncOwner: () => auth.getOwner(),
}));
vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: { getCurrentSession: () => ({
    isAuthenticated: true, token: 'test-token', tenantId: auth.owner.tenantId,
    branchId: auth.owner.branchId, user: { id: auth.owner.userId, tenantId: auth.owner.tenantId },
  }) },
}));
vi.mock('./device.manager', () => ({
  DeviceManager: { getDeviceIdentity: () => ({ deviceId: 'device-test' }), registerWithServer: vi.fn().mockResolvedValue(undefined) },
}));

import { DistributedSyncEngine } from './sync.engine';

describe('PR-04 permanently failed outbox purge', () => {
  let database: Dexie;
  let engine: DistributedSyncEngine;

  const openDb = async () => {
    database = new Dexie(`pr04-purge-${Math.random()}`);
    database.version(1).stores({
      syncQueue: '++id, mutationId, tenantId, userId, branchId, syncStatus',
      outbox: '++id, &mutationId, tenantId, userId, branchId, status',
      integrity_audit_logs: '&id, operationId, idempotencyKey, fingerprint, tenantId, branchId, status, startedAt',
    });
    await database.open();
    engine = new DistributedSyncEngine(database);
  };
  const outboxRow = (mutationId: string, status: string, tenantId = 'tenant-a', userId = 'user-a') =>
    ({ mutationId, tenantId, userId, branchId: 'branch-a', status });
  const queueRow = (mutationId: string, syncStatus: string, tenantId = 'tenant-a', userId = 'user-a') =>
    ({ mutationId, tenantId, userId, branchId: 'branch-a', syncStatus });

  afterEach(async () => {
    engine?.stop();
    if (database?.isOpen()) database.close();
    vi.unstubAllGlobals();
    auth.getOwner.mockReset().mockImplementation(() => ({ ...auth.owner }));
    auth.getSession.mockReset().mockImplementation(() => ({ ...auth.owner }));
  });

  it('atomically removes only permanently failed owned outbox and terminal queue pairs', async () => {
    await openDb();
    await database.table('outbox').add(outboxRow('m-failed', 'FAILED'));
    await database.table('syncQueue').add(queueRow('m-failed', 'REJECTED'));
    await database.table('outbox').add(outboxRow('m-retrying', 'RETRYING'));
    await database.table('syncQueue').add(queueRow('m-retrying', 'RETRY_PENDING'));
    await database.table('outbox').add(outboxRow('m-foreign', 'FAILED', 'tenant-b', 'user-b'));
    await database.table('syncQueue').add(queueRow('m-foreign', 'FAILED', 'tenant-b', 'user-b'));
    await database.table('outbox').add({ mutationId: 'm-ownerless', status: 'FAILED' });

    const result = await (engine as any).purgePermanentlyFailedMutations();

    expect(result).toEqual({ deletedOutboxCount: 1, deletedQueueCount: 1 });
    expect((await database.table('outbox').toArray()).map((row: any) => row.mutationId).sort())
      .toEqual(['m-foreign', 'm-ownerless', 'm-retrying']);
    expect((await database.table('syncQueue').toArray()).map((row: any) => row.mutationId).sort())
      .toEqual(['m-foreign', 'm-retrying']);
    expect(await database.table('integrity_audit_logs').count()).toBe(1);
  });

  it.each(['PENDING', 'PROCESSING', 'RETRY_PENDING'])('fails closed for active queue status %s paired with failed outbox', async (status) => {
    await openDb();
    await database.table('outbox').add(outboxRow('m-active', 'FAILED'));
    await database.table('syncQueue').add(queueRow('m-active', status));
    await expect((engine as any).purgePermanentlyFailedMutations()).rejects.toThrow(/FAIL_CLOSED/);
    expect(await database.table('outbox').count()).toBe(1);
    expect(await database.table('syncQueue').count()).toBe(1);
    expect(await database.table('integrity_audit_logs').count()).toBe(0);
  });

  it('rolls back both tables when the audit write fails', async () => {
    await openDb();
    await database.table('outbox').add(outboxRow('m-audit', 'FAILED'));
    await database.table('syncQueue').add(queueRow('m-audit', 'FAILED'));
    const add = vi.spyOn((database as any).integrity_audit_logs, 'add').mockRejectedValueOnce(new Error('AUDIT_WRITE_FAILED'));
    await expect((engine as any).purgePermanentlyFailedMutations()).rejects.toThrow('AUDIT_WRITE_FAILED');
    expect(await database.table('outbox').count()).toBe(1);
    expect(await database.table('syncQueue').count()).toBe(1);
    add.mockRestore();
  });

  it('fails closed when trusted owner changes during the transaction', async () => {
    await openDb();
    await database.table('outbox').add(outboxRow('m-owner-change', 'FAILED'));
    await database.table('syncQueue').add(queueRow('m-owner-change', 'REJECTED'));
    auth.getOwner.mockImplementationOnce(() => ({ ...auth.owner }))
      .mockImplementation(() => ({ tenantId: 'tenant-b', userId: 'user-b', branchId: 'branch-b' }));
    await expect((engine as any).purgePermanentlyFailedMutations()).rejects.toThrow(/FAIL_CLOSED/);
    expect(await database.table('outbox').count()).toBe(1);
    expect(await database.table('syncQueue').count()).toBe(1);
  });

  it('wakes the sync engine on SYNC_WAKEUP and removes the listener on stop', () => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('document', new EventTarget());
    engine = new DistributedSyncEngine();
    const request = vi.spyOn(engine, 'requestSync').mockResolvedValue(undefined);
    engine.start();
    request.mockClear();
    window.dispatchEvent(new Event('SYNC_WAKEUP'));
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
