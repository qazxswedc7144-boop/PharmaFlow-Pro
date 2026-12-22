import { BusinessWorkflow, SyncContract, WorkflowContext } from '@/core/workflow';
import { db } from '@/core/db';
import { Payment, Receipt, Voucher } from '@/types';
import { PurchaseRepository } from '@/database/repositories/PurchaseRepository';
import { SalesRepository } from '@/database/repositories/SalesRepository';
import { FinancialTransactionRepository } from '@/database/repositories/FinancialTransactionRepository';
import { AccountingEngine as accountingEngine } from '@features/accounting/services/AccountingEngine';
import { ProjectionEventBus } from '@/services/system/ProjectionEventBus';
import { generateTransactionUuid } from '@/utils/uuid';
import { AccountingRepository } from '@/database/repositories/AccountingRepository';
import { VoucherInvoiceLinkRepository } from '@/database/repositories/VoucherInvoiceLinkRepository';
import { DistributedSyncEngine } from '@features/sync/sync.engine';
import { generateReceiptVoucherNumber } from '../utils/voucherNumber';

export interface VoucherWorkflowInput {
  type: 'RECEIPT' | 'PAYMENT';
  partnerId: string;
  amount: number;
  notes?: string;
  date?: string;
  paymentMethod?: 'CASH' | 'TRANSFER';
  voucherNumber?: string;
  allocations?: Record<string, number | { amount: number; note?: string }>;
}

export interface VoucherWorkflowResult {
  id: string;
  voucher: Voucher;
  document: Receipt | Payment;
  paymentMethod: 'CASH' | 'TRANSFER';
  allocations: Array<{ invoiceId: string; amount: number; note?: string }>;
}

export class VoucherWorkflow implements BusinessWorkflow<VoucherWorkflowInput, VoucherWorkflowResult> {
  public id = 'accounting.voucher.process';
  public name = 'معالجة سند قبض / صرف';
  public operationType = 'VOUCHER';
  public syncContract: SyncContract = {
    entityType: 'VOUCHER',
    operation: 'CREATE',
    buildPayload: (result, ctx) => {
      const voucherResult = result as VoucherWorkflowResult;
      return {
        id: voucherResult.id,
        paymentNumber: voucherResult.voucher.voucherId,
        date: voucherResult.voucher.date,
        amount: voucherResult.voucher.amount,
        type: voucherResult.voucher.type,
        partnerType: voucherResult.voucher.type === 'PAYMENT' ? 'SUPPLIER' : 'CUSTOMER',
        partnerId: voucherResult.voucher.partnerId,
        paymentMethod: voucherResult.paymentMethod,
        notes: voucherResult.voucher.notes || null,
        allocations: voucherResult.allocations,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      };
    }
  };
  public syncHandledInDomainTransaction = true;
  public requiredPermissions = ['accounting.voucher.create', 'vouchers.create'];
  public tables = [
    'vouchers', 'invoices', 'suppliers', 'customers', 'financialTransactions',
    'journalEntries', 'journalLines', 'accounts', 'auditLogs', 'users', 'cashboxes', 'cashFlow',
    'idempotencyKeys', 'projectionEvents', 'voucherInvoiceLinks', 'syncQueue', 'outbox'
  ];

  public async validateInput(input: VoucherWorkflowInput): Promise<void> {
    if (typeof input.amount !== 'number' || !isFinite(input.amount) || isNaN(input.amount) || input.amount <= 0) {
      throw new Error('مبلغ السند يجب أن يكون أكبر من الصفر');
    }
    if (!input.partnerId || input.partnerId.trim() === '') {
      throw new Error('يرجى تحديد الشريك (عميل أو مورد)');
    }

    if (input.allocations && Object.keys(input.allocations).length > 0) {
      let totalAllocated = 0;
      for (const invoiceId in input.allocations) {
        const item = input.allocations[invoiceId];
        const allocAmount = typeof item === 'number' ? item : item?.amount || 0;
        if (typeof allocAmount !== 'number' || !isFinite(allocAmount) || isNaN(allocAmount) || allocAmount <= 0) {
          throw new Error(`مبلغ التخصيص للفاتورة [${invoiceId}] يجب أن يكون رقماً موجباً أكبر من الصفر.`);
        }
        totalAllocated += allocAmount;
      }

      if (totalAllocated > input.amount + 0.001) {
        throw new Error(`OVER_ALLOCATION: إجمالي مبالغ التخصيص (${totalAllocated}) يتجاوز مبلغ سند الصرف (${input.amount}).`);
      }
    }
  }

