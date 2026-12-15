import { generateEntityUuid } from '@/utils/uuid';

type PartnerEntityType = 'CUSTOMER' | 'SUPPLIER';
type PartnerSyncEngine = {
  enqueueWithinTransaction(operation: string, payload: Record<string, unknown>, entityType: string, idempotencyKey?: string, options?: { tenantId?: string; branchId?: string }): Promise<unknown>;
};
type PartnerDatabase = {
  customers: any; suppliers: any; syncQueue: any; outbox: any;
  transaction(mode: 'rw', tables: any[], callback: () => Promise<unknown>): Promise<unknown>;
};

export async function persistPartnerWithOutbox(params: {
  db: PartnerDatabase; engine: PartnerSyncEngine; entityType: PartnerEntityType;
  partner: Record<string, any>; tenantId: string; branchId: string;
}): Promise<string> {
  const { db, engine, entityType, partner, tenantId, branchId } = params;
  if (!tenantId?.trim() || !branchId?.trim()) throw new Error('TRUSTED_PARTNER_SYNC_CONTEXT_REQUIRED');
  const legacyId = entityType === 'CUSTOMER'
    ? partner.Customer_ID || partner.Supplier_ID
    : partner.Supplier_ID || partner.Customer_ID;
  const id = String(partner.id || legacyId || generateEntityUuid()).trim();
  if (!id) throw new Error('PARTNER_ID_REQUIRED');
  const table = entityType === 'CUSTOMER' ? db.customers : db.suppliers;
  if (!table || !db.syncQueue || !db.outbox) throw new Error('PARTNER_OUTBOX_STORAGE_REQUIRED');
  const name = String(partner.Customer_Name || partner.Supplier_Name || partner.name || partner.Name || '').trim();
  if (!name) throw new Error('PARTNER_NAME_REQUIRED');
  const phone = String(partner.Phone ?? partner.phone ?? '');
  const email = String(partner.Email ?? partner.email ?? '');
  const isActive = Boolean(partner.isActive ?? partner.Is_Active ?? true);
  const now = new Date().toISOString();

  await db.transaction('rw', [table, db.syncQueue, db.outbox], async () => {
    const existing = await table.get(id);
    const priorVersion = Math.max(Number(existing?.version) || 0, Number(partner.version) || 0);
    const version = existing ? priorVersion + 1 : Math.max(1, priorVersion);
    const balanceValue = Number(partner.balance ?? partner.Balance ?? existing?.balance ?? 0);
    const balance = Number.isFinite(balanceValue) ? balanceValue : 0;
    const operation = existing && (
      existing.isSynced === true || existing.is_synced === 1 || existing.syncStatus === 'SYNCED'
    ) ? 'UPDATE' : 'CREATE';

    const localRecord = {
      ...(existing || {}), ...partner, id,
      Customer_ID: id, Supplier_ID: id,
      Customer_Name: name, Supplier_Name: name, Name: name, name,
      Phone: phone, phone, Email: email, email, balance,
      tenantId, tenant_id: tenantId,
      isActive, Is_Active: isActive, is_active: isActive,
      version, createdAt: existing?.createdAt || partner.createdAt || partner.Created_At || now,
      updatedAt: now, updated_at: now,
      isSynced: false, is_synced: 0, syncStatus: 'PENDING'
    };
    const syncPayload = { id, name, phone: phone || undefined, email: email || undefined, isActive, version, updatedAt: now };

    await table.put(localRecord);
    await engine.enqueueWithinTransaction(operation, syncPayload, entityType, undefined, { tenantId, branchId });
  });
  return id;
}
