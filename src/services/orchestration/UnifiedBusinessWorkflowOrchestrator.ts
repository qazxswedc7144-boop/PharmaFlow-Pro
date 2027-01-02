import { db, bindTransferLedgerCapability, isTransferMultiBranchAdminRole } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { InvoiceItem, InvoiceStatus, Receipt, Payment, TransferStatus, JournalLine } from '@/types';
import { TransactionService } from '@/services/transactions/TransactionService';
import { FaultService } from '@/services/integrity/FaultService';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';

import { AccountingEngine } from '@features/accounting/services/AccountingEngine';
import { FinancialTransactionRepository } from '@/database/repositories/FinancialTransactionRepository';
import { SupplierRepository } from '@/database/repositories/SupplierRepository';
import { authService } from '@features/auth/services/authService';
import { useAuthStore } from '@/store/authStore';
import { GlobalGuard } from '@/services/security/GlobalGuard';
import { BackupService } from '@/services/backupService';
import { SubscriptionEntitlementService, SubscriptionBlockadeError, getSubscriptionBlockMessage } from '@/services/saas/subscriptionEntitlementService';
import { useUIStore } from '@/store/useUIStore';
import { UsageMeterService } from '@/services/saas/usageMeterService';
import { generateTransactionUuid } from '@/utils/uuid';
import { normalizeSalesTechnicalId } from '@/features/sales/utils/salesInvoiceNumber';
import { AuditService } from '@/services/system/AuditService';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { LockService } from '@features/locking/lock.service';
import { IdempotencyRegistry } from '@/core/integrity/idempotencyRegistry';

