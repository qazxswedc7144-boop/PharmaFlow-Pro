export interface ArchivePartnerInvoice {
  entityType: 'SALE' | 'PURCHASE'; tenantId?: string; tenant_id?: string;
  partnerId?: string; partner_id?: string; customerId?: string; customer_id?: string;
  supplierId?: string; supplier_id?: string; partnerName?: string; customerName?: string;
  CustomerName?: string; supplierName?: string; [key: string]: unknown;
}
type ArchivePartnerRecord = {
  id?: string; tenantId?: string; Customer_ID?: string; Supplier_ID?: string; Partner_ID?: string;
  name?: string; Customer_Name?: string; Supplier_Name?: string; customerName?: string; supplierName?: string;
};
const normalizeName = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  const name = value.trim();
  return ['customer', 'supplier'].includes(name.toLowerCase()) ? '' : name;
};
const partnerNameFromRecord = (partner: ArchivePartnerRecord | undefined): string => {
  if (!partner) return '';
  return normalizeName(partner.name) || normalizeName(partner.Customer_Name) ||
    normalizeName(partner.Supplier_Name) || normalizeName(partner.customerName) || normalizeName(partner.supplierName);
};
export function resolveArchivePartnerName(inv: ArchivePartnerInvoice,
  suppliers: ArchivePartnerRecord[] = [], customers: ArchivePartnerRecord[] = []): string {
  const fallback = inv.entityType === 'SALE' ? 'عميل نقدي' : 'مورد نقدي';
  const storedName = inv.entityType === 'SALE'
    ? normalizeName(inv.customerName) || normalizeName(inv.CustomerName) || normalizeName(inv.partnerName)
    : normalizeName(inv.partnerName) || normalizeName(inv.supplierName);
  if (storedName) return storedName;
  const tenantId = String(inv.tenantId || inv.tenant_id || '').trim();
  const partnerId = String(inv.partnerId || inv.partner_id ||
    (inv.entityType === 'SALE' ? inv.customerId || inv.customer_id : inv.supplierId || inv.supplier_id) || '').trim();
  if (!tenantId || !partnerId) return fallback;
  const candidates = inv.entityType === 'SALE' ? customers : suppliers;
  const partner = candidates.find(record => record.tenantId === tenantId &&
    [record.id, record.Customer_ID, record.Supplier_ID, record.Partner_ID]
      .some(value => typeof value === 'string' && value === partnerId));
  return partnerNameFromRecord(partner) || fallback;
}