  public async validateBusinessRules(input: VoucherWorkflowInput, ctx: WorkflowContext): Promise<void> {
    if (!ctx.tenantId || ctx.tenantId === 'default' || ctx.tenantId === 'default-tenant') {
      throw new Error('FAIL_CLOSED: يتطلب تنفيذ السند المالي وجود سياق مؤسسة موثوق (Trusted Tenant Context Required).');
    }

    const isPayment = input.type === 'PAYMENT';

    if (isPayment) {
      if (input.partnerId && input.partnerId !== 'مورد نقدي') {
        const supplier = await db.suppliers.get(input.partnerId);
        if (!supplier) {
          throw new Error(`SUPPLIER_NOT_FOUND: لم يتم العثور على المورد المحدد [${input.partnerId}].`);
        }
        if (supplier.tenantId && supplier.tenantId !== ctx.tenantId) {
          throw new Error(`CROSS_TENANT_SUPPLIER_FORBIDDEN: المورد [${input.partnerId}] تابع لمؤسسة أخرى.`);
        }
      }

      if (input.allocations && Object.keys(input.allocations).length > 0) {
        for (const invoiceId in input.allocations) {
          const inv = await db.invoices.get(invoiceId);
          if (!inv) {
            throw new Error(`INVOICE_NOT_FOUND: فاتورة المشتريات [${invoiceId}] غير موجودة.`);
          }
          if (inv.tenantId && inv.tenantId !== ctx.tenantId) {
            throw new Error(`CROSS_TENANT_INVOICE_FORBIDDEN: الفاتورة [${invoiceId}] تابعة لمؤسسة أخرى.`);
          }
          const invPartner = inv.partnerId || (inv as any).supplier_id || (inv as any).partner_id;
          if (invPartner && invPartner !== input.partnerId) {
            throw new Error(`SUPPLIER_INVOICE_MISMATCH: الفاتورة [${invoiceId}] لا تنتمي إلى المورد المحدد [${input.partnerId}].`);
          }

          const item = input.allocations[invoiceId];
          const allocAmount = typeof item === 'number' ? item : item?.amount || 0;
          const invoiceTotal = Number(inv.totalAmount ?? inv.finalTotal ?? 0);
          const alreadyPaid = Number(inv.paidAmount ?? 0);
          const remainingOwed = Math.max(0, Math.round((invoiceTotal - alreadyPaid) * 100) / 100);

          if (remainingOwed <= 0.001) {
            throw new Error(`INVOICE_ALREADY_PAID: الفاتورة [${invoiceId}] مدفوعة بالكامل بالفعل ولا يمكن تكرار التخصيص لها.`);
          }

          if (allocAmount > remainingOwed + 0.001) {
            throw new Error(`OVER_ALLOCATION: المبلغ المخصص للفاتورة [${invoiceId}] (${allocAmount}) يتجاوز المبلغ المتبقي المستحق (${remainingOwed}).`);
          }
        }
      }
    } else {
      if (input.partnerId && input.partnerId !== 'عميل نقدي') {
        const customer = await db.customers.get(input.partnerId);
        if (!customer) {
          throw new Error(`CUSTOMER_NOT_FOUND: لم يتم العثور على العميل المحدد [${input.partnerId}].`);
        }
        if (customer.tenantId && customer.tenantId !== ctx.tenantId) {
          throw new Error(`CROSS_TENANT_CUSTOMER_FORBIDDEN: العميل [${input.partnerId}] تابع لمؤسسة أخرى.`);
        }
      }

      if (input.allocations && Object.keys(input.allocations).length > 0) {
        for (const saleId in input.allocations) {
          const inv = await db.invoices.get(saleId);
          if (!inv) {
            throw new Error(`INVOICE_NOT_FOUND: فاتورة المبيعات [${saleId}] غير موجودة.`);
          }
          if (inv.tenantId && inv.tenantId !== ctx.tenantId) {
            throw new Error(`CROSS_TENANT_INVOICE_FORBIDDEN: الفاتورة [${saleId}] تابعة لمؤسسة أخرى.`);
          }
          const invPartner = inv.partnerId || (inv as any).customer_id || (inv as any).partner_id;
          if (invPartner && invPartner !== input.partnerId) {
            throw new Error(`CUSTOMER_INVOICE_MISMATCH: الفاتورة [${saleId}] لا تنتمي إلى العميل المحدد [${input.partnerId}].`);
          }

          const item = input.allocations[saleId];
          const allocAmount = typeof item === 'number' ? item : item?.amount || 0;
          const invoiceTotal = Number(inv.totalAmount ?? inv.finalTotal ?? 0);
          const alreadyPaid = Number(inv.paidAmount ?? 0);
          const remainingOwed = Math.max(0, Math.round((invoiceTotal - alreadyPaid) * 100) / 100);

          if (remainingOwed <= 0.001) {
            throw new Error(`INVOICE_ALREADY_PAID: الفاتورة [${saleId}] مدفوعة بالكامل بالفعل ولا يمكن تكرار التخصيص لها.`);
          }

          if (allocAmount > remainingOwed + 0.001) {
            throw new Error(`OVER_ALLOCATION: المبلغ المخصص للفاتورة [${saleId}] (${allocAmount}) يتجاوز المبلغ المتبقي المستحق (${remainingOwed}).`);
          }
        }
      }
    }
  }

