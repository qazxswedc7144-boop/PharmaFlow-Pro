import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isEditingCurrentUser,
  persistEditedUserLocally,
  updateServerManagedUser
} from './UsersTab';
import { readFileSync } from 'node:fs';

describe('UsersTab username editing', () => {
  let localDb: any;

  beforeEach(async () => {
    localDb = new Dexie(`users-tab-username-${Date.now()}-${Math.random()}`);
    localDb.version(1).stores({
      users: '&id, tenantId, username',
      cashboxes: '&id, tenantId'
    });
    await localDb.open();
  });

  afterEach(async () => {
    if (localDb) await localDb.delete();
  });

  it('allows editing another employee and locks the current session user', () => {
    expect(isEditingCurrentUser({ id: 'employee-2' }, 'admin-1')).toBe(false);
    expect(isEditingCurrentUser({ id: 'admin-1' }, 'admin-1')).toBe(true);

    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('disabled={isEditingSelf}');
    expect(componentSource).toContain('isEditingSelf && <p');
    expect(componentSource).toContain('const currentUserId = useAuthStore(state => state.user?.id || state.user?.user_id)');
  });

  it('sends the trimmed username to the manage endpoint and persists it in Dexie', async () => {
    await localDb.users.add({
      id: 'employee-2',
      tenantId: 'tenant-1',
      username: 'old.staff',
      passwordHash: 'existing-hash'
    });
    const put = vi.fn().mockResolvedValue({ status: 200 });
    await updateServerManagedUser(
      { put },
      'employee-2',
      { username: 'new.staff', isActive: true, roleIds: ['role-staff'], branchId: 'branch-1' }
    );

    expect(put).toHaveBeenCalledWith(
      '/api/organization/users/employee-2/manage',
      expect.objectContaining({ username: 'new.staff' }),
      { timeoutMs: 30000, retries: 0 }
    );

    await persistEditedUserLocally(
      localDb,
      'employee-2',
      () => ({ tenantId: 'tenant-1' }),
      { username: 'new.staff' }
    );
    expect((await localDb.users.get('employee-2')).username).toBe('new.staff');

    const componentSource = readFileSync(new URL('./UsersTab.tsx', import.meta.url), 'utf8');
    expect(componentSource).toContain('username: trimmedUsername,');
  });
});
