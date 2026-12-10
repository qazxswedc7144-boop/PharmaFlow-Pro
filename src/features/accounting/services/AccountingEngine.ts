import { db } from '@/core/db';
import { configurationService } from '@/services/config/configurationService';
import { AccountingEntry, JournalLine, Sale, Purchase, InvoiceItem, UnifiedInvoice } from '@/types';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { AccountingError } from '@/core/errors';
import { AccountingRepository } from '@/database/repositories/AccountingRepository';
import { generateTransactionUuid } from '@/utils/uuid';
import Decimal from 'decimal.js-light';

export interface SaleAdjustment {
  Type: 'Discount' | 'Tax Adjustment' | string;
  Value: number;
}

export class AccountingEngine {
  
  /**
   * Calculates the total amount for a sale, including taxes and discounts.
   */
  static calculateSaleTotal(sale: Sale, adjustments: SaleAdjustment[] = []): number {
    let total = sale.items.reduce((acc, item) => acc + ((item.qty ?? 0) * (item.price ?? 0)), 0);
    adjustments.forEach(adj => {
      if (adj.Type === 'Discount') total -= adj.Value;
      else if (adj.Type === 'Tax Adjustment') total += adj.Value;
    });
    return total;
  }

  /**
   * Calculates the total amount for a purchase.
   */
  static calculatePurchaseTotal(purchase: Purchase): number {
    return (purchase.items || []).reduce((acc, item) => acc + ((item.qty ?? 0) * (item.price ?? 0)), 0);
  }

  static async getCoreAccount(
    type: 'CASH' | 'BANK' | 'RECEIVABLE' | 'PAYABLE' | 'INVENTORY' | 'SALES_REVENUE' | 'TAX_PAYABLE' | 'COGS' | 'EXPENSE',
    tenantId?: string
  ): Promise<string> {
    if (!tenantId?.trim()) throw new AccountingError({
      message: 'Trusted tenant context is required to resolve a core account.',
      arabicMessage: 'يلزم سياق مؤسسة موثوق لتحديد الحساب المحاسبي الأساسي.',
      module: 'ACCOUNTING', metadata: { accountType: type }
    });
    const definitions: Record<string, { code: string; type: string; match: RegExp }> = {
      CASH: { code: '101', type: 'ASSET', match: /cash|صندوق|نقد/i },
      BANK: { code: '104', type: 'ASSET', match: /bank|بنك|بنوك/i },
      RECEIVABLE: { code: '103', type: 'ASSET', match: /receivable|customer|عميل|ذمم مدينة/i },
      INVENTORY: { code: '102', type: 'ASSET', match: /inventory|stock|مخزون/i },
      PAYABLE: { code: '201', type: 'LIABILITY', match: /payable|supplier|vendor|مورد|ذمم دائنة/i },
      TAX_PAYABLE: { code: '202', type: 'LIABILITY', match: /tax|vat|ضريب|زكاة/i },
      SALES_REVENUE: { code: '401', type: 'REVENUE', match: /sales|revenue|مبيعات|إيراد/i },
      COGS: { code: '501', type: 'EXPENSE', match: /cogs|cost of goods|تكلفة البضاعة/i },
      EXPENSE: { code: '502', type: 'EXPENSE', match: /expense|مصروف/i }
    };
    const definition = definitions[type];
    if (!definition) throw new AccountingError({ message: `Unknown core account type: ${type}`, arabicMessage: 'نوع الحساب الأساسي غير معروف.', module: 'ACCOUNTING' });
    const tenantAccounts = await db.accounts.where('tenantId').equals(tenantId).toArray();
    let configured: any;
    try {
      const setting = configurationService.getSync<any>(`ACCOUNT_${type}`);
      configured = typeof setting === 'string' ? setting : setting?.value;
    } catch (error) { console.warn(`Error fetching ACCOUNT_${type} from configurationService:`, error); }
    if (configured) {
      const code = String(configured).trim().toUpperCase().replace(/^ACC-/, '');
      const matches = tenantAccounts.filter((account: any) =>
        account.tenantId === tenantId && account.isActive !== false &&
        (account.id === configured || String(account.code ?? '').trim().toUpperCase() === code)
      );
      if (matches.length === 1) return matches[0].id;
      throw new AccountingError({
        message: matches.length > 1 ? `Configured ${type} account is ambiguous within the active tenant.` : `Configured ${type} account is not owned by the active tenant.`,
        arabicMessage: 'الحساب المحدد في الإعدادات غير موجود أو غير محدد بشكل فريد داخل المؤسسة الحالية.',
        module: 'ACCOUNTING', metadata: { tenantId, accountType: type, matchingAccountCount: matches.length }
      });
    }
    const tenantOwnedActive = tenantAccounts.filter((account: any) =>
      account.tenantId === tenantId && account.isActive !== false
    );
    const exact = tenantOwnedActive.filter((account: any) => {
      const code = String(account.code ?? '').trim().toUpperCase();
      const accountId = String(account.id ?? '').trim().toUpperCase();
      const accountType = String(account.type ?? account.account_type ?? '').toUpperCase();
      const hasCompatibleType = !accountType || accountType === definition.type;
      return hasCompatibleType && (
        code === definition.code || code === `ACC-${definition.code}` ||
        accountId === `ACC-${definition.code}`
      );
    });
    const candidates = exact.length ? exact : tenantOwnedActive.filter((account: any) =>
      String(account.type ?? account.account_type ?? '').toUpperCase() === definition.type &&
      definition.match.test(String(account.name ?? account.account_name ?? ''))
    );
    if (candidates.length !== 1 || !candidates[0]?.id) throw new AccountingError({
      message: candidates.length === 0 ? `No tenant-owned active ${type} account is configured.` : `Multiple tenant-owned active ${type} accounts are ambiguous.`,
      arabicMessage: candidates.length === 0 ? 'لا يوجد حساب أساسي نشط ومملوك للمؤسسة الحالية.' : 'يوجد أكثر من حساب مرشح لهذا النوع؛ يلزم تحديد الحساب المعتمد صراحةً.',
      module: 'ACCOUNTING', metadata: { tenantId, accountType: type, matchingAccountCount: candidates.length }
    });
    return candidates[0].id;
  }