  public async executeDomainSteps(
    input: VoucherWorkflowInput,
    ctx: WorkflowContext,
    tx?: any
  ): Promise<VoucherWorkflowResult> {
    const isPayment = input.type === 'PAYMENT';
    const prefix = isPayment ? 'PYMT' : 'RCPT';
    const id = generateTransactionUuid(prefix);
    const date = input.date || ctx.startedAt;
    const paymentMethod = input.paymentMethod ?? 'CASH';
    if (paymentMethod !== 'CASH' && paymentMethod !== 'TRANSFER') {
      throw new Error('VOUCHER_PAYMENT_METHOD_INVALID: Payment method must be CASH or TRANSFER.');
    }
    const userId = typeof ctx.userId === 'string' ? ctx.userId.trim() : '';
    if (!userId) {
      throw new Error('VOUCHER_ACTOR_REQUIRED: A trusted workflow user is required to create a voucher.');
    }

    const usersTable = tx?.table?.('users');
    const cashboxesTable = tx?.table?.('cashboxes');
    const userRecord = usersTable ? await usersTable.get(userId) : undefined;
    if (userRecord && (userRecord.tenantId !== ctx.tenantId || userRecord.branchId !== ctx.branchId)) {
      throw new Error('VOUCHER_ACTOR_SCOPE_MISMATCH: Voucher actor does not match the trusted tenant and branch.');
    }
    const cashboxId = typeof userRecord?.cashboxId === 'string' ? userRecord.cashboxId.trim() : '';
    if (cashboxId) {
      const cashbox = cashboxesTable ? await cashboxesTable.get(cashboxId) : undefined;
      if (!cashbox || cashbox.tenantId !== ctx.tenantId || cashbox.branchId !== ctx.branchId) {
        throw new Error('VOUCHER_CASHBOX_SCOPE_MISMATCH: Assigned cashbox does not match the trusted tenant and branch.');
      }
    }

    const allocations = Object.entries(input.allocations || {})
      .map(([invoiceId, item]) => ({
        invoiceId,
        amount: typeof item === 'number' ? item : item.amount,
        note: typeof item === 'number' ? undefined : item.note
      }))
      .filter((allocation) => allocation.amount > 0)
      .sort((a, b) => a.invoiceId.localeCompare(b.invoiceId));

    const voucherRecord: Voucher & { cashboxId?: string; cashFlowMovementId?: string } = {
      id,
      voucherId: id,
      voucherNumber: isPayment ? (input.voucherNumber?.trim() || undefined) : (input.voucherNumber?.trim() || generateReceiptVoucherNumber(date)),
      type: input.type,
      amount: input.amount,
      partnerId: input.partnerId,
      notes: input.notes,
      date,
      paymentMethod,
      userId,
      cashboxId: cashboxId || undefined,
      cashFlowMovementId: paymentMethod === 'CASH' ? `CF-VOUCHER-${id}` : undefined,
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      Created_At: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      syncStatus: 'NEW'
    };

    const recordCashFlow = async (): Promise<void> => {
      if (paymentMethod !== 'CASH') return;
      const cashFlowTable = tx?.table?.('cashFlow');
      if (!cashFlowTable) {
        throw new Error('VOUCHER_CASHFLOW_TRANSACTION_REQUIRED: Cash movement must be written inside the voucher transaction.');
      }
      const movementId = `CF-VOUCHER-${id}`;
      const movement = {
        id: movementId,
        transaction_id: id,
        date,
        type: isPayment ? 'خرج' : 'دخل',
        category: isPayment ? 'سند صرف' : 'سند قبض',
        name: input.partnerId,
        amount: input.amount,
        notes: input.notes || (isPayment ? `سند صرف #${id}` : `سند قبض #${id}`),
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        userId,
        cashboxId: cashboxId || undefined
      };
      const existing = await cashFlowTable.get(movementId);
      if (existing) {
        if (
          existing.transaction_id !== id ||
          existing.tenantId !== ctx.tenantId ||
          existing.branchId !== ctx.branchId ||
          existing.userId !== userId ||
          existing.cashboxId !== movement.cashboxId ||
          existing.type !== movement.type ||
          existing.category !== movement.category ||
          existing.name !== movement.name ||
          existing.amount !== input.amount
        ) {
          throw new Error('VOUCHER_CASHFLOW_IDEMPOTENCY_CONFLICT: Existing cash movement does not match this voucher.');
        }
        return;
      }
      await cashFlowTable.put(movement);
    };

    if (isPayment) {
      // Stage 1: Persist Voucher FIRST.
      // This guarantees that AFTER_VOUCHER tests a real post-mutation failure.
      const vouchersTbl = (tx && tx.vouchers) ? tx.vouchers : db.vouchers;
      await vouchersTbl.put(voucherRecord);

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_VOUCHER') {
        throw new Error('SIMULATED_VOUCHER_FAILURE');
      }

      // Stage 2: Invoice Allocation & Link
      if (input.allocations) {
        for (const invoiceId in input.allocations) {
          const item = input.allocations[invoiceId];
          const allocAmount = typeof item === 'number' ? item : item?.amount || 0;
          if (allocAmount > 0) {
            await PurchaseRepository.updatePaidAmount(invoiceId, allocAmount, ctx.tenantId, tx);
            await VoucherInvoiceLinkRepository.createLink(id, invoiceId, allocAmount, typeof item === 'object' ? item.note : undefined, tx);
          }
        }
      }
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_ALLOCATION') {
        throw new Error('SIMULATED_ALLOCATION_FAILURE');
      }

