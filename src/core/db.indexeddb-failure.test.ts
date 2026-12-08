import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/auth/tokenProvider', () => ({
  TokenProvider: {
    getCurrentSession: () => ({
      isAuthenticated: true,
      tenantId: 'tenant-storage-failure-test',
      branchId: 'branch-storage-failure-test',
      token: 'offline-local-storage-failure-test',
      user: {
        id: 'user-storage-failure-test',
        tenantId: 'tenant-storage-failure-test',
        branchId: 'branch-storage-failure-test',
        role: 'admin',
        offlineOnly: true,
      },
    }),
  },
}));

import { db } from './db';

describe('IndexedDB unavailable behavior', () => {
  afterEach(() => {
    db.resetResilientMode();
    vi.restoreAllMocks();
  });

  it('reports the database as closed when IndexedDB has failed', async () => {
    await db.emergencyReset();

    expect(db.isOpen()).toBe(false);
  });

  it('rejects ensureOpen after IndexedDB has been marked unavailable', async () => {
    await db.emergencyReset();

    await expect(db.ensureOpen())
      .rejects.toMatchObject({ code: 'LOCAL_STORAGE_UNAVAILABLE' });
  });

  it('rejects transaction callbacks instead of passing an empty transaction object', async () => {
    await db.emergencyReset();
    const operation = vi.fn(async () => 'pretend-commit');

    await expect(db.transaction('rw', db.accounts, operation))
      .rejects.toMatchObject({ code: 'LOCAL_STORAGE_UNAVAILABLE' });

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects safeTransaction without invoking the operation with a fake transaction', async () => {
    await db.emergencyReset();
    const operation = vi.fn(async () => 'pretend-commit');

    await expect(db.safeTransaction('rw', ['accounts'], operation))
      .rejects.toMatchObject({ code: 'LOCAL_STORAGE_UNAVAILABLE' });

    expect(operation).not.toHaveBeenCalled();
  });

  it('rejects settings and operational writes instead of storing them in the in-memory Map', async () => {
    await db.emergencyReset();

    await expect(db.saveSetting('STORAGE_FAILURE_TEST', 'value'))
      .rejects.toMatchObject({ code: 'LOCAL_STORAGE_UNAVAILABLE' });

    await expect(db.accounts.put({
      id: 'account-storage-failure-test',
      tenantId: 'tenant-storage-failure-test',
      name: 'Must not be stored in memory',
    })).rejects.toMatchObject({ code: 'LOCAL_STORAGE_UNAVAILABLE' });
  });
});