import { WorkflowOrchestrator } from '@/core/workflow';
import { purchaseWorkflow } from '@features/purchases/workflows/PurchaseWorkflow';
import { salesWorkflow } from '@features/sales/workflows/SalesWorkflow';
import { inventoryAdjustmentWorkflow } from '@features/inventory/workflows/InventoryAdjustmentWorkflow';
import { inventoryTransferWorkflow } from '@features/inventory/workflows/InventoryTransferWorkflow';
import { voucherWorkflow } from '@features/accounting/workflows/VoucherWorkflow';
import { unifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { PeriodLockEngine, type VerifiedPeriodSnapshot } from '@/services/transactions/PeriodLockEngine';
import { DistributedSyncEngine } from '@features/sync/sync.engine';

function getTrustedContext() {
  const session = TokenProvider.getCurrentSession();
  const tenantId = session.tenantId || (session.user as any)?.tenantId || (session.user as any)?.tenant_id;
  const branchId = session.branchId || (session.user as any)?.branchId || (session.user as any)?.branch_id;

  if (!tenantId || tenantId === 'TEN-DEV-001' || tenantId === 'tenant_default' || tenantId === 'default' || tenantId === 'default-tenant') {
    throw new Error('TRUSTED_TENANT_CONTEXT_REQUIRED: No valid trusted tenant context available in Orchestrator.');
  }

  return { tenantId, branchId };
}

const isCompatibleInvoiceType = (record: any, expected: 'SALE' | 'PURCHASE'): boolean => {
  const primaryTypes = [record?.type, record?.Type]
    .map((value) => String(value || '').trim().toUpperCase())
    .filter(Boolean);
  const invoiceTypeAliases = [record?.invoiceType, record?.invoice_type]
    .map((value) => String(value || '').trim().toUpperCase())
    .filter((value) => ['SALE', 'PURCHASE', 'RETURN_PURCHASE', 'PURCHASE_RETURN'].includes(value));
  const declaredTypes = [...primaryTypes, ...invoiceTypeAliases];
  const allowedTypes = expected === 'SALE'
    ? new Set(['SALE'])
    : new Set(['PURCHASE', 'RETURN_PURCHASE', 'PURCHASE_RETURN']);
  return declaredTypes.every((declaredType) => allowedTypes.has(declaredType));
};

const isReturnInvoice = (invoice: any): boolean => {
  const declaredType = String(invoice?.type || invoice?.Type || '').trim().toUpperCase();
  const invoiceSubtype = String(invoice?.invoiceType || invoice?.invoice_type || '').trim().toLowerCase();
  return invoice?.isReturn === true ||
    invoice?.is_return === true ||
    ['SALE_RETURN', 'RETURN_SALE', 'SALES_RETURN', 'PURCHASE_RETURN', 'RETURN_PURCHASE'].includes(declaredType) ||
    invoiceSubtype.includes('return') ||
    invoiceSubtype.includes('مرتجع');
};

export interface WorkflowSalePayload {
  customerId?: string;
  items: InvoiceItem[];
  total: number;
  id?: string;
  invoiceNumber?: string;
  date?: string;
  notes?: string;
  attachment?: string;
  transactionUuid?: string;
  isEdit?: boolean;
  discountPercent?: number;
}

export interface WorkflowPurchasePayload {
  supplierId?: string;
  items: InvoiceItem[];
  total: number;
  id?: string;
  invoiceNumber?: string;
  supplierInvoiceNumber?: string;
  date?: string;
  notes?: string;
  attachment?: string;
  transactionUuid?: string;
  isEdit?: boolean;
  isReturn?: boolean;
  currency?: string;
  warehouseId?: string;
  originalPurchaseId?: string;
  discountPercent?: number;
  otherFees?: number;
  tax?: number;
  pendingProducts?: any[];
}

export interface WorkflowInvoiceOptions {
  isCash?: boolean;
  isReturn?: boolean;
  invoiceStatus?: InvoiceStatus;
  warehouseId?: string;
  currency?: string;
  paymentStatus?: 'Cash' | 'Credit';
  date?: string;
  isEdit?: boolean;
  discountPercent?: number;
  otherFees?: number;
  tax?: number;
  originalPurchaseId?: string;
}

export interface WorkflowVoucherParams {
  partnerId: string;
  amount: number;
  notes?: string;
  date?: string;
  paymentMethod?: 'CASH' | 'TRANSFER';
  voucherNumber?: string;
  allocations?: Record<string, number | { amount: number; note?: string }>;
  transactionUuid?: string;
  idempotencyKey?: string;
}

export interface WorkflowStockAdjustmentParams {
  productId: string;
  warehouseId: string;
  actualQty: number;
  userId: string;
  notes?: string;
  transactionUuid?: string;
}

export interface WorkflowStockTransferCreateParams {
  sourceBranchId: string;
  targetBranchId: string;
  sourceWarehouseId?: string;
  targetWarehouseId?: string;
  notes?: string;
  items: Array<{ productId: string; qty: number; batchId?: string; batchNumber?: string; expiryDate?: string }>;
  transactionUuid?: string;
}

export interface WorkflowStockTransferStatusParams {
  transferId: string;
  newStatus: TransferStatus;
  updatedBy: string;
  receivedQuantities?: Record<string, number>;
}

export const PURCHASE_WORKFLOW_TABLES = [
  'invoices', 'invoiceItems', 'products', 'inventoryTransactions', 'branches',
  'inventory_layers', 'suppliers', 'journalEntries', 'journalLines', 
  'accounts', 'financialTransactions', 'auditLogs', 'idempotencyKeys', 
  'projectionEvents', 'customers', 'vouchers'
];

export const SALES_WORKFLOW_TABLES = [
  'invoices', 'invoiceItems', 'products', 'inventoryTransactions', 'branches',
  'inventory_layers', 'fifo_consumption_log', 'customers', 'journalEntries', 
  'journalLines', 'accounts', 'financialTransactions', 'auditLogs', 
  'idempotencyKeys', 'projectionEvents', 'vouchers', 'suppliers'
];

export const ADJUSTMENT_WORKFLOW_TABLES = [
  'inventoryTransactions', 'products', 'journalEntries', 'journalLines', 
  'accounts', 'auditLogs', 'idempotencyKeys', 'projectionEvents'
];

export const VOUCHER_WORKFLOW_TABLES = [
  'vouchers', 'invoices', 'suppliers', 'customers', 'financialTransactions', 
  'journalEntries', 'journalLines', 'accounts', 'auditLogs', 
  'idempotencyKeys', 'projectionEvents'
];

const STOCK_TRANSFER_WORKFLOW_TABLES = [
  'branchTransfers', 'branchTransferItems', 'branchInventory', 'branches',
  'products', 'warehouseStock', 'inventoryTransactions', 'inventory_layers',
  'fifo_consumption_log', 'medicineBatches', 'stock_movements',
  'accountingPeriods', 'settings', 'systemSettings',
  'auditLogs', 'idempotencyKeys', 'projectionEvents'
];

const UNPOST_WORKFLOW_TABLES = [
  'invoices', 'invoiceItems', 'products', 'inventoryTransactions', 'branches',
  'warehouseStock', 'branchInventory', 'medicineBatches',
  'inventory_layers', 'fifo_consumption_log', 'suppliers', 'customers', 
  'journalEntries', 'journalLines', 'accounts', 'financialTransactions', 
  'sales', 'purchases', 'auditLogs', 'projectionEvents', 'syncQueue', 'outbox',
  'voucherInvoiceLinks', 'vouchers', 'receipts', 'payments', 'cashFlow'
];

/**
 * Unified Business Workflow Orchestrator
 * Top-level central execution engine enforcing Atomic, Idempotent, Rollback-Safe,
 * Event-Driven, and Audit-Logged transaction processing across all ERP workflows.
 */
export class UnifiedBusinessWorkflowOrchestrator {

  /**
   * Check Trial plan usage bounds and assert subscription entitlement
   */
  private static readonly lastVerifiedEntitlementByTenant = new Map<string, Awaited<ReturnType<typeof SubscriptionEntitlementService.getAuthoritativeEntitlement>>>();

  public static async checkTrialLimit(isEdit = false, operationName = 'عملية تجارية'): Promise<void> {
    // Only server-verified state is authoritative. A last verified plan is retained
    // in memory solely to identify a TRIAL tenant during a temporary network outage.
    void isEdit;
    const authUser = authService.getCurrentUser?.() || useAuthStore.getState().user;
    const authState = useAuthStore.getState();
    const trustedTenantId =
      (authUser as any)?.tenantId ||
      (authUser as any)?.tenant_id ||
      authState.tenantId ||
      null;
    if (!trustedTenantId || ['default', 'default-tenant', 'main'].includes(trustedTenantId)) {
      throw new Error(`FAIL_CLOSED: Trusted Tenant Context Required before subscription entitlement verification for ${operationName}.`);
    }

    const entitlement = await SubscriptionEntitlementService.getAuthoritativeEntitlement();
    const tenantId = entitlement.tenantId;
    const isConfirmedBlocked =
      entitlement.isBlocked ||
      entitlement.subscriptionStatus === 'EXPIRED' ||
      entitlement.subscriptionStatus === 'BLOCKED' ||
      entitlement.blockReason === 'TRIAL_LIMIT_REACHED' ||
      entitlement.blockReason === 'SUBSCRIPTION_EXPIRED' ||
      entitlement.blockReason === 'NO_ACTIVE_SUBSCRIPTION' ||
      entitlement.blockReason === 'UNKNOWN_SUBSCRIPTION_PLAN';

    if (entitlement.serverVerified === true) {
      if (tenantId) this.lastVerifiedEntitlementByTenant.set(tenantId, entitlement);
      if (isConfirmedBlocked) {
        useUIStore.getState().setTrialBlockedModalOpen(true);
        throw new SubscriptionBlockadeError(
          entitlement.enforcementReason || getSubscriptionBlockMessage(entitlement, operationName),
          entitlement
        );
      }
      return;
    }

    // The service's offline fallback reports a synthetic EXPIRED/TRIAL state.
    // Treat only the explicit unavailable + unverified pair as a transient outage.
    const isTransientUnavailable =
      entitlement.blockReason === 'SUBSCRIPTION_UNAVAILABLE' && entitlement.serverVerified === false;
    if (!isTransientUnavailable) {
      if (isConfirmedBlocked || !entitlement.serverVerified) {
        useUIStore.getState().setTrialBlockedModalOpen(true);
        throw new SubscriptionBlockadeError(
          entitlement.enforcementReason || getSubscriptionBlockMessage(entitlement, operationName),
          entitlement
        );
      }
      return;
    }

    const lastVerified = tenantId ? this.lastVerifiedEntitlementByTenant.get(tenantId) : undefined;
    if (!lastVerified) {
      // A cold offline start has no verified plan: the fallback's TRIAL value
      // must not be mistaken for a real plan or a confirmed local over-limit state.
      return;
    }

    if (
      lastVerified.isBlocked ||
      lastVerified.subscriptionStatus === 'EXPIRED' ||
      lastVerified.subscriptionStatus === 'BLOCKED' ||
      lastVerified.blockReason === 'TRIAL_LIMIT_REACHED' ||
      lastVerified.blockReason === 'SUBSCRIPTION_EXPIRED' ||
      lastVerified.blockReason === 'NO_ACTIVE_SUBSCRIPTION' ||
      lastVerified.blockReason === 'UNKNOWN_SUBSCRIPTION_PLAN'
    ) {
      useUIStore.getState().setTrialBlockedModalOpen(true);
      throw new SubscriptionBlockadeError(
        lastVerified.enforcementReason || getSubscriptionBlockMessage(lastVerified, operationName),
        lastVerified
      );
    }

    // Paid plans never use the local TRIAL counter as an entitlement boundary.
    if (lastVerified.plan !== 'TRIAL') return;

    let localUsage: number | null = null;
    try {
      const metrics = await UsageMeterService.getTenantUsageMetrics(tenantId);
      if (Number.isFinite(metrics?.totalUsage)) localUsage = metrics.totalUsage;
    } catch {
      // If the local meter cannot establish usage, it cannot prove an overrun.
      localUsage = null;
    }

    if (localUsage === null || localUsage < SubscriptionEntitlementService.DEFAULT_TRIAL_LIMIT) {
      return;
    }

    const localTrialBlock = {
      ...lastVerified,
      currentUsage: localUsage,
      remaining: 0,
      isBlocked: true,
      blockReason: 'TRIAL_LIMIT_REACHED' as const,
      serverVerified: false,
      enforcementReason: `تم بلوغ الحد المحلي لخطة TRIAL (${localUsage}/${SubscriptionEntitlementService.DEFAULT_TRIAL_LIMIT}) أثناء تعذر الاتصال بالخادم.`
    };
    useUIStore.getState().setTrialBlockedModalOpen(true);
    throw new SubscriptionBlockadeError(
      getSubscriptionBlockMessage(localTrialBlock, operationName),
      localTrialBlock
    );
  }

  /**
   * Manage idempotency lifecycle before entering critical execution section
   */
  public static async acquireIdempotencyKey(key: string, tenantIdParam?: string, branchIdParam?: string): Promise<void> {
    if (!key) return;

    // Retrieve and enforce trusted tenant and branch context (Fail closed)
    const user = authService.getCurrentUser?.() || useAuthStore.getState().user;
    const authState = useAuthStore.getState();
    const tenantId = tenantIdParam || (user as any)?.tenantId || (user as any)?.tenant_id || authState.tenantId || null;
    const branchId = branchIdParam || authState.branchId || (user as any)?.branchId || (user as any)?.branch_id || null;

    if (!tenantId || tenantId === 'default' || tenantId === 'default-tenant' || tenantId === 'main') {
      throw new Error("FAIL_CLOSED: لا يمكن حجز مفتاح Idempotency بدون سياق مؤسسة موثوق (Trusted Tenant Context Required).");
    }

    if (!branchId || branchId === 'main' || branchId === 'default' || branchId === 'default-branch' || branchId === 'BRH-DEFAULT') {
      throw new Error("FAIL_CLOSED: لا يمكن حجز مفتاح Idempotency بدون فرع موثوق للمؤسسة (Trusted Branch Context Required).");
    }

    const existing = await IdempotencyRegistry.get(key, tenantId);
    if (existing) {
      if (existing.status === 'COMMITTED') {
        return;
      }
      if (existing.status === 'PROCESSING') {
        throw new Error("⚠️ العملية قيد المعالجة حالياً، يرجى الانتظار... ⏳");
      }
    } else {
      await IdempotencyRegistry.save({
        key,
        status: 'PROCESSING',
        tenantId,
        branchId,
        operationType: 'WORKFLOW',
        entityType: 'INVOICE',
        fingerprint: key,
        createdAt: new Date().toISOString()
      });
    }

    try {
      await TransactionService.ensureIdempotency(key);
    } catch (err) {
      await IdempotencyRegistry.delete(key, tenantId).catch(() => null);
      throw err;
    }
  }

  /**
   * Finalize idempotency key status to COMPLETED and invalidate usage meter cache
   */
  public static async markIdempotencyCompleted(key: string): Promise<void> {
    if (!key) return;
    TransactionService.registerCompletedUuid(key);
    await IdempotencyRegistry.updateStatus(key, 'COMMITTED').catch(() => null);
    // Invalidate meter cache to update counters in real-time
    UsageMeterService.invalidate();
  }

  /**
   * Release processing idempotency key on error
   */
  public static async releaseIdempotencyKey(key: string): Promise<void> {
    if (!key) return;
    try {
      const rec = await IdempotencyRegistry.get(key);
      if (rec && rec.status === 'PROCESSING') {
        await IdempotencyRegistry.delete(key);
      }
    } catch (e) {
      console.warn('[WorkflowOrchestrator] Failed to release idempotency key:', e);
    }
  }

  // =========================================================================
  // 1. PURCHASE WORKFLOW (Delegated to PurchaseWorkflow)
  // =========================================================================
  public static async processPurchase(
    payload: WorkflowPurchasePayload,
    options?: WorkflowInvoiceOptions
  ): Promise<{ success: boolean; refId: string; invoiceNumber?: string; supplierInvoiceNumber?: string }> {
    const isEdit = Boolean(options?.isEdit ?? payload.isEdit ?? false);
    const isReturn = Boolean(options?.isReturn ?? payload.isReturn ?? false);
    await this.checkTrialLimit(isEdit, isReturn ? 'PURCHASE_RETURN' : 'PURCHASE');

    const transactionUuid = payload.transactionUuid || generateTransactionUuid('PURCHASE');
    payload.transactionUuid = transactionUuid;
    if (!payload.id) {
      payload.id = `PUR-${transactionUuid}`;
    }

    const isCash = Boolean(options?.isCash ?? false);
    const currency = payload.currency || options?.currency;
    const warehouseId = payload.warehouseId || options?.warehouseId;
    const originalPurchaseId = payload.originalPurchaseId || options?.originalPurchaseId;
    const discountPercent = payload.discountPercent ?? options?.discountPercent ?? 0;
    const otherFees = payload.otherFees ?? options?.otherFees ?? 0;
    const tax = payload.tax ?? options?.tax ?? 0;

    const result = await WorkflowOrchestrator.execute(
      purchaseWorkflow,
      {
        supplierId: payload.supplierId,
        items: payload.items,
        total: payload.total,
        id: payload.id,
        invoiceNumber: payload.invoiceNumber,
        supplierInvoiceNumber: payload.supplierInvoiceNumber,
        date: payload.date || options?.date,
        notes: payload.notes,
        attachment: payload.attachment,
        isCash,
        isReturn,
        invoiceStatus: options?.invoiceStatus,
        currency,
        isEdit,
        warehouseId,
        originalPurchaseId,
        discountPercent,
        otherFees,
        tax,
        pendingProducts: payload.pendingProducts
      },
      { idempotencyKey: transactionUuid }
    );

    if (!result.success) {
      throw new Error(result.error?.message || 'فشلت معالجة فاتورة المشتريات');
    }

    return {
      success: true,
      refId: result.data!.refId,
      invoiceNumber: (result.data!.purchase as any)?.invoiceNumber || (result.data!.purchase as any)?.invoice_number,
      supplierInvoiceNumber: (result.data!.purchase as any)?.supplierInvoiceNumber
    };
  }

  // =========================================================================
  // 2. SALES WORKFLOW (Delegated to SalesWorkflow)
  // =========================================================================
  public static async processSale(
    payload: WorkflowSalePayload,
    options?: WorkflowInvoiceOptions
  ): Promise<{ success: boolean; refId: string }> {
    const isEdit = Boolean(options?.isEdit ?? payload.isEdit ?? false);
    const isReturn = Boolean(options?.isReturn ?? (payload as any).isReturn ?? false);
    await this.checkTrialLimit(isEdit, isReturn ? 'SALES_RETURN' : 'SALE');

    const transactionUuid = payload.transactionUuid || generateTransactionUuid('SALE');
    payload.transactionUuid = transactionUuid;
    if (typeof payload.invoiceNumber !== 'string' || !payload.invoiceNumber.trim()) {
      payload.invoiceNumber = await InvoiceRepository.generateInvoiceNumber('SALE');
    }
    if (!payload.id) {
      payload.id = normalizeSalesTechnicalId(transactionUuid);
    }

    const result = await WorkflowOrchestrator.execute(
      salesWorkflow,
      {
        customerId: payload.customerId,
        items: payload.items,
        total: payload.total,
        id: payload.id,
        invoiceNumber: payload.invoiceNumber,
        date: payload.date || options?.date,
        notes: payload.notes,
        attachment: payload.attachment,
        isCash: options?.isCash,
        isReturn: options?.isReturn,
        invoiceStatus: options?.invoiceStatus,
        currency: options?.currency,
        isEdit: Boolean(options?.isEdit ?? payload.isEdit ?? false),
        discountPercent: options?.discountPercent ?? payload.discountPercent
      },
      { idempotencyKey: transactionUuid }
    );

    if (!result.success) {
      throw new Error(result.error?.message || 'فشلت معالجة فاتورة المبيعات');
    }

    return {
      success: true,
      refId: result.data!.refId
    };
  }

  // =========================================================================
  // 3. INVENTORY ADJUSTMENT WORKFLOW (Delegated to InventoryAdjustmentWorkflow)
  // =========================================================================
  public static async processInventoryAdjustment(
    params: WorkflowStockAdjustmentParams
  ): Promise<{ success: boolean; refId: string }> {
    const transactionUuid = params.transactionUuid || generateTransactionUuid('ADJUSTMENT' as any);

    const result = await WorkflowOrchestrator.execute(
      inventoryAdjustmentWorkflow,
      {
        productId: params.productId,
        warehouseId: params.warehouseId,
        actualQty: params.actualQty,
        userId: params.userId,
        notes: params.notes
      },
      { idempotencyKey: transactionUuid }
    );

    if (!result.success) {
      throw new Error(result.error?.message || 'فشلت تسوية المخزون');
    }

    return {
      success: true,
      refId: result.data!.adjustmentId
    };
  }

  // =========================================================================
  // 4. SUPPLIER PAYMENT WORKFLOW (Delegated to VoucherWorkflow)
  // =========================================================================
  public static async processSupplierPayment(
    params: WorkflowVoucherParams
  ): Promise<{ success: boolean; payment: Payment }> {
    await this.checkTrialLimit(false, 'SUPPLIER_PAYMENT');
    const user = authService.getCurrentUser?.() || useAuthStore.getState().user;
    const authState = useAuthStore.getState();
    const tenantId = (user as any)?.tenantId || (user as any)?.tenant_id || authState.tenantId || null;
    const branchId = (user as any)?.branchId || (user as any)?.branch_id || authState.branchId || null;

    if (!tenantId || tenantId === 'default' || tenantId === 'default-tenant' || tenantId === 'main') {
      throw new Error("FAIL_CLOSED: عملية سداد المورد تتطلب سياق مؤسسة موثوق (Trusted Tenant Context Required).");
    }

    if (!branchId || branchId === 'main' || branchId === 'default' || branchId === 'default-branch' || branchId === 'BRH-DEFAULT') {
      throw new Error("FAIL_CLOSED: عملية سداد المورد تتطلب فرع موثوق للمؤسسة (Trusted Branch Context Required).");
    }

    if (typeof params.amount !== 'number' || !isFinite(params.amount) || isNaN(params.amount) || params.amount <= 0) {
      throw new Error("مبلغ السداد يجب أن يكون رقماً موجباً أكبر من الصفر.");
    }

    const transactionUuid = params.idempotencyKey || params.transactionUuid || generateTransactionUuid('PAYMENT');

    const result = await WorkflowOrchestrator.execute(
      voucherWorkflow,
      {
        type: 'PAYMENT',
        partnerId: params.partnerId,
        amount: params.amount,
        notes: params.notes,
        date: params.date,
        paymentMethod: params.paymentMethod,
        voucherNumber: params.voucherNumber,
        allocations: params.allocations
      },
      {
        tenantId,
        branchId,
        idempotencyKey: transactionUuid
      }
    );

    if (!result.success) {
      throw new Error(result.error?.message || 'فشل معالجة سند الصرف');
    }

    return {
      success: true,
      payment: result.data!.document as Payment
    };
  }

  // =========================================================================
  // 5. CUSTOMER RECEIPT WORKFLOW (Delegated to VoucherWorkflow)
  // =========================================================================
  public static async processCustomerReceipt(
    params: WorkflowVoucherParams
  ): Promise<{ success: boolean; receipt: Receipt }> {
    await this.checkTrialLimit(false, 'CUSTOMER_RECEIPT');
    const user = authService.getCurrentUser?.() || useAuthStore.getState().user;
    const authState = useAuthStore.getState();
    const tenantId = (user as any)?.tenantId || (user as any)?.tenant_id || authState.tenantId || null;
    const branchId = (user as any)?.branchId || (user as any)?.branch_id || authState.branchId || null;

    if (!tenantId || tenantId === 'default' || tenantId === 'default-tenant' || tenantId === 'main') {
      throw new Error("FAIL_CLOSED: عملية سند القبض تتطلب سياق مؤسسة موثوق (Trusted Tenant Context Required).");
    }

    if (!branchId || branchId === 'main' || branchId === 'default' || branchId === 'default-branch' || branchId === 'BRH-DEFAULT') {
      throw new Error("FAIL_CLOSED: عملية سند القبض تتطلب فرع موثوق للمؤسسة (Trusted Branch Context Required).");
    }

    if (typeof params.amount !== 'number' || !isFinite(params.amount) || isNaN(params.amount) || params.amount <= 0) {
      throw new Error("مبلغ السند يجب أن يكون رقماً موجباً أكبر من الصفر.");
    }

    const transactionUuid = params.idempotencyKey || params.transactionUuid || generateTransactionUuid('RECEIPT');

    const result = await WorkflowOrchestrator.execute(
      voucherWorkflow,
      {
        type: 'RECEIPT',
        partnerId: params.partnerId,
        amount: params.amount,
        notes: params.notes,
        date: params.date,
        paymentMethod: params.paymentMethod,
        voucherNumber: params.voucherNumber,
        allocations: params.allocations
      },
      {
        tenantId,
        branchId,
        idempotencyKey: transactionUuid
      }
    );

    if (!result.success) {
      throw new Error(result.error?.message || 'فشل معالجة سند القبض');
    }

    return {
      success: true,
      receipt: result.data!.document as Receipt
    };
  }

  // =========================================================================
  // 6. STOCK TRANSFER WORKFLOW (Delegated to InventoryTransferWorkflow)
  // =========================================================================
  public static async processStockTransferCreate(
    params: WorkflowStockTransferCreateParams
  ): Promise<{ success: boolean; transferId: string }> {
    const transactionUuid = params.transactionUuid || generateTransactionUuid('INVENTORY');

    const result = await WorkflowOrchestrator.execute(
      inventoryTransferWorkflow,
      {
        sourceBranchId: params.sourceBranchId,
        targetBranchId: params.targetBranchId,
        sourceWarehouseId: params.sourceWarehouseId,
        targetWarehouseId: params.targetWarehouseId,
        notes: params.notes,
        items: params.items
      },
      { idempotencyKey: transactionUuid }
    );

    if (!result.success) {
      throw new Error(result.error?.message || 'فشل إنشاء طلب التحويل');
    }

    return {
      success: true,
      transferId: result.data!.transferId
    };
  }

  public static async processStockTransferStatusUpdate(
    params: WorkflowStockTransferStatusParams
  ): Promise<{ success: boolean }> {
    const { transferId, newStatus, receivedQuantities } = params;
    const initialTransfer = await db.branchTransfers.get(transferId);
    if (!initialTransfer) throw new Error("لم يتم العثور على طلب النقل");

    // Pre-lock snapshot is used only to select the source-branch lock namespace.
    const lockSourceBranchId = String(initialTransfer.sourceBranchId || '').trim();
    const forbiddenBranchIds = ['BRH-MAIN-001', 'BR-MAIN'];
    if (!lockSourceBranchId || forbiddenBranchIds.includes(lockSourceBranchId)) {
      throw new Error('TRUSTED_BRANCH_CONTEXT_REQUIRED: A valid source branch is required for the transfer lock.');
    }

    const session = TokenProvider.getCurrentSession();
    const { tenantId: trustedTenantId } = getTrustedContext();
    const sessionUser = session.user as any;
    if (!session?.isAuthenticated || typeof session.token !== 'string' || !session.token.trim() || !sessionUser) {
      throw new Error('TRUSTED_SESSION_REQUIRED: An authenticated session is required for transfer status updates.');
    }
    const sessionUserTenant = String(sessionUser.tenantId || sessionUser.tenant_id || '').trim();
    if (!sessionUserTenant || sessionUserTenant !== trustedTenantId) {
      throw new Error('CROSS_TENANT_VIOLATION: Authenticated user tenant does not match the trusted session tenant.');
    }
    const actorId = String(sessionUser.id || sessionUser.user_id || '').trim();
    if (!actorId) throw new Error('TRUSTED_USER_CONTEXT_REQUIRED: An authenticated actor is required.');

    const sessionBranchId = String(session.branchId || sessionUser?.branchId || sessionUser?.branch_id || '').trim();
    const roleValues = [
      ...(Array.isArray(session.roles) ? session.roles : []),
      ...(Array.isArray(sessionUser?.roles) ? sessionUser.roles : []),
      sessionUser?.role,
      sessionUser?.Role
    ];
    const permissions = [
      ...(Array.isArray(session.permissions) ? session.permissions : []),
      ...(Array.isArray(sessionUser?.permissions) ? sessionUser.permissions : [])
    ];
    // Wildcard permissions cannot bypass branch isolation.
    const multiBranchAdmin = roleValues.some(isTransferMultiBranchAdminRole) ||
      permissions.includes('inventory.transfer.all_branches');

    const allowedTransitions: Record<string, readonly TransferStatus[]> = {
      DRAFT: ['APPROVED', 'CANCELLED'],
      APPROVED: ['IN_TRANSIT', 'CANCELLED'],
      IN_TRANSIT: ['RECEIVED', 'CANCELLED'],
      RECEIVED: [],
      CANCELLED: []
    };

    return await LockService.withLock(
      'transfer:' + transferId,
      { branchId: lockSourceBranchId, lockType: "BRANCH_TRANSFER", ownerId: actorId, ttl: 15000 },
      async () => {
        const periodStateSnapshot = await db.branchTransfers.get(transferId);
        if (!periodStateSnapshot) throw new Error('TRANSFER_NOT_FOUND: Transfer disappeared after lock acquisition.');
        const periodState = String(periodStateSnapshot.status || '').toUpperCase();
        // Preserve idempotent no-op behavior after acquiring the transfer lock;
        // the transaction callback still re-reads and revalidates every mutation.
        if (periodState === newStatus) return { success: true };
        const periodTransitionAllowed = allowedTransitions[periodState]?.includes(newStatus) === true;
        const requiresInventoryPeriod =
          periodTransitionAllowed && (
            newStatus === 'IN_TRANSIT' ||
            newStatus === 'RECEIVED' ||
            (newStatus === 'CANCELLED' && periodState === 'IN_TRANSIT')
          );
        const now = new Date().toISOString();
        const periodVerification: VerifiedPeriodSnapshot | undefined = requiresInventoryPeriod
          ? await PeriodLockEngine.verifyOpenPeriodForTransaction(now, trustedTenantId, 'تحديث حالة تحويل مخزني')
          : undefined;

        return await TransactionService.runSafe(transferId, async () => {
          // Authoritative live record: re-read inside both lock and transaction.
          const lockedTransfer = await db.branchTransfers.get(transferId);
          if (!lockedTransfer) throw new Error('TRANSFER_NOT_FOUND: Transfer disappeared before locked update.');
          if (String(lockedTransfer.sourceBranchId || '').trim() !== lockSourceBranchId) {
            throw new Error('TRANSFER_SCOPE_CHANGED: Source branch changed while acquiring the transfer lock.');
          }
          const transferTenant = String((lockedTransfer as any).tenantId || (lockedTransfer as any).tenant_id || '').trim();
          if (!transferTenant || transferTenant !== trustedTenantId) {
            throw new Error('CROSS_TENANT_VIOLATION: Transfer is not bound to the trusted tenant.');
          }

          const sourceBranchId = String(lockedTransfer.sourceBranchId || '').trim();
          const targetBranchId = String(lockedTransfer.targetBranchId || '').trim();
          if (!sourceBranchId || forbiddenBranchIds.includes(sourceBranchId) ||
              !targetBranchId || forbiddenBranchIds.includes(targetBranchId) || sourceBranchId === targetBranchId) {
            throw new Error('TRUSTED_BRANCH_CONTEXT_REQUIRED: Valid distinct source and target branches are required.');
          }

          const currentStatus = String(lockedTransfer.status || '').toUpperCase();
          if (currentStatus === newStatus) return { success: true };
          if (!allowedTransitions[currentStatus]?.includes(newStatus)) {
            throw new Error('INVALID_TRANSFER_STATUS_TRANSITION: ' + (currentStatus || 'UNKNOWN') + ' -> ' + newStatus);
          }

          const assertTrustedBranch = async (branchId: string): Promise<void> => {
            const branch = await db.branches.get(branchId).catch(() => null) ||
              await db.branches.where('code').equals(branchId).first().catch(() => null);
            const ownerTenant = String((branch as any)?.tenantId || (branch as any)?.tenant_id || '').trim();
            if (!branch || !ownerTenant || ownerTenant !== trustedTenantId) {
              throw new Error('CROSS_TENANT_VIOLATION: Branch ' + branchId + ' is not owned by the trusted tenant.');
            }
          };
          await assertTrustedBranch(sourceBranchId);
          await assertTrustedBranch(targetBranchId);

          if (!multiBranchAdmin) {
            const authorized = newStatus === 'IN_TRANSIT'
              ? sessionBranchId === sourceBranchId
              : newStatus === 'RECEIVED'
                ? sessionBranchId === targetBranchId
                : (newStatus === 'APPROVED' || newStatus === 'CANCELLED')
                  ? sessionBranchId === sourceBranchId || sessionBranchId === targetBranchId
                  : false;
            if (!authorized) {
              throw new Error('BRANCH_AUTHORIZATION_DENIED: User is not authorized for this transfer transition from the active branch.');
            }
          }

          // Grant only the ledger rows belonging to this transfer and these
          // two verified branches, scoped to the current Dexie transaction.
          if (
            newStatus === 'IN_TRANSIT' ||
            newStatus === 'RECEIVED' ||
            (newStatus === 'CANCELLED' && currentStatus === 'IN_TRANSIT')
          ) {
            await bindTransferLedgerCapability({
              transferId,
              tenantId: trustedTenantId,
              sourceBranchId,
              targetBranchId
            });
          }

          const rawItems = await db.branchTransferItems.where("transferId").equals(transferId).toArray();
          const previousStatus = currentStatus;
          const validatedReceivedQuantities = new Map<string, number>();
          if (newStatus === 'RECEIVED') {
            for (const item of rawItems) {
              const recQty = receivedQuantities && receivedQuantities[item.id] !== undefined ? receivedQuantities[item.id] : item.qty;
              if (typeof recQty !== 'number' || !Number.isFinite(recQty) || recQty < 0 || recQty > item.qty) {
                throw new Error('INVALID_RECEIVED_QUANTITY: Item ' + item.id + ' must be between zero and ' + item.qty + '.');
              }
              validatedReceivedQuantities.set(item.id, recQty);
            }
          }

          const srcWarehouse = (lockedTransfer as any).sourceWarehouseId ||
            (sourceBranchId.startsWith('WH-') ? sourceBranchId : 'WH-' + sourceBranchId);
          const targetWarehouse = (lockedTransfer as any).targetWarehouseId ||
            (targetBranchId.startsWith('WH-') ? targetBranchId : 'WH-' + targetBranchId);

          if (newStatus === 'APPROVED') {
            (lockedTransfer as any).approvedBy = actorId;
          } else if (newStatus === 'IN_TRANSIT') {
            (lockedTransfer as any).shippedBy = actorId;
            (lockedTransfer as any).shippedAt = now;
            for (const item of rawItems) {
              await unifiedInventoryMutationEngine.executeMutation({
                productId: item.productId, warehouseId: srcWarehouse, delta: -Math.abs(item.qty),
                docType: 'TRANSFER', docId: transferId, movementType: 'TRANSFER_OUT',
                batchNumber: item.batchNumber, expiryDate: item.expiryDate,
                userId: actorId, tenantId: trustedTenantId, branchId: sourceBranchId,
                transactionUuid: transferId + '-' + item.id + '-OUT',
                notes: 'شحن تحويل مخزني من الفرع ' + sourceBranchId + ' إلى الفرع ' + targetBranchId,
                timestamp: now, periodVerification
              });
            }
          } else if (newStatus === 'RECEIVED') {
            (lockedTransfer as any).receivedBy = actorId;
            (lockedTransfer as any).receivedAt = now;
            for (const item of rawItems) {
              const recQty = validatedReceivedQuantities.get(item.id)!;
              await db.branchTransferItems.update(item.id, { receivedQty: recQty });
              if (recQty > 0) {
                await unifiedInventoryMutationEngine.executeMutation({
                  productId: item.productId, warehouseId: targetWarehouse, delta: recQty,
                  docType: 'TRANSFER', docId: transferId, movementType: 'TRANSFER_IN',
                  batchNumber: item.batchNumber, expiryDate: item.expiryDate,
                  userId: actorId, tenantId: trustedTenantId, branchId: targetBranchId,
                  transactionUuid: transferId + '-' + item.id + '-IN',
                  notes: 'استلام تحويل مخزني بالفرع ' + targetBranchId + ' من الفرع ' + sourceBranchId,
                  timestamp: now, periodVerification
                });
              }
              const shortage = item.qty - recQty;
              if (shortage > 0) {
                await unifiedInventoryMutationEngine.executeMutation({
                  productId: item.productId, warehouseId: srcWarehouse, delta: shortage,
                  docType: 'TRANSFER', docId: transferId, movementType: 'TRANSFER_IN',
                  batchNumber: item.batchNumber, expiryDate: item.expiryDate,
                  userId: actorId, tenantId: trustedTenantId, branchId: sourceBranchId,
                  transactionUuid: transferId + '-' + item.id + '-SHORTAGE-RETURN',
                  notes: 'إرجاع فرق عدم الاستلام (' + shortage + ') إلى مستودع المصدر للفرع ' + sourceBranchId + ' — التحويل ' + transferId,
                  timestamp: now, periodVerification
                });
              }
            }
          } else if (newStatus === 'CANCELLED' && previousStatus === 'IN_TRANSIT') {
            for (const item of rawItems) {
              await unifiedInventoryMutationEngine.executeMutation({
                productId: item.productId, warehouseId: srcWarehouse, delta: Math.abs(item.qty),
                docType: 'TRANSFER', docId: transferId, movementType: 'TRANSFER_IN',
                batchNumber: item.batchNumber, expiryDate: item.expiryDate,
                userId: actorId, tenantId: trustedTenantId, branchId: sourceBranchId,
                transactionUuid: transferId + '-' + item.id + '-CANCEL',
                notes: 'إلغاء تحويل مخزني واستعادة الكمية للفرع ' + sourceBranchId,
                timestamp: now, periodVerification
              });
            }
          }

          (lockedTransfer as any).status = newStatus;
          (lockedTransfer as any).updatedAt = now;
          await db.branchTransfers.put(lockedTransfer);
          await ProjectionEventBus.publish('STOCK_TRANSFER_STATUS_CHANGED', transferId, { newStatus, previousStatus });
          await AuditService.log({
            action: 'EDIT', module: 'INVENTORY', transactionUuid: transferId,
            after: { transferId, newStatus, updatedBy: actorId }, recordId: transferId
          });
          return { success: true };
        }, transferId + '-STATUS-' + newStatus, STOCK_TRANSFER_WORKFLOW_TABLES);
      }
    );
  }

  // =========================================================================
  // UNPOST & DELETE UTILITIES
  // =========================================================================
  private static isInvoiceCancelled(invoice: any): boolean {
    const values = [
      invoice?.status, invoice?.documentStatus, invoice?.document_status,
      invoice?.InvoiceStatus, invoice?.invoiceStatus
    ].map((value) => String(value || '').trim().toUpperCase());
    return invoice?.isDeleted === true || values.includes('CANCELLED') || values.includes('VOID');
  }

  private static isPurchaseAlreadyUnposted(invoice: any): boolean {
    return String(invoice?.status || '').toUpperCase() === 'DRAFT' &&
      String(invoice?.documentStatus || invoice?.document_status || '').toUpperCase() === 'ACTIVE';
  }

  private static invoiceLifecycleValues(...records: any[]): string[] {
    return records.flatMap((invoice) => [
      invoice?.status, invoice?.documentStatus, invoice?.document_status,
      invoice?.InvoiceStatus, invoice?.invoiceStatus
    ]).map((value) => String(value || '').trim().toUpperCase()).filter(Boolean);
  }

  private static async unpostInvoiceWithinTransaction(
    invoiceId: string,
    type: 'SALE' | 'PURCHASE',
    user: any,
    trustedContext: { tenantId: string; branchId: string },
    reversalTimestamp: string,
    periodVerification: VerifiedPeriodSnapshot,
    tx: any
  ): Promise<{ success: boolean; partnerReversalAmount: number; alreadyUnposted?: boolean; isReturn?: boolean; status?: string; documentStatus?: string; clientStatus?: string }> {
    if (!tx || typeof tx.table !== 'function') {
      throw new Error('INVOICE_UNPOST_TRANSACTION_REQUIRED');
    }

    const legacyTable = tx.table(type === 'SALE' ? 'sales' : 'purchases');
    const invoicesTable = tx.table('invoices');
    const [legacyInvoice, canonicalInvoice] = await Promise.all([
      legacyTable.get(invoiceId),
      invoicesTable.get(invoiceId)
    ]);
    if (!legacyInvoice && !canonicalInvoice) throw new Error('Invoice not found.');

    const invoice = { ...(canonicalInvoice || {}), ...(legacyInvoice || {}) };
    if (type === 'PURCHASE' && this.isPurchaseAlreadyUnposted(invoice)) return { success: true, partnerReversalAmount: 0, alreadyUnposted: true, isReturn: false, status: 'DRAFT', documentStatus: 'ACTIVE', clientStatus: 'DRAFT_EDIT' };
    const isReturn = [legacyInvoice, canonicalInvoice].filter(Boolean).some(isReturnInvoice);
    for (const record of [legacyInvoice, canonicalInvoice].filter(Boolean)) {
      const recordTenantId = (record as any).tenantId || (record as any).tenant_id;
      const recordBranchId = (record as any).branchId || (record as any).branch_id;
      if (!recordTenantId || recordTenantId !== trustedContext.tenantId) {
        throw new Error('CROSS_TENANT_INVOICE_CANCELLATION_FORBIDDEN');
      }
      if (!recordBranchId || recordBranchId !== trustedContext.branchId) {
        throw new Error('CROSS_BRANCH_INVOICE_CANCELLATION_FORBIDDEN');
      }
      if (!isCompatibleInvoiceType(record, type)) {
        throw new Error('INVOICE_TYPE_MISMATCH');
      }
    }

    if (this.isInvoiceCancelled(invoice)) {
      return { success: true, partnerReversalAmount: 0 };
    }
    const lifecycle = this.invoiceLifecycleValues(legacyInvoice, canonicalInvoice);
    if (!lifecycle.includes('POSTED')) {
      throw new Error('Only POSTED invoices can be unposted.');
    }

    const total = Number((invoice as any).finalTotal ?? (invoice as any).totalAmount ?? (invoice as any).total);
    if (!Number.isFinite(total) || total < 0) {
      throw new Error('INVOICE_TOTAL_INVALID_FOR_REVERSAL');
    }

    const paymentStatus = String((invoice as any).paymentStatus || (invoice as any).payment_status || '').trim().toUpperCase();
    const isCashOrSettled = (invoice as any).isCash === true || ['CASH', 'PAID'].includes(paymentStatus);
    let partnerReversalAmount = 0;
    if (!isCashOrSettled) {
      if (['PARTIAL', 'PARTIALLY_PAID'].includes(paymentStatus)) {
        const rawPaidAmount = (invoice as any).paidAmount ?? (invoice as any).paid_amount;
        if (rawPaidAmount === null || rawPaidAmount === undefined) {
          throw new Error('INVOICE_PARTIAL_PAID_AMOUNT_REQUIRED');
        }
        const paidAmount = Number(rawPaidAmount);
        if (!Number.isFinite(paidAmount) || paidAmount < 0 || paidAmount > total) {
          throw new Error('INVOICE_PARTIAL_PAID_AMOUNT_INVALID');
        }
        partnerReversalAmount = Math.max(0, total - paidAmount);
      } else {
        partnerReversalAmount = total;
      }
    }

    const invoiceBranchId = (invoice as any).branchId || (invoice as any).branch_id;
    if (invoiceBranchId !== trustedContext.branchId) {
      throw new Error('CROSS_BRANCH_INVOICE_CANCELLATION_FORBIDDEN');
    }

    if (type === 'SALE') {
      const cashFlowTable = tx.table('cashFlow');
      if (!cashFlowTable) throw new Error('SALES_CASHFLOW_TRANSACTION_REQUIRED');
      const originalMovementId = `CF-SALE-${invoiceId}`;
      const reversalId = `CF-SALE-UNPOST-${invoiceId}`;
      const originalMovement = await cashFlowTable.get(originalMovementId);
      const rows = typeof cashFlowTable.toArray === 'function' ? await cashFlowTable.toArray() : [];
      const referenceRows = rows.filter((row: any) => row.referenceId === invoiceId || row.invoiceId === invoiceId);

      if (originalMovement || referenceRows.length > 0) {
        if (!originalMovement || referenceRows.some((row: any) =>
          row.id !== originalMovementId && row.id !== reversalId
        )) throw new Error('SALES_CASHFLOW_ORIGINAL_MOVEMENT_CONFLICT');

        const expectedOriginalType = isReturn ? 'خرج' : 'دخل';
        const originalAmount = Number(originalMovement.amount);
        if (
          (invoice as any).isCash !== true ||
          originalMovement.id !== originalMovementId ||
          originalMovement.transaction_id !== originalMovementId ||
          (originalMovement.referenceId ?? originalMovement.invoiceId) !== invoiceId ||
          !Number.isFinite(total) ||
          originalAmount !== total ||
          originalMovement.type !== expectedOriginalType ||
          originalMovement.tenantId !== trustedContext.tenantId ||
          originalMovement.branchId !== trustedContext.branchId ||
          typeof originalMovement.userId !== 'string' ||
          !originalMovement.userId.trim()
        ) throw new Error('SALES_CASHFLOW_ORIGINAL_MOVEMENT_MISMATCH');

        const reversalType = expectedOriginalType === 'دخل' ? 'خرج' : 'دخل';
        const reversal = {
          id: reversalId,
          transaction_id: reversalId,
          referenceId: invoiceId,
          invoiceId,
          date: reversalTimestamp,
          type: reversalType,
          category: isReturn ? 'عكس مرتجع مبيعات نقدي' : 'عكس مبيعات نقدية',
          name: originalMovement.name || `فاتورة مبيعات #${invoiceId}`,
          amount: originalAmount,
          notes: `عكس حركة الصندوق لفاتورة #${invoiceId}`,
          tenantId: trustedContext.tenantId,
          branchId: trustedContext.branchId,
          userId: originalMovement.userId,
          ...(originalMovement.cashboxId ? { cashboxId: originalMovement.cashboxId } : {})
        };
        const existingReversal = await cashFlowTable.get(reversalId);
        if (existingReversal) {
          if (
            existingReversal.id !== reversalId ||
            existingReversal.transaction_id !== reversalId ||
            (existingReversal.referenceId ?? existingReversal.invoiceId) !== invoiceId ||
            Number(existingReversal.amount) !== originalAmount ||
            existingReversal.type !== reversalType ||
            existingReversal.tenantId !== trustedContext.tenantId ||
            existingReversal.branchId !== trustedContext.branchId ||
            existingReversal.userId !== originalMovement.userId ||
            (existingReversal.cashboxId || undefined) !== (originalMovement.cashboxId || undefined)
          ) throw new Error('SALES_CASHFLOW_REVERSAL_IDEMPOTENCY_CONFLICT');
        } else {
          await cashFlowTable.put(reversal);
        }
      }
    }

    await AccountingEngine.postInvoice(
      {
        ...invoice,
        tenantId: trustedContext.tenantId,
        branchId: trustedContext.branchId,
        isReversal: true,
        transactionUuid: `UNPOST-REV-${invoiceId}-${reversalTimestamp}`
      } as any,
      undefined,
      tx
    );

    await unifiedInventoryMutationEngine.executeReversal({
      originalDocumentId: invoiceId,
      originalDocumentType: type === 'SALE' ? 'SALE' : 'PURCHASE',
      reason: `إلغاء ترحيل الفاتورة رقم ${invoiceId}`,
      userId: user?.id || user?.userId,
      tenantId: trustedContext.tenantId,
      branchId: trustedContext.branchId,
      transactionUuid: `UNPOST-${invoiceId}-${reversalTimestamp}`,
      timestamp: reversalTimestamp,
      periodVerification
    }, tx);

    const partnerId = type === 'SALE'
      ? ((invoice as any).customerId || (invoice as any).partnerId || (invoice as any).customer_id)
      : ((invoice as any).supplierId || (invoice as any).partnerId || (invoice as any).supplier_id);

    await FinancialTransactionRepository.record({
      id: db.generateId('FT'),
      Transaction_Type: 'Refund',
      Reference_ID: invoiceId,
      Reference_Table: type === 'SALE' ? 'Sales_Invoices' : 'Purchase_Invoices',
      Entity_Type: type === 'SALE' ? 'Customer' : 'Supplier',
      Entity_Name: partnerId || (type === 'SALE' ? 'عميل نقدي' : 'مورد نقدي'),
      Amount: total,
      Direction: type === 'SALE'
        ? (isReturn ? 'Debit' : 'Credit')
        : (isReturn ? 'Credit' : 'Debit'),
      Transaction_Date: reversalTimestamp,
      Notes: `[UNPOST REVERSAL] Invoice #${invoiceId}`,
      tenantId: trustedContext.tenantId,
      branchId: trustedContext.branchId
    }, tx);

    if (partnerId && partnerId !== 'عميل نقدي' && partnerId !== 'مورد نقدي' && partnerReversalAmount > 0) {
      const balanceDelta = isReturn ? partnerReversalAmount : -partnerReversalAmount;
      if (type === 'SALE') {
        await db.updateCustomerBalance(partnerId, balanceDelta, tx);
      } else {
        await db.updateSupplierBalance(partnerId, balanceDelta, tx);
      }
      await SupplierRepository.postToLedger({
        id: db.generateId('PL'),
        partnerId,
        date: reversalTimestamp,
        description: `عكس قيد فاتورة #${invoiceId}`,
        debit: type === 'SALE'
          ? (isReturn ? partnerReversalAmount : 0)
          : (isReturn ? 0 : partnerReversalAmount),
        credit: type === 'SALE'
          ? (isReturn ? 0 : partnerReversalAmount)
          : (isReturn ? partnerReversalAmount : 0),
        referenceId: invoiceId,
        tenantId: trustedContext.tenantId,
        branchId: trustedContext.branchId
      }, tx);
    }

    const draftFields = type === 'PURCHASE' && !isReturn
      ? {
          status: 'DRAFT', documentStatus: 'ACTIVE', document_status: 'ACTIVE',
          clientStatus: 'DRAFT_EDIT', InvoiceStatus: 'DRAFT_EDIT', invoiceStatus: 'DRAFT_EDIT',
          isDeleted: false, lastModified: reversalTimestamp
        }
      : {
          status: 'DRAFT_EDIT', documentStatus: 'DRAFT_EDIT',
          InvoiceStatus: 'DRAFT_EDIT', invoiceStatus: 'DRAFT_EDIT',
          isDeleted: false, lastModified: reversalTimestamp
        };
    if (legacyInvoice) await legacyTable.update(invoiceId, draftFields);
    if (canonicalInvoice) await invoicesTable.update(invoiceId, draftFields);

    await AuditService.log({
      action: 'EDIT',
      module: type,
      transactionUuid: invoiceId,
      recordId: invoiceId,
      after: {
        invoiceId, type, unpostedBy: user?.User_Email || (user as any)?.email || user?.id,
        partnerReversalAmount
      }
    }, tx);

    return type === 'PURCHASE' && !isReturn ? { success: true, partnerReversalAmount, isReturn: false, status: 'DRAFT', documentStatus: 'ACTIVE', clientStatus: 'DRAFT_EDIT' } : { success: true, partnerReversalAmount, isReturn };
  }

  public static async unpostInvoice(invoiceId: string, type: 'SALE' | 'PURCHASE'): Promise<{ success: boolean; status?: string; documentStatus?: string; clientStatus?: string }> {
    const user = authService.getCurrentUser?.() || useAuthStore.getState().user;
    const authState = useAuthStore.getState();
    const permission = type === 'SALE' ? 'sales.invoice.update' : 'purchases.invoice.update';
    if (typeof authState.hasPermission !== 'function' || authState.hasPermission(permission) !== true) {
      throw new Error(`PERMISSION_DENIED: ${permission}`);
    }

    const trustedContext = getTrustedContext();
    if (!trustedContext.branchId) {
      throw new Error('TRUSTED_BRANCH_CONTEXT_REQUIRED: Cannot unpost without a trusted branch.');
    }
    const invoice = type === 'SALE'
      ? await InvoiceRepository.getSaleById(invoiceId)
      : await InvoiceRepository.getPurchaseById(invoiceId);
    if (!invoice) throw new Error('Invoice not found.');
    if (type === 'PURCHASE') {
      const [legacyPurchase, canonicalPurchase] = await Promise.all([
        db.purchases.get(invoiceId),
        db.invoices.get(invoiceId)
      ]);
      const purchaseRecords = [legacyPurchase, canonicalPurchase].filter(Boolean);
      const purchaseSnapshot = { ...(canonicalPurchase || {}), ...(legacyPurchase || {}) };
      const isReturnPurchase = purchaseRecords.some(isReturnInvoice);
      if (!isReturnPurchase && this.isPurchaseAlreadyUnposted(purchaseSnapshot)) {
        for (const record of purchaseRecords) {
          const recordTenantId = (record as any).tenantId || (record as any).tenant_id;
          const recordBranchId = (record as any).branchId || (record as any).branch_id;
          if (recordTenantId !== trustedContext.tenantId) throw new Error('CROSS_TENANT_INVOICE_UNPOST_FORBIDDEN');
          if (recordBranchId !== trustedContext.branchId) throw new Error('CROSS_BRANCH_INVOICE_UNPOST_FORBIDDEN');
          if (!isCompatibleInvoiceType(record, 'PURCHASE')) throw new Error('INVOICE_TYPE_MISMATCH');
        }
        return { success: true, status: 'DRAFT', documentStatus: 'ACTIVE', clientStatus: 'DRAFT_EDIT' };
      }
    }
    if (this.isInvoiceCancelled(invoice)) return { success: true };

    const invoiceDate = (invoice as any).date || (invoice as any).Date || new Date().toISOString();
    await GlobalGuard.checkSystemState('إلغاء ترحيل', invoiceDate);
    const reversalTimestamp = new Date().toISOString();
    const periodVerification = await PeriodLockEngine.verifyOpenPeriodForTransaction(
      invoiceDate,
      trustedContext.tenantId,
      'إلغاء ترحيل'
    );
    await BackupService.createBackup(`Auto Backup before Unpost #${invoiceId}`, 'PRE_UNPOST', true);

    const result = await TransactionService.runSafe(invoiceId, async (tx) => {
      try {
        const unpostResult = await this.unpostInvoiceWithinTransaction(
          invoiceId, type, user, trustedContext, reversalTimestamp, periodVerification, tx
        );
        if (type === 'PURCHASE' && !unpostResult.isReturn && !unpostResult.alreadyUnposted) {
          const rawUpdatedAt = (invoice as any).updatedAt || (invoice as any).lastModified || (invoice as any).last_modified;
          const expectedUpdatedAt = rawUpdatedAt instanceof Date ? rawUpdatedAt.toISOString() : String(rawUpdatedAt || '');
          if (!expectedUpdatedAt || !Number.isFinite(new Date(expectedUpdatedAt).getTime())) throw new Error('PURCHASE_UNPOST_VERSION_REQUIRED');
          const idempotencyKey = `PURCHASE:UNPOST:${invoiceId}:${expectedUpdatedAt}`;
          const payload = {
            id: invoiceId, type: 'PURCHASE', tenantId: trustedContext.tenantId,
            branchId: trustedContext.branchId, expectedUpdatedAt,
            status: 'DRAFT', documentStatus: 'ACTIVE', clientStatus: 'DRAFT_EDIT'
          };
          const queued = await DistributedSyncEngine.getInstance().enqueueWithinTransaction(
            'UNPOST', payload, 'PURCHASE', idempotencyKey,
            { tenantId: trustedContext.tenantId, branchId: trustedContext.branchId }
          );
          const queueRow = await tx.table('syncQueue').where('idempotencyKey').equals(idempotencyKey).first();
          const outboxRow = await tx.table('outbox').where('idempotencyKey').equals(idempotencyKey).first();
          if (!queueRow || !outboxRow || queueRow.mutationId !== queued.mutationId ||
              outboxRow.mutationId !== queued.mutationId ||
              queueRow.tenantId !== trustedContext.tenantId || outboxRow.tenantId !== trustedContext.tenantId ||
              queueRow.branchId !== trustedContext.branchId || outboxRow.branchId !== trustedContext.branchId) {
            throw new Error('PURCHASE_UNPOST_SYNC_DURABILITY_FAILED');
          }
        }
        return unpostResult;
      } catch (err: any) {
        FaultService.log({
          type: 'UNPOST_FATAL',
          module: 'UNIFIED_WORKFLOW_ORCHESTRATOR',
          message: `Failed to unpost invoice ${invoiceId}: ${err.message || String(err)}`,
          payload: { invoiceId, type },
          stack: err.stack
        });
        throw err;
      }
    }, undefined, UNPOST_WORKFLOW_TABLES);

    await ProjectionEventBus.publish('INVOICE_UNPOSTED', invoiceId, { type });
    return { success: result.success };
  }

  public static async deleteInvoice(
    invoiceId: string,
    type: 'SALE' | 'PURCHASE',
    reason?: string
  ): Promise<{ success: boolean; alreadyCancelled?: boolean }> {
    const user = authService.getCurrentUser?.() || useAuthStore.getState().user;
    const trustedContext = getTrustedContext();
    if (!trustedContext.branchId) {
      throw new Error('TRUSTED_BRANCH_CONTEXT_REQUIRED: Cannot cancel invoice without a trusted branch.');
    }

    const invoice = type === 'SALE'
      ? await InvoiceRepository.getSaleById(invoiceId)
      : await InvoiceRepository.getPurchaseById(invoiceId);
    if (!invoice) throw new Error('Invoice not found.');
    if (this.isInvoiceCancelled(invoice)) {
      return { success: true, alreadyCancelled: true };
    }

    const authState = useAuthStore.getState();
    const permission = type === 'SALE' ? 'sales.invoice.delete' : 'purchases.invoice.delete';
    if (typeof authState.hasPermission !== 'function' || authState.hasPermission(permission) !== true) {
      throw new Error(`PERMISSION_DENIED: ${permission}`);
    }

    const invoiceDate = (invoice as any).date || (invoice as any).Date || new Date().toISOString();
    await GlobalGuard.checkSystemState('حذف فاتورة', invoiceDate);

    const dependency = await InvoiceRepository.getBlockingDependency(invoiceId, type);
    if (dependency) throw new Error(dependency);

    const reversalTimestamp = new Date().toISOString();
    const isPosted = this.invoiceLifecycleValues(invoice).includes('POSTED');
    const periodVerification = isPosted
      ? await PeriodLockEngine.verifyOpenPeriodForTransaction(invoiceDate, trustedContext.tenantId, 'حذف فاتورة')
      : undefined;
    await BackupService.createBackup(`Auto Backup before Delete #${invoiceId}`, 'PRE_DELETE', true);

    const session = TokenProvider.getCurrentSession();
    const userId = session?.user?.id || (session?.user as any)?.userId || (session?.user as any)?.user_id;
    if (!userId) throw new Error('TRUSTED_USER_CONTEXT_REQUIRED: Cannot enqueue invoice cancellation without a trusted user.');
    const idempotencyKey = `INVOICE_CANCEL:${trustedContext.tenantId}:${invoiceId}`;

    const result = await TransactionService.runSafe(invoiceId, async (tx) => {
      try {
        const legacyTable = tx.table(type === 'SALE' ? 'sales' : 'purchases');
        const invoicesTable = tx.table('invoices');
        const [legacyInvoice, canonicalInvoice] = await Promise.all([
          legacyTable.get(invoiceId),
          invoicesTable.get(invoiceId)
        ]);
        if (!legacyInvoice && !canonicalInvoice) throw new Error('Invoice not found.');

        const current = { ...(canonicalInvoice || {}), ...(legacyInvoice || {}) };
        for (const record of [legacyInvoice, canonicalInvoice].filter(Boolean)) {
          const recordTenantId = (record as any).tenantId || (record as any).tenant_id;
          const recordBranchId = (record as any).branchId || (record as any).branch_id;
          if (!recordTenantId || recordTenantId !== trustedContext.tenantId) {
            throw new Error('CROSS_TENANT_INVOICE_CANCELLATION_FORBIDDEN');
          }
          if (!recordBranchId || recordBranchId !== trustedContext.branchId) {
            throw new Error('CROSS_BRANCH_INVOICE_CANCELLATION_FORBIDDEN');
          }
          if (!isCompatibleInvoiceType(record, type)) throw new Error('INVOICE_TYPE_MISMATCH');
        }
        if (this.isInvoiceCancelled(current)) return { success: true, alreadyCancelled: true };

        const inTransactionDependency = await InvoiceRepository.getBlockingDependency(invoiceId, type, tx);
        if (inTransactionDependency) throw new Error(inTransactionDependency);

        let partnerReversalAmount = 0;
        if (this.invoiceLifecycleValues(legacyInvoice, canonicalInvoice).includes('POSTED')) {
          if (!periodVerification) throw new Error('ACCOUNTING_PERIOD_VERIFICATION_REQUIRED');
          const reversal = await this.unpostInvoiceWithinTransaction(
            invoiceId, type, user, trustedContext, reversalTimestamp, periodVerification, tx
          );
          partnerReversalAmount = reversal.partnerReversalAmount;
        }

        const now = new Date().toISOString();
        const legacyVoidFields = {
          InvoiceStatus: 'VOID',
          invoiceStatus: 'VOID',
          status: 'CANCELLED',
          isDeleted: true,
          lastModified: now
        };
        const canonicalVoidFields = {
          status: 'CANCELLED',
          documentStatus: 'VOID',
          InvoiceStatus: 'VOID',
          invoiceStatus: 'VOID',
          isDeleted: true,
          lastModified: now
        };
        if (legacyInvoice) await legacyTable.update(invoiceId, legacyVoidFields);
        if (canonicalInvoice) await invoicesTable.update(invoiceId, canonicalVoidFields);

        await AuditService.log({
          action: 'DELETE',
          module: type,
          transactionUuid: invoiceId,
          recordId: invoiceId,
          after: {
            invoiceId, type, reason: reason || null,
            deletedBy: user?.User_Email || (user as any)?.email || user?.id,
            partnerReversalAmount
          }
        }, tx);

        await DistributedSyncEngine.getInstance(db).enqueueWithinTransaction(
          'CANCEL',
          {
            id: invoiceId,
            invoiceId,
            tenantId: trustedContext.tenantId,
            branchId: trustedContext.branchId,
            type,
            reason: reason || null,
            userId
          },
          type === 'SALE' ? 'INVOICE' : 'PURCHASE',
          idempotencyKey,
          { tenantId: trustedContext.tenantId, branchId: trustedContext.branchId }
        );

        return { success: true, alreadyCancelled: false };
      } catch (err: any) {
        FaultService.log({
          type: 'DELETE_FATAL',
          module: 'UNIFIED_WORKFLOW_ORCHESTRATOR',
          message: `Failed to delete invoice ${invoiceId}: ${err.message || String(err)}`,
          payload: { invoiceId, type },
          stack: err.stack
        });
        throw err;
      }
    }, undefined, UNPOST_WORKFLOW_TABLES);

    if (!result.alreadyCancelled) {
      await ProjectionEventBus.publish('INVOICE_DELETED', invoiceId, { type });
    }
    return { success: result.success, alreadyCancelled: result.alreadyCancelled };
  }

  // Helper methods
  public static createJournalLine(entryId: string, accountId: string, debit: number, credit: number): JournalLine {
    const id = db.generateId('JL');
    return {
      id,
      lineId: id,
      entryId,
      accountId,
      accountName: '',
      debit,
      credit,
      type: debit > 0 ? 'DEBIT' : 'CREDIT',
      amount: debit > 0 ? debit : credit
    };
  }
}
