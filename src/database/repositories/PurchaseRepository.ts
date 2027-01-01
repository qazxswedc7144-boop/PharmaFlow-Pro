import { db } from '@/core/db';
import { resolveTrustedSessionScope, normalizeScopeId } from '@/core/security/trustedScope';
import { Purchase } from '@/types';

type PurchaseScope = { tenantId: string; branchId: string };
type AnyRecord = Record<string, any>;

const resolvePurchaseScope = (): PurchaseScope => {
  const scope = resolveTrustedSessionScope({ requireAuth: false, requireBranch: true });
  const tenantId = normalizeScopeId(scope.tenantId);
  const branchId = normalizeScopeId(scope.branchId);
  if (!tenantId) throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED');
  if (!branchId) throw new Error('FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED');
  return { tenantId, branchId };
};

const resolveRecordIdentity = (record: AnyRecord): { tenantId: string; branchId: string } => {
  const tenantId = normalizeScopeId(record?.tenantId);
  const legacyTenantId = normalizeScopeId(record?.tenant_id);
  const branchId = normalizeScopeId(record?.branchId);
  const legacyBranchId = normalizeScopeId(record?.branch_id);
  if ((record?.tenantId != null && !tenantId) || (record?.tenant_id != null && !legacyTenantId)) throw new Error('PURCHASE_SCOPE_INVALID_TENANT_ALIAS');
  if ((record?.branchId != null && !branchId) || (record?.branch_id != null && !legacyBranchId)) throw new Error('PURCHASE_SCOPE_INVALID_BRANCH_ALIAS');
  if (tenantId && legacyTenantId && tenantId !== legacyTenantId) throw new Error('PURCHASE_SCOPE_TENANT_ALIAS_CONFLICT');
  if (branchId && legacyBranchId && branchId !== legacyBranchId) throw new Error('PURCHASE_SCOPE_BRANCH_ALIAS_CONFLICT');
  return { tenantId: tenantId || legacyTenantId, branchId: branchId || legacyBranchId };
};

const assertRecordScope = (record: AnyRecord, scope: PurchaseScope): void => {
  const identity = resolveRecordIdentity(record);
  if (!identity.tenantId || identity.tenantId !== scope.tenantId) throw new Error('CROSS_TENANT_PURCHASE_FORBIDDEN');
  if (!identity.branchId || identity.branchId !== scope.branchId) throw new Error('CROSS_BRANCH_PURCHASE_FORBIDDEN');
};

const readRawRows = async (table: any): Promise<AnyRecord[]> => {
  const collection = table.toCollection();
  const rawCollection = typeof collection.raw === 'function' ? collection.raw() : collection;
  return await rawCollection.toArray();
};

const readInvoiceById = async (table: any, id: string): Promise<AnyRecord | undefined> =>
  (await readRawRows(table)).find(row => row?.id === id);

const getScopedPurchases = async (scope: PurchaseScope, table: any = db.invoices): Promise<AnyRecord[]> =>
  (await readRawRows(table)).filter(row => {
    if (row?.type !== 'PURCHASE') return false;
    try {
      const identity = resolveRecordIdentity(row);
      return identity.tenantId === scope.tenantId && identity.branchId === scope.branchId;
    } catch { return false; }
  });

const getTenantPurchases = async (tenantId: string): Promise<AnyRecord[]> =>
  (await readRawRows(db.invoices)).filter(row => {
    if (row?.type !== 'PURCHASE') return false;
    const primaryTenant = normalizeScopeId(row?.tenantId);
    const legacyTenant = normalizeScopeId(row?.tenant_id);
    if ((primaryTenant && legacyTenant && primaryTenant !== legacyTenant) ||
        (row?.tenantId != null && !primaryTenant) ||
        (row?.tenant_id != null && !legacyTenant)) return false;
    return (primaryTenant || legacyTenant) === tenantId;
  });

const getItemPrice = (item: AnyRecord): number | undefined => {
  for (const candidate of [item?.price, item?.unitPrice, item?.costPrice]) {
    const value = Number(candidate);
    if (candidate !== undefined && candidate !== null && candidate !== '' && Number.isFinite(value)) return value;
  }
  return undefined;
};

const getPurchaseDate = (purchase: AnyRecord): number =>
  new Date(purchase?.date || purchase?.createdAt || purchase?.created_at || 0).getTime();

const getParentInvoiceId = (item: AnyRecord): string =>
  normalizeScopeId(item?.parent_id || item?.parentId || item?.invoiceId || item?.invoice_id || item?.purchaseId || item?.purchase_id);

const matchesProduct = (item: AnyRecord, productId: string): boolean =>
  [item?.product_id, item?.productId, item?.ProductID].some(value => normalizeScopeId(value) === productId);

