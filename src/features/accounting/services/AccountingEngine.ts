import { db, getCurrentUserSession, ensureCoreTenantAccounts } from '@/core/db';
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
    tx?: any
  ): Promise<string> {
    const defaults: Record<string, { id: string; code: string; accountType: string; balanceType: string }> = {
      CASH: { id: 'ACC-101', code: '101', accountType: 'ASSET', balanceType: 'DEBIT' },
      BANK: { id: 'ACC-104', code: '104', accountType: 'ASSET', balanceType: 'DEBIT' },
      RECEIVABLE: { id: 'ACC-103', code: '103', accountType: 'ASSET', balanceType: 'DEBIT' },
      PAYABLE: { id: 'ACC-201', code: '201', accountType: 'LIABILITY', balanceType: 'CREDIT' },
      INVENTORY: { id: 'ACC-102', code: '102', accountType: 'ASSET', balanceType: 'DEBIT' },
      SALES_REVENUE: { id: 'ACC-401', code: '401', accountType: 'REVENUE', balanceType: 'CREDIT' },
      TAX_PAYABLE: { id: 'ACC-202', code: '202', accountType: 'LIABILITY', balanceType: 'CREDIT' },
      COGS: { id: 'ACC-501', code: '501', accountType: 'EXPENSE', balanceType: 'DEBIT' },
      EXPENSE: { id: 'ACC-502', code: '502', accountType: 'EXPENSE', balanceType: 'DEBIT' }
    };
    const activeTenantId = getCurrentUserSession()?.tenantId;
    const template = defaults[type];
    if (!template) {
      throw new AccountingError({ message: 'Unknown core account type.', arabicMessage: 'نوع الحساب الأساسي غير معروف.', module: 'ACCOUNTING' });
    }
    if (!activeTenantId) {
      if (!(db as any)?.accounts?.where) return template.id;
      throw new AccountingError({
        message: 'Trusted tenant context is required to resolve a core account.',
        arabicMessage: 'يلزم سياق مؤسسة موثوق لتحديد الحساب الأساسي.',
        module: 'ACCOUNTING'
      });
    }

    const accountsTable = tx?.table ? tx.table('accounts') : (db as any)?.accounts;
    if (!accountsTable?.where) {
      if (!tx) return `${activeTenantId}::${template.id}`;
      throw new AccountingError({
        message: 'Transaction-scoped accounts table is unavailable.',
        arabicMessage: 'جدول الحسابات غير متاح داخل المعاملة الحالية.',
        module: 'ACCOUNTING',
        metadata: { tenantId: activeTenantId }
      });
    }

    const tenantAccounts = await accountsTable.where('tenantId').equals(activeTenantId).toArray();
    let configuredId: string | undefined;
    try {
      const setting = configurationService.getSync<any>(`ACCOUNT_${type}`);
      const value = typeof setting === 'string' ? setting : setting?.value;
      if (typeof value === 'string' && value.trim()) configuredId = value.trim();
    } catch (error) {
      console.warn(`Error fetching ACCOUNT_${type} from configurationService:`, error);
    }

    const scopedId = `${activeTenantId}::${template.id}`;
    const candidates = tenantAccounts.filter((account: any) =>
      account?.id === scopedId ||
      account?.id === template.id ||
      String(account?.code || '').trim() === template.code ||
      (configuredId !== undefined && account?.id === configuredId)
    );

    if (candidates.length !== 1) {
      throw new AccountingError({
        message: candidates.length === 0
          ? 'Tenant core account is missing or its configured mapping is invalid.'
          : 'Multiple tenant accounts match the same core account template.',
        arabicMessage: candidates.length === 0
          ? 'الحساب الأساسي المطلوب غير موجود أو أن ربطه المحدد غير صالح.'
          : 'يوجد أكثر من حساب مطابق لقالب الحساب الأساسي؛ تم إيقاف الترحيل.',
        module: 'ACCOUNTING',
        metadata: { tenantId: activeTenantId, coreAccountType: type, matchingAccountCount: candidates.length }
      });
    }

    const account = candidates[0];
    if (configuredId && account?.id !== configuredId) {
      throw new AccountingError({
        message: 'Configured core account conflicts with the tenant account template.',
        arabicMessage: 'الحساب المحدد في الإعدادات يتعارض مع حساب المؤسسة المطابق للقالب.',
        module: 'ACCOUNTING',
        metadata: { tenantId: activeTenantId, coreAccountType: type, configuredAccountId: configuredId, matchedAccountId: account?.id }
      });
    }
    const accountType = String(account?.type ?? account?.account_type ?? '').trim().toUpperCase();
    const balanceType = String(account?.balanceType ?? account?.balance_type ?? '').trim().toUpperCase();
    if (account?.tenantId !== activeTenantId) {
      throw new AccountingError({
        message: 'Cross-tenant core account resolution is forbidden.',
        arabicMessage: 'لا يسمح باستخدام حساب أساسي تابع لمؤسسة أخرى.',
        module: 'ACCOUNTING',
        metadata: { tenantId: activeTenantId, accountId: account?.id }
      });
    }
    if (accountType !== template.accountType ||
        (balanceType && balanceType !== template.balanceType) ||
        account?.isActive === false) {
      throw new AccountingError({
        message: 'CORE_ACCOUNT_TYPE_MISMATCH: Core account type, normal balance, or active state conflicts with its template.',
        arabicMessage: 'نوع الحساب الأساسي أو طبيعته المحاسبية أو حالة تفعيله تتعارض مع القالب المعتمد.',
        module: 'ACCOUNTING',
        metadata: {
          tenantId: activeTenantId, accountId: account?.id, coreAccountType: type,
          expectedType: template.accountType, actualType: accountType,
          expectedBalanceType: template.balanceType, actualBalanceType: balanceType
        }
      });
    }
    return account.id;
  }

  static async seedAccounts() {
    console.log('AccountingEngine.seedAccounts called - now managed via Dexie settings');
  }

  static async generateSalesEntry(sale: Sale, items: InvoiceItem[], costResult?: { totalCost: number; currency?: 'BASE' | 'INVOICE'; itemCosts?: Record<string, number> }, tx?: any): Promise<AccountingEntry> {
    const cashAcc = await this.getCoreAccount('CASH', tx);
    const arAcc = await this.getCoreAccount('RECEIVABLE', tx);
    const revenueAcc = await this.getCoreAccount('SALES_REVENUE', tx);
    const cogsAcc = await this.getCoreAccount('COGS', tx);
    const invAcc = await this.getCoreAccount('INVENTORY', tx);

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

    const tenantId = (sale as any).tenantId;
    const branchId = (sale as any).branchId;

    // Resolve tax payable strictly from the active tenant's own chart of accounts.
    // Missing or ambiguous configuration fails closed; no global/default account is allowed.
    const taxPayableAccount = taxAmount.greaterThan(0)
      ? await this.resolveTenantTaxPayableAccount(tenantId, tx)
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

  private static async resolveTenantTaxPayableAccount(tenantId?: string, tx?: any): Promise<{ id: string }> {
    if (!tenantId || !tenantId.trim()) {
      throw new AccountingError({
        message: 'Trusted tenant context is required to resolve the tax payable account.',
        arabicMessage: 'يلزم سياق مؤسسة موثوق لتحديد حساب الضريبة المستحقة.',
        module: 'ACCOUNTING'
      });
    }

    const accountsTable = tx?.table ? tx.table('accounts') : db.accounts;
    const trustedTenantId = getCurrentUserSession()?.tenantId;
    if (!trustedTenantId || trustedTenantId !== tenantId) {
      throw new AccountingError({
        message: 'Trusted tenant context does not match the tax account tenant.',
        arabicMessage: 'سياق المؤسسة الموثوق لا يطابق مؤسسة حساب الضريبة.',
        module: 'ACCOUNTING'
      });
    }
    const tenantAccounts = await accountsTable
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

  static async generatePurchaseEntry(purchase: Purchase, tx?: any): Promise<AccountingEntry> {
    const cashAcc = await this.getCoreAccount('CASH', tx);
    const apAcc = await this.getCoreAccount('PAYABLE', tx);
    const invAcc = await this.getCoreAccount('INVENTORY', tx);

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    // Multi-currency conversion
    const currencyCode = (purchase as any).currencyCode || CurrencyService.getCurrentCurrencyCode();
    const rawTotal = (purchase as any).totalAmount ?? (purchase as any).finalTotal ?? (purchase as any).total ?? 0;
    const { baseAmount } = await CurrencyService.convertToBase(rawTotal, currencyCode, purchase.date || new Date().toISOString());

    const tenantId = (purchase as any).tenantId;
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

  static async generateReturnEntry(sale: Sale, items: InvoiceItem[], costResult?: { totalCost: number; currency?: 'BASE' | 'INVOICE'; itemCosts?: Record<string, number> }, tx?: any): Promise<AccountingEntry> {
    const cashAcc = await this.getCoreAccount('CASH', tx);
    const arAcc = await this.getCoreAccount('RECEIVABLE', tx);
    const revenueAcc = await this.getCoreAccount('SALES_REVENUE', tx);
    const cogsAcc = await this.getCoreAccount('COGS', tx);
    const invAcc = await this.getCoreAccount('INVENTORY', tx);

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    const currencyCode = (sale as any).currencyCode || CurrencyService.getCurrentCurrencyCode();
    const rawTotal = (sale as any).totalAmount ?? (sale as any).finalTotal ?? (sale as any).total ?? 0;
    const { baseAmount } = await CurrencyService.convertToBase(rawTotal, currencyCode, sale.date || new Date().toISOString());

    const tenantId = (sale as any).tenantId;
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

  static async generatePurchaseReturnEntry(purchase: Purchase, tx?: any): Promise<AccountingEntry> {
    const cashAcc = await this.getCoreAccount('CASH', tx);
    const apAcc = await this.getCoreAccount('PAYABLE', tx);
    const invAcc = await this.getCoreAccount('INVENTORY', tx);

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    const currencyCode = (purchase as any).currencyCode || CurrencyService.getCurrentCurrencyCode();
    const rawTotal = (purchase as any).totalAmount ?? (purchase as any).finalTotal ?? (purchase as any).total ?? 0;
    const { baseAmount } = await CurrencyService.convertToBase(rawTotal, currencyCode, purchase.date || new Date().toISOString());

    const tenantId = (purchase as any).tenantId;
    const branchId = (purchase as any).branchId;
    const invoiceRef = purchase.invoiceId || (purchase as any).invoiceNumber || purchase.id;

    // Debit Cash or Payable, Credit Inventory.
    if (purchase.status === 'PAID') {
      lines.push(await this.createLine(entryId, cashAcc, baseAmount, 0, tenantId, branchId));
    } else {
      lines.push(await this.createLine(entryId, apAcc, baseAmount, 0, tenantId, branchId));
    }
    lines.push(await this.createLine(entryId, invAcc, 0, baseAmount, tenantId, branchId));

    this.validateEntryBalance(lines);

    const timestamp = new Date().toISOString();
    return {
      id: entryId,
      entry_id: entryId,
      date: purchase.date || timestamp,
      referenceId: invoiceRef,
      description: `مرتجع مشتريات فاتورة رقم ${invoiceRef}`,
      TotalAmount: baseAmount,
      status: 'Posted',
      sourceId: purchase.id,
      sourceType: 'PURCHASE_RETURN',
      lines,
      tenantId,
      branchId,
      created_at: timestamp,
      lastModified: timestamp,
      timestamp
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
    const trustedTenantId = getCurrentUserSession()?.tenantId;
    const voucherTenantId = params.tenantId || trustedTenantId;
    if (!trustedTenantId || !voucherTenantId || voucherTenantId !== trustedTenantId) {
      throw new AccountingError({
        message: 'Trusted tenant context is required to initialize voucher core accounts.',
        arabicMessage: 'يلزم سياق مؤسسة موثوق لتهيئة حسابات السند.',
        module: 'ACCOUNTING'
      });
    }
    await ensureCoreTenantAccounts(voucherTenantId);

    const cashAcc = await this.getCoreAccount('CASH');
    const bankAcc = await this.getCoreAccount('BANK');
    const arAcc = await this.getCoreAccount('RECEIVABLE');
    const apAcc = await this.getCoreAccount('PAYABLE');

    const lines: JournalLine[] = [];
    const entryId = generateTransactionUuid('JE');

    const fundAcc = params.paymentMethod === 'TRANSFER' ? bankAcc : cashAcc;

    if (params.type === 'RECEIPT') {
      lines.push(await this.createLine(entryId, fundAcc, params.amount, 0, params.tenantId, params.branchId));
      lines.push(await this.createLine(entryId, arAcc, 0, params.amount, params.tenantId, params.branchId));
    } else {
      lines.push(await this.createLine(entryId, apAcc, params.amount, 0, params.tenantId, params.branchId));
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

    const trustedTenantId = getCurrentUserSession()?.tenantId;
    if (trustedTenantId) {
      if (tx && typeof tx.table !== 'function') {
        throw new AccountingError({
          message: 'Invoice posting requires a valid transaction context.',
          arabicMessage: 'ترحيل الفاتورة يتطلب سياق معاملة صالحاً.',
          module: 'ACCOUNTING'
        });
      }
      if ((invoice as any).tenantId !== trustedTenantId) {
        throw new AccountingError({
          message: 'Trusted tenant context does not match the invoice tenant.',
          arabicMessage: 'سياق المؤسسة الموثوق لا يطابق مؤسسة الفاتورة.',
          module: 'ACCOUNTING'
        });
      }
      await ensureCoreTenantAccounts(trustedTenantId, tx);
    }

    let entry: AccountingEntry | AccountingEntry[];

    if (type === 'SALE') {
      const saleObj = invoice as Sale;

      if (isReturn) {
        entry = tx?.table
          ? await this.generateReturnEntry(saleObj, saleObj.items || [], costResult, tx)
          : await this.generateReturnEntry(saleObj, saleObj.items || [], costResult);
      } else {
        entry = tx?.table
          ? await this.generateSalesEntry(saleObj, saleObj.items || [], costResult, tx)
          : await this.generateSalesEntry(saleObj, saleObj.items || [], costResult);
      }
    } else {
      const purchaseObj = invoice as Purchase;

      if (isReturn) {
        entry = tx?.table
          ? await this.generatePurchaseReturnEntry(purchaseObj, tx)
          : await this.generatePurchaseReturnEntry(purchaseObj);
      } else {
        entry = tx?.table
          ? await this.generatePurchaseEntry(purchaseObj, tx)
          : await this.generatePurchaseEntry(purchaseObj);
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
    const activeTenantId = getCurrentUserSession()?.tenantId;
    let resolvedAccountName: string | undefined;
    const lookupTenantId = tenantId || activeTenantId;
    if (lookupTenantId && activeTenantId === lookupTenantId) {
      const tenantAccounts = await db.getAccounts();
      const canonicalId = safeAccId.includes('::') ? safeAccId.slice(safeAccId.lastIndexOf('::') + 2) : safeAccId;
      const account = tenantAccounts.find((candidate: any) =>
        candidate?.tenantId === lookupTenantId &&
        (candidate.id === safeAccId || candidate.id === canonicalId ||
          candidate.code === canonicalId || (candidate.code && `ACC-${candidate.code}` === canonicalId))
      );
      resolvedAccountName = account?.name || account?.account_name || account?.accountName;
    }

    return {
      id,
      lineId: id,
      entryId,
      entry_id: entryId,
      accountId: safeAccId,
      account_id: safeAccId,
      accountName: resolvedAccountName || 'حساب محلي',
      debit,
      credit,
      type: debit > 0 ? 'DEBIT' : 'CREDIT',
      amount: debit > 0 ? debit : credit,
      tenantId,
      branchId
    };
  }
}
