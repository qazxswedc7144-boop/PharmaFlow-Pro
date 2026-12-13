import { db, getCurrentUserSession } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { InvoiceAdjustment } from '@/types';

type AdjustmentContext = {
  tenantId: string;
  branchId: string;
  userId: string;
  token: string;
};

type InvoiceKind = 'sales' | 'purchases';

const FAIL_CLOSED = 'FAIL_CLOSED';
const FINALIZED_INVOICE_ERROR = 'ADJUSTMENT_MUTATION_FORBIDDEN_ON_FINALIZED_INVOICE';
const IDENTITY_CONFLICT = 'ADJUSTMENT_IDENTITY_CONFLICT';

function requireContext(): AdjustmentContext {
  const auth = TokenProvider.getCurrentSession();
  const user = auth?.user as any;
  const current = getCurrentUserSession();
  const tenantId = typeof auth?.tenantId === 'string' ? auth.tenantId.trim()
    : typeof user?.tenantId === 'string' ? user.tenantId.trim()
      : typeof user?.tenant_id === 'string' ? user.tenant_id.trim() : '';
  const branchId = typeof auth?.branchId === 'string' ? auth.branchId.trim()
    : typeof user?.branchId === 'string' ? user.branchId.trim()
      : typeof user?.branch_id === 'string' ? user.branch_id.trim() : '';
  const userId = typeof user?.id === 'string' ? user.id.trim()
    : typeof user?.user_id === 'string' ? user.user_id.trim() : '';
  const token = typeof auth?.token === 'string' ? auth.token.trim() : '';

  if (
    auth?.isAuthenticated !== true || !token || !userId || !tenantId || !branchId ||
    current.tenantId !== tenantId || current.branchId !== branchId || current.userId !== userId
  ) {
    throw new Error(`${FAIL_CLOSED}: trusted tenant and branch session context is required for invoice adjustments.`);
  }

  const state = useAuthStore.getState();
  if (state.tenantId !== tenantId || state.branchId !== branchId || state.isAuthenticated !== true) {
    throw new Error(`${FAIL_CLOSED}: authorization context does not match the active tenant and branch session.`);
  }

  return { tenantId, branchId, userId, token };
}

function assertContextUnchanged(expected: AdjustmentContext): void {
  const current = requireContext();
  if (
    current.tenantId !== expected.tenantId ||
    current.branchId !== expected.branchId ||
    current.userId !== expected.userId ||
    current.token !== expected.token
  ) {
    throw new Error(`${FAIL_CLOSED}: tenant, branch, or authenticated user context changed during invoice adjustment mutation.`);
  }
}

function requirePermission(permission: string): void {
  const state = useAuthStore.getState();
  const permissions = Array.isArray(state.permissions) ? state.permissions : [];
  const normalized = permission.trim().toLowerCase();
  const explicitDeny = permissions.some((entry) => {
    if (typeof entry !== 'string') return false;
    const value = entry.trim().toLowerCase();
    return value === `deny:${normalized}` || value === `!${normalized}` || value === `-${normalized}`;
  });

  if (
    explicitDeny ||
    state.permissionsLoaded !== true ||
    typeof state.hasPermission !== 'function' ||
    state.hasPermission(permission) !== true
  ) {
    throw new Error(`PERMISSION_DENIED: ${permission}`);
  }
}

function failFinalizedInvoice(reason: string): never {
  throw new Error(`${FINALIZED_INVOICE_ERROR}: ${reason}`);
}