  static async seedAccounts() {
    console.log('AccountingEngine.seedAccounts called - now managed via Dexie settings');
  }

  static async generateSalesEntry(sale: Sale, items: InvoiceItem[], costResult?: { totalCost: number; currency?: 'BASE' | 'INVOICE'; itemCosts?: Record<string, number> }): Promise<AccountingEntry> {
    const tenantId = (sale as any).tenantId;
    const cashAcc = await this.getCoreAccount('CASH', tenantId);
    const arAcc = await this.getCoreAccount('RECEIVABLE', tenantId);
    const revenueAcc = await this.getCoreAccount('SALES_REVENUE', tenantId);
    const cogsAcc = await this.getCoreAccount('COGS', tenantId);
    const invAcc = await this.getCoreAccount('INVENTORY', tenantId);

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    // Convert net revenue and tax separately. This preserves the liability split
    // and guarantees that the receivable/cash debit equals the two credit lines.
    const currencyCode = (sale as any).currencyCode || CurrencyService.getCurrentCurrencyCode();
    const rawTotal = (sale as any).totalAmount ?? (sale as any).finalTotal ?? (sale as any).total ?? 0;
    const totalAmount = new Decimal(String(rawTotal));
    const taxAmount = new Decimal(String((sale as any).taxAmount ?? 0));
    const revenueAmount = new Decimal(String(
      (sale as any).revenueAmount !== undefined
        ? (sale as any).revenueAmount
        : totalAmount.minus(taxAmount).toString()
    ));

    if (!Number.isFinite(Number(totalAmount.toString())) || totalAmount.isNegative() ||
        !Number.isFinite(Number(taxAmount.toString())) || taxAmount.isNegative() ||
        !Number.isFinite(Number(revenueAmount.toString())) || revenueAmount.isNegative() ||
        !revenueAmount.plus(taxAmount).minus(totalAmount).abs().lessThanOrEqualTo('0.0001')) {
      throw new AccountingError({
        message: 'Invalid local sales financial breakdown.',
        arabicMessage: 'تفاصيل الإيراد والضريبة في فاتورة المبيعات غير صالحة.',
        module: 'ACCOUNTING',
        metadata: { totalAmount: totalAmount.toString(), revenueAmount: revenueAmount.toString(), taxAmount: taxAmount.toString() }
      });
    }

    const conversionDate = sale.date || new Date().toISOString();
    const { baseAmount: baseRevenueRaw } = await CurrencyService.convertToBase(revenueAmount.toNumber(), currencyCode, conversionDate);
    const { baseAmount: baseTaxRaw } = await CurrencyService.convertToBase(taxAmount.toNumber(), currencyCode, conversionDate);
    const baseRevenue = new Decimal(String(baseRevenueRaw)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const baseTax = new Decimal(String(baseTaxRaw)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const baseAmount = baseRevenue.plus(baseTax).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

    const branchId = (sale as any).branchId;

    // Resolve tax payable strictly from the active tenant's own chart of accounts.
    // Missing or ambiguous configuration fails closed; no global/default account is allowed.
    const taxPayableAccount = taxAmount.greaterThan(0)
      ? await this.resolveTenantTaxPayableAccount(tenantId)
      : null;

    // 1. Settlement and revenue/tax split.
    if (sale.paymentStatus === 'Cash') {
      lines.push(await this.createLine(entryId, cashAcc, baseAmount.toNumber(), 0, tenantId, branchId));
    } else {
      lines.push(await this.createLine(entryId, arAcc, baseAmount.toNumber(), 0, tenantId, branchId));
    }
    if (baseRevenue.greaterThan(0)) {
      lines.push(await this.createLine(entryId, revenueAcc, 0, baseRevenue.toNumber(), tenantId, branchId));
    }
    if (baseTax.greaterThan(0)) {
      if (!taxPayableAccount) {
        throw new AccountingError({
          message: 'Tenant tax payable account could not be resolved.',
          arabicMessage: 'تعذر تحديد حساب الضريبة المستحقة للمؤسسة الحالية.',
          module: 'ACCOUNTING',
          metadata: { tenantId }
        });
      }
      lines.push(await this.createLine(entryId, taxPayableAccount.id, 0, baseTax.toNumber(), tenantId, branchId));
    }

    // 2. COGS Impact
    const totalCalculatedCost = costResult === undefined
      ? await this.calculateTotalCOGS(items)
      : this.validateProvidedCOGSTotal(costResult.totalCost, costResult.itemCosts);
    // Internal FIFO and batch costs are already in tenant base currency; only explicitly tagged invoice-currency costs convert.
    const baseCost = costResult?.currency === 'INVOICE'
      ? (await CurrencyService.convertToBase(totalCalculatedCost, currencyCode, sale.date || new Date().toISOString())).baseAmount
      : totalCalculatedCost;
    
    if (baseCost > 0) {
      lines.push(await this.createLine(entryId, cogsAcc, baseCost, 0, tenantId, branchId));
      lines.push(await this.createLine(entryId, invAcc, 0, baseCost, tenantId, branchId));
    }

    this.validateEntryBalance(lines);

    return {
      id: entryId,
      entry_id: entryId,
      date: sale.date || new Date().toISOString(),
      referenceId: sale.SaleID || sale.id,
      description: `فاتورة مبيعات رقم ${sale.SaleID || sale.id}`,
      TotalAmount: baseAmount.toNumber(),
      status: 'Posted',
      sourceId: sale.id,
      sourceType: 'SALE',
      lines,
      tenantId,
      branchId,
      created_at: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      timestamp: new Date().toISOString()
    };
  }

  private static async resolveTenantTaxPayableAccount(tenantId?: string): Promise<{ id: string }> {
    if (!tenantId || !tenantId.trim()) {
      throw new AccountingError({
        message: 'Trusted tenant context is required to resolve the tax payable account.',
        arabicMessage: 'يلزم سياق مؤسسة موثوق لتحديد حساب الضريبة المستحقة.',
        module: 'ACCOUNTING'
      });
    }

    const tenantAccounts = await db.accounts
      .where('tenantId')
      .equals(tenantId)
      .toArray();

    const candidates = tenantAccounts.filter((account: any) => {
      const accountType = String(account.type ?? account.account_type ?? '').toUpperCase();
      const accountName = String(account.name ?? account.account_name ?? '').toLowerCase();
      const isTaxLiability = /tax|vat|ضريب|زكاة/.test(accountName);
      return account.tenantId === tenantId &&
        accountType === 'LIABILITY' &&
        account.isActive !== false &&
        isTaxLiability;
    });

    if (candidates.length !== 1 || !candidates[0]?.id) {
      throw new AccountingError({
        message: candidates.length === 0
          ? 'No tenant-owned active tax payable liability account is configured.'
          : 'Multiple tenant-owned tax payable accounts are configured; an explicit account mapping is required.',
        arabicMessage: candidates.length === 0
          ? 'لا يوجد حساب التزام ضريبي نشط ومملوك للمؤسسة في دليل الحسابات.'
          : 'يوجد أكثر من حساب ضريبي للمؤسسة؛ يلزم تحديد الحساب المعتمد صراحةً.',
        module: 'ACCOUNTING',
        metadata: { tenantId, matchingAccountCount: candidates.length }
      });
    }

    return { id: candidates[0].id };
  }

  static async generatePurchaseEntry(purchase: Purchase): Promise<AccountingEntry> {
    const tenantId = (purchase as any).tenantId;
    const cashAcc = await this.getCoreAccount('CASH', tenantId);
    const apAcc = await this.getCoreAccount('PAYABLE', tenantId);
    const invAcc = await this.getCoreAccount('INVENTORY', tenantId);

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    // Multi-currency conversion
    const currencyCode = (purchase as any).currencyCode || CurrencyService.getCurrentCurrencyCode();
    const rawTotal = (purchase as any).totalAmount ?? (purchase as any).finalTotal ?? (purchase as any).total ?? 0;
    const { baseAmount } = await CurrencyService.convertToBase(rawTotal, currencyCode, purchase.date || new Date().toISOString());

    const branchId = (purchase as any).branchId;

    // Debit Inventory
    lines.push(await this.createLine(entryId, invAcc, baseAmount, 0, tenantId, branchId));

    // Credit Cash or Payable
    if (purchase.status === 'PAID') {
      lines.push(await this.createLine(entryId, cashAcc, 0, baseAmount, tenantId, branchId));
    } else {
      lines.push(await this.createLine(entryId, apAcc, 0, baseAmount, tenantId, branchId));
    }

    this.validateEntryBalance(lines);

    return {
      id: entryId,
      entry_id: entryId,
      date: purchase.date || new Date().toISOString(),
      referenceId: purchase.invoiceId || purchase.id,
      description: purchase.notes || `فاتورة مشتريات رقم ${purchase.invoiceId || purchase.id}`,
      TotalAmount: baseAmount,
      status: 'Posted',
      sourceId: purchase.id,
      sourceType: 'PURCHASE',
      lines,
      tenantId,
      branchId,
      created_at: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      timestamp: new Date().toISOString()
    };
  }

  static async generateReturnEntry(sale: Sale, items: InvoiceItem[], costResult?: { totalCost: number; currency?: 'BASE' | 'INVOICE'; itemCosts?: Record<string, number> }): Promise<AccountingEntry> {
    const tenantId = (sale as any).tenantId;
    const cashAcc = await this.getCoreAccount('CASH', tenantId);
    const arAcc = await this.getCoreAccount('RECEIVABLE', tenantId);
    const revenueAcc = await this.getCoreAccount('SALES_REVENUE', tenantId);
    const cogsAcc = await this.getCoreAccount('COGS', tenantId);
    const invAcc = await this.getCoreAccount('INVENTORY', tenantId);

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    const currencyCode = (sale as any).currencyCode || CurrencyService.getCurrentCurrencyCode();
    const rawTotal = (sale as any).totalAmount ?? (sale as any).finalTotal ?? (sale as any).total ?? 0;
    const { baseAmount } = await CurrencyService.convertToBase(rawTotal, currencyCode, sale.date || new Date().toISOString());

    const branchId = (sale as any).branchId;

    // Reverse Revenue: Debit Revenue, Credit Cash/AR
    lines.push(await this.createLine(entryId, revenueAcc, baseAmount, 0, tenantId, branchId));
    if (sale.paymentStatus === 'Cash') {
      lines.push(await this.createLine(entryId, cashAcc, 0, baseAmount, tenantId, branchId));
    } else {
      lines.push(await this.createLine(entryId, arAcc, 0, baseAmount, tenantId, branchId));
    }

    // Reverse COGS: Debit Inventory, Credit COGS
    const totalCalculatedCost = costResult === undefined
      ? await this.calculateTotalCOGS(items)
      : this.validateProvidedCOGSTotal(costResult.totalCost, costResult.itemCosts);
    const baseCost = costResult?.currency === 'INVOICE'
      ? (await CurrencyService.convertToBase(totalCalculatedCost, currencyCode, sale.date || new Date().toISOString())).baseAmount
      : totalCalculatedCost;
    
    if (baseCost > 0) {
      lines.push(await this.createLine(entryId, invAcc, baseCost, 0, tenantId, branchId));
      lines.push(await this.createLine(entryId, cogsAcc, 0, baseCost, tenantId, branchId));
    }

    this.validateEntryBalance(lines);

    return {
      id: entryId,
      entry_id: entryId,
      date: sale.date || new Date().toISOString(),
      referenceId: sale.SaleID || sale.id,
      description: `مرتجع مبيعات فاتورة رقم ${sale.SaleID || sale.id}`,
      TotalAmount: baseAmount,
      status: 'Posted',
      sourceId: sale.id,
      sourceType: 'RETURN',
      lines,
      tenantId,
      branchId,
      created_at: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      timestamp: new Date().toISOString()
    };
  }

  static async generatePurchaseReturnEntry(purchase: Purchase): Promise<AccountingEntry> {
    const tenantId = (purchase as any).tenantId;
    const cashAcc = await this.getCoreAccount('CASH', tenantId);
    const apAcc = await this.getCoreAccount('PAYABLE', tenantId);
    const invAcc = await this.getCoreAccount('INVENTORY', tenantId);

    const lines: JournalLine[] = [];
    const entryId = `JE-${Date.now()}`;

    const currencyCode = (purchase as any).currencyCode || CurrencyService.getCurrentCurrencyCode();
    const { baseAmount } = await CurrencyService.convertToBase(purchase.totalAmount || purchase.finalTotal || 0, currencyCode, purchase.date || new Date().toISOString());

    const branchId = (purchase as any).branchId;
    // Debit Cash or Payable, Credit Inventory
    if (purchase.status === 'PAID') {
      lines.push(await this.createLine(entryId, cashAcc, baseAmount, 0, tenantId, branchId));
    } else {
      lines.push(await this.createLine(entryId, apAcc, baseAmount, 0, tenantId, branchId));
    }
    lines.push(await this.createLine(entryId, invAcc, 0, baseAmount, tenantId, branchId));

    this.validateEntryBalance(lines);

    return {
      id: entryId,
      entry_id: entryId,
      date: purchase.date || new Date().toISOString(),
      referenceId: purchase.invoiceId,
      description: `مرتجع مشتريات فاتورة رقم ${purchase.invoiceId}`,
      TotalAmount: baseAmount,
      status: 'Posted',
      sourceId: purchase.id,
      sourceType: 'PURCHASE_RETURN',
      tenantId,
      branchId,
      lines,
      created_at: new Date().toISOString(),
      lastModified: new Date().toISOString()
    };
  }

  static async generateVoucherEntry(params: {
    type: 'RECEIPT' | 'PAYMENT';
    amount: number;
    partnerId: string;
    date: string;
    refId: string;
    notes?: string;
    paymentMethod?: 'CASH' | 'TRANSFER';
    tenantId?: string;
    branchId?: string;
  }): Promise<AccountingEntry> {
    const fundAcc = await this.getCoreAccount(params.paymentMethod === 'TRANSFER' ? 'BANK' : 'CASH', params.tenantId);
    const counterpartAcc = await this.getCoreAccount(params.type === 'RECEIPT' ? 'RECEIVABLE' : 'PAYABLE', params.tenantId);

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    if (params.type === 'RECEIPT') {
      lines.push(await this.createLine(entryId, fundAcc, params.amount, 0, params.tenantId, params.branchId));
      lines.push(await this.createLine(entryId, counterpartAcc, 0, params.amount, params.tenantId, params.branchId));
    } else {
      lines.push(await this.createLine(entryId, counterpartAcc, params.amount, 0, params.tenantId, params.branchId));
      lines.push(await this.createLine(entryId, fundAcc, 0, params.amount, params.tenantId, params.branchId));
    }

    this.validateEntryBalance(lines);

    return {
      id: entryId,
      entry_id: entryId,
      date: params.date,
      referenceId: params.refId,
      description: params.notes || `${params.type === 'RECEIPT' ? 'سند قبض' : 'سند صرف'} - ${params.partnerId}`,
      TotalAmount: params.amount,
      status: 'Posted',
      sourceId: params.refId,
      sourceType: 'VOUCHER',
      partnerId: params.partnerId,
      tenantId: params.tenantId,
      branchId: params.branchId,
      lines,
      created_at: new Date().toISOString(),
      lastModified: new Date().toISOString()
    };
      }
  private static validateProvidedCOGSTotal(totalCost: number, itemCosts?: Record<string, number>): number {
    const lineCosts = Object.values(itemCosts || {});
    if (
      typeof totalCost !== 'number' ||
      !Number.isFinite(totalCost) ||
      totalCost < 0 ||
      (lineCosts.length > 0 && totalCost <= 0) ||
      lineCosts.some((value) => !Number.isFinite(value) || value <= 0)
    ) {
      throw new AccountingError({
        message: 'Invalid FIFO cost result supplied for sales journal posting.',
        arabicMessage: 'قيمة تكلفة FIFO المقدمة لقيد المبيعات غير صالحة.',
        module: 'ACCOUNTING',
        metadata: { totalCost }
      });
    }
    return totalCost;
  }

  private static async calculateTotalCOGS(items: InvoiceItem[]): Promise<number> {
    let totalCOGS = 0;
    for (const item of items) {
      let unitCost: number | undefined;
      let batchFound = false;

      if (item.batchId) {
        const batch = await db.medicineBatches.get(item.batchId);
        if (batch) {
          batchFound = true;
          unitCost = Number(batch.unitCost);
          if (!Number.isFinite(unitCost) || unitCost <= 0) {
            throw new Error(`FIFO_INVALID_BATCH_COST: Batch ${item.batchId} has invalid or zero base-currency unit cost.`);
          }
        }
      }

      if (!batchFound) {
        const productId = (item as any).productId || item.product_id;
        if (!productId) {
          throw new Error('FIFO_COGS_PRODUCT_REQUIRED: A product identifier is required to resolve legacy COGS.');
        }
        const product = await db.products.get(productId);
        unitCost = Number(product?.CostPrice ?? (product as any)?.costPrice);
        if (!Number.isFinite(unitCost) || unitCost <= 0) {
          throw new Error(`FIFO_INVALID_PRODUCT_COST: Product ${productId} has no valid non-zero base-currency unit cost.`);
        }
      }

      const quantity = Number(item.qty ?? (item as any).quantity ?? 0);
      if (!Number.isFinite(quantity) || quantity < 0) {
        throw new Error('FIFO_COGS_QUANTITY_INVALID: Quantity must be finite and non-negative.');
      }
      totalCOGS += quantity * unitCost!;
    }
    return totalCOGS;
  }

  private static validateEntryBalance(lines: JournalLine[]) {
    const totalDebit = lines.reduce((sum, l) => sum + l.debit, 0);
    const totalCredit = lines.reduce((sum, l) => sum + l.credit, 0);
    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      throw new AccountingError({
        message: `Unbalanced journal entry: Total Debit (${totalDebit}) does not equal Total Credit (${totalCredit}).`,
        arabicMessage: `القيد المحاسبي غير متوازن (إجمالي المدين ${totalDebit} لا يساوي الدائن ${totalCredit}).`,
        module: 'ACCOUNTING',
        metadata: { totalDebit, totalCredit },
      });
    }
  }

  /**
   * High-level postInvoice method for SystemOrchestrator
   */
  static async postInvoice(
    invoice: Sale | Purchase | UnifiedInvoice,
    costResult?: { totalCost: number; currency?: 'BASE' | 'INVOICE'; itemCosts?: Record<string, number> },
    tx?: any
  ): Promise<void> {
    const type = ('type' in invoice && invoice.type) ? invoice.type : (('customerId' in invoice && invoice.customerId) ? 'SALE' : 'PURCHASE');
    const isReturn = ('isReturn' in invoice && invoice.isReturn) || ('invoiceType' in invoice && (invoice as { invoiceType?: string }).invoiceType === 'مرتجع');
    const isReversal = (invoice as any).isReversal === true;

    // Handle Edit Reversal: Before posting new state, we must neutralize the old one via compensating entries.
    if (isReversal && invoice.id) {
      const idempotencyKey = (invoice as any).transactionUuid;
      const tenantId = (invoice as any).tenantId;
      const branchId = (invoice as any).branchId;

      if (!tenantId || !branchId) {
        throw new Error(
          'REVERSAL_REJECTED: TRUSTED_TENANT_AND_BRANCH_REQUIRED'
        );
      }

      // Purchase reversals must always execute inside the active Dexie transaction.
      if (!tx || typeof tx.table !== 'function') {
        throw new Error(
          'REVERSAL_REJECTED: ACTIVE_TRANSACTION_REQUIRED'
        );
      }

      const entriesTbl = tx.table('journalEntries');

      if (!entriesTbl) {
        throw new Error(
          'REVERSAL_REJECTED: JOURNAL_ENTRIES_TABLE_UNAVAILABLE'
        );
      }

      const originalEntries = await entriesTbl
        .where('sourceId')
        .equals(invoice.id)
        .and(entry =>
          entry.tenantId === tenantId &&
          entry.branchId === branchId
        )
        .toArray();

      // Target ONLY active entries that haven't been reversed yet
      const activeEntries = originalEntries.filter(e => 
        e.sourceType !== 'AUTO_REVERSAL' && 
        !(e as any).reversedBy
      );

      console.log(
        `[AccountingEngine] Found ${originalEntries.length} total entries, ${activeEntries.length} are active for document ${invoice.id} (Tenant: ${tenantId}, Branch: ${branchId})`
      );

      for (const entry of activeEntries) {
        // Check if a reversal for this specific entry already exists with this idempotency key
        const reversalId = idempotencyKey
          ? `REV-${entry.id}-${idempotencyKey}`
          : `REV-${entry.id}`;

        // Transaction-Scoped Idempotency Check: MUST use entriesTbl for current visibility
        const existingRev = await entriesTbl.get(reversalId);

        if (existingRev) {
          console.log(
            `[AccountingEngine] Reversal entry ${reversalId} already exists (idempotent skip)`
          );
          continue;
        }

        const reversal = this.createReversalEntry(
          entry,
          invoice.id,
          entry.sourceType,
          reversalId
        );

        await AccountingRepository.addEntry(reversal, tx);

        // Mark original entry as reversed
        await entriesTbl.update(entry.id, {
          reversedBy: reversalId,
          lastModified: new Date().toISOString()
        });

        console.log(
          `[AccountingEngine] REVERSED: Entry ${entry.id} linked to new reversal ${reversalId}`
        );
      }

      return;
    }

    let entry: AccountingEntry | AccountingEntry[];

    if (type === 'SALE') {
      const saleObj = invoice as Sale;

      if (isReturn) {
        entry = await this.generateReturnEntry(
          saleObj,
          saleObj.items || [],
          costResult
        );
      } else {
        entry = await this.generateSalesEntry(
          saleObj,
          saleObj.items || [],
          costResult
        );
      }
    } else {
      const purchaseObj = invoice as Purchase;

      if (isReturn) {
        entry = await this.generatePurchaseReturnEntry(purchaseObj);
      } else {
        entry = await this.generatePurchaseEntry(purchaseObj);
      }
    }
    
    // Ensure idempotency for new entries if transactionUuid is present.
    // Journal lines are children of the journal entry and must always carry
    // the final persisted entry identity, not the temporary generation ID.
    const assignIdempotentEntryIdentity = (target: AccountingEntry, id: string) => {
      target.id = id;
      target.entry_id = id;
      target.lines = target.lines.map(line => ({
        ...line,
        entryId: id,
        entry_id: id
      }));
    };

    if (invoice.id && (invoice as any).transactionUuid) {
      const txUuid = (invoice as any).transactionUuid;

      if (Array.isArray(entry)) {
        entry.forEach((e, idx) => {
          assignIdempotentEntryIdentity(e, `JE-${invoice.id}-${txUuid}-${idx}`);
        });
      } else {
        assignIdempotentEntryIdentity(entry, `JE-${invoice.id}-${txUuid}`);
      }
    }

    if (Array.isArray(entry)) {
      for (const e of entry) {
        await AccountingRepository.addEntry(e, tx);
      }
    } else {
      await AccountingRepository.addEntry(entry, tx);
    }
  }
  static createReversalEntry(
    entry: AccountingEntry,
    sourceId: string,
    _sourceType: string,
    customId?: string
  ): AccountingEntry {
    const entryId = customId || db.generateId('REV');

    return {
      id: entryId,
      entry_id: entryId,
      date: new Date().toISOString(),
      description: `عكس قيد ${entry.id} للمستند #${sourceId}`,
      TotalAmount: entry.TotalAmount,
      status: 'Posted',
      sourceId,
      sourceType: 'AUTO_REVERSAL',
      tenantId: entry.tenantId,
      branchId: entry.branchId,
      reversalOf: entry.id,
      lines: entry.lines.map((l, idx) => {
        const lineId = `${entryId}-L-${idx}`;

        return {
          ...l,
          id: lineId,
          lineId,
          entryId,
          entry_id: entryId,
          debit: l.credit,
          credit: l.debit,
          type: l.type === 'DEBIT' ? 'CREDIT' : 'DEBIT',
        };
      }),
      created_at: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      timestamp: new Date().toISOString()
    };
  }

  private static async createLine(
    entryId: string,
    accountId: string,
    debit: number,
    credit: number,
    tenantId?: string,
    branchId?: string
  ): Promise<JournalLine> {
    const id = generateTransactionUuid('JL');
    const safeAccId = accountId || 'ACC-GENERIC';
    
    return {
      id,
      lineId: id,
      entryId,
      entry_id: entryId,
      accountId: safeAccId,
      account_id: safeAccId,
      accountName: 'حساب محلي',
      debit,
      credit,
      type: debit > 0 ? 'DEBIT' : 'CREDIT',
      amount: debit > 0 ? debit : credit,
      tenantId,
      branchId
    };
  }
}
