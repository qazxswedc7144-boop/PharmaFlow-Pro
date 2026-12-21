import Dexie from 'dexie';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addNotificationForIdentity,
  clearNotificationsForIdentity,
  listNotificationsForIdentity,
  markAllNotificationsAsReadForIdentity,
  markNotificationAsReadForIdentity,
  NotificationIdentityEpoch,
  PharmaFlowNotificationsDB,
  type NotificationIdentity
} from './notificationStorage';

let testDb: PharmaFlowNotificationsDB;

const tenantAUserA: NotificationIdentity = { tenantId: 'tenant-a', userId: 'user-a' };
const tenantAUserB: NotificationIdentity = { tenantId: 'tenant-a', userId: 'user-b' };
const tenantBUserA: NotificationIdentity = { tenantId: 'tenant-b', userId: 'user-a' };

const notification = (message: string) => ({
  message,
  type: 'info' as const,
  timestamp: Date.now(),
  isRead: 0
});

describe('identity-scoped notification storage', () => {
  beforeEach(async () => {
    testDb = new PharmaFlowNotificationsDB('PharmaFlowNotificationsDB-test');
    await testDb.open();
  });

  afterEach(async () => {
    await testDb.delete();
  });

  it('isolates different users within the same tenant', async () => {
    await addNotificationForIdentity(tenantAUserA, notification('A only'), testDb);
    await addNotificationForIdentity(tenantAUserB, notification('B only'), testDb);

    expect((await listNotificationsForIdentity(tenantAUserA, testDb)).map((row) => row.message)).toEqual(['A only']);
    expect((await listNotificationsForIdentity(tenantAUserB, testDb)).map((row) => row.message)).toEqual(['B only']);
  });

  it('isolates the same user id across different tenants', async () => {
    await addNotificationForIdentity(tenantAUserA, notification('Tenant A'), testDb);
    await addNotificationForIdentity(tenantBUserA, notification('Tenant B'), testDb);

    expect((await listNotificationsForIdentity(tenantAUserA, testDb)).map((row) => row.message)).toEqual(['Tenant A']);
    expect((await listNotificationsForIdentity(tenantBUserA, testDb)).map((row) => row.message)).toEqual(['Tenant B']);
  });

  it('fails closed without a complete identity', async () => {
    await addNotificationForIdentity(null, notification('anonymous'), testDb);
    expect(await listNotificationsForIdentity(null, testDb)).toEqual([]);
    expect(await testDb.notifications.toArray()).toEqual([]);
  });

  it('scopes mark-all-read and clear-all to the active user only', async () => {
    await addNotificationForIdentity(tenantAUserA, notification('A unread'), testDb);
    await addNotificationForIdentity(tenantAUserB, notification('B unread'), testDb);

    await markAllNotificationsAsReadForIdentity(tenantAUserB, testDb);
    expect((await listNotificationsForIdentity(tenantAUserA, testDb))[0]?.isRead).toBe(0);
    expect((await listNotificationsForIdentity(tenantAUserB, testDb))[0]?.isRead).toBe(1);

    await clearNotificationsForIdentity(tenantAUserB, testDb);
    expect((await listNotificationsForIdentity(tenantAUserB, testDb)).length).toBe(0);
    expect((await listNotificationsForIdentity(tenantAUserA, testDb)).map((row) => row.message)).toEqual(['A unread']);
  });

  it('does not allow one user to mark another user\'s notification id as read', async () => {
    const id = await addNotificationForIdentity(tenantAUserA, notification('A unread'), testDb);
    await markNotificationAsReadForIdentity(tenantAUserB, id!, testDb);
    expect((await listNotificationsForIdentity(tenantAUserA, testDb))[0]?.isRead).toBe(0);
  });

  it('keeps the 50-record capacity limit within each identity scope', async () => {
    for (let index = 0; index < 51; index += 1) {
      await addNotificationForIdentity(tenantAUserA, { ...notification(`A-${index}`), timestamp: index }, testDb);
    }
    await addNotificationForIdentity(tenantAUserB, notification('B retained'), testDb);
    expect((await listNotificationsForIdentity(tenantAUserA, testDb)).length).toBe(50);
    expect((await listNotificationsForIdentity(tenantAUserB, testDb)).map((row) => row.message)).toEqual(['B retained']);
  });

  it('upgrades an existing version-1 database without deleting legacy rows and hides unscoped rows', async () => {
    await testDb.delete();
    const legacyDb = new Dexie(testDb.name);
    legacyDb.version(1).stores({
      notifications: '++id, type, timestamp, isRead'
    });
    await legacyDb.open();
    await legacyDb.table('notifications').add(notification('legacy row'));
    await legacyDb.close();

    testDb = new PharmaFlowNotificationsDB('PharmaFlowNotificationsDB-test');
    await testDb.open();
    const allRows = await testDb.notifications.toArray();
    expect(allRows).toHaveLength(1);
    expect(allRows[0]?.message).toBe('legacy row');
    expect(allRows[0]?.tenantId).toBeUndefined();
    expect(allRows[0]?.userId).toBeUndefined();
    expect(await listNotificationsForIdentity(tenantAUserA, testDb)).toEqual([]);
  });

  it('invalidates an in-flight refresh token after the active identity changes', () => {
    const epoch = new NotificationIdentityEpoch();
    const accountAEpoch = epoch.switchTo(JSON.stringify(['tenant-a', 'user-a']));
    expect(epoch.isCurrent(JSON.stringify(['tenant-a', 'user-a']), accountAEpoch)).toBe(true);

    epoch.switchTo(JSON.stringify(['tenant-b', 'user-b']));
    expect(epoch.isCurrent(JSON.stringify(['tenant-a', 'user-a']), accountAEpoch)).toBe(false);
  });
});