function invoiceIdentifiers(invoice: any): string[] {
  return [
    invoice?.id, invoice?.InvoiceID, invoice?.SaleID,
    invoice?.invoiceId, invoice?.purchase_id
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map(value => value.trim());
}

async function findDraftInvoice(
  tx: any,
  invoiceId: string,
  context: AdjustmentContext
): Promise<{ kind: InvoiceKind; copies: any[] }> {
  if (!invoiceId || !invoiceId.trim()) failFinalizedInvoice('InvoiceID is required.');

  const stores: Array<{ name: InvoiceKind | 'invoices'; table: string }> = [
    { name: 'invoices', table: 'invoices' },
    { name: 'sales', table: 'sales' },
    { name: 'purchases', table: 'purchases' }
  ];
  const copies: Array<{ row: any; kind: InvoiceKind | null }> = [];

  for (const store of stores) {
    const rows = await tx.table(store.table).toArray();
    assertContextUnchanged(context);
    for (const row of rows) {
      if (
        row?.tenantId !== context.tenantId ||
        row?.branchId !== context.branchId ||
        !invoiceIdentifiers(row).includes(invoiceId.trim())
      ) continue;

      const rawStatuses = [
        row.status, row.document_status, row.InvoiceStatus, row.invoiceStatus
      ].filter(value => value !== undefined && value !== null && String(value).trim() !== '');
      const statuses = rawStatuses.map(value => String(value).trim().toUpperCase());
      if (statuses.length === 0 || statuses.some(status => status !== 'DRAFT')) {
        failFinalizedInvoice(`Invoice ${invoiceId} is not proven to be DRAFT.`);
      }

      const declaredType = String(
        row.type ?? row.entityType ?? row.invoiceType ?? row.InvoiceType ?? ''
      ).trim().toUpperCase();
      let kind: InvoiceKind | null = store.name === 'sales' ? 'sales'
        : store.name === 'purchases' ? 'purchases' : null;
      if (declaredType.includes('PURCHASE')) kind = 'purchases';
      else if (declaredType.includes('SALE')) kind = 'sales';
      if (!kind) failFinalizedInvoice(`Invoice ${invoiceId} has an unknown document type.`);
      copies.push({ row, kind });
    }
  }

  if (copies.length === 0) {
    failFinalizedInvoice(`No DRAFT invoice ${invoiceId} exists in the active tenant and branch.`);
  }

  const kinds = new Set(copies.map(copy => copy.kind));
  if (kinds.size !== 1) {
    failFinalizedInvoice(`Invoice ${invoiceId} has conflicting sales/purchase copies.`);
  }

  assertContextUnchanged(context);
  return { kind: copies[0]!.kind!, copies: copies.map(copy => copy.row) };
}

function auditRecord(context: AdjustmentContext, operation: 'SAVE' | 'DELETE', entityId: string) {
  const now = new Date().toISOString();
  const id = `AUD-ADJUSTMENT-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    operationId: id,
    idempotencyKey: 'none',
    fingerprint: `INVOICE_ADJUSTMENT_${operation}:${entityId}`,
    tenantId: context.tenantId,
    branchId: context.branchId,
    userId: context.userId,
    deviceId: 'browser',
    operationType: `INVOICE_ADJUSTMENT_${operation}`,
    entityType: 'INVOICE_ADJUSTMENT',
    entityId,
    status: 'COMMITTED',
    startedAt: now,
    completedAt: now
  };
}

async function scopedAdjustments(table: any, context: AdjustmentContext): Promise<InvoiceAdjustment[]> {
  const rows = await table.toArray();
  assertContextUnchanged(context);
  return rows.filter((row: any) =>
    row?.tenantId === context.tenantId && row?.branchId === context.branchId
  ) as InvoiceAdjustment[];
}

function assertAdjustmentIdentity(adjustment: any): { id: string; adjustmentId: string } {
  const id = typeof adjustment?.id === 'string' ? adjustment.id.trim() : '';
  const adjustmentId = typeof adjustment?.AdjustmentID === 'string' ? adjustment.AdjustmentID.trim() : '';
  if (id && adjustmentId && id !== adjustmentId) {
    throw new Error(`${IDENTITY_CONFLICT}: id and AdjustmentID must be identical.`);
  }
  const canonical = id || adjustmentId;
  if (!canonical) throw new Error(`${IDENTITY_CONFLICT}: an adjustment identifier is required.`);
  return { id: canonical, adjustmentId: canonical };
}

export const AdjustmentRepository = {
  async getAll(): Promise<InvoiceAdjustment[]> {
    const context = requireContext();
    const rows = await scopedAdjustments(db.invoiceAdjustments, context);
    assertContextUnchanged(context);
    return rows;
  },

  async getByInvoice(invoiceId: string): Promise<InvoiceAdjustment[]> {
    const context = requireContext();
    if (typeof invoiceId !== 'string' || !invoiceId.trim()) {
      throw new Error(`${FAIL_CLOSED}: InvoiceID is required.`);
    }
    const rows = await scopedAdjustments(db.invoiceAdjustments, context);
    assertContextUnchanged(context);
    return rows.filter(adjustment => adjustment.InvoiceID === invoiceId.trim());
  },

  async save(adjustment: InvoiceAdjustment): Promise<void> {
    const context = requireContext();
    if (!adjustment || typeof adjustment !== 'object') {
      throw new Error('ADJUSTMENT_INVALID_PAYLOAD');
    }
    if (
      (adjustment.tenantId && adjustment.tenantId !== context.tenantId) ||
      (adjustment.branchId && adjustment.branchId !== context.branchId)
    ) {
      throw new Error(`${FAIL_CLOSED}: caller-supplied tenantId/branchId cannot override the active session.`);
    }

    const identity = assertAdjustmentIdentity(adjustment);
    const invoiceId = typeof adjustment.InvoiceID === 'string' ? adjustment.InvoiceID.trim() : '';
    if (!invoiceId) throw new Error('ADJUSTMENT_INVOICE_ID_REQUIRED');

    await db.transaction(
      'rw',
      db.invoices,
      db.sales,
      db.purchases,
      db.invoiceAdjustments,
      db.integrity_audit_logs,
      async (tx: any) => {
        assertContextUnchanged(context);
        const invoice = await findDraftInvoice(tx, invoiceId, context);
        requirePermission(invoice.kind === 'sales' ? 'sales.invoice.update' : 'purchases.invoice.update');
        assertContextUnchanged(context);

        const table = tx.table('invoiceAdjustments');
        const rows = await scopedAdjustments(table, context);
        const matches = rows.filter((row: any) =>
          row?.id === identity.id || row?.AdjustmentID === identity.adjustmentId
        );
        if (matches.length > 1) {
          throw new Error(`${IDENTITY_CONFLICT}: multiple scoped adjustments match the supplied identity.`);
        }
        const existing = matches[0] as any;
        if (existing && existing.id && existing.AdjustmentID && existing.id !== existing.AdjustmentID) {
          throw new Error(`${IDENTITY_CONFLICT}: existing adjustment identity is inconsistent.`);
        }
        if (existing && existing.InvoiceID !== invoiceId) {
          throw new Error(`${IDENTITY_CONFLICT}: adjustment identity is already attached to another invoice.`);
        }

        const data = {
          ...adjustment,
          id: identity.id,
          AdjustmentID: identity.adjustmentId,
          InvoiceID: invoiceId,
          tenantId: context.tenantId,
          branchId: context.branchId,
          lastModified: new Date().toISOString()
        };
        assertContextUnchanged(context);
        await table.put(data);
        assertContextUnchanged(context);
        await tx.table('integrity_audit_logs').add(auditRecord(context, 'SAVE', identity.id));
        assertContextUnchanged(context);
      }
    );
  },

  async delete(identifier: string): Promise<void> {
    const context = requireContext();
    if (typeof identifier !== 'string' || !identifier.trim()) {
      throw new Error('ADJUSTMENT_IDENTIFIER_REQUIRED');
    }

    await db.transaction(
      'rw',
      db.invoices,
      db.sales,
      db.purchases,
      db.invoiceAdjustments,
      db.integrity_audit_logs,
      async (tx: any) => {
        assertContextUnchanged(context);
        const table = tx.table('invoiceAdjustments');
        const rows = await scopedAdjustments(table, context);
        const matches = rows.filter((row: any) =>
          row?.id === identifier.trim() || row?.AdjustmentID === identifier.trim()
        );
        if (matches.length === 0) throw new Error('ADJUSTMENT_NOT_FOUND_IN_ACTIVE_TENANT_BRANCH');
        if (matches.length > 1) {
          throw new Error(`${IDENTITY_CONFLICT}: multiple scoped adjustments match the supplied identifier.`);
        }

        const target = matches[0] as any;
        if (target.id && target.AdjustmentID && target.id !== target.AdjustmentID) {
          throw new Error(`${IDENTITY_CONFLICT}: existing adjustment identity is inconsistent.`);
        }
        if (typeof target.id !== 'string' || !target.id.trim() || !target.InvoiceID) {
          throw new Error(`${IDENTITY_CONFLICT}: target adjustment has incomplete identity or invoice reference.`);
        }

        const invoice = await findDraftInvoice(tx, String(target.InvoiceID), context);
        requirePermission(invoice.kind === 'sales' ? 'sales.invoice.delete' : 'purchases.invoice.delete');
        assertContextUnchanged(context);
        await table.delete(target.id);
        assertContextUnchanged(context);
        await tx.table('integrity_audit_logs').add(auditRecord(context, 'DELETE', target.id));
        assertContextUnchanged(context);
      }
    );
  },

  async calculateFinalTotal(invoiceId: string, baseTotal: number, taxRate: number = 0): Promise<number> {
    const context = requireContext();
    const adjustments = await this.getByInvoice(invoiceId);
    assertContextUnchanged(context);

    let total = baseTotal;
    const discounts = adjustments.filter(adjustment => adjustment.Type === 'Discount');
    for (const discount of discounts) {
      total -= discount.IsPercentage
        ? baseTotal * (discount.Value / 100)
        : discount.Value;
    }

    const fees = adjustments.filter(adjustment => adjustment.Type === 'Additional Fee');
    for (const fee of fees) {
      total += fee.IsPercentage
        ? baseTotal * (fee.Value / 100)
        : fee.Value;
    }

    const taxes = adjustments.filter(adjustment => adjustment.Type === 'Tax Adjustment');
    let taxAmount = baseTotal * (taxRate / 100);
    for (const tax of taxes) {
      taxAmount += tax.IsPercentage
        ? baseTotal * (tax.Value / 100)
        : tax.Value;
    }

    assertContextUnchanged(context);
    return parseFloat((total + taxAmount).toFixed(2));
  },

  async getSummary() {
    const context = requireContext();
    const all = await this.getAll();
    assertContextUnchanged(context);

    let totalDiscounts = 0;
    let totalFees = 0;
    let totalTaxes = 0;
    all.forEach(adjustment => {
      if (adjustment.Type === 'Discount') totalDiscounts += adjustment.Value;
      else if (adjustment.Type === 'Additional Fee') totalFees += adjustment.Value;
      else if (adjustment.Type === 'Tax Adjustment') totalTaxes += adjustment.Value;
    });

    return {
      totalDiscounts,
      totalFees,
      totalTaxes,
      netImpact: totalFees + totalTaxes - totalDiscounts,
      count: all.length
    };
  }
};
