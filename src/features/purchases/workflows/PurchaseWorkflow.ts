import { BusinessWorkflow, SyncContract, WorkflowContext } from '@/core/workflow';
import { InvoiceItem, InvoiceStatus, Purchase } from '@/types';
import { ValidationService as validationService } from '@/services/integrity/ValidationService';
import { UnifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { FinancialTransactionRepository } from '@/database/repositories/FinancialTransactionRepository';
import { AccountingEngine as accountingEngine } from '@features/accounting/services/AccountingEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { db } from '@/core/db';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { configurationService } from '@/services/config/configurationService';
import { IdempotencyRegistry } from '@/core/integrity/idempotencyRegistry';
import { ensureActiveBranchRegistered } from '@features/branches/services/activeBranchRegistry';
import { DistributedSyncEngine } from '@features/sync/sync.engine';
import { generateTransactionUuid } from '@/utils/uuid';
import type { VerifiedPeriodSnapshot } from '@/services/transactions/PeriodLockEngine';

export interface PurchaseWorkflowInput {
  supplierId?: string;
  items: InvoiceItem[];
  total: number;
  id?: string;
  invoiceNumber?: string;
  supplierInvoiceNumber?: string;
  date?: string;
  notes?: string;
  attachment?: string;
  isCash?: boolean;
  isReturn?: boolean;
  invoiceStatus?: InvoiceStatus;
  currency?: string;
  isEdit?: boolean;
  warehouseId?: string;
  originalPurchaseId?: string;
  discountPercent?: number;
  otherFees?: number;
  tax?: number;
  pendingProducts?: any[];
}

export interface PurchaseWorkflowResult {
  refId: string;
  purchase: Purchase | any;
}

function generatePurchaseDocumentId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `PUR-${globalThis.crypto.randomUUID()}`;
  }
  // Keep a high-entropy fallback for older webviews without randomUUID.
  return generateTransactionUuid('PURCHASE');
}

export class PurchaseWorkflow implements BusinessWorkflow<PurchaseWorkflowInput, PurchaseWorkflowResult> {
  public id = 'purchases.invoice.process';
  public name = 'معالجة فاتورة مشتريات';
  public operationType = 'PURCHASE';
  /** Documentation-only sync metadata; not consumed by the execution pipeline in V-30A. */
  public syncContract: SyncContract = {
    entityType: 'PURCHASE',
    operation: 'CREATE',
    // Phase 1 supplier numbers are local-only until the Prisma/sync contract phase.
    // Keep the current server payload shape compatible with the existing strict schema.
    buildPayload: (result) => {
      const payload = result as PurchaseWorkflowResult;
      if (!payload?.purchase) return result as Record<string, unknown>;
      const syncedPurchase = { ...(payload.purchase as any) };
      delete syncedPurchase.supplierInvoiceNumber;
      return { ...payload, purchase: syncedPurchase } as Record<string, unknown>;
    }
  };
  public syncHandledInDomainTransaction = true;
  public requiredPermissions = ['purchases.create', 'purchases.edit'];

  public tables = [
    'invoices', 'invoiceItems', 'products', 'inventoryTransactions',
    'inventory_layers', 'fifo_consumption_log', 'branchTransfers', 'branchTransferItems', 'warehouseStock',
    'branchInventory',
    'medicineBatches', 'stock_movements', 'suppliers', 'journalEntries',
    'journalLines', 'accounts', 'financialTransactions', 'auditLogs',
    'idempotencyKeys', 'projectionEvents', 'projectionCheckpoints',
    'accountingPeriods', 'purchases', 'settings', 'systemSettings', 'branches',
    'idempotency_records', 'syncQueue', 'outbox',
    'cashFlow', 'users', 'cashboxes'
  ];

  public async validateInput(input: PurchaseWorkflowInput): Promise<void> {
    if (!input.items || input.items.length === 0) {
      throw new Error('يجب إضافة صنف واحد على الأقل بفاتورة المشتريات');
    }

    if (input.total < 0) {
      throw new Error('إجمالي الفاتورة يجب أن يكون أكبر من أو يساوي الصفر');
    }
  }

