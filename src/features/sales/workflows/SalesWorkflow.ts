import { BusinessWorkflow, SyncContract, WorkflowContext } from '@/core/workflow';
import { InvoiceItem, InvoiceStatus, Sale } from '@/types';
import { ValidationService as validationService } from '@/services/integrity/ValidationService';
import { UnifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
import { ensureActiveBranchRegistered } from '@features/branches/services/activeBranchRegistry';
import {
  assertContextMatchesTrustedSession,
  isForbiddenBranchId,
  isForbiddenTenantId,
  normalizeScopeId
} from '@/core/security/trustedScope';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { FinancialTransactionRepository } from '@/database/repositories/FinancialTransactionRepository';
import { AccountingEngine as accountingEngine } from '@features/accounting/services/AccountingEngine';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { db } from '@/core/db';
import { useAuthStore } from '@/store/authStore';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { configurationService } from '@/services/config/configurationService';
import { IdempotencyRegistry } from '@/core/integrity/idempotencyRegistry';
import { TenantSalesPolicyService } from '@/features/sales/services/tenantSalesPolicy.service';
import { LocalSalesPricingService } from '@/features/sales/services/localSalesPricing.service';
import { toSaleSyncDTO } from '@/features/sync/saleSyncDto';
import type { VerifiedPeriodSnapshot } from '@/services/transactions/PeriodLockEngine';
import { aggregateInventoryMutationCosts } from './salesFifoCost';

export interface SalesWorkflowInput {
  customerId?: string;
  items: InvoiceItem[];
  total: number;
  id?: string;
  invoiceNumber?: string;
  date?: string;
  notes?: string;
  attachment?: string;
  isCash?: boolean;
  isReturn?: boolean;
  invoiceStatus?: InvoiceStatus;
  currency?: string;
  isEdit?: boolean;
  warehouseId?: string;
  originalSaleId?: string;
  /** Optional legacy UI alias; never required to create a return. */
  originalInvoiceId?: string;
  discountPercent?: number;
  subtotalAmount?: number;
  discountAmount?: number;
  taxRatePercent?: number;
  taxAmount?: number;
  taxMode?: 'NONE' | 'EXCLUSIVE' | 'INCLUSIVE';
  revenueAmount?: number;
  tax?: number;
}

export interface SalesWorkflowResult {
  refId: string;
  sale: Sale | any;
}

export class SalesWorkflow implements BusinessWorkflow<SalesWorkflowInput, SalesWorkflowResult> {
  public id = 'SALE';
  public name = 'ترحيل فاتورة مبيعات (آلي)';
  public operationType = 'POST';
  /** Both standard sales and sales returns commit durable syncQueue/outbox rows atomically inside the domain transaction. */
  public syncHandledInDomainTransaction = true;
  public syncContract: SyncContract = {
    entityType: 'SALE',
    operation: 'POST',
    buildPayload: (result) => toSaleSyncDTO(result) as unknown as Record<string, unknown>
  };

  /**
   * Builds the canonical SALES_RETURN sync payload so return posting writes
   * syncQueue and outbox atomically inside the same Dexie transaction.
   */
  public buildReturnSyncPayload(
    result: SalesWorkflowResult,
    input?: Partial<SalesWorkflowInput>,
    ctx?: Pick<WorkflowContext, 'startedAt' | 'workflowId'>
  ): Record<string, unknown> {
    const saleRecord = (result?.sale || {}) as Record<string, any>;
    const returnId = String(result?.refId || saleRecord.id || ctx?.workflowId || '').trim();
    const rawItems =
      Array.isArray(saleRecord.items) && saleRecord.items.length > 0
        ? saleRecord.items
        : Array.isArray(input?.items)
          ? input.items
          : [];

    const items = rawItems.map((item: Record<string, any>) => {
      const productId = String(item.productId ?? item.product_id ?? '').trim();
      const qty = Number(item.qty ?? item.quantity ?? 0);
      const unitPrice = Number(item.unitPrice ?? item.unit_price ?? item.price ?? 0);
      const rawUnitCost = item.unitCost ?? item.unit_cost ?? item.cost;
      const parsedUnitCost =
        rawUnitCost !== undefined && rawUnitCost !== null && rawUnitCost !== ''
          ? Number(rawUnitCost)
          : undefined;
      return {
        productId,
        qty,
        unitPrice,
        ...(parsedUnitCost !== undefined && Number.isFinite(parsedUnitCost) && parsedUnitCost > 0
          ? { unitCost: parsedUnitCost }
          : {}),
        ...(item.batchNumber ? { batchNumber: String(item.batchNumber).trim() } : {}),
        ...(item.expiryDate ? { expiryDate: item.expiryDate } : {})
      };
    });

    const rawPartnerId =
      saleRecord.partnerId ??
      saleRecord.partner_id ??
      saleRecord.customerId ??
      saleRecord.customer_id ??
      input?.customerId;
    const normalizedPartner = typeof rawPartnerId === 'string' ? rawPartnerId.trim() : rawPartnerId;
    const customerId =
      !normalizedPartner || normalizedPartner === 'CUST-GEN' || normalizedPartner === 'عميل نقدي'
        ? undefined
        : normalizedPartner;

    const rawPaymentStatus = String(
      saleRecord.paymentStatus ?? saleRecord.payment_status ?? saleRecord.financialStatus ?? ''
    ).toUpperCase();
    const isCashReturn =
      saleRecord.isCash === true ||
      input?.isCash === true ||
      ['CASH', 'PAID'].includes(rawPaymentStatus);

    const originalSaleId =
      String(
        input?.originalSaleId ??
          input?.originalInvoiceId ??
          saleRecord.originalSaleId ??
          saleRecord.originalInvoiceId ??
          ''
      ).trim() || undefined;

    const invoiceNumber = String(
      saleRecord.invoiceNumber ??
        saleRecord.SaleID ??
        saleRecord.invoice_number ??
        saleRecord.invoiceId ??
        input?.invoiceNumber ??
        returnId
    ).trim();

    return {
      id: returnId,
      returnId,
      refId: returnId,
      invoiceNumber,
      type: 'RETURN_SALE',
      isReturn: true,
      date: saleRecord.date || input?.date || ctx?.startedAt,
      paymentStatus: isCashReturn ? 'PAID' : 'UNPAID',
      totalAmount: Number(
        saleRecord.totalAmount ??
          saleRecord.grandTotal ??
          saleRecord.finalTotal ??
          saleRecord.total ??
          input?.total ??
          0
      ),
      items,
      ...(customerId ? { customerId } : {}),
      ...(originalSaleId ? { originalSaleId } : {}),
      ...(saleRecord.notes || input?.notes ? { notes: saleRecord.notes || input?.notes } : {})
    };
  }
  public requiredPermissions = ['sales.create', 'sales.edit'];
  public tables = [
    'invoices', 'invoiceItems', 'products', 'inventoryTransactions',
    'inventory_layers', 'fifo_consumption_log', 'warehouseStock',
    'branches', 'branchInventory',
    'medicineBatches', 'stock_movements', 'customers', 'journalEntries',
    'journalLines', 'accounts', 'financialTransactions', 'auditLogs',
    'idempotencyKeys', 'projectionEvents', 'projectionCheckpoints',
    'accountingPeriods', 'sales', 'purchases', 'settings', 'systemSettings', 'tenantSalesPolicies',
    'syncQueue', 'outbox', 'cashFlow', 'users', 'cashboxes'
  ];

  public async validateInput(input: SalesWorkflowInput): Promise<void> {
    if (!input.items || input.items.length === 0) {
      throw new Error('يجب إضافة صنف واحد على الأقل بفاتورة المبيعات');
    }
    if (input.total < 0) {
      throw new Error('إجمالي الفاتورة يجب أن يكون أكبر من أو يساوي الصفر');
    }
  }

  public async validateBusinessRules(input: SalesWorkflowInput, ctx?: WorkflowContext): Promise<void> {
    const normalizedCtxTenantId = normalizeScopeId(ctx?.tenantId);
    if (!ctx || isForbiddenTenantId(normalizedCtxTenantId)) {
      throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: يتطلب تنفيذ فاتورة المبيعات وجود سياق مؤسسة موثوق (Trusted Tenant Context Required).');
    }
    ctx.tenantId = normalizedCtxTenantId;

    // Resolve the authenticated active branch before WorkflowExecutionPipeline opens Dexie.
    const finalStatus = input.invoiceStatus || 'POSTED';
    const requiresTrustedBranch = finalStatus === 'POSTED' || finalStatus === 'LOCKED' || input.isEdit === true;

    // Bind ctx.tenantId and ctx.branchId strictly against the authenticated session.
    const sessionScope = assertContextMatchesTrustedSession(ctx, {
      requireBranch: requiresTrustedBranch
    });
    ctx.tenantId = sessionScope.tenantId;
    if (requiresTrustedBranch) {
      ctx.branchId = sessionScope.branchId;
      const trustedBranch = await ensureActiveBranchRegistered({
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      });
      ctx.branchId = trustedBranch.id;
    }

    const candidateInvoiceId = normalizeScopeId(input.id);
    if (input.isEdit && !candidateInvoiceId) {
      throw new Error('INVOICE_EDIT_ID_REQUIRED: يتطلب تعديل فاتورة المبيعات تحديد معرف الفاتورة الأصلية.');
    }

    // 0. Cross-Tenant & Cross-Branch Existing Invoice Validation (Fail-Closed)
    // Runs for explicit edits AND for any supplied input.id (including CREATE / RETURN)
    // so an attacker cannot overwrite an existing invoice by setting isEdit: false + isReturn: true.
    if (candidateInvoiceId) {
      const [existingInvoice, existingSale] = await Promise.all([
        db.invoices.get(candidateInvoiceId),
        db.sales && typeof db.sales.get === 'function'
          ? db.sales.get(candidateInvoiceId)
          : Promise.resolve(undefined)
      ]);

      const extractRecordScope = (rec: any) => ({
        tenantId: normalizeScopeId(rec?.tenantId ?? rec?.tenant_id),
        branchId: normalizeScopeId(rec?.branchId ?? rec?.branch_id)
      });

      if (existingInvoice && existingSale) {
        const invScope = extractRecordScope(existingInvoice);
        const saleScope = extractRecordScope(existingSale);
        if (
          !invScope.tenantId ||
          !saleScope.tenantId ||
          invScope.tenantId !== saleScope.tenantId ||
          !invScope.branchId ||
          !saleScope.branchId ||
          invScope.branchId !== saleScope.branchId
        ) {
          throw new Error(
            `INVOICE_SCOPE_UNVERIFIABLE: تعارض بيانات النطاق بين جدولي invoices وsales للفاتورة [${candidateInvoiceId}].`
          );
        }
      }

      const existing = existingInvoice || existingSale;
      const trustedBranchId = normalizeScopeId(ctx.branchId);

      if (input.isEdit) {
        if (isForbiddenBranchId(trustedBranchId)) {
          throw new Error('FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED: يتطلب تعديل فاتورة المبيعات وجود سياق فرع موثوق.');
        }
        if (!existing) {
          throw new Error(`INVOICE_NOT_FOUND: لم يتم العثور على فاتورة المبيعات الأصلية [${candidateInvoiceId}] للتحقق من نطاقها قبل التعديل.`);
        }

        const existingType = String((existing as any)?.type || (existing as any)?.Type || '').trim().toUpperCase();
        if (['PURCHASE', 'RETURN_PURCHASE', 'PURCHASE_RETURN', 'PURCHASES_RETURN'].includes(existingType)) {
          throw new Error(`INVOICE_TYPE_MISMATCH: المستند [${candidateInvoiceId}] ليس فاتورة مبيعات.`);
        }

        const existingScope = extractRecordScope(existing);
        if (isForbiddenTenantId(existingScope.tenantId)) {
          throw new Error(`INVOICE_SCOPE_UNVERIFIABLE: فاتورة المبيعات [${candidateInvoiceId}] تفتقد معرف المؤسسة الموثوق.`);
        }
        if (existingScope.tenantId !== ctx.tenantId) {
          throw new Error(`CROSS_TENANT_INVOICE_FORBIDDEN: فاتورة المبيعات [${candidateInvoiceId}] تابعة لمؤسسة أخرى.`);
        }
        if (isForbiddenBranchId(existingScope.branchId)) {
          throw new Error(`INVOICE_SCOPE_UNVERIFIABLE: فاتورة المبيعات [${candidateInvoiceId}] تفتقد معرف الفرع الموثوق للتحقق قبل التعديل.`);
        }
        if (existingScope.branchId !== trustedBranchId) {
          throw new Error(`CROSS_BRANCH_INVOICE_FORBIDDEN: فاتورة المبيعات [${candidateInvoiceId}] تابعة لفرع آخر ولا يمكن تعديلها من هذا الفرع.`);
        }
      } else if (existing) {
        const existingScope = extractRecordScope(existing);
        if (isForbiddenTenantId(existingScope.tenantId) || isForbiddenBranchId(existingScope.branchId)) {
          throw new Error(`INVOICE_SCOPE_UNVERIFIABLE: السجل القائم [${candidateInvoiceId}] يفتقد نطاقاً موثوقاً ولا يمكن الكتابة فوقه.`);
        }
        if (existingScope.tenantId !== ctx.tenantId) {
          throw new Error(`CROSS_TENANT_INVOICE_FORBIDDEN: لا يمكن الكتابة فوق فاتورة [${candidateInvoiceId}] تابعة لمؤسسة أخرى.`);
        }
        if (trustedBranchId && existingScope.branchId !== trustedBranchId) {
          throw new Error(`CROSS_BRANCH_INVOICE_FORBIDDEN: لا يمكن الكتابة فوق فاتورة [${candidateInvoiceId}] تابعة لفرع آخر.`);
        }
        // Same-tenant, same-branch duplicate ID enforcement is handled by Step 5
        // (IdempotencyRegistry + ValidationService.validateInvoiceIdUniqueness),
        // preserving idempotent replays while rejecting non-replay overwrites
        // (including isEdit: false + isReturn: true) with DUPLICATE_INVOICE_ID.
      }
    }

    // Ensure input has an ID so validation, uniqueness checks, and execution share the exact same ID
    if (!input.id) {
      input.id = db.generateId('SALE');
    }

    if (!input.customerId && input.isCash) {
      input.customerId = 'عميل نقدي';
    }

    // 1. Cross-Tenant Customer Validation
    if (input.customerId && input.customerId !== 'عميل نقدي') {
      const customer = await db.customers.get(input.customerId);
      if (!customer) {
        throw new Error(`CUSTOMER_NOT_FOUND: لم يتم العثور على العميل المحدد [${input.customerId}].`);
      }
      if (ctx?.tenantId && customer.tenantId && customer.tenantId !== ctx.tenantId) {
        throw new Error(`CROSS_TENANT_CUSTOMER_FORBIDDEN: العميل [${input.customerId}] تابع لمؤسسة أخرى.`);
      }
    }

    // 2. Cross-Tenant Product Validation
    const validatedProducts = new Map<string, any>();
    for (const item of input.items || []) {
      const productId = item.productId || (item as any).product_id;
      if (productId) {
        const product = await db.products.get(productId);
        if (!product) {
          throw new Error(`PRODUCT_NOT_FOUND: الصنف [${productId}] غير موجود.`);
        }
        if (ctx?.tenantId && product.tenantId && product.tenantId !== ctx.tenantId) {
          throw new Error(`CROSS_TENANT_PRODUCT_FORBIDDEN: الصنف [${productId}] تابع لمؤسسة أخرى.`);
        }
        validatedProducts.set(String(productId), product);
      }
    }

    // SALE prices normally follow the tenant catalog. An explicit manual price is
    // accepted only with the dedicated RBAC permission; offline requests use the
    // locally cached permission set and are revalidated by the server on sync.
    if (!input.isReturn) {
      const policy = await TenantSalesPolicyService.getForTenant(ctx.tenantId);
      const canOverridePrice = useAuthStore.getState().hasPermission?.('sales.price.override') ?? false;

      input.items = input.items.map((item) => {
        const productId = item.productId || (item as any).product_id;
        const product = productId ? validatedProducts.get(String(productId)) : undefined;
        if (!product || product.price === undefined || product.price === null) {
          throw new Error('LOCAL_PRODUCT_PRICE_UNAVAILABLE');
        }

        const catalogPrice = Number(product.price);
        const requestedPrice = Number(item.price ?? item.unitPrice ?? catalogPrice);
        if (!Number.isFinite(catalogPrice) || catalogPrice < 0 ||
            !Number.isFinite(requestedPrice) || requestedPrice < 0) {
          throw new Error('INVALID_SERVER_PRODUCT_PRICE');
        }

        if (Math.round(requestedPrice * 10000) !== Math.round(catalogPrice * 10000) && !canOverridePrice) {
          throw new Error('PRICE_OVERRIDE_FORBIDDEN');
        }

        return {
          ...item,
          price: requestedPrice,
          unitPrice: requestedPrice,
          qty: Number(item.quantity ?? (item as any).qty)
        } as InvoiceItem;
      });

      const pricing = LocalSalesPricingService.calculate(
        input.items.map((item: any) => {
          const productId = item.productId || item.product_id;
          const product = productId ? validatedProducts.get(String(productId)) : undefined;
          if (!product) throw new Error('LOCAL_PRODUCT_PRICE_UNAVAILABLE');
          return {
            price: String(item.price ?? item.unitPrice),
            catalogPrice: String(product.price),
            qty: Number(item.quantity ?? item.qty)
          };
        }),
        policy,
        input.discountPercent ?? 0
      );

      input.subtotalAmount = Number(pricing.subtotalAmount);
      input.discountPercent = Number(pricing.discountPercent);
      input.discountAmount = Number(pricing.discountAmount);
      input.taxRatePercent = Number(pricing.taxRatePercent);
      input.taxAmount = Number(pricing.taxAmount);
      input.taxMode = pricing.taxMode;
      input.revenueAmount = Number(pricing.revenueAmount);
      input.total = Number(pricing.totalAmount);
      // ValidationService models tax as an additive adjustment. Inclusive tax
      // is already inside the invoice total, so only exclusive tax is supplied.
      input.tax = pricing.taxMode === 'EXCLUSIVE' ? input.taxAmount : 0;
    }

    // 4. Strict Invoice Validation Enforcement
    const validationResult = await validationService.validateInvoice(input, 'SALE');
    if (!validationResult.valid) {
      throw new Error(`INVOICE_VALIDATION_FAILED: ${validationResult.errors.join(', ')}`);
    }

    // 5. Strict Invoice ID Uniqueness Enforcement
    if (!input.isEdit && input.id) {
      const isIdempotentReplay = ctx?.idempotencyKey && await IdempotencyRegistry.get(ctx.idempotencyKey, ctx.tenantId);
      if (!isIdempotentReplay) {
        const isUnique = await validationService.validateInvoiceIdUniqueness(
          input.id,
          input.isReturn ? 'RETURN' : 'SALE',
          db
        );
        if (!isUnique) {
          throw new Error(`DUPLICATE_INVOICE_ID: معرف الفاتورة [${input.id}] مسجل مسبقاً.`);
        }
      }
    }
  }

  public getPeriodCheckDates(
    input: SalesWorkflowInput,
    ctx: WorkflowContext
  ): string[] {
    const finalStatus: InvoiceStatus = input.invoiceStatus || 'POSTED';
    const isPosting = finalStatus === 'POSTED' || finalStatus === 'LOCKED';
    if (!isPosting) {
      return [];
    }
    return [input.date || ctx.startedAt];
  }

  public async executeDomainSteps(
    input: SalesWorkflowInput,
    ctx: WorkflowContext,
    tx?: any
  ): Promise<SalesWorkflowResult> {
    const finalStatus: InvoiceStatus = input.invoiceStatus || 'POSTED';
    const isPosting = finalStatus === 'POSTED' || finalStatus === 'LOCKED';
    const effectiveDate = input.date || ctx.startedAt;
    const isReturn = !!input.isReturn;
    const verifiedPeriods = (ctx.metadata?.verifiedAccountingPeriods || {}) as Record<
      string,
      VerifiedPeriodSnapshot | undefined
    >;

    const docId = input.id || db.generateId('SALE');

    const savedDoc = await InvoiceRepository.saveSale(
      input.customerId!,
      input.items,
      input.total,
      docId,
      input.isCash || false,
      input.currency || CurrencyService.getCurrentCurrencyCode(),
      finalStatus,
      0,
      'LOW',
      docId,
      input.attachment,
      isReturn,
      effectiveDate,
      ctx.idempotencyKey,
      ctx.tenantId,
      ctx.branchId,
      !isReturn ? {
        subtotalAmount: input.subtotalAmount,
        discountPercent: input.discountPercent,
        discountAmount: input.discountAmount,
        taxRatePercent: input.taxRatePercent,
        taxAmount: input.taxAmount,
        taxMode: input.taxMode,
        revenueAmount: input.revenueAmount
      } : undefined,
      input.invoiceNumber
    );

    if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_SALES_DOC') {
      throw new Error('SIMULATED_SALES_DOC_FAILURE');
    }

    const refId = (savedDoc as any)?.id || docId;
    // db.processSale derives paymentStatus but omits an explicitly supplied tender flag.
    // Persist it on both local invoice projections without changing other workflows.
    const saleWithPaymentMode = {
      ...(savedDoc as any),
      ...(typeof input.isCash === 'boolean' ? { isCash: input.isCash } : {}),
      ...(typeof input.isReturn === 'boolean' ? { isReturn: input.isReturn } : {})
    };
    await tx.table('invoices').put(saleWithPaymentMode);
    await tx.table('sales').put(saleWithPaymentMode);

    let costResult = { totalCost: 0, itemCosts: {} as Record<string, number>, currency: 'BASE' as const };

    if (isPosting) {
      // 1. Resolve Warehouse (Explicit priority: input -> context -> configuration -> default WH-MAIN)
      const warehouseId =
        input.warehouseId ||
        (ctx.metadata?.warehouseId as string) ||
        configurationService.getSync<string>('inventory.defaultWarehouseId') ||
        'WH-MAIN';

      // 2. Extract Inventory Items (Exclude service / non-inventory items)
      const inventoryItems = (input.items || [])
        .filter((item) => {
          const productId = item.productId || (item as any).product_id;
          if (!productId) return false;

          // Defensive service / non-inventory detection
          const isService = (item as any).isService === true;
          const trackStock = (item as any).trackStock === false;
          const isServiceType = (item as any).type === 'SERVICE' || (item as any).itemType === 'SERVICE';
          if (isService || trackStock || isServiceType) {
            return false;
          }

          const qty = Number(item.quantity ?? (item as any).qty ?? 0);
          return qty > 0;
        })
        .map((item) => ({
          productId: (item.productId || (item as any).product_id)!,
          quantity: Number(item.quantity ?? (item as any).qty ?? 0),
          unitPrice: Number(item.unitPrice ?? (item as any).price ?? 0),
          batchId: item.batchId,
          batchNumber: (item as any).batchNumber,
          expiryDate: item.expiryDate
        }));

      // 3. Delegate Inventory Mutation Exclusively to UnifiedInventoryMutationEngine
      if (inventoryItems.length > 0) {
        const engine = UnifiedInventoryMutationEngine.getInstance();
        const tenantId = ctx.tenantId;
        const branchId = ctx.branchId;

        const forbiddenTenants = ['TEN-DEV-001', 'tenant_default', 'default', 'default-tenant'];
        const forbiddenBranches = ['BR-MAIN', 'branch_default', 'default'];

        if (!tenantId || forbiddenTenants.includes(tenantId)) {
          throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: يتطلب تنفيذ حركة المخزون وجود سياق مؤسسة موثوق.');
        }
        if (!branchId || forbiddenBranches.includes(branchId)) {
          throw new Error('FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED: يتطلب تنفيذ حركة المخزون وجود سياق فرع موثوق.');
        }

        const userId = ctx.userId || 'system';
        const transactionUuid = ctx.idempotencyKey;

        if (isReturn) {
          const mutationResults = await engine.executeSalesReturn({
            returnInvoiceId: refId,
            originalSaleId: input.originalSaleId || input.originalInvoiceId,
            customerId: input.customerId,
            warehouseId,
            items: inventoryItems,
            transactionUuid,
            userId,
            tenantId,
            branchId,
            notes: input.notes || `مرتجع مبيعات فاتورة #${refId}`,
            timestamp: effectiveDate,
            periodVerification: verifiedPeriods[effectiveDate]
          }, tx);

          costResult = aggregateInventoryMutationCosts(mutationResults);
        } else {
          const mutationResults = await engine.executeIssueSale({
            invoiceId: refId,
            warehouseId,
            items: inventoryItems,
            transactionUuid,
            userId,
            tenantId,
            branchId,
            notes: input.notes || `صرف مبيعات فاتورة #${refId}`,
            timestamp: effectiveDate,
            periodVerification: verifiedPeriods[effectiveDate]
          }, tx);

          costResult = aggregateInventoryMutationCosts(mutationResults);
        }
      }

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_INVENTORY') {
        throw new Error('SIMULATED_INVENTORY_FAILURE');
      }

      // 4. Financial & Accounting Ledger Execution
      const custId = input.customerId;
      if (custId && custId !== 'عميل نقدي' && !input.isCash) {
        const balanceDelta = isReturn ? -input.total : input.total;
        await db.updateCustomerBalance(custId, balanceDelta, tx);
      }

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_CUSTOMER_BALANCE') {
        throw new Error('SIMULATED_CUSTOMER_BALANCE_FAILURE');
      }

      await FinancialTransactionRepository.record({
        id: db.generateId('FT'),
        Transaction_Type: isReturn ? 'Refund' : (input.isCash ? 'Payment' : 'Invoice'),
        Reference_ID: refId,
        Reference_Table: 'Sales_Invoices',
        Entity_Type: 'Customer',
        Entity_Name: input.customerId || 'عميل نقدي',
        Amount: input.total,
        Direction: isReturn ? 'Credit' : 'Debit',
        Transaction_Date: effectiveDate,
        Notes: `فاتورة مبيعات #${refId}`,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      }, tx);

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_FT') {
        throw new Error('SIMULATED_FT_FAILURE');
      }

      await accountingEngine.postInvoice(
        {
          ...input,
          type: 'SALE',
          id: refId,
          transactionUuid: ctx.idempotencyKey,
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          paymentStatus: input.isCash ? 'Cash' : 'Credit',
          currencyCode: input.currency || CurrencyService.getCurrentCurrencyCode()
        } as any,
        costResult,
        tx
      );

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_JOURNAL') {
        throw new Error('SIMULATED_JOURNAL_FAILURE');
      }

      if (input.isCash === true && input.total > 0) {
        const actorId = typeof ctx.userId === 'string' ? ctx.userId.trim() : '';
        if (!actorId) throw new Error('SALES_CASHFLOW_ACTOR_REQUIRED');
        const usersTable = tx?.table?.('users');
        const cashboxesTable = tx?.table?.('cashboxes');
        const cashFlowTable = tx?.table?.('cashFlow');
        if (!usersTable || !cashboxesTable || !cashFlowTable) {
          throw new Error('SALES_CASHFLOW_TRANSACTION_REQUIRED');
        }

        const userRecord = await usersTable.get(actorId);
        if (userRecord && (userRecord.tenantId !== ctx.tenantId || userRecord.branchId !== ctx.branchId)) {
          throw new Error('SALES_CASHFLOW_ACTOR_SCOPE_MISMATCH');
        }
        const assignedCashboxId = typeof userRecord?.cashboxId === 'string' ? userRecord.cashboxId.trim() : '';
        let cashboxId: string | undefined;
        if (assignedCashboxId) {
          const cashbox = await cashboxesTable.get(assignedCashboxId);
          if (!cashbox || cashbox.tenantId !== ctx.tenantId || cashbox.branchId !== ctx.branchId) {
            throw new Error('SALES_CASHFLOW_CASHBOX_SCOPE_MISMATCH');
          }
          cashboxId = assignedCashboxId;
        }

        const movementId = `CF-SALE-${refId}`;
        const movementType = isReturn ? 'خرج' : 'دخل';
        const movement = {
          id: movementId,
          transaction_id: movementId,
          referenceId: refId,
          invoiceId: refId,
          date: effectiveDate,
          type: movementType,
          category: isReturn ? 'مرتجع مبيعات نقدي' : 'مبيعات نقدية',
          name: `فاتورة مبيعات #${refId}`,
          amount: input.total,
          notes: input.notes || (isReturn ? `مرتجع مبيعات نقدي #${refId}` : `مبيعات نقدية #${refId}`),
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          userId: actorId,
          ...(cashboxId ? { cashboxId } : {})
        };
        const existing = await cashFlowTable.get(movementId);
        const rows = typeof cashFlowTable.toArray === 'function' ? await cashFlowTable.toArray() : [];
        const referenceRows = rows.filter((row: any) => row.referenceId === refId || row.invoiceId === refId);
        if (referenceRows.some((row: any) => row.id !== movementId)) {
          throw new Error('SALES_CASHFLOW_REFERENCE_CONFLICT');
        }
        if (existing) {
          if (
            existing.id !== movement.id ||
            existing.transaction_id !== movement.transaction_id ||
            (existing.referenceId ?? existing.invoiceId) !== refId ||
            Number(existing.amount) !== input.total ||
            existing.type !== movementType ||
            existing.tenantId !== ctx.tenantId ||
            existing.branchId !== ctx.branchId ||
            existing.userId !== actorId ||
            (existing.cashboxId || undefined) !== cashboxId
          ) throw new Error('SALES_CASHFLOW_IDEMPOTENCY_CONFLICT');
        } else {
          await cashFlowTable.put(movement);
        }
      }

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_CASHFLOW') {
        throw new Error('SIMULATED_CASHFLOW_FAILURE');
      }

      await ProjectionEventBus.publish('INVOICE_POSTED', refId, {
        type: 'SALE',
        transactionUuid: ctx.idempotencyKey,
        correlationId: ctx.correlationId
      });
    }

    return {
      refId,
      sale: saleWithPaymentMode
    };
  }
}

export const salesWorkflow = new SalesWorkflow();