const assertOptionalTenantMatches = (tenantId: string | undefined, scope: PurchaseScope): void => {
  if (tenantId && normalizeScopeId(tenantId) !== scope.tenantId) throw new Error('CROSS_TENANT_PURCHASE_FORBIDDEN');
};

const updatePaidAmountInTransaction = async (table: any, id: string, amount: number, scope: PurchaseScope): Promise<void> => {
  const purchase = await readInvoiceById(table, id);
  if (!purchase || purchase.type !== 'PURCHASE') throw new Error('CROSS_TENANT_INVOICE_FORBIDDEN_OR_NOT_FOUND: الفاتورة غير موجودة في نطاق المؤسسة الحالي أو غير متاحة.');
  assertRecordScope(purchase, scope);
  const total = Number(purchase.totalAmount ?? purchase.finalTotal ?? 0);
  const currentPaid = Number(purchase.paidAmount ?? 0);
  const remaining = Math.max(0, Math.round((total - currentPaid) * 100) / 100);
  if (remaining <= 0.001) throw new Error('INVOICE_ALREADY_PAID: الفاتورة [' + id + '] مسددة بالكامل بالفعل ولا يمكن تكرار السداد لها.');
  if (amount > remaining + 0.001) throw new Error('OVER_ALLOCATION: مبلغ السداد (' + amount + ') يتجاوز المتبقي على الفاتورة (' + remaining + ').');
  const calculatedPaid = Math.round((currentPaid + amount) * 100) / 100;
  const newPaid = Math.min(total, calculatedPaid);
  const newRemaining = Math.max(0, Math.round((total - newPaid) * 100) / 100);
  await table.put({
    ...purchase, tenantId: scope.tenantId, branchId: scope.branchId,
    paidAmount: newPaid, remainingAmount: newRemaining, remaining: newRemaining,
    paymentStatus: newPaid >= total - 0.001 ? 'PAID' : (newPaid > 0 ? 'PARTIAL' : purchase.paymentStatus),
    updatedAt: new Date().toISOString()
  });
};