  public async validateBusinessRules(
    input: PurchaseWorkflowInput,
    ctx: WorkflowContext
  ): Promise<void> {
    if (
      !ctx ||
      !ctx.tenantId ||
      ctx.tenantId === 'default' ||
      ctx.tenantId === 'default-tenant' ||
      ctx.tenantId === 'TEN-DEV-001' ||
      ctx.tenantId === 'tenant_default'
    ) {
      throw new Error(
        'FAIL_CLOSED: يتطلب تنفيذ فاتورة المشتريات وجود سياق مؤسسة موثوق (Trusted Tenant Context Required).'
      );
    }

    // Resolve the active branch from the authenticated server context before opening
    // the Dexie transaction. Never synthesize a branch or trust an unbound local row.
    const finalStatus = input.invoiceStatus || 'POSTED';
    if (finalStatus === 'POSTED' || finalStatus === 'LOCKED') {
      const trustedBranch = await ensureActiveBranchRegistered({
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      });
      // Continue the entire purchase operation with the server-confirmed branch.
      ctx.branchId = trustedBranch.id;
    }

    if (!input.id) {
      input.id = generatePurchaseDocumentId();
    }

    // Preserve existing invoiceNumber on Edit if not provided explicitly
    if (input.isEdit && input.id && !input.invoiceNumber) {
      const existing = (await db.invoices.get(input.id)) || (await db.purchases.get(input.id));
      if (existing) {
        input.invoiceNumber = existing.invoiceNumber || existing.invoice_number || existing.invoiceId;
      }
    }

    if (!input.supplierId && input.isCash) {
      input.supplierId = 'مورد نقدي';
    }

    // 1. Cross-Tenant Supplier Validation
    if (input.supplierId && input.supplierId !== 'مورد نقدي') {
      const supplier = await db.suppliers.get(input.supplierId);

      if (!supplier) {
        throw new Error(
          `SUPPLIER_NOT_FOUND: لم يتم العثور على المورد المحدد [${input.supplierId}].`
        );
      }

      if (
        ctx.tenantId &&
        supplier.tenantId &&
        supplier.tenantId !== ctx.tenantId
      ) {
        throw new Error(
          `CROSS_TENANT_SUPPLIER_FORBIDDEN: المورد [${input.supplierId}] تابع لمؤسسة أخرى.`
        );
      }
    }

    // 2. Cross-Tenant Product Validation
    for (const item of input.items || []) {
      const productId = item.productId || (item as any).product_id;

      if (productId) {
        const normalizedProductId = String(productId).trim().toLocaleLowerCase('en-US');
        const pendingProduct = input.pendingProducts?.find(
          pending =>
            String(pending?.id ?? '').trim().toLocaleLowerCase('en-US') ===
            normalizedProductId
        );

        if (pendingProduct) {
          // Use the exact pending-product ID downstream: Dexie keys remain case-sensitive.
          const canonicalPendingId = String(pendingProduct.id).trim();
          item.productId = canonicalPendingId;
          (item as any).product_id = canonicalPendingId;
          continue;
        }

        const product = await db.products.get(String(productId).trim());

        if (!product) {
          throw new Error(
            `PRODUCT_NOT_FOUND: الصنف [${productId}] غير موجود.`
          );
        }

        if (
          ctx.tenantId &&
          product.tenantId &&
          product.tenantId !== ctx.tenantId
        ) {
          throw new Error(
            `CROSS_TENANT_PRODUCT_FORBIDDEN: الصنف [${productId}] تابع لمؤسسة أخرى.`
          );
        }
      }
    }

    // 3. Cross-Tenant Existing Invoice Validation
    if (input.isEdit && input.id) {
      const existing = await db.invoices.get(input.id);

      if (
        existing &&
        ctx.tenantId &&
        existing.tenantId &&
        existing.tenantId !== ctx.tenantId
      ) {
        throw new Error(
          `CROSS_TENANT_INVOICE_FORBIDDEN: فاتورة المشتريات [${input.id}] تابعة لمؤسسة أخرى.`
        );
      }
    }

    // 4. Strict Invoice Validation Enforcement
    const validationResult = await validationService.validateInvoice(
      input,
      'PURCHASE'
    );

    if (!validationResult.valid) {
      throw new Error(
        `INVOICE_VALIDATION_FAILED: ${validationResult.errors.join(', ')}`
      );
    }

    // 5. Strict Purchase Invoice Number Uniqueness Enforcement (Tenant-Scoped)
    if (input.invoiceNumber && input.invoiceNumber.trim() !== '') {
      const existingIdempotency = ctx?.idempotencyKey
        ? await IdempotencyRegistry.get(ctx.idempotencyKey, ctx.tenantId)
        : null;
      const isCommittedReplay = existingIdempotency?.status === 'COMMITTED';

      if (!isCommittedReplay) {
        const isNumUnique = await validationService.validatePurchaseInvoiceNumberUniqueness(
          input.invoiceNumber.trim(),
          ctx.tenantId,
          input.isEdit ? input.id : undefined,
          db
        );

        if (!isNumUnique) {
          throw new Error(
            `DUPLICATE_INVOICE_NUMBER: رقم فاتورة المشتريات [${input.invoiceNumber.trim()}] مسجل مسبقاً في هذه المؤسسة.`
          );
        }
      }
    }

    // 6. Strict Invoice ID Uniqueness Enforcement
    if (!input.isEdit && input.id) {
      const isIdempotentReplay =
        ctx?.idempotencyKey &&
        await IdempotencyRegistry.get(
          ctx.idempotencyKey,
          ctx.tenantId
        );

      if (!isIdempotentReplay) {
        const isUnique =
          await validationService.validateInvoiceIdUniqueness(
            input.id,
            input.isReturn ? 'RETURN' : 'PURCHASE',
            db
          );

        if (!isUnique) {
          throw new Error(
            `DUPLICATE_INVOICE_ID: معرف الفاتورة [${input.id}] مسجل مسبقاً.`
          );
        }
      }
    }
  }

  public getPeriodCheckDates(
    input: PurchaseWorkflowInput,
    ctx: WorkflowContext
  ): string[] {
    const finalStatus: InvoiceStatus = input.invoiceStatus || 'POSTED';
    const isPosting = finalStatus === 'POSTED' || finalStatus === 'LOCKED';
    if (!isPosting && !input.isEdit) {
      return [];
    }

    const effectiveDate = input.date || ctx.startedAt;
    const dates = [effectiveDate];
    if (input.isEdit && ctx.startedAt && ctx.startedAt !== effectiveDate) {
      dates.push(ctx.startedAt);
    }
    return dates;
  }

