
import { db } from '@/core/db';
import { Sale, Purchase, UnifiedInvoice } from '@/types';
import { AccountingEngine } from './AccountingEngine';
import { InventoryService } from '@features/inventory/services/InventoryService';
import { InvoiceRepository } from '@/database/repositories/invoice.repository';
import { integrityVerifier } from '@/services/integrity/integrityVerifier';
import { PeriodLockEngine } from '@/services/transactions/PeriodLockEngine';
import { AppLogger, AccountingError } from '@/core/errors';

export class PostingEngine {
  private static isMaintenanceMode = false;

  static setMaintenanceMode(status: boolean) {
    this.isMaintenanceMode = status;
  }
  
  static async postSale(saleId: string): Promise<void> {
    if (this.isMaintenanceMode) throw new Error("PostingEngine is in maintenance mode");
    
    const sale = await InvoiceRepository.getSaleById(saleId);
    if (!sale) throw new Error("Sale not found");
    if (sale.InvoiceStatus === 'POSTED') return;
    if (!sale.customerId) throw new Error("CUSTOMER_ID_REQUIRED_FOR_SALE_POSTING");
    if (typeof sale.finalTotal !== 'number' || !Number.isFinite(sale.finalTotal)) {
      throw new Error("SALE_TOTAL_INVALID_FOR_BALANCE_POSTING");
    }

    // 4. Accounting Period Lock Check
    await PeriodLockEngine.validateOperation(sale.date, 'ترحيل');

    // Ensure accounts are seeded
    await AccountingEngine.seedAccounts();

    const userId = sale.Created_By || 'SYSTEM';
    const warehouseId = 'WH-MAIN'; // Default for now

    // 1. Record Inventory Movements (FIFO)
    for (const item of sale.items || []) {
      await InventoryService.recordMovement({
        type: 'SALE',
        productId: item.product_id || (item as any).productId || 'N/A',
        warehouseId,
        quantity: -item.qty,
        sourceDocId: saleId,
        sourceDocType: 'SALE',
        userId
      });
    }

    // 2. Generate Accounting Entry
    const entry = await AccountingEngine.generateSalesEntry(sale, sale.items);
    const signedEntry = await integrityVerifier.signEntry(entry);
    await this.persistEntryAndBalances(signedEntry, {
      type: 'customer',
      id: sale.customerId,
      delta: sale.finalTotal
    });

    // 5. Update Sale Status
    await db.sales.update(saleId, { 
      InvoiceStatus: 'POSTED',
      isArchived: true,
      lastPostedAt: new Date().toISOString()
    });

    // 6. Validate Trial Balance
    await this.validateTrialBalance();
  }

  static async unpostSale(saleId: string): Promise<void> {
    const sale = await InvoiceRepository.getSaleById(saleId);
    if (!sale || sale.InvoiceStatus !== 'POSTED') return;
    if (!sale.customerId) throw new Error("CUSTOMER_ID_REQUIRED_FOR_SALE_UNPOSTING");
    if (typeof sale.finalTotal !== 'number' || !Number.isFinite(sale.finalTotal)) {
      throw new Error("SALE_TOTAL_INVALID_FOR_BALANCE_REVERSAL");
    }

    // 4. Accounting Period Lock Check
    await PeriodLockEngine.validateOperation(sale.date, 'إلغاء ترحيل');

    const userId = 'SYSTEM';
    const warehouseId = 'WH-MAIN';

    // 1. Reverse Inventory Movements
    for (const item of sale.items || []) {
      await InventoryService.recordMovement({
        type: 'ADJUSTMENT',
        productId: item.product_id || (item as any).productId || 'N/A',
        warehouseId,
        quantity: item.qty,
        sourceDocId: saleId,
        sourceDocType: 'SALE',
        userId,
        notes: `REVERSAL of Sale #${saleId}`
      });
    }

    // 2. Reverse Accounting Entry
    const entries = await db.getJournalEntries();
    const originalEntry = entries.find(e => e.sourceId === saleId && e.sourceType === 'SALE');
    const reversalEntry = originalEntry
      ? await integrityVerifier.signEntry(
          AccountingEngine.createReversalEntry(originalEntry, saleId, 'SALE')
        )
      : undefined;
    await this.persistEntryAndBalances(reversalEntry, {
      type: 'customer',
      id: sale.customerId,
      delta: -sale.finalTotal
    });

    // 4. Update Sale Status
    await db.sales.update(saleId, { InvoiceStatus: 'DRAFT_EDIT' });
  }

