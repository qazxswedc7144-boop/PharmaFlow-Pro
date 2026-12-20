import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashLocalPassword } from '@features/auth/services/localPasswordService';
import {
  persistEditedUserLocally,
  saveServerThenLocal,
  USERS_TAB_LOCAL_SYNC_WARNING
} from './UsersTab';

describe('UsersTab Dexie password update', () => {
  let localDb: any;

  beforeEach(async () => {
    localDb = new Dexie(`users-tab-password-${Date.now()}-${Math.random()}`);
    localDb.version(1).stores({
      users: '&id, tenantId, username',
      cashboxes: '&id, tenantId'
    });
    await localDb.open();
  });

  afterEach(async () => {
    if (localDb) await localDb.delete();
  });

  it('stores a newly computed password hash in a real fake-indexeddb Dexie transaction', async () => {
    const oldPasswordHash = await hashLocalPassword('OldPass123');
    const newPasswordHash = await hashLocalPassword('NewPass123');
    await localDb.users.add({
      id: 'user-1',
      tenantId: 'tenant-1',
      username: 'staff',
      passwordHash: oldPasswordHash
    });

    await expect(
      persistEditedUserLocally(
        localDb,
        'user-1',
        () => ({ tenantId: 'tenant-1' }),
        { passwordHash: newPasswordHash, password: undefined }
      )
    ).resolves.toBeUndefined();

    const savedUser = await localDb.users.get('user-1');
    expect(savedUser.passwordHash).toBe(newPasswordHash);
    expect(savedUser.passwordHash).not.toBe(oldPasswordHash);
  });

  it('shows the server-updated/local-refresh warning when Dexie fails after HTTP 200', async () => {
    const serverRequest = vi.fn().mockResolvedValue({ status: 200 });
    const transactionError = new DOMException(
      'Transaction committed too early',
      'TransactionInactiveError'
    );
    const failingDatabase = {
      users: {},
      cashboxes: {},
      transaction: vi.fn().mockRejectedValue(transactionError)
    };
    const localUpdate = () => persistEditedUserLocally(
      failingDatabase,
      'user-1',
      () => ({ tenantId: 'tenant-1' }),
      { passwordHash: 'new-hash' }
    );
    const toast = vi.fn();

    const savedLocally = await saveServerThenLocal(
      serverRequest,
      localUpdate,
      (_error, message) => toast(message, 'warning')
    );

    expect(serverRequest).toHaveBeenCalledOnce();
    expect(failingDatabase.transaction).toHaveBeenCalledOnce();
    expect(savedLocally).toBe(false);
    expect(toast).toHaveBeenCalledWith(USERS_TAB_LOCAL_SYNC_WARNING, 'warning');
    expect(toast).not.toHaveBeenCalledWith(
      expect.stringContaining('فشل حفظ المستخدم'),
      expect.anything()
    );
  });
});
