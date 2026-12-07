import { BusinessWorkflow, SyncContract, WorkflowContext } from '@/core/workflow';
import { InvoiceItem, InvoiceStatus, Sale } from '@/types';
import { ValidationService as validationService } from '@/services/integrity/ValidationService';
import { UnifiedInventoryMutationEngine } from '@features/inventory/services/UnifiedInventoryMutationEngine';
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
  /** Documentation-only contract. The existing in-transaction SALE enqueue path is unchanged. */
  public syncContract: SyncContract = {
    entityType: 'SALE',
    operation: 'POST',
    buildPayload: (result) => toSaleSyncDTO(result) as unknown as Record<string, unknown>
  };
  public requiredPermissions = ['sales.create', 'sales.edit'];
  public tables = [
    'invoices', 'invoiceItems', 'products', 'inventoryTransactions',
    'inventory_layers', 'fifo_consumption_log', 'warehouseStock',
    'branches', 'branchInventory',
    'medicineBatches', 'stock_movements', 'customers', 'journalEntries',
    'journalLines', 'accounts', 'financialTransactions', 'auditLogs',
    'idempotencyKeys', 'projectionEvents', 'projectionCheckpoints',
    'accountingPeriods', 'sales', 'settings', 'systemSettings', 'tenantSalesPolicies',
    'syncQueue', 'outbox'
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
    if (!ctx || !ctx.tenantId || ctx.tenantId === 'default' || ctx.tenantId === 'default-tenant' || ctx.tenantId === 'TEN-DEV-001' || ctx.tenantId === 'tenant_default') {
      throw new Error('FAIL_CLOSED: يتطلب تنفيذ فاتورة المبيعات وجود سياق مؤسسة موثوق (Trusted Tenant Context Required).');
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

    // 3. Cross-Tenant Existing Invoice Validation
    if (input.isEdit && input.id) {
      const existing = await db.invoices.get(input.id);
      if (existing && ctx?.tenantId && existing.tenantId && existing.tenantId !== ctx.tenantId) {
        throw new Error(`CROSS_TENANT_INVOICE_FORBIDDEN: فاتورة المبيعات [${input.id}] تابعة لمؤسسة أخرى.`);
      }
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
      } : undefined
    );

    if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_SALES_DOC') {
      throw new Error('SIMULATED_SALES_DOC_FAILURE');
    }

    const refId = (savedDoc as any)?.id || docId;
    let costResult = { totalCost: 0, itemCosts: {} as Record<string, number> };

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
            originalSaleId: input.originalSaleId,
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

          const totalCost = mutationResults.reduce(
            (sum, r) => sum + (Number(r.calculatedCost) || 0) * Math.abs(Number(r.delta) || 0),
            0
          );
          const itemCosts: Record<string, number> = {};
          for (const r of mutationResults) {
            itemCosts[r.productId] = (itemCosts[r.productId] || 0)
              + (Number(r.calculatedCost) || 0) * Math.abs(Number(r.delta) || 0);
          }
          costResult = { totalCost, itemCosts };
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

          const totalCost = mutationResults.reduce(
            (sum, r) => sum + (Number(r.calculatedCost) || 0) * Math.abs(Number(r.delta) || 0),
            0
          );
          const itemCosts: Record<string, number> = {};
          for (const r of mutationResults) {
            itemCosts[r.productId] = (itemCosts[r.productId] || 0)
              + (Number(r.calculatedCost) || 0) * Math.abs(Number(r.delta) || 0);
          }
          costResult = { totalCost, itemCosts };
        }
      }

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_INVENTORY') {
        throw new Error('SIMULATED_INVENTORY_FAILURE');
      }

      // 4. Financial & Accounting Ledger Execution
      const custId = input.customerId;
      if (custId && custId !== 'عميل نقدي') {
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

      await ProjectionEventBus.publish('INVOICE_POSTED', refId, {
        type: 'SALE',
        transactionUuid: ctx.idempotencyKey,
        correlationId: ctx.correlationId
      });
    }

    return {
      refId,
      sale: savedDoc
    };
  }
}

export const salesWorkflow = new SalesWorkflow();