  static async postPurchase(purchaseId: string): Promise<void> {
    if (this.isMaintenanceMode) throw new Error("PostingEngine is in maintenance mode");
    
    // Ensure accounts are seeded
    await AccountingEngine.seedAccounts();

    const purchase = await InvoiceRepository.getPurchaseById(purchaseId);
    if (!purchase) throw new Error("Purchase not found");
    if (purchase.invoiceStatus === 'POSTED') return;
    if (!purchase.partnerId) throw new Error("SUPPLIER_ID_REQUIRED_FOR_PURCHASE_POSTING");
    if (typeof purchase.totalAmount !== 'number' || !Number.isFinite(purchase.totalAmount)) {
      throw new Error("PURCHASE_TOTAL_INVALID_FOR_BALANCE_POSTING");
    }

    // 4. Accounting Period Lock Check
    await PeriodLockEngine.validateOperation(purchase.date || new Date().toISOString(), 'ترحيل');

    const userId = purchase.Created_By || 'SYSTEM';
    const warehouseId = 'WH-MAIN';

    // 1. Record Inventory Movements
    for (const item of purchase.items || []) {
      await InventoryService.recordMovement({
        type: 'PURCHASE',
        productId: item.product_id || (item as any).productId || 'N/A',
        warehouseId,
        quantity: item.qty,
        sourceDocId: purchaseId,
        sourceDocType: 'PURCHASE',
        userId
      });
    }

    // 2. Generate Accounting Entry
    const entry = await AccountingEngine.generatePurchaseEntry(purchase);
    await this.persistEntryAndBalances(await integrityVerifier.signEntry(entry), {
      type: 'supplier',
      id: purchase.partnerId,
      delta: purchase.totalAmount
    });

    // 5. Update Purchase Status
    await db.purchases.update(purchaseId, { 
      invoiceStatus: 'POSTED',
      isArchived: true,
      lastPostedAt: new Date().toISOString()
    });

    await this.validateTrialBalance();
  }

  static async unpostPurchase(purchaseId: string): Promise<void> {
    const purchase = await InvoiceRepository.getPurchaseById(purchaseId);
    if (!purchase || purchase.invoiceStatus !== 'POSTED') return;
    if (!purchase.partnerId) throw new Error("SUPPLIER_ID_REQUIRED_FOR_PURCHASE_UNPOSTING");
    if (typeof purchase.totalAmount !== 'number' || !Number.isFinite(purchase.totalAmount)) {
      throw new Error("PURCHASE_TOTAL_INVALID_FOR_BALANCE_REVERSAL");
    }

    // 4. Accounting Period Lock Check
    await PeriodLockEngine.validateOperation(purchase.date || new Date().toISOString(), 'إلغاء ترحيل');

    const userId = 'SYSTEM';
    const warehouseId = 'WH-MAIN';

    // 1. Reverse Inventory
    for (const item of purchase.items || []) {
      await InventoryService.recordMovement({
        type: 'ADJUSTMENT',
        productId: item.product_id || (item as any).productId || 'N/A',
        warehouseId,
        quantity: -item.qty,
        sourceDocId: purchaseId,
        sourceDocType: 'PURCHASE',
        userId,
        notes: `REVERSAL of Purchase #${purchaseId}`
      });
    }

    // 2. Reverse Accounting
    const entries = await db.getJournalEntries();
    const originalEntry = entries.find(e => e.sourceId === purchaseId && e.sourceType === 'PURCHASE');
    const reversalEntry = originalEntry
      ? await integrityVerifier.signEntry(
          AccountingEngine.createReversalEntry(originalEntry, purchaseId, 'PURCHASE')
        )
      : undefined;
    await this.persistEntryAndBalances(reversalEntry, {
      type: 'supplier',
      id: purchase.partnerId,
      delta: -(purchase.totalAmount || 0)
    });

    // 4. Update Status
    await db.purchases.update(purchaseId, { invoiceStatus: 'DRAFT_EDIT' });
  }