  public async executeDomainSteps(
    input: PurchaseWorkflowInput,
    ctx: WorkflowContext,
    tx?: any
  ): Promise<PurchaseWorkflowResult> {
    const finalStatus: InvoiceStatus = input.invoiceStatus || 'POSTED';
    const isPosting =
      finalStatus === 'POSTED' || finalStatus === 'LOCKED';

    const effectiveDate = input.date || ctx.startedAt;
    const isReturn = !!input.isReturn;
    const verifiedPeriods = (ctx.metadata?.verifiedAccountingPeriods || {}) as Record<
      string,
      VerifiedPeriodSnapshot | undefined
    >;

    // The internal invoice number is system-owned and generated locally per tenant.
    // Edits preserve the persisted historical number; legacy PURCH-* values remain untouched.
    const docId = input.id || generatePurchaseDocumentId();
    const existingPurchase = input.isEdit && input.id
      ? (await db.invoices.get(input.id)) || (await db.purchases.get(input.id))
      : undefined;

    let userFacingInvoiceNumber = input.isEdit
      ? String(
          existingPurchase?.invoiceNumber ||
          existingPurchase?.invoice_number ||
          input.invoiceNumber ||
          ''
        ).trim()
      : '';

    if (!userFacingInvoiceNumber) {
      userFacingInvoiceNumber = await db.generateInternalInvoiceNumber(isReturn, ctx.tenantId);
    }

    let supplierInvoiceNumber = String(input.supplierInvoiceNumber ?? '').trim().toUpperCase();
    if (!supplierInvoiceNumber) {
      supplierInvoiceNumber = await db.generateAutoSupplierNumber(isReturn, ctx.tenantId);
    }

    // Item parent references must use the generated internal number, never the supplier's number.
    const purchaseItems = (input.items || []).map(item => ({
      ...item,
      parent_id: userFacingInvoiceNumber
    }));

    // 0. Atomic Manual Product Creation
    if (input.pendingProducts && input.pendingProducts.length > 0) {
      if (!tx) {
        throw new Error(
          'PURCHASE_TRANSACTION_REQUIRED: Manual products must be created inside the purchase transaction.'
        );
      }

      const productsTable = tx.table('products');

      if (!productsTable) {
        throw new Error(
          'PURCHASE_PRODUCTS_TABLE_UNAVAILABLE: Products table is unavailable in the active transaction.'
        );
      }

      const referencedProductIds = new Set(
        (input.items || [])
          .map(item =>
            String(item.productId || (item as any).product_id || '')
          )
          .filter(Boolean)
      );

      for (const prod of input.pendingProducts) {
        if (!prod?.id) {
          throw new Error(
            'INVALID_PENDING_PRODUCT: Manual product is missing its ID.'
          );
        }

        const productId = String(prod.id);

        if (!referencedProductIds.has(productId)) {
          continue;
        }

        const existing = await productsTable.get(productId);

        if (existing) {
          const existingTenantId = existing.tenantId;
          const existingBranchId = existing.branchId;

          if (
            existingTenantId &&
            existingTenantId !== ctx.tenantId
          ) {
            throw new Error(
              `CROSS_TENANT_PRODUCT_FORBIDDEN: Product [${productId}] belongs to another tenant.`
            );
          }

          if (
            existingBranchId &&
            ctx.branchId &&
            existingBranchId !== ctx.branchId
          ) {
            throw new Error(
              `CROSS_BRANCH_PRODUCT_FORBIDDEN: Product [${productId}] belongs to another branch.`
            );
          }

          continue;
        }

        await productsTable.add({
          stock: 0,
          StockQuantity: 0,
          is_active: true,
          ...prod,
          id: productId,
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          created_at: new Date().toISOString()
        });
      }
    }

    // 0.5 Handle Reversals for Edits
    if (input.isEdit && input.id) {
      const existing = await db.invoices.get(input.id);
      if (
        existing &&
        (existing.document_status === 'LOCKED' ||
          (existing as any).documentStatus === 'LOCKED' ||
          existing.status === 'CANCELLED' ||
          (existing as any).isLocked === true)
      ) {
        throw new Error('PURCHASE_INVOICE_LOCKED: لا يمكن تعديل فاتورة مقفلة أو ملغاة.');
      }

      const isActuallyPosted =
        existing &&
        (
          existing.document_status === 'POSTED' ||
          existing.document_status === 'LOCKED' ||
          (existing as any).invoiceStatus === 'POSTED'
        );

      if (isActuallyPosted) {
        if (
  !ctx.tenantId ||
  !ctx.branchId ||
  existing.tenantId !== ctx.tenantId ||
  existing.branchId !== ctx.branchId
) {
  throw new Error(
    'PURCHASE_REVERSAL_REJECTED: TENANT_OR_BRANCH_MISMATCH'
  );
        }
        // Reverse Inventory Effect
        const engine = UnifiedInventoryMutationEngine.getInstance();

        const reversalTimestamp = ctx.startedAt || effectiveDate;
        await engine.executeReversal({
          originalDocumentId: input.id,
          originalDocumentType: isReturn
            ? 'PURCHASE_RETURN'
            : 'PURCHASE',
          reason: `تعديل الفاتورة رقم ${input.id}`,
          userId: ctx.userId || 'system',
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          transactionUuid: `REV-EDIT-${ctx.idempotencyKey}`,
          timestamp: reversalTimestamp,
          periodVerification: verifiedPeriods[reversalTimestamp] || verifiedPeriods[effectiveDate]
        }, tx);

        // Reverse Supplier Balance
        const oldSuppId = existing.partner_id || existing.partnerId;
        const oldTotal =
          existing.finalTotal || existing.totalAmount || 0;

        const oldPaymentStatus = String(
          (existing as any).paymentStatus ??
          (existing as any).payment_status ??
          ''
        ).trim().toUpperCase();

        if (
          oldSuppId &&
          oldSuppId !== 'مورد نقدي' &&
          oldPaymentStatus !== 'CASH'
        ) {
          const balanceReversal =
            (existing as any).isReturn ? oldTotal : -oldTotal;

          await db.updateSupplierBalance(
            oldSuppId,
            balanceReversal,
            tx
          );
        }

        // Reverse Financial Transactions
        await FinancialTransactionRepository.reverseTransactions(input.id, tx, ctx.idempotencyKey, ctx.tenantId, ctx.branchId);

        // Reverse the prior cash movement in this same Dexie transaction.
        // Keep original rows as an audit trail and neutralize their net effect.
        const oldPaymentValues = [
          (existing as any).paymentStatus,
          (existing as any).payment_status,
          (existing as any).financialStatus,
          (existing as any).financial_status,
          (existing as any).status
        ].map(value => String(value ?? '').trim().toUpperCase());
        const oldWasCash = (existing as any).isCash === true ||
          oldPaymentValues.some(value => ['CASH', 'PAID', 'SETTLED', 'نقد', 'نقدي', 'مدفوع', 'مدفوعة'].includes(value));

        if (oldWasCash) {
          const cashFlowTable = tx?.table?.('cashFlow');
          const usersTable = tx?.table?.('users');
          const cashboxesTable = tx?.table?.('cashboxes');
          if (!cashFlowTable || !usersTable || !cashboxesTable) throw new Error('PURCHASE_CASHFLOW_TRANSACTION_REQUIRED');

          const actorId = typeof ctx.userId === 'string' ? ctx.userId.trim() : '';
          if (!actorId) throw new Error('PURCHASE_CASHFLOW_ACTOR_REQUIRED');
          const userRecord = await usersTable.get(actorId);
          if (userRecord && (userRecord.tenantId !== ctx.tenantId || userRecord.branchId !== ctx.branchId)) {
            throw new Error('PURCHASE_CASHFLOW_ACTOR_SCOPE_MISMATCH');
          }

          const rows = typeof cashFlowTable.toArray === 'function' ? await cashFlowTable.toArray() : [];
          const referenceRows = rows.filter((row: any) => row.referenceId === input.id || row.invoiceId === input.id);
          for (const row of referenceRows) {
            if (row.tenantId !== ctx.tenantId || row.branchId !== ctx.branchId) {
              throw new Error('PURCHASE_CASHFLOW_REFERENCE_SCOPE_MISMATCH');
            }
          }

          const reversalPrefix = `CF-PURCHASE-REV-${input.id}-${ctx.idempotencyKey}-`;
          const editMovementId = `CF-PURCHASE-EDIT-${input.id}-${ctx.idempotencyKey}`;
          const alreadyApplied = referenceRows.some((row: any) =>
            row.id === editMovementId || String(row.id || '').startsWith(reversalPrefix)
          );

          if (!alreadyApplied && referenceRows.length > 0) {
            const netByCashbox = new Map<string, { cashboxId?: string; amount: number }>();
            for (const row of referenceRows) {
              const amount = Number(row.amount);
              if (!Number.isFinite(amount) || amount < 0) throw new Error('PURCHASE_CASHFLOW_PREVIOUS_AMOUNT_INVALID');
              if (row.cashboxId) {
                const cashbox = await cashboxesTable.get(row.cashboxId);
                if (!cashbox || cashbox.tenantId !== ctx.tenantId || cashbox.branchId !== ctx.branchId) {
                  throw new Error('PURCHASE_CASHFLOW_PREVIOUS_CASHBOX_SCOPE_MISMATCH');
                }
              }
              const key = row.cashboxId || '__NO_CASHBOX__';
              const group = netByCashbox.get(key) || { cashboxId: row.cashboxId, amount: 0 };
              if (row.type === 'دخل') group.amount += amount;
              else if (row.type === 'خرج') group.amount -= amount;
              else throw new Error('PURCHASE_CASHFLOW_PREVIOUS_TYPE_INVALID');
              netByCashbox.set(key, group);
            }

            for (const [cashboxKey, group] of netByCashbox.entries()) {
              if (Math.abs(group.amount) < 0.0000001) continue;
              const reversalId = `${reversalPrefix}${encodeURIComponent(cashboxKey)}`;
              const reversalRow = {
                id: reversalId, transaction_id: reversalId,
                referenceId: input.id, invoiceId: input.id,
                date: ctx.startedAt || effectiveDate,
                type: group.amount > 0 ? 'خرج' : 'دخل',
                category: 'عكس حركة مشتريات',
                name: `عكس حركة فاتورة مشتريات #${input.id}`,
                amount: Math.abs(group.amount),
                notes: `عكس حركة الصندوق السابقة عند تعديل فاتورة المشتريات #${input.id}`,
                tenantId: ctx.tenantId, branchId: ctx.branchId, userId: actorId,
                idempotencyKey: ctx.idempotencyKey,
                ...(group.cashboxId ? { cashboxId: group.cashboxId } : {})
              };
              const existingReversal = await cashFlowTable.get(reversalId);
              if (existingReversal) {
                if (
                  Number(existingReversal.amount) !== reversalRow.amount ||
                  existingReversal.type !== reversalRow.type ||
                  existingReversal.referenceId !== input.id ||
                  existingReversal.tenantId !== ctx.tenantId ||
                  existingReversal.branchId !== ctx.branchId ||
                  existingReversal.userId !== actorId ||
                  (existingReversal.cashboxId || undefined) !== group.cashboxId
                ) throw new Error('PURCHASE_CASHFLOW_REVERSAL_IDEMPOTENCY_CONFLICT');
              } else {
                await cashFlowTable.put(reversalRow);
              }
            }
          }
        }

        // Reverse Accounting Effect
        await accountingEngine.postInvoice(
  {
    ...existing,
    tenantId: ctx.tenantId,
    branchId: ctx.branchId,
    isReversal: true,
    transactionUuid: ctx.idempotencyKey
  } as any,
  undefined,
  tx
);
      }
    }

    const savedDoc = await InvoiceRepository.savePurchase(
      input.supplierId!,
      purchaseItems,
      input.total,
      docId,
      input.isCash || false,
      input.currency || CurrencyService.getCurrentCurrencyCode(),
      finalStatus,
      0,
      'LOW',
      userFacingInvoiceNumber,
      input.attachment,
      isReturn,
      effectiveDate,
      ctx.idempotencyKey,
      ctx.tenantId,
      ctx.branchId,
      {
        discountPercent: input.discountPercent,
        otherFees: input.otherFees,
        tax: input.tax,
        notes: input.notes,
        attachment: input.attachment,
        warehouseId: input.warehouseId,
        originalPurchaseId: input.originalPurchaseId,
        supplierInvoiceNumber,
        tx
      }
    );

    if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_PURCHASE_DOC') {
      throw new Error('SIMULATED_PURCHASE_DOC_FAILURE');
    }