export const PurchaseRepository = {
  getAll: async (): Promise<Purchase[]> => {
    const scope = resolvePurchaseScope();
    return await getScopedPurchases(scope) as unknown as Purchase[];
  },

  getById: async (id: string): Promise<Purchase | undefined> => {
    const scope = resolvePurchaseScope();
    const purchase = await readInvoiceById(db.invoices, id);
    if (!purchase || purchase.type !== 'PURCHASE') return undefined;
    assertRecordScope(purchase, scope);
    return purchase as unknown as Purchase;
  },

  save: async (purchase: Purchase): Promise<string> => {
    const scope = resolvePurchaseScope();
    const candidate = purchase as unknown as AnyRecord;
    const identity = resolveRecordIdentity(candidate);
    if (identity.tenantId && identity.tenantId !== scope.tenantId) throw new Error('CROSS_TENANT_PURCHASE_FORBIDDEN');
    if (identity.branchId && identity.branchId !== scope.branchId) throw new Error('CROSS_BRANCH_PURCHASE_FORBIDDEN');
    if (candidate.id) {
      const existing = await readInvoiceById(db.invoices, String(candidate.id));
      if (existing) assertRecordScope(existing, scope);
    }
    const key = await db.invoices.put({
      ...candidate, tenantId: scope.tenantId, branchId: scope.branchId,
      type: 'PURCHASE', updatedAt: new Date().toISOString()
    });
    return String(key);
  },

  delete: async (id: string): Promise<void> => {
    const scope = resolvePurchaseScope();
    await db.safeTransaction('rw', ['invoices'], async (tx: any) => {
      const table = tx.table('invoices');
      const purchase = await readInvoiceById(table, id);
      if (!purchase) return;
      assertRecordScope(purchase, scope);
      await table.delete(id);
    });
  },

  getLastPurchasePriceForItem: async (productId: string): Promise<number> => {
    const scope = resolvePurchaseScope();
    if (!productId) return 0;
    const purchases = await getScopedPurchases(scope);
    const byId = new Map(purchases.map(purchase => [String(purchase.id), purchase]));
    const matches: Array<{ invoice: AnyRecord; item: AnyRecord }> = [];
    try {
      const rows = await readRawRows(db.invoiceItems);
      for (const item of rows) {
        if (!matchesProduct(item, productId)) continue;
        const invoice = byId.get(getParentInvoiceId(item));
        if (invoice) matches.push({ invoice, item });
      }
    } catch {
      // Continue with the embedded invoice-items fallback.
    }
    for (const invoice of purchases) {
      if (!Array.isArray(invoice.items)) continue;
      for (const item of invoice.items) {
        if (item && matchesProduct(item, productId)) matches.push({ invoice, item });
      }
    }
    matches.sort((a, b) => getPurchaseDate(b.invoice) - getPurchaseDate(a.invoice));
    for (const entry of matches) {
      const price = getItemPrice(entry.item);
      if (price !== undefined) return price;
    }
    return 0;
  },

  isInvoiceNumberDuplicate: async (invoiceNumber: string, excludeId?: string): Promise<boolean> => {
    const scope = resolvePurchaseScope();
    // The internal invoice-number namespace is tenant-wide, as documented in phase3-server-renumbering.md.
    return (await getTenantPurchases(scope.tenantId)).some(purchase =>
      purchase.id !== excludeId &&
      (purchase.invoice_number === invoiceNumber || purchase.invoiceNumber === invoiceNumber)
    );
  },

  getNextInvoiceNumber: async (): Promise<string> => {
    const scope = resolvePurchaseScope();
    // Preserve PUR-00001; the documented internal-number namespace is tenant-wide, not branch-wide.
    const count = (await getTenantPurchases(scope.tenantId)).length;
    return 'PUR-' + String(count + 1).padStart(5, '0');
  },

  getItemPurchaseHistory: async (productId: string, limit: number = 5, tenantId?: string): Promise<Purchase[]> => {
    const scope = resolvePurchaseScope();
    assertOptionalTenantMatches(tenantId, scope);
    if (!productId) return [];
    return (await getScopedPurchases(scope))
      .filter(purchase => Array.isArray(purchase.items) && purchase.items.some((item: AnyRecord) => item && matchesProduct(item, productId)))
      .sort((a, b) => getPurchaseDate(b) - getPurchaseDate(a))
      .slice(0, Math.max(0, limit)) as unknown as Purchase[];
  },

  getUnpaidBySupplier: async (supplierId: string): Promise<Purchase[]> => {
    const scope = resolvePurchaseScope();
    return (await getScopedPurchases(scope))
      .filter(purchase => {
        const partnerId = purchase.partnerId || purchase.partner_id || purchase.supplierId || purchase.supplier_id;
        return partnerId === supplierId && Number(purchase.paidAmount ?? 0) < Number(purchase.finalTotal ?? purchase.totalAmount ?? 0);
      })
      .sort((a, b) => getPurchaseDate(a) - getPurchaseDate(b)) as unknown as Purchase[];
  },

  updatePaidAmount: async (id: string, amount: number, tenantId?: string, tx?: any): Promise<void> => {
    const scope = resolvePurchaseScope();
    assertOptionalTenantMatches(tenantId, scope);
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      throw new Error('ALLOCATION_AMOUNT_INVALID: مبلغ السداد يجب أن يكون رقماً موجباً أكبر من الصفر.');
    }
    if (tx) {
      await updatePaidAmountInTransaction(tx.table('invoices'), id, amount, scope);
      return;
    }
    await db.safeTransaction('rw', ['invoices'], async (activeTx: any) => {
      await updatePaidAmountInTransaction(activeTx.table('invoices'), id, amount, scope);
    });
  },

  settleSupplierFIFO: async (supplierId: string, amount: number): Promise<void> => {
    const scope = resolvePurchaseScope();
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      throw new Error('ALLOCATION_AMOUNT_INVALID: مبلغ التسوية يجب أن يكون رقماً موجباً أكبر من الصفر.');
    }
    await db.safeTransaction('rw', ['invoices'], async (tx: any) => {
      const table = tx.table('invoices');
      const purchases = (await getScopedPurchases(scope, table))
        .filter(purchase => {
          const partnerId = purchase.partnerId || purchase.partner_id || purchase.supplierId || purchase.supplier_id;
          return partnerId === supplierId && Number(purchase.paidAmount ?? 0) < Number(purchase.finalTotal ?? purchase.totalAmount ?? 0);
        })
        .sort((a, b) => getPurchaseDate(a) - getPurchaseDate(b));
      let remaining = amount;
      for (const purchase of purchases) {
        if (remaining <= 0) break;
        const total = Number(purchase.totalAmount ?? purchase.finalTotal ?? 0);
        const paid = Number(purchase.paidAmount ?? 0);
        const owed = Math.max(0, Math.round((total - paid) * 100) / 100);
        if (owed <= 0) continue;
        const toPay = Math.min(remaining, owed);
        await PurchaseRepository.updatePaidAmount(String(purchase.id), toPay, scope.tenantId, tx);
        remaining = Math.round((remaining - toPay) * 100) / 100;
      }
    });
  }
};
