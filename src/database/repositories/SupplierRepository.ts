
import { db } from '@/core/db';
import { AccountingRepository } from '@/database/repositories/AccountingRepository';
import { Supplier } from '@/types';
import { generateEntityUuid } from '@/utils/uuid';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { deduplicatePartnersByName, findPartnerByNormalizedName, matchesPartnerSearch, normalizePartnerSearchValue } from '@/features/accounting/utils/partnerSearch';


const partnerSaveLocks = new Map<string, Promise<void>>();

async function withPartnerSaveLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = partnerSaveLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => gate);
  partnerSaveLocks.set(key, queued);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (partnerSaveLocks.get(key) === queued) partnerSaveLocks.delete(key);
  }
}

function getTrustedPartnerScope() {
  const session = TokenProvider.getCurrentSession();
  const user = session.user as any;
  const tenantId = String(session.tenantId || '').trim();
  const userTenantId = String(user?.tenantId || user?.tenant_id || '').trim();
  const branchId = typeof session.branchId === 'string' ? session.branchId.trim() : '';
  if (!session.isAuthenticated || !session.token || !tenantId || !user || userTenantId !== tenantId) {
    throw new Error('FAIL_CLOSED: trusted tenant session required for partner lookup/save.');
  }
  return { tenantId, branchId: branchId || null };
}

function newestFirst<T extends object>(records: T[]): T[] {
  return records.sort((a, b) => {
    const date = (record: T) => { const value = record as Record<string, any>; return Date.parse(String(value.Updated_At ?? value.updatedAt ?? value.Created_At ?? value.createdAt ?? '')) || 0; };
    return date(b) - date(a);
  });
}

