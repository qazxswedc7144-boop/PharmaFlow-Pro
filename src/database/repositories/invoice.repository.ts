
import { db, getCurrentUserSession } from '@/core/db';
import { Sale, Purchase } from '@/types';
import { writeDiagnosticLog } from '@/services/system/diagnosticLogger';
import { getNextBranchSalesInvoiceNumber } from '@/features/sales/utils/salesInvoiceNumber';
import {
  FORBIDDEN_BRANCH_SCOPE_IDS,
  FORBIDDEN_TENANT_SCOPE_IDS,
  normalizeScopeId
} from '@/core/security/trustedScope';

const normalizeInvoiceType = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toUpperCase() : '';

const extractDeclaredInvoiceTypes = (record: any): string[] =>
  [record?.type, record?.Type, record?.invoiceType, record?.invoice_type]
    .map(normalizeInvoiceType)
    .filter(Boolean);

const isPurchaseReturnRecord = (record: any): boolean => {
  const types = extractDeclaredInvoiceTypes(record);
  if (types.some(t => ['RETURN_PURCHASE', 'PURCHASE_RETURN', 'PURCHASES_RETURN'].includes(t))) {
    return true;
  }
  const hasPurchaseMarker =
    types.some(t => t === 'PURCHASE' || t.includes('PURCHASE')) ||
    Boolean(record?.purchase_id || record?.purchaseId || record?.originalPurchaseId || record?.original_purchase_id);
  const hasArabicPurchaseReturnMarker = types.some(type =>
    (type.includes('مشتريات') || type.includes('شراء')) &&
    (record?.isReturn === true || type.includes('مرتجع'))
  );
  return (record?.isReturn === true && hasPurchaseMarker) || hasArabicPurchaseReturnMarker;
};

export const isSalesReturnRecord = (record: any): boolean => {
  if (!record || isPurchaseReturnRecord(record)) return false;
  const types = extractDeclaredInvoiceTypes(record);
  if (types.some(t => ['PURCHASE', 'RETURN_PURCHASE', 'PURCHASE_RETURN', 'PURCHASES_RETURN'].includes(t))) {
    return false;
  }
  if (types.some(t => ['RETURN_SALE', 'SALE_RETURN', 'SALES_RETURN'].includes(t))) {
    return true;
  }
  if (record.isReturn === true) {
    // Only classify isReturn=true as a sales return when not marked as purchase
    return types.length === 0 || types.some(t => t === 'SALE' || t.includes('SALE') || t.includes('RETURN') || t.includes('مرتجع'));
  }
  return false;
};

const matchesInvoiceType = (
  invoice: any,
  expected: 'SALE' | 'PURCHASE',
  allowUndeclared = false
): boolean => {
  const primaryTypes = [invoice?.type, invoice?.Type]
    .map(normalizeInvoiceType)
    .filter(Boolean);
  const invoiceTypeAliases = [invoice?.invoiceType, invoice?.invoice_type]
    .map(normalizeInvoiceType)
    .filter(Boolean);
  const recognizedInvoiceTypeAliases = invoiceTypeAliases.filter(type =>
    ['SALE', 'PURCHASE', 'RETURN_PURCHASE', 'PURCHASE_RETURN'].includes(type)
  );
  const declaredTypes = [...primaryTypes, ...recognizedInvoiceTypeAliases];
  const allowedTypes = expected === 'SALE'
    ? new Set(['SALE'])
    : new Set(['PURCHASE', 'RETURN_PURCHASE', 'PURCHASE_RETURN']);

  // Legacy rows may omit a document type; when present, every declared type must match.
  return declaredTypes.length > 0
    ? declaredTypes.every(type => allowedTypes.has(type))
    : allowUndeclared;
};