  static async postVoucher(voucherId: string): Promise<void> {
    if (this.isMaintenanceMode) throw new Error("PostingEngine is in maintenance mode");
    
    // Ensure accounts are seeded
    await AccountingEngine.seedAccounts();

    const voucher = await db.cashFlow.get(voucherId);
    if (!voucher) throw new Error("Voucher not found");
    
    // 4. Accounting Period Lock Check
    await PeriodLockEngine.validateOperation(voucher.date, 'ترحيل');
    
    // Logic to generate accounting entry for voucher
    const entry = await AccountingEngine.generateVoucherEntry({
      type: voucher.type === 'دخل' ? 'RECEIPT' : 'PAYMENT',
      amount: voucher.amount,
      partnerId: voucher.name, // Assuming name is the partner name/id for now
      date: voucher.date,
      refId: voucherId,
      notes: voucher.notes
    });

    await this.persistEntryAndBalances(await integrityVerifier.signEntry(entry));

    await this.validateTrialBalance();
  }

  static async unpostVoucher(voucherId: string): Promise<void> {
    const entries = await db.getJournalEntries();
    const originalEntry = entries.find(e => e.sourceId === voucherId && e.sourceType === 'VOUCHER');
    if (originalEntry) {
      const reversal = AccountingEngine.createReversalEntry(originalEntry, voucherId, 'VOUCHER');
      await this.persistEntryAndBalances(await integrityVerifier.signEntry(reversal));
    }
  }

  static async postInvoice(invoice: Sale | Purchase | UnifiedInvoice): Promise<void> {
    const inv = invoice as any;
    const type = ('SaleID' in invoice || inv.documentType === 'SALE') ? 'SALE' : 'PURCHASE';
    if (type === 'SALE') await this.postSale(invoice.id);
    else await this.postPurchase(invoice.id);
  }

  static async unpostInvoice(id: string, type?: 'SALE' | 'PURCHASE'): Promise<void> {
    // Attempt to detect type if not provided
    if (!type) {
        const sale = await db.sales.get(id);
        if (sale) await this.unpostSale(id);
        else await this.unpostPurchase(id);
    } else {
        if (type === 'SALE') await this.unpostSale(id);
        else await this.unpostPurchase(id);
    }
  }

  static async repostSale(saleId: string): Promise<void> {
    await this.unpostSale(saleId);
    await this.postSale(saleId);
  }

  static async repostPurchase(purchaseId: string): Promise<void> {
    await this.unpostPurchase(purchaseId);
    await this.postPurchase(purchaseId);
  }

  /**
   * Persist the journal entry and every affected account balance atomically.
   * Any missing account or failed update aborts the Dexie transaction.
   */
  private static async persistEntryAndBalances(
    entry?: any,
    partnerBalance?: { type: 'customer' | 'supplier'; id: string; delta: number }
  ): Promise<void> {
    const transactionTables = ['journalEntries', 'journalLines', 'accounts'];
    if (partnerBalance?.type === 'customer') transactionTables.push('customers');
    if (partnerBalance?.type === 'supplier') transactionTables.push('suppliers');

    await db.safeTransaction('rw', transactionTables, async (tx) => {
      if (entry) {
        await db.saveAccountingEntry(entry);
        for (const line of entry.lines || []) {
          await db.updateAccountBalance(
            line.accountId || line.account_id,
            line.debit - line.credit,
            tx
          );
        }
      }

      if (partnerBalance) {
        if (partnerBalance.type === 'customer') {
          await db.updateCustomerBalance(partnerBalance.id, partnerBalance.delta, tx);
        } else {
          await db.updateSupplierBalance(partnerBalance.id, partnerBalance.delta, tx);
        }
      }
    });
  }

  private static async validateTrialBalance(): Promise<void> {
    const accounts = await db.accounts.toArray();
    let totalBalance = 0;
    for (const acc of accounts) {
      totalBalance += (acc.balance || 0);
    }
    if (Math.abs(totalBalance) > 0.01) {
      AppLogger.critical(
        new AccountingError({
          message: `ACCOUNTING IMBALANCE DETECTED: Trial Balance total is ${totalBalance}`,
          arabicMessage: `تنبيه حرِج: ميزان المراجعة غير متوازن (الفارق: ${totalBalance}).`,
          module: 'ACCOUNTING',
          severity: 'CRITICAL',
          metadata: { totalBalance },
        })
      );
    }
  }
}