export const SupplierRepository = {
  getAll: async (): Promise<Supplier[]> => {
    return await db.suppliers.toArray();
  },

  getSuppliers: async (): Promise<Supplier[]> => {
    return await db.suppliers.toArray();
  },

  searchSuppliers: async (term: string): Promise<any[]> => {
    const { tenantId } = getTrustedPartnerScope();
    const records = await db.suppliers.toArray();
    const scoped = newestFirst(records.filter((record: any) =>
      record?.tenantId === tenantId && matchesPartnerSearch(record, term)
    ));
    return deduplicatePartnersByName(scoped).slice(0, 10);
  },

  searchCustomers: async (term: string): Promise<any[]> => {
    const { tenantId, branchId } = getTrustedPartnerScope();
    const records = await db.customers.toArray();
    const scoped = newestFirst(records.filter((record: any) =>
      record?.tenantId === tenantId &&
      (!record.branchId || (branchId !== null && record.branchId === branchId)) &&
      matchesPartnerSearch(record, term)
    ));
    return deduplicatePartnersByName(scoped).slice(0, 10);
  },

  getCustomers: async (): Promise<any[]> => {
    return await db.customers.toArray();
  },

  getById: async (id: string, type?: 'S' | 'C'): Promise<Supplier | undefined> => {
    if (type === 'C' || (!type && id.startsWith('C-'))) return db.customers.get(id);
    if (type === 'S' || (!type && id.startsWith('S-'))) return db.suppliers.get(id);
    const customer = await db.customers.get(id);
    return customer || db.suppliers.get(id);
  },

  save: async (partner: Supplier, type?: 'S' | 'C'): Promise<string> => {
    const isCustomer = type === 'C' || (!type && (
      partner.id?.startsWith('C-') || partner.Supplier_ID?.startsWith('C-') ||
      Boolean(partner.Customer_ID && !partner.Supplier_ID)
    ));
    const table = isCustomer ? db.customers : db.suppliers;
    const partnerId = partner.id || partner.Supplier_ID || partner.Customer_ID;
    if (partnerId) {
      const scope = getTrustedPartnerScope();
      const existing = await SupplierRepository.getById(partnerId, isCustomer ? 'C' : 'S');
      if (existing && existing.tenantId !== scope.tenantId) {
        throw new Error('FAIL_CLOSED: partner update is outside the active tenant.');
      }
      if (existing && isCustomer && existing.branchId && existing.branchId !== scope.branchId) {
        throw new Error('FAIL_CLOSED: customer update is outside the active branch.');
      }
      const partnerPayload: any = {
        ...partner,
        id: partnerId,
        Supplier_ID: partnerId,
        Customer_ID: partnerId,
        tenantId: scope.tenantId
      };
      if (isCustomer) {
        if (existing?.branchId) partnerPayload.branchId = existing.branchId;
        else if (!existing && scope.branchId) partnerPayload.branchId = scope.branchId;
        else delete partnerPayload.branchId;
      } else {
        delete partnerPayload.branchId;
      }
      const masterFields = ['name', 'Supplier_Name', 'Customer_Name', 'phone', 'Phone', 'email', 'Email', 'address', 'Address', 'taxNumber', 'Tax_Number', 'isActive', 'Is_Active'];
      const masterDataChanged = !existing || masterFields.some((field) =>
        (partner as any)[field] !== undefined && (partner as any)[field] !== (existing as any)[field]
      );
      if (existing && !masterDataChanged) {
        await table.put({ ...existing, ...partnerPayload });
        return partnerId;
      }
      if (isCustomer) return String(await db.saveCustomer(partnerPayload as any));
      return String(await db.saveSupplier(partnerPayload as any));
    }

    const scope = getTrustedPartnerScope();
    const normalizedName = String(partner.Supplier_Name || partner.Customer_Name || partner.name || '').trim();
    if (!normalizedName) throw new Error('PARTNER_NAME_REQUIRED');
    const lockKey = [scope.tenantId, isCustomer ? 'C' : 'S', normalizePartnerSearchValue(normalizedName)].join(':');

    return withPartnerSaveLock(lockKey, async () => {
      const records = await table.toArray();
      const inScope = records.filter((record: any) =>
        record?.tenantId === scope.tenantId &&
        (!isCustomer || !record.branchId || (scope.branchId !== null && record.branchId === scope.branchId))
      );
      const result = findPartnerByNormalizedName(inScope, normalizedName);
      if (result.status === 'ambiguous') {
        throw new Error('PARTNER_NAME_AMBIGUOUS: matching records have conflicting phone or tax identifiers.');
      }
      if (result.status === 'matched') return String((result.partner as any).id || (result.partner as any).Supplier_ID || (result.partner as any).Customer_ID);

      const newId = generateEntityUuid();
      const payload: any = {
        ...partner,
        id: newId,
        Supplier_ID: newId,
        Customer_ID: newId,
        tenantId: scope.tenantId,
        ...(isCustomer && scope.branchId ? { branchId: scope.branchId } : {})
      };
      // Never inherit caller-provided tenant/branch scope. Suppliers are tenant-wide;
      // customers are bound to the trusted active branch when one is present.
      if (!isCustomer) delete payload.branchId;
      if (isCustomer && !scope.branchId) delete payload.branchId;
      if (isCustomer) await db.saveCustomer(payload);
      else await db.saveSupplier(payload);
      return newId;
    });
  },

  delete: async (id: string, type?: 'S' | 'C'): Promise<void> => {
    if (type === 'C' || (!type && id.startsWith('C-'))) return db.customers.delete(id);
    if (type === 'S' || (!type && id.startsWith('S-'))) return db.suppliers.delete(id);
    const customer = await db.customers.get(id);
    if (customer) return db.customers.delete(id);
    return db.suppliers.delete(id);
  },

  postToLedger: async (entry: any, tx?: any): Promise<void> => {
    const journalEntriesTable = tx ? tx.table('journalEntries') : db.journalEntries;
    await journalEntriesTable.add({
      ...entry,
      created_at: new Date().toISOString()
    });
  },

  getPartnerBalance: async (id: string, type: 'S' | 'C'): Promise<number> => {
    const partner = await SupplierRepository.getById(id, type);
    return partner?.balance || 0;
  },

  getLedger: async (partnerId: string, start?: string, end?: string): Promise<any[]> => {
    let entries = (await AccountingRepository.getEntries()).filter((entry: any) => entry.partnerId === partnerId);

    if (start) {
      entries = entries.filter((e: any) => e.date >= start);
    }
    if (end) {
      entries = entries.filter((e: any) => e.date <= end);
    }

    return entries.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  },

  getInvoicePaymentHistory: async (invoiceId: string): Promise<any[]> => {
    // Invoice-to-voucher allocations are persisted in the link table, not vouchers.
    const links = await db.voucherInvoiceLinks.where('invoiceId').equals(invoiceId).toArray();
    if (links.length === 0) return [];

    const voucherIds = [...new Set(
      links
        .map((link: any) => link.voucherId)
        .filter((voucherId: unknown): voucherId is string =>
          typeof voucherId === 'string' && voucherId.length > 0
        )
    )];
    if (voucherIds.length === 0) return [];

    const vouchers = await db.vouchers.where('id').anyOf(voucherIds).toArray();
    const vouchersById = new Map<string, any>(vouchers.map((voucher: any) => [voucher.id, voucher]));

    // Preserve each invoice allocation amount. A voucher may pay several invoices,
    // so voucher.amount would overstate the payment shown against this invoice.
    return links.flatMap((link: any) => {
      const voucher = vouchersById.get(link.voucherId);
      if (!voucher) return [];

      return [{
        id: voucher.id,
        voucherId: voucher.voucher_id || voucher.voucherNumber || voucher.voucherId || voucher.id,
        date: voucher.date,
        amount: link.Paid_Amount ?? link.amount ?? 0
      }];
    });
  }
};
