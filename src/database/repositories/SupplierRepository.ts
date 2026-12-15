
import { db } from '@/core/db';
import { Supplier } from '@/types';
import { generateEntityUuid } from '@/utils/uuid';

export const SupplierRepository = {
  getAll: async (): Promise<Supplier[]> => {
    return await db.suppliers.toArray();
  },

  getSuppliers: async (): Promise<Supplier[]> => {
    return await db.suppliers.toArray();
  },

  searchSuppliers: async (term: string): Promise<any[]> => {
    return await db.suppliers
      .filter((c: any) => 
        (c.Supplier_Name.toLowerCase().includes(term.toLowerCase()) || 
         c.Supplier_ID.toLowerCase().includes(term.toLowerCase())) &&
        c.Is_Active !== false
      )
      .limit(10)
      .toArray();
  },

  searchCustomers: async (term: string): Promise<any[]> => {
    return await db.customers
      .filter((c: any) => 
        (c.Supplier_Name.toLowerCase().includes(term.toLowerCase()) || 
         c.Supplier_ID.toLowerCase().includes(term.toLowerCase())) &&
        c.Is_Active !== false
      )
      .limit(10)
      .toArray();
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
    const partnerId = partner.id || partner.Supplier_ID || partner.Customer_ID || generateEntityUuid();
    const partnerPayload = { ...partner, id: partnerId, Supplier_ID: partnerId, Customer_ID: partnerId };
    const existing = await SupplierRepository.getById(partnerId, isCustomer ? 'C' : 'S');
    const masterFields = ['name', 'Supplier_Name', 'Customer_Name', 'phone', 'Phone', 'email', 'Email', 'address', 'Address', 'taxNumber', 'Tax_Number', 'isActive', 'Is_Active'];
    const masterDataChanged = !existing || masterFields.some((field) =>
      (partner as any)[field] !== undefined && (partner as any)[field] !== (existing as any)[field]
    );
    if (existing && !masterDataChanged) {
      const table = isCustomer ? db.customers : db.suppliers;
      await table.put({ ...existing, ...partnerPayload });
      return partnerId;
    }
    if (isCustomer) return String(await db.saveCustomer(partnerPayload as any));
    return String(await db.saveSupplier(partnerPayload as any));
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
    let query = db.journalEntries.where('partnerId').equals(partnerId);
    
    let entries = await query.toArray();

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