    const refId = (savedDoc as any)?.id || docId;

    let costResult = {
      totalCost: 0,
      itemCosts: {} as Record<string, number>,
      currency: 'BASE' as const
    };

    if (isPosting) {
      // 1. Resolve Warehouse
      const warehouseId =
        input.warehouseId ||
        (ctx.metadata?.warehouseId as string) ||
        configurationService.getSync<string>(
          'inventory.defaultWarehouseId'
        ) ||
        'WH-MAIN';

      // 2. Extract Inventory Items
      const purchaseCurrencyCode = String(
        (input as any).currencyCode || input.currency || CurrencyService.getCurrentCurrencyCode()
      ).toUpperCase();
      // Purchase line unitCost is in invoice currency; normalize it once before persisting FIFO layers.
      const inventoryItems = await Promise.all((purchaseItems || [])
        .filter(item => {
          const productId = item.productId || (item as any).product_id;
          if (!productId) return false;
          const isService = (item as any).isService === true;
          const trackStock = (item as any).trackStock === false;
          const isServiceType = (item as any).type === 'SERVICE' || (item as any).itemType === 'SERVICE';
          if (isService || trackStock || isServiceType) return false;
          const qty = Number(item.quantity ?? (item as any).qty ?? 0);
          return Number.isFinite(qty) && qty > 0;
        })
        .map(async item => {
          const productId = (item.productId || (item as any).product_id)!;
          const quantity = Number(item.quantity ?? (item as any).qty ?? 0);
          const rawCost =
            (item as any).unitCost !== undefined ? (item as any).unitCost :
            (item as any).cost !== undefined ? (item as any).cost :
            (item as any).costPrice !== undefined ? (item as any).costPrice :
            (item as any).unitPrice !== undefined ? (item as any).unitPrice :
            (item as any).price;
          const invoiceCurrencyUnitCost = Number(rawCost);
          if (!Number.isFinite(invoiceCurrencyUnitCost) || invoiceCurrencyUnitCost <= 0) {
            throw new Error(`PURCHASE_FIFO_COST_INVALID: Product ${productId} requires a finite, non-zero purchase unit cost.`);
          }
          const { baseAmount: unitCost } = await CurrencyService.convertToBase(
            invoiceCurrencyUnitCost,
            purchaseCurrencyCode,
            effectiveDate
          );
          if (!Number.isFinite(unitCost) || unitCost <= 0) {
            throw new Error(`PURCHASE_FIFO_BASE_COST_INVALID: Product ${productId} produced an invalid base-currency FIFO cost.`);
          }
          const rawPrice = (item as any).unitPrice !== undefined ? (item as any).unitPrice : (item as any).price;
          const unitPrice = rawPrice !== undefined && rawPrice !== null && Number.isFinite(Number(rawPrice))
            ? Number(rawPrice)
            : invoiceCurrencyUnitCost;
          return {
            productId,
            quantity,
            unitCost,
            unitPrice,
            batchId: item.batchId,
            batchNumber: (item as any).batchNumber,
            expiryDate: item.expiryDate
          };
        }));

      // 3. Delegate Inventory Mutation
      if (inventoryItems.length > 0) {
        const engine =
          UnifiedInventoryMutationEngine.getInstance();

        const tenantId = ctx.tenantId;
        const branchId = ctx.branchId;

        const forbiddenTenants = [
          'TEN-DEV-001',
          'tenant_default',
          'default',
          'default-tenant'
        ];

        const forbiddenBranches = [
          'branch_default',
          'default'
        ];

        if (!tenantId || forbiddenTenants.includes(tenantId)) {
          throw new Error(
            'FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED'
          );
        }

        if (!branchId || forbiddenBranches.includes(branchId)) {
          throw new Error(
            'FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED'
          );
        }

        const userId = ctx.userId || 'system';
        const transactionUuid = ctx.idempotencyKey;

        if (isReturn) {
          const mutationResults =
            await engine.executePurchaseReturn({
              returnInvoiceId: refId,
              originalPurchaseId: input.originalPurchaseId,
              warehouseId,
              items: inventoryItems,
              transactionUuid,
              userId,
              tenantId,
              branchId,
              notes:
                input.notes ||
                `مرتجع مشتريات فاتورة #${refId}`,
              timestamp: effectiveDate,
              periodVerification: verifiedPeriods[effectiveDate]
            }, tx);

          const totalCost = mutationResults.reduce(
            (sum, r) =>
              sum +
              ((r.calculatedCost || 0) *
                Math.abs(r.delta || 0)),
            0
          );

          const itemCosts: Record<string, number> = {};

          for (const r of mutationResults) {
            itemCosts[r.productId] =
              (itemCosts[r.productId] || 0) +
              ((r.calculatedCost || 0) *
                Math.abs(r.delta || 0));
          }

          costResult = { totalCost, itemCosts, currency: 'BASE' };
        } else {
          const mutationResults =
            await engine.executeReceivePurchase({
              invoiceId: refId,
              warehouseId,
              supplierId: input.supplierId,
              items: inventoryItems,
              transactionUuid,
              userId,
              tenantId,
              branchId,
              notes:
                input.notes ||
                `استلام مشتريات فاتورة #${refId}`,
              timestamp: effectiveDate,
              periodVerification: verifiedPeriods[effectiveDate]
            }, tx);

          const totalCost = mutationResults.reduce(
            (sum, r) =>
              sum +
              ((r.calculatedCost || 0) *
                Math.abs(r.delta || 0)),
            0
          );

          const itemCosts: Record<string, number> = {};

          for (const r of mutationResults) {
            itemCosts[r.productId] =
              (itemCosts[r.productId] || 0) +
              ((r.calculatedCost || 0) *
                Math.abs(r.delta || 0));
          }

          costResult = { totalCost, itemCosts, currency: 'BASE' };
        }
      }

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_INVENTORY') {
        throw new Error('SIMULATED_INVENTORY_FAILURE');
      }