const getInvoiceSequence = (value: unknown, type: 'SALE' | 'PURCHASE'): number | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const normalized = String(value).trim();
  if (!normalized) return null;

  const match = normalized.match(/[0-9]+$/);
  if (!match?.[0]) return null;

  const prefix = normalized.slice(0, -match[0].length).replace(/[-_/]$/, '').toUpperCase();
  const allowedPrefixes = type === 'SALE' ? ['INV', 'SALE', 'SAL'] : ['PUR', 'PURCHASE'];
  if (prefix && !allowedPrefixes.includes(prefix)) return null;

  const sequence = Number(match[0]);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null;
};

const getTrustedInvoiceScope = () => {
  const session = getCurrentUserSession();
  const tenantId = normalizeScopeId(session.tenantId);
  const branchId = normalizeScopeId(session.branchId);
  if (
    !tenantId ||
    !branchId ||
    FORBIDDEN_TENANT_SCOPE_IDS.has(tenantId) ||
    FORBIDDEN_BRANCH_SCOPE_IDS.has(branchId)
  ) {
    throw new Error('FAIL_CLOSED: Trusted tenantId and branchId are required for invoice access.');
  }
  return { tenantId, branchId };
};

const belongsToCurrentInvoiceScope = (
  record: any,
  scope: { tenantId: string; branchId: string }
): boolean => {
  const rawTenantId = record?.tenantId ?? record?.tenant_id;
  const rawBranchId = record?.branchId ?? record?.branch_id;
  const recordTenantId = typeof rawTenantId === 'string' ? rawTenantId.trim() : '';
  const recordBranchId = typeof rawBranchId === 'string' ? rawBranchId.trim() : '';
  if (!recordTenantId || !recordBranchId) return false;
  return recordTenantId === scope.tenantId && recordBranchId === scope.branchId;
};