      // Stage 2.5: Explicit failure after VoucherInvoiceLink creation
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_LINK') {
        throw new Error('SIMULATED_LINK_FAILURE');
      }

      // Stage 3: Supplier Balance Update
      if (input.partnerId && input.partnerId !== 'مورد نقدي') {
        await (db as any).updateSupplierBalance(input.partnerId, -input.amount, tx);
      }
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_BALANCE_UPDATE') {
        throw new Error('SIMULATED_BALANCE_UPDATE_FAILURE');
      }

      // Stage 4: FinancialTransaction Record
      await FinancialTransactionRepository.record({
        id: generateTransactionUuid('FT'),
        Transaction_Type: 'Payment',
        Reference_ID: id,
        Reference_Table: 'Vouchers',
        Entity_Type: 'Supplier',
        Entity_Name: input.partnerId,
        Amount: input.amount,
        Direction: 'Debit',
        Transaction_Date: date,
        Notes: input.notes || `سند صرف للمورد #${id}`,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      } as any, tx);
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_FT') {
        throw new Error('SIMULATED_FT_FAILURE');
      }

      // Stage 5: JournalEntry / JournalLines
      const entry = await accountingEngine.generateVoucherEntry({
        type: 'PAYMENT',
        amount: input.amount,
        partnerId: input.partnerId,
        date,
        refId: id,
        notes: input.notes,
        paymentMethod: input.paymentMethod,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      });
      await AccountingRepository.addEntry(entry, tx);
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_JOURNAL') {
        throw new Error('SIMULATED_JOURNAL_POSTING_FAILURE');
      }
      await recordCashFlow();

      // Stage 6: Projection Event
      await ProjectionEventBus.publish('SUPPLIER_PAYMENT_PROCESSED', id, {
        supplierId: input.partnerId,
        amount: input.amount,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        correlationId: ctx.correlationId
      });

      const doc: Payment = {
        id,
        date,
        supplier_id: input.partnerId,
        amount: input.amount,
        notes: input.notes,
        paymentMethod,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        created_at: new Date().toISOString(),
        lastModified: new Date().toISOString()
      };

      const result: VoucherWorkflowResult = {
        id, voucher: voucherRecord, document: doc,
        paymentMethod,
        allocations
      };
      await this.enqueueSync(result, ctx, tx);
      return result;

    } else {
      // Stage 1: Persist Voucher FIRST
      const vouchersTbl = (tx && tx.vouchers) ? tx.vouchers : db.vouchers;
      await vouchersTbl.put(voucherRecord);

      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_VOUCHER') {
        throw new Error('SIMULATED_VOUCHER_FAILURE');
      }

      // Stage 2: Invoice Allocation & Link
      if (input.allocations) {
        for (const saleId in input.allocations) {
          const item = input.allocations[saleId];
          const allocAmount = typeof item === 'number' ? item : item?.amount || 0;
          if (allocAmount > 0) {
            await SalesRepository.updatePaidAmount(saleId, allocAmount, ctx.tenantId, tx);
            await VoucherInvoiceLinkRepository.createLink(id, saleId, allocAmount, typeof item === 'object' ? item.note : undefined, tx);
          }
        }
      }
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_ALLOCATION') {
        throw new Error('SIMULATED_ALLOCATION_FAILURE');
      }
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_LINK') {
        throw new Error('SIMULATED_LINK_FAILURE');
      }

      // Stage 3: Customer Balance Update
      if (input.partnerId && input.partnerId !== 'عميل نقدي') {
        await (db as any).updateCustomerBalance(input.partnerId, -input.amount, tx);
      }
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_BALANCE_UPDATE') {
        throw new Error('SIMULATED_BALANCE_UPDATE_FAILURE');
      }

      // Stage 4: FinancialTransaction Record
      await FinancialTransactionRepository.record({
        id: generateTransactionUuid('FT'),
        Transaction_Type: 'Receipt',
        Reference_ID: id,
        Reference_Table: 'Vouchers',
        Entity_Type: 'Customer',
        Entity_Name: input.partnerId,
        Amount: input.amount,
        Direction: 'Credit',
        Transaction_Date: date,
        Notes: input.notes || `سند قبض من العميل #${id}`,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      } as any, tx);
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_FT') {
        throw new Error('SIMULATED_FT_FAILURE');
      }

      // Stage 5: JournalEntry
      const entry = await accountingEngine.generateVoucherEntry({
        type: 'RECEIPT',
        amount: input.amount,
        partnerId: input.partnerId,
        date,
        refId: id,
        notes: input.notes,
        paymentMethod: input.paymentMethod,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId
      });
      await AccountingRepository.addEntry(entry, tx);
      if ((globalThis as any).__FAIL_AT_STAGE__ === 'AFTER_JOURNAL') {
        throw new Error('SIMULATED_JOURNAL_POSTING_FAILURE');
      }
      await recordCashFlow();

      await ProjectionEventBus.publish('CUSTOMER_RECEIPT_PROCESSED', id, {
        customerId: input.partnerId,
        amount: input.amount,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        correlationId: ctx.correlationId
      });

      const doc: Receipt = {
        id,
        date,
        customer_id: input.partnerId,
        amount: input.amount,
        notes: input.notes,
        paymentMethod,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        created_at: new Date().toISOString(),
        lastModified: new Date().toISOString()
      };

      const result: VoucherWorkflowResult = {
        id, voucher: voucherRecord, document: doc,
        paymentMethod,
        allocations
      };
      await this.enqueueSync(result, ctx, tx);
      return result;
    }
  }

  private async enqueueSync(
    result: VoucherWorkflowResult,
    ctx: WorkflowContext,
    tx?: any
  ): Promise<void> {
    if (!tx || typeof tx.table !== 'function') {
      throw new Error('VOUCHER_SYNC_TRANSACTION_REQUIRED: Voucher sync must be persisted inside the domain transaction.');
    }
    if (!ctx.idempotencyKey || !ctx.tenantId || !ctx.branchId) {
      throw new Error('VOUCHER_SYNC_SCOPE_REQUIRED: Tenant, branch and idempotency context are mandatory.');
    }

    const syncPayload = {
      ...this.syncContract.buildPayload(result, ctx),
      id: result.id,
      tenantId: ctx.tenantId,
      branchId: ctx.branchId
    };
    const enqueueResult = await DistributedSyncEngine.getInstance().enqueueWithinTransaction(
      this.syncContract.operation,
      syncPayload,
      this.syncContract.entityType,
      ctx.idempotencyKey,
      { tenantId: ctx.tenantId, branchId: ctx.branchId }
    );
    if (!enqueueResult?.mutationId || enqueueResult.idempotencyKey !== ctx.idempotencyKey) {
      throw new Error('VOUCHER_SYNC_ENQUEUE_FAILED: Voucher was not paired with a durable sync mutation.');
    }

    const syncQueueTable = tx.table('syncQueue');
    const outboxTable = tx.table('outbox');
    if (!syncQueueTable || !outboxTable) {
      throw new Error('VOUCHER_SYNC_STORES_UNAVAILABLE: syncQueue and outbox must be part of the voucher transaction.');
    }
    const [queueRow, outboxRow] = await Promise.all([
      syncQueueTable.where('idempotencyKey').equals(ctx.idempotencyKey).first(),
      outboxTable.where('idempotencyKey').equals(ctx.idempotencyKey).first()
    ]);
    if (
      !queueRow ||
      !outboxRow ||
      queueRow.entityType !== this.syncContract.entityType ||
      queueRow.operationType !== this.syncContract.operation ||
      queueRow.payload?.id !== result.id ||
      queueRow.tenantId !== ctx.tenantId ||
      queueRow.branchId !== ctx.branchId ||
      outboxRow.entityType !== this.syncContract.entityType ||
      outboxRow.operation !== this.syncContract.operation ||
      outboxRow.payload?.id !== result.id ||
      outboxRow.tenantId !== ctx.tenantId ||
      outboxRow.branchId !== ctx.branchId
    ) {
      throw new Error('VOUCHER_SYNC_DURABILITY_FAILED: Tenant-bound syncQueue and outbox records must exist before commit.');
    }
  }
}

export const voucherWorkflow = new VoucherWorkflow();
