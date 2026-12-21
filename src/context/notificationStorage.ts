import Dexie, { type Table } from 'dexie';

export type NotificationType = 'info' | 'success' | 'error' | 'warning';

export interface NotificationIdentity {
  tenantId: string;
  userId: string;
}

export interface DbNotification {
  id?: number;
  message: string;
  type: NotificationType;
  timestamp: number;
  isRead: number;
  // Optional only for legacy rows created before the identity-scoped schema.
  tenantId?: string;
  userId?: string;
}

export interface NewDbNotification {
  message: string;
  type: NotificationType;
  timestamp: number;
  isRead: number;
}

export class PharmaFlowNotificationsDB extends Dexie {
  notifications!: Table<DbNotification, number>;

  constructor(name = 'PharmaFlowNotificationsDB') {
    super(name);
    this.version(1).stores({
      notifications: '++id, type, timestamp, isRead'
    });
    // Non-destructive upgrade: legacy rows remain intact but are not assigned to a user.
    this.version(2).stores({
      notifications: '++id, type, timestamp, isRead, [tenantId+userId], [tenantId+userId+timestamp]'
    });
  }
}

export const notificationsDb = new PharmaFlowNotificationsDB();

export function getNotificationIdentityKey(identity: NotificationIdentity | null): string | null {
  if (!identity) return null;
  const tenantId = identity.tenantId.trim();
  const userId = identity.userId.trim();
  return tenantId && userId ? JSON.stringify([tenantId, userId]) : null;
}

export class NotificationIdentityEpoch {
  private currentKey: string | null = null;
  private generation = 0;

  switchTo(identityKey: string | null): number {
    if (this.currentKey !== identityKey) {
      this.currentKey = identityKey;
      this.generation += 1;
    }
    return this.generation;
  }

  isCurrent(identityKey: string | null, generation: number): boolean {
    return this.currentKey === identityKey && this.generation === generation;
  }
}

function hasValidIdentity(identity: NotificationIdentity | null | undefined): identity is NotificationIdentity {
  return Boolean(
    identity &&
    typeof identity.tenantId === 'string' && identity.tenantId.trim() &&
    typeof identity.userId === 'string' && identity.userId.trim()
  );
}

function scopedTable(identity: NotificationIdentity, database: PharmaFlowNotificationsDB = notificationsDb) {
  return database.notifications
    .where('[tenantId+userId]')
    .equals([identity.tenantId.trim(), identity.userId.trim()]);
}

export async function listNotificationsForIdentity(
  identity: NotificationIdentity | null,
  database: PharmaFlowNotificationsDB = notificationsDb
): Promise<DbNotification[]> {
  if (!hasValidIdentity(identity)) return [];
  const rows = await scopedTable(identity, database).toArray();
  return rows.sort((a, b) => b.timestamp - a.timestamp);
}

export async function addNotificationForIdentity(
  identity: NotificationIdentity | null,
  notification: NewDbNotification,
  database: PharmaFlowNotificationsDB = notificationsDb
): Promise<number | undefined> {
  if (!hasValidIdentity(identity)) return undefined;

  return database.transaction('rw', database.notifications, async () => {
    const tenantId = identity.tenantId.trim();
    const userId = identity.userId.trim();
    const id = await database.notifications.add({ ...notification, tenantId, userId });
    const scopedRows = await scopedTable({ tenantId, userId }, database).toArray();
    if (scopedRows.length > 50) {
      const oldest = scopedRows
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(0, scopedRows.length - 50)
        .map((row) => row.id)
        .filter((rowId): rowId is number => typeof rowId === 'number');
      if (oldest.length) await database.notifications.bulkDelete(oldest);
    }
    return id;
  });
}

export async function markNotificationAsReadForIdentity(
  identity: NotificationIdentity | null,
  id: number,
  database: PharmaFlowNotificationsDB = notificationsDb
): Promise<void> {
  if (!hasValidIdentity(identity)) return;
  await database.transaction('rw', database.notifications, async () => {
    const row = await database.notifications.get(id);
    if (
      row?.tenantId === identity.tenantId.trim() &&
      row?.userId === identity.userId.trim()
    ) {
      await database.notifications.update(id, { isRead: 1 });
    }
  });
}

export async function markAllNotificationsAsReadForIdentity(
  identity: NotificationIdentity | null,
  database: PharmaFlowNotificationsDB = notificationsDb
): Promise<void> {
  if (!hasValidIdentity(identity)) return;
  await scopedTable(identity, database).filter((row) => row.isRead === 0).modify({ isRead: 1 });
}

export async function clearNotificationsForIdentity(
  identity: NotificationIdentity | null,
  database: PharmaFlowNotificationsDB = notificationsDb
): Promise<void> {
  if (!hasValidIdentity(identity)) return;
  await scopedTable(identity, database).delete();
}