      // 4. Financial & Accounting Ledger Execution
      const suppId = input.supplierId;
      const verifiedTotal = Number((savedDoc as any).totalAmount ?? (savedDoc as any).finalTotal ?? input.total);
      if (!Number.isFinite(verifiedTotal) || verifiedTotal < 0) throw new Error('PURCHASE_VERIFIED_TOTAL_INVALID');

      if (suppId && suppId !== 'مورد نقدي' && !input.isCash) {
        const balanceDelta = isReturn
          ? -verifiedTotal
          : verifiedTotal;

        await db.updateSupplierBalance(
          suppId,
          balanceDelta,
          tx
        );
      }

      if (
        (globalThis as any).__FAIL_AT_STAGE__ ===
        'AFTER_SUPPLIER_BALANCE'
      ) {
        throw new Error('SIMULATED_SUPPLIER_BALANCE_FAILURE');
      }

      await FinancialTransactionRepository.record(
        {
          id: `FT-${refId}-${ctx.idempotencyKey}`, // Idempotent ID
          Transaction_Type: isReturn
            ? 'Refund'
            : input.isCash
              ? 'Payment'
              : 'Invoice',
          Reference_ID: refId,
          Reference_Table: 'Purchase_Invoices',
          Entity_Type: 'Supplier',
          Entity_Name: input.supplierId || 'مورد نقدي',
          Amount: verifiedTotal,
          Direction: isReturn ? 'Debit' : 'Credit',
          Transaction_Date: effectiveDate,
          Notes: `فاتورة مشتريات #${refId}`,
          tenantId: ctx.tenantId,
          branchId: ctx.branchId
        },
        tx
      );

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_FT') {
        throw new Error('SIMULATED_FT_FAILURE');
      }

      const accountingInvoice = {
        ...input,
        type: 'PURCHASE',
        // Use the persisted financial breakdown consistently in the journal.
        total: verifiedTotal,
        totalAmount: verifiedTotal,
        finalTotal: verifiedTotal,
        subtotal: Number((savedDoc as any).subtotal ?? (savedDoc as any).subTotal ?? input.total),
        discount: Number((savedDoc as any).discount ?? (savedDoc as any).discountTotal ?? 0),
        discountPercent: Number((savedDoc as any).discountPercent ?? input.discountPercent ?? 0),
        tax: Number((savedDoc as any).tax ?? (savedDoc as any).taxTotal ?? input.tax ?? 0),
        otherFees: Number((savedDoc as any).otherFees ?? input.otherFees ?? 0),
        status: input.isCash ? 'PAID' : 'PENDING',
        id: refId,
        invoiceId: (savedDoc as any)?.invoiceNumber || (savedDoc as any)?.invoiceId || userFacingInvoiceNumber || refId,
        invoiceNumber: userFacingInvoiceNumber,
        transactionUuid: ctx.idempotencyKey,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      };
      await accountingEngine.postInvoice(accountingInvoice as any, costResult, tx);

      if (finalStatus === 'POSTED' && input.isCash === true && verifiedTotal > 0) {
        const cashFlowTable = tx?.table?.('cashFlow');
        const usersTable = tx?.table?.('users');
        const cashboxesTable = tx?.table?.('cashboxes');
        if (!cashFlowTable || !usersTable || !cashboxesTable) throw new Error('PURCHASE_CASHFLOW_TRANSACTION_REQUIRED');

        const actorId = typeof ctx.userId === 'string' ? ctx.userId.trim() : '';
        if (!actorId) throw new Error('PURCHASE_CASHFLOW_ACTOR_REQUIRED');
        const userRecord = await usersTable.get(actorId);
        if (userRecord && (userRecord.tenantId !== ctx.tenantId || userRecord.branchId !== ctx.branchId)) {
          throw new Error('PURCHASE_CASHFLOW_ACTOR_SCOPE_MISMATCH');
        }

        const assignedCashboxId = typeof userRecord?.cashboxId === 'string' ? userRecord.cashboxId.trim() : '';
        let cashboxId: string | undefined;
        if (assignedCashboxId) {
          const cashbox = await cashboxesTable.get(assignedCashboxId);
          if (!cashbox || cashbox.tenantId !== ctx.tenantId || cashbox.branchId !== ctx.branchId) {
            throw new Error('PURCHASE_CASHFLOW_CASHBOX_SCOPE_MISMATCH');
          }
          cashboxId = assignedCashboxId;
        }

        const movementId = input.isEdit
          ? `CF-PURCHASE-EDIT-${refId}-${ctx.idempotencyKey}`
          : `CF-PURCHASE-${refId}`;
        const movementType = isReturn ? 'دخل' : 'خرج';
        const movement = {
          id: movementId, transaction_id: movementId,
          referenceId: refId, invoiceId: refId, date: effectiveDate,
          type: movementType,
          category: isReturn ? 'مرتجع مشتريات نقدي' : 'مشتريات نقدية',
          name: isReturn ? `مرتجع مشتريات #${refId}` : `فاتورة مشتريات #${refId}`,
          amount: verifiedTotal,
          notes: input.notes || (isReturn ? `مرتجع مشتريات نقدي #${refId}` : `مشتريات نقدية #${refId}`),
          tenantId: ctx.tenantId, branchId: ctx.branchId, userId: actorId,
          idempotencyKey: ctx.idempotencyKey,
          ...(cashboxId ? { cashboxId } : {})
        };
        const existingMovement = await cashFlowTable.get(movementId);
        if (existingMovement) {
          if (
            existingMovement.id !== movement.id ||
            existingMovement.transaction_id !== movement.transaction_id ||
            (existingMovement.referenceId ?? existingMovement.invoiceId) !== refId ||
            Number(existingMovement.amount) !== verifiedTotal ||
            existingMovement.type !== movementType ||
            existingMovement.tenantId !== ctx.tenantId ||
            existingMovement.branchId !== ctx.branchId ||
            existingMovement.userId !== actorId ||
            (existingMovement.cashboxId || undefined) !== cashboxId ||
            (existingMovement.idempotencyKey || ctx.idempotencyKey) !== ctx.idempotencyKey
          ) throw new Error('PURCHASE_CASHFLOW_IDEMPOTENCY_CONFLICT');
        } else {
          if (!input.isEdit) {
            const rows = typeof cashFlowTable.toArray === 'function' ? await cashFlowTable.toArray() : [];
            if (rows.some((row: any) => row.referenceId === refId || row.invoiceId === refId)) {
              throw new Error('PURCHASE_CASHFLOW_REFERENCE_CONFLICT');
            }
          }
          await cashFlowTable.put(movement);
        }
      }

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_CASHFLOW') {
        throw new Error('SIMULATED_CASHFLOW_FAILURE');
      }

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_JOURNAL') {
        throw new Error('SIMULATED_JOURNAL_FAILURE');
      }

      await ProjectionEventBus.publish(
        'INVOICE_POSTED',
        refId,
        {
          type: 'PURCHASE',
          transactionUuid: ctx.idempotencyKey,
          correlationId: ctx.correlationId
        }
      );
    }

    const result: PurchaseWorkflowResult = {
      refId,
      purchase: savedDoc
    };

    // A posted purchase (CREATE or UPDATE) or purchase return (CREATE) is paired
    // with its durable sync mutation inside this same Dexie transaction.
    if (finalStatus === 'POSTED' && (!input.isEdit || !isReturn)) {
      if (!tx || typeof tx.table !== 'function') {
        throw new Error(
          'PURCHASE_SYNC_TRANSACTION_REQUIRED: Posted purchase sync must be written inside the domain transaction.'
        );
      }

      const wasPreviouslyPosted = Boolean(
        existingPurchase &&
          (existingPurchase.document_status === 'POSTED' ||
            (existingPurchase as any).documentStatus === 'POSTED' ||
            (existingPurchase as any).invoiceStatus === 'POSTED')
      );
      const syncOperation = input.isEdit && !isReturn && wasPreviouslyPosted ? 'UPDATE' : this.syncContract.operation;
      const syncEntityType = isReturn ? 'PURCHASE_RETURN' : this.syncContract.entityType;
      const expectedUpdatedAt =
        input.isEdit && existingPurchase
          ? ((existingPurchase as any).serverUpdatedAt ||
              ((existingPurchase as any).isSynced ? (existingPurchase as any).updatedAt : undefined))
          : undefined;
      const returnSubtotalAmount = Number((savedDoc as any).subtotal ?? (savedDoc as any).subTotal ??
        purchaseItems.reduce((sum: number, item: any) =>
          sum + Number(item.quantity ?? item.qty ?? 0) * Number(item.unitPrice ?? item.price ?? 0) - Number(item.discount ?? item.discount_val ?? 0), 0));
      const returnDiscountPercent = Number((savedDoc as any).discountPercent ?? input.discountPercent ?? 0);
      const returnDiscountAmount = Number((savedDoc as any).discountAmount ?? (savedDoc as any).discount ?? (savedDoc as any).discountTotal ??
        (returnSubtotalAmount * returnDiscountPercent / 100));
      const returnTaxAmount = Number((savedDoc as any).taxAmount ?? (savedDoc as any).tax ?? (savedDoc as any).taxTotal ?? input.tax ?? 0);
      const rawReturnTaxRatePercent = (savedDoc as any).taxRatePercent;
      const returnTaxRatePercent = rawReturnTaxRatePercent === undefined ||
        rawReturnTaxRatePercent === null || rawReturnTaxRatePercent === ''
        ? undefined
        : Number(rawReturnTaxRatePercent);
      if (returnTaxRatePercent !== undefined &&
          (!Number.isFinite(returnTaxRatePercent) || returnTaxRatePercent < 0)) {
        throw new Error('PURCHASE_RETURN_TAX_RATE_INVALID');
      }
      const returnOtherFees = Number((savedDoc as any).otherFees ?? input.otherFees ?? 0);
      const returnTotalAmount = Number((savedDoc as any).totalAmount ?? (savedDoc as any).finalTotal ?? input.total);
      const syncPayload = isReturn
        ? {
            id: refId,
            returnId: refId,
            invoiceNumber: String((savedDoc as any).invoiceNumber || userFacingInvoiceNumber),
            ...(input.originalPurchaseId ? { originalPurchaseId: input.originalPurchaseId } : {}),
            supplierId: input.supplierId || (savedDoc as any).partnerId || (savedDoc as any).partner_id,
            totalAmount: returnTotalAmount,
            subtotalAmount: returnSubtotalAmount,
            discountPercent: returnDiscountPercent,
            discountAmount: returnDiscountAmount,
            ...(returnTaxRatePercent !== undefined ? { taxRatePercent: returnTaxRatePercent } : {}),
            taxAmount: returnTaxAmount,
            otherFees: returnOtherFees,
            paymentStatus: input.isCash ? 'PAID' : 'UNPAID',
            date: effectiveDate,
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            items: purchaseItems.map((item: any) => ({
              productId: item.productId || item.product_id,
              qty: Number(item.quantity ?? item.qty),
              unitPrice: Number(item.unitPrice ?? item.price ?? 0),
              discount: Number(item.discount ?? item.discount_val ?? 0),
              ...(item.originalItemId ? { originalItemId: item.originalItemId } : {}),
              ...(item.inventoryLayerId ? { inventoryLayerId: item.inventoryLayerId } : {}),
              ...(item.batchNumber ? { batchNumber: item.batchNumber } : {}),
              ...(item.expiryDate ? { expiryDate: item.expiryDate } : {})
            }))
          }
        : {
            ...this.syncContract.buildPayload(result, ctx),
            // enqueueWithinTransaction derives entityId from payload.id. Keep the
            // V-30B nested result envelope intact while adding its canonical identity.
            id: refId,
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            ...(expectedUpdatedAt ? { expectedUpdatedAt } : {})
          };

      const enqueueResult = await DistributedSyncEngine.getInstance().enqueueWithinTransaction(
        syncOperation,
        syncPayload,
        syncEntityType,
        ctx.idempotencyKey,
        { tenantId: ctx.tenantId, branchId: ctx.branchId }
      );

      if (!enqueueResult?.mutationId || enqueueResult.idempotencyKey !== ctx.idempotencyKey) {
        throw new Error(
          'PURCHASE_SYNC_ENQUEUE_FAILED: Posted purchase was not paired with a durable sync mutation.'
        );
      }

      const syncQueueTable = tx.table('syncQueue');
      const outboxTable = tx.table('outbox');
      if (!syncQueueTable || !outboxTable) {
        throw new Error(
          'PURCHASE_SYNC_STORES_UNAVAILABLE: syncQueue and outbox must be part of the purchase transaction.'
        );
      }

      const [queueRow, outboxRow] = await Promise.all([
        syncQueueTable.where('idempotencyKey').equals(ctx.idempotencyKey).first(),
        outboxTable.where('idempotencyKey').equals(ctx.idempotencyKey).first()
      ]);

      if (
        !queueRow ||
        !outboxRow ||
        queueRow.entityType !== syncEntityType ||
        queueRow.payload?.id !== refId ||
        queueRow.operationType !== syncOperation ||
        queueRow.tenantId !== ctx.tenantId ||
        queueRow.branchId !== ctx.branchId ||
        outboxRow.entityType !== syncEntityType ||
        outboxRow.operation !== syncOperation ||
        outboxRow.tenantId !== ctx.tenantId ||
        outboxRow.branchId !== ctx.branchId ||
        outboxRow.payload?.id !== refId
      ) {
        throw new Error(
          'PURCHASE_SYNC_DURABILITY_FAILED: Both tenant-bound syncQueue and outbox records must exist before commit.'
        );
      }
    }

    return result;
  }
}

export const purchaseWorkflow = new PurchaseWorkflow();