export const InvoiceRepository = {
  getUnifiedInvoice: async (id: string): Promise<(Sale | Purchase | Record<string, unknown>) | null> => {
    const scope = getTrustedInvoiceScope();
    // Try to find in sales then purchases, enforcing strict tenant + branch isolation
    const sale = await db.sales.get(id);
    if (sale && belongsToCurrentInvoiceScope(sale, scope)) {
      return { ...sale, finalTotal: sale.finalTotal || 0, paidAmount: sale.paidAmount || 0 };
    }

    const purchase = await db.purchases.get(id);
    if (purchase && belongsToCurrentInvoiceScope(purchase, scope)) {
      return { ...purchase, finalTotal: purchase.totalAmount || 0, paidAmount: purchase.paidAmount || 0 };
    }

    const unified = await db.invoices.get(id);
    if (unified && belongsToCurrentInvoiceScope(unified, scope)) {
      return {
        ...unified,
        finalTotal: (unified as any).finalTotal ?? (unified as any).totalAmount ?? 0,
        paidAmount: (unified as any).paidAmount || 0
      };
    }

    return null;
  },

  getSaleById: async (id: string): Promise<Sale | undefined> => {
    const scope = getTrustedInvoiceScope();
    const legacySale = await db.sales.get(id);
    if (legacySale) {
      return belongsToCurrentInvoiceScope(legacySale, scope) ? legacySale as Sale : undefined;
    }

    const unifiedInvoice = await db.invoices.get(id);
    if (!unifiedInvoice || !matchesInvoiceType(unifiedInvoice, 'SALE') ||
        !belongsToCurrentInvoiceScope(unifiedInvoice, scope)) return undefined;
    return unifiedInvoice as unknown as Sale;
  },

  getPurchaseById: async (id: string): Promise<Purchase | undefined> => {
    const scope = getTrustedInvoiceScope();
    const legacyPurchase = await db.purchases.get(id);
    if (legacyPurchase) {
      return matchesInvoiceType(legacyPurchase, 'PURCHASE', true) &&
        belongsToCurrentInvoiceScope(legacyPurchase, scope)
        ? legacyPurchase as Purchase
        : undefined;
    }

    const unifiedInvoice = await db.invoices.get(id);
    if (!unifiedInvoice || !matchesInvoiceType(unifiedInvoice, 'PURCHASE') ||
        !belongsToCurrentInvoiceScope(unifiedInvoice, scope)) return undefined;
    return unifiedInvoice as unknown as Purchase;
  },

  saveSale: async (...args: any[]): Promise<unknown> => {
    const sale = await (db.processSale as any)(...args);
    return sale;
  },

  savePurchase: async (...args: any[]): Promise<unknown> => {
    try {
      return await (db.processPurchase as any)(...args);
    } catch (error) {
      try {
        const session = getCurrentUserSession();
        await writeDiagnosticLog(db, error, {
          operation: 'DEXIE_SAVE_PURCHASE',
          tenantId: session.tenantId,
          userId: session.userId,
          context: {
            invoiceId: args[3] ? String(args[3]) : undefined,
            invoiceNumber: args[9] ? String(args[9]) : undefined,
            branchId: session.branchId || undefined
          }
        });
      } catch (loggingError) {
        console.warn('[InvoiceRepository] Could not record purchase save diagnostic:', loggingError);
      }
      throw error;
    }
  },

  generateInvoiceNumber: async (type: 'SALE' | 'PURCHASE' = 'SALE'): Promise<string> => {
    const prefix = type === 'SALE' ? 'SAL' : 'PUR';
    const [legacyRecords, unifiedRecords] = await Promise.all([
      db[type === 'SALE' ? 'sales' : 'purchases'].toArray(),
      db.invoices.where('type').equals(type).toArray()
    ]);
    const records = [...legacyRecords, ...unifiedRecords];
    if (type === 'SALE') {
      const scope = getTrustedInvoiceScope();
      return getNextBranchSalesInvoiceNumber(records as unknown as Record<string, unknown>[], scope.tenantId, scope.branchId);
    }
    const numberFields = type === 'SALE'
      ? ['SaleID', 'saleId', 'invoice_number', 'invoiceNumber', 'invoiceId']
      : ['invoiceId', 'purchase_id', 'purchaseId', 'invoice_number', 'invoiceNumber'];

    const highestSequence = records.reduce((highest, record: any) => {
      for (const field of numberFields) {
        const sequence = getInvoiceSequence(record?.[field], type);
        if (sequence !== null && sequence > highest) highest = sequence;
      }
      return highest;
    }, 1000);

    return `${prefix}-${highestSequence + 1}`;
  },

  isNumberDuplicate: async (num: string, type: 'SALE' | 'PURCHASE', excludeId?: string | null): Promise<boolean> => {
    const table = type === 'SALE' ? db.sales : db.purchases;
    const field = type === 'SALE' ? 'SaleID' : 'invoiceId';
    
    const matches = await table.where(field).equals(num).toArray();
    if (excludeId) {
      return matches.some(m => m.id !== excludeId);
    }
    return matches.length > 0;
  },

  getArchiveSales: async (): Promise<Sale[]> => {
    const scope = getTrustedInvoiceScope();
    const sales = await db.sales.where('InvoiceStatus').equals('POSTED').toArray();
    return sales.filter(sale => belongsToCurrentInvoiceScope(sale, scope));
  },

  getArchivePurchases: async (): Promise<Purchase[]> => {
    const scope = getTrustedInvoiceScope();
    const purchases = await db.purchases.where('invoiceStatus').equals('POSTED').toArray();
    return purchases.filter(purchase => belongsToCurrentInvoiceScope(purchase, scope));
  },

  getSavedInvoices: async (): Promise<Sale[]> => {
    const scope = getTrustedInvoiceScope();
    const drafts = await db.sales.where('InvoiceStatus').equals('DRAFT').toArray();
    return drafts.filter(sale => belongsToCurrentInvoiceScope(sale, scope));
  },

  getRecentInvoices: async (): Promise<Array<(Sale | Purchase) & { entityType: 'SALE' | 'PURCHASE' }>> => {
    const scope = getTrustedInvoiceScope();
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
    
    const sales = (await db.sales
      .where('Date')
      .above(ninetyDaysAgo.toISOString())
      .toArray()).filter(sale => belongsToCurrentInvoiceScope(sale, scope));
      
    const purchases = (await db.purchases
      .where('date')
      .above(ninetyDaysAgo.toISOString())
      .toArray()).filter(purchase => belongsToCurrentInvoiceScope(purchase, scope));
      
    return [
      ...sales.map(s => ({ ...s, entityType: 'SALE' as const })),
      ...purchases.map(p => ({ ...p, entityType: 'PURCHASE' as const }))
    ].sort((a, b) => {
      const dateA = new Date(
        (a as Sale).Date || (a as Sale).date || (a as Purchase).date ||
        (a as any).createdAt || (a as any).created_at || 0
      ).getTime();
      const dateB = new Date(
        (b as Sale).Date || (b as Sale).date || (b as Purchase).date ||
        (b as any).createdAt || (b as any).created_at || 0
      ).getTime();
      return dateB - dateA;
    });
  },

  getInvoicesArchive: async (): Promise<Array<(Sale | Purchase) & { entityType: 'SALE' | 'PURCHASE' }>> => {
    const scope = getTrustedInvoiceScope();
    const [rawSales, rawSalesReturns, rawPurchases] = await Promise.all([
      db.getSales(),
      db.invoices
        .where('tenantId')
        .equals(scope.tenantId)
        .filter((inv: any) => isSalesReturnRecord(inv))
        .toArray(),
      db.getPurchases({ includeReturns: true })
    ]);

    const seenSaleIds = new Set<string>();
    const scopedSales: any[] = [];
    for (const sale of [...rawSales, ...rawSalesReturns]) {
      if (!belongsToCurrentInvoiceScope(sale, scope)) continue;
      const saleId = String((sale as any)?.id || '');
      if (saleId && seenSaleIds.has(saleId)) continue;
      if (saleId) seenSaleIds.add(saleId);
      scopedSales.push(sale);
    }

    const scopedPurchases = rawPurchases.filter(purchase =>
      belongsToCurrentInvoiceScope(purchase, scope)
    );

    return [
      ...scopedSales.map(s => ({ ...s, entityType: 'SALE' as const })),
      ...scopedPurchases.map(p => ({ ...p, entityType: 'PURCHASE' as const }))
    ];
  },

  getBlockingDependency: async (
    invoiceId: string,
    type: 'SALE' | 'PURCHASE',
    tx?: any
  ): Promise<string | null> => {
    if (!invoiceId) return null;
    const scope = getTrustedInvoiceScope();
    const table = (name: string) => tx?.table ? tx.table(name) : db.table(name);

    const links = await table('voucherInvoiceLinks').where('invoiceId').equals(invoiceId).toArray();
    for (const link of links) {
      const linkTenantId = link?.tenantId ?? link?.tenant_id;
      if (!linkTenantId) throw new Error('INVOICE_DEPENDENCY_SCOPE_UNVERIFIABLE');
      if (linkTenantId !== scope.tenantId) continue;
      const paidAmount = Number(link.Paid_Amount ?? link.paid_amount ?? link.amount);
      if (Number.isFinite(paidAmount) && paidAmount <= 0) continue;
      const linkBranchId = link?.branchId ?? link?.branch_id;
      if (linkBranchId && linkBranchId !== scope.branchId) continue;
      if (linkBranchId === scope.branchId) return 'INVOICE_HAS_ACTIVE_PAYMENT_ALLOCATIONS';

      const voucherId = String(link.voucherId || link.voucher_id || '');
      if (!voucherId) return 'INVOICE_HAS_ACTIVE_PAYMENT_ALLOCATIONS';
      const safeGetVoucherSource = async (tableName: string) => {
        try {
          return await table(tableName).get(voucherId);
        } catch {
          return undefined;
        }
      };
      const [voucher, receipt, payment] = await Promise.all([
        safeGetVoucherSource('vouchers'),
        safeGetVoucherSource('receipts'),
        safeGetVoucherSource('payments')
      ]);
      const source = voucher || receipt || payment;
      if (!source) return 'INVOICE_HAS_ACTIVE_PAYMENT_ALLOCATIONS';
      const voucherTenantId = source.tenantId ?? source.tenant_id;
      const voucherBranchId = source.branchId ?? source.branch_id;
      if (!voucherTenantId || !voucherBranchId) throw new Error('INVOICE_DEPENDENCY_SCOPE_UNVERIFIABLE');
      if (voucherTenantId === scope.tenantId && voucherBranchId === scope.branchId) {
        return 'INVOICE_HAS_ACTIVE_PAYMENT_ALLOCATIONS';
      }
    }

    const movements = await table('inventoryTransactions').toArray();
    const returnTypes = type === 'SALE'
      ? new Set(['SALE_RETURN', 'RETURN_SALE', 'SALES_RETURN'])
      : new Set(['PURCHASE_RETURN', 'RETURN_PURCHASE']);
    for (const movement of movements) {
      const originalReference = movement?.originalReferenceId || movement?.original_reference_id ||
        movement?.originalSaleId || movement?.original_sale_id ||
        movement?.originalPurchaseId || movement?.original_purchase_id;
      const movementType = String(
        movement?.SourceDocumentType || movement?.sourceDocType ||
        movement?.source_doc_type || movement?.docType || movement?.documentType || ''
      ).trim().toUpperCase();
      if (String(originalReference || '') !== invoiceId || !returnTypes.has(movementType)) continue;
      const movementTenantId = movement?.tenantId ?? movement?.tenant_id;
      const movementBranchId = movement?.branchId ?? movement?.branch_id;
      if (!movementTenantId) throw new Error('INVOICE_DEPENDENCY_SCOPE_UNVERIFIABLE');
      if (movementTenantId !== scope.tenantId) continue;
      if (!movementBranchId) return type === 'SALE' ? 'INVOICE_HAS_LINKED_RETURNS' : 'INVOICE_HAS_LINKED_RETURNS';
      if (movementBranchId === scope.branchId) return 'INVOICE_HAS_LINKED_RETURNS';
    }

    const invoices = await table('invoices').toArray();
    const originalIdFields = type === 'SALE'
      ? ['originalSaleId', 'original_sale_id', 'originalInvoiceId', 'original_invoice_id']
      : ['originalPurchaseId', 'original_purchase_id', 'originalInvoiceId', 'original_invoice_id'];
    for (const candidate of invoices) {
      const originalId = originalIdFields
        .map((field) => candidate?.[field])
        .find((value) => value !== undefined && value !== null);
      if (String(originalId || '') !== invoiceId) continue;
      const candidateType = String(candidate?.type || candidate?.Type || candidate?.invoiceType || '').trim().toUpperCase();
      const isReturn = candidate?.isReturn === true ||
        (type === 'SALE' ? ['SALE_RETURN', 'RETURN_SALE', 'SALES_RETURN'].includes(candidateType)
          : ['PURCHASE_RETURN', 'RETURN_PURCHASE'].includes(candidateType));
      if (!isReturn) continue;
      if (!belongsToCurrentInvoiceScope(candidate, scope)) continue;
      const status = String(candidate?.documentStatus || candidate?.document_status ||
        candidate?.InvoiceStatus || candidate?.invoiceStatus || candidate?.status || '').trim().toUpperCase();
      if (!status || ['POSTED', 'CONFIRMED', 'LOCKED'].includes(status)) {
        return 'INVOICE_HAS_LINKED_RETURNS';
      }
    }

    return null;
  },

  checkHasDependencies: async (
    invoiceId: string,
    type: 'SALE' | 'PURCHASE',
    tx?: any
  ): Promise<boolean> => (await InvoiceRepository.getBlockingDependency(invoiceId, type, tx)) !== null
};
