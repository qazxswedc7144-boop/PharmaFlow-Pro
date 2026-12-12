// src/features/reports/services/enterpriseReportingService.ts
// Enterprise Reporting Client Service with Cloud Authoritative & Offline Fallback Support

import { ReportEngine } from '@/services/reports/reportEngine';
import { ExportService } from '@/services/data/exportService';
import { db } from '@/core/db';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { getReportBranchScope, matchesReportBranch } from '@features/reports/utils/reportBranchScope';
import { accountingService } from '@features/accounting/services/accountingService';

export type ReportType =
  | 'balance-sheet'
  | 'profit-loss'
  | 'trial-balance'
  | 'general-ledger'
  | 'account-movement'
  | 'inventory-valuation'
  | 'customer-balances'
  | 'supplier-balances'
  | 'tax-report'
  | 'cash-flow'
  | 'aging-customer'
  | 'aging-supplier'
  | 'aging-reports-customer'
  | 'aging-reports-supplier'
  | 'tax-reports'
  | 'branch-consolidation'
  | 'dashboard-kpis'
  | 'remaining-stock'
  | 'expiry-items'
  | 'item-sales-movement'
  | 'audit-trail';

export type ExportFormat = 'PDF' | 'EXCEL' | 'CSV' | 'PRINT';

export const REPORT_SEARCH_DEBOUNCE_MS = 350;

export const isValidReportDateRange = (startDate: string, endDate: string): boolean =>
  !startDate || !endDate || startDate <= endDate;

export const filterReportRows = <T>(rows: T[], searchTerm: string): T[] => {
  const term = searchTerm.trim().toLocaleLowerCase();
  if (!term) return rows;
  return rows.filter(row => {
    try {
      return JSON.stringify(row).toLocaleLowerCase().includes(term);
    } catch {
      return false;
    }
  });
};

export const scheduleDebouncedReportSearch = (callback: () => void, delay = REPORT_SEARCH_DEBOUNCE_MS): (() => void) => {
  const timer = setTimeout(callback, delay);
  return () => clearTimeout(timer);
};

export type ReportingSyncTag =
  | 'CLOUD_AUTHORITATIVE'
  | 'SYNCED'
  | 'LOCAL_UNSYNCED'
  | 'PARTIALLY_SYNCED'
  | 'CONFLICTED'
  | 'LOCAL_OFFLINE';

export interface ReportSyncMetadata {
  overallState: ReportingSyncTag;
  hasUnsyncedData: boolean;
  hasConflictedData: boolean;
  syncWarningArabic?: string;
  syncWarningEnglish?: string;
  authoritativeRecordsCount: number;
  syncedRecordsCount: number;
  unsyncedRecordsCount: number;
  conflictedRecordsCount: number;
  asOfServerTimestamp: number;
  source?: 'ENTERPRISE_CORE' | 'LOCAL_CACHE';
  freshnessSeconds?: number;
}

export interface ClientReportFilterParams {
  startDate?: string;
  endDate?: string;
  asOfDate?: string;
  branchId?: string | null;
  tenantId?: string;
  search?: string;
  bypassCache?: boolean;
  accountingBasis?: 'accrual' | 'cash';
  dataVersion?: string | number;
  branchName?: string;
  currency?: string;
}

export interface EnterpriseReportResponse<T = any> {
  success: boolean;
  reportType: string;
  data: T | null;
  syncMetadata: ReportSyncMetadata;
  generatedAt: string;
  executionTimeMs?: number;
  source: 'ENTERPRISE_SERVER' | 'LOCAL_OFFLINE';
  error?: string;
}


interface ReportPdfTable {
  columns: string[];
  rows: any[][];
  summaryRows?: Array<[string, string]>;
}

const pdfRecords = (data: any, containers: string[] = ["rows", "items", "records", "details", "entries", "transactions"]): any[] => {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const key of containers) if (Array.isArray(data[key])) return data[key];
  return [];
};

const pdfValue = (row: any, field: string): string => {
  const value = row?.[field];
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
};

const mapPdfFields = (
  data: any,
  fields: string[],
  labels: string[],
  containers?: string[],
  summaryFields: string[] = []
): ReportPdfTable => {
  const records = pdfRecords(data, containers);
  if (records.length) return { columns: labels, rows: records.map(row => fields.map(field => pdfValue(row, field))) };
  const source = data && typeof data === "object" ? data : {};
  const keys = summaryFields.filter(key => Object.prototype.hasOwnProperty.call(source, key));
  return {
    columns: ["البند", "القيمة"],
    rows: keys.map(key => [key, pdfValue(source, key)]),
    summaryRows: keys.slice(0, 8).map(key => [key, pdfValue(source, key)])
  };
};

const mapFinancialSummary = (data: any, definitions: Array<[string, string[], boolean?]>): ReportPdfTable => {
  const source = data && typeof data === "object" ? data : {};
  const rows: any[][] = [];
  for (const [label, aliases, nullish] of definitions) {
    const present = aliases.filter(key => Object.prototype.hasOwnProperty.call(source, key) && source[key] !== null && source[key] !== undefined);
    const selected = nullish ? present[0] : (present.find(key => Boolean(source[key])) || present[0]);
    if (selected) rows.push([label, pdfValue(source, selected)]);
  }
  return { columns: ["البند", "القيمة"], rows };
};

/**
 * Shared presentation model for the financial summary screen and PDF.
 * The PDF mapper consumes these display values and does not implement a
 * separate accounting calculation path.
 */
export function getFinancialReportDisplayValues(
  reportType: 'profit-loss',
  data: any
): { revenue: number; cogs: number; grossProfit: number; expenses: number; netProfit: number };
export function getFinancialReportDisplayValues(
  reportType: 'balance-sheet',
  data: any
): { assets: number; liabilities: number; equity: number };
export function getFinancialReportDisplayValues(
  reportType: 'profit-loss' | 'balance-sheet',
  data: any
) {
  if (reportType === 'profit-loss') {
    const revenue = Number(data?.revenue || data?.totalRevenue || 0);
    const cogs = Number(data?.cogs || data?.costOfGoodsSold || 0);
    const grossProfit = Number(data?.grossProfit ?? (revenue - cogs));
    const expenses = Number(data?.expenses || data?.operatingExpenses || 0);
    const netProfit = Number(data?.netProfit ?? (grossProfit - expenses));
    return { revenue, cogs, grossProfit, expenses, netProfit };
  }
  const assets = Number(data?.assets || data?.totalAssets || 0);
  const liabilities = Number(data?.liabilities || data?.totalLiabilities || 0);
  const equity = Number(data?.equity || data?.totalEquity || (assets - liabilities));
  return { assets, liabilities, equity };
}

const REPORT_PDF_MAPPERS: Record<ReportType, (data: any) => ReportPdfTable> = {
  "trial-balance": data => mapPdfFields(data,
    ["code","name","type","endingDebit","endingCredit"],
    ["رمز الحساب","اسم الحساب","النوع","مدين منتهي","دائن منتهي"],
    ["accounts","rows","items"]),
  "profit-loss": data => {
    const view = getFinancialReportDisplayValues("profit-loss", data);
    return mapFinancialSummary(view, [
      ["إجمالي الإيرادات",["revenue"]],
      ["تكلفة المبيعات",["cogs"]],
      ["مجمل الربح",["grossProfit"],true],
      ["المصاريف التشغيلية",["expenses"]],
      ["صافي الربح",["netProfit"],true]
    ]);
  },
  "balance-sheet": data => {
    const view = getFinancialReportDisplayValues("balance-sheet", data);
    return mapFinancialSummary(view, [
      ["إجمالي الأصول",["assets"]],
      ["إجمالي الالتزامات",["liabilities"]],
      ["حقوق الملكية",["equity"],true]
    ]);
  },
  "cash-flow": data => mapPdfFields(data,
    ["date","category","description","amount","balance"],["التاريخ","التصنيف","البيان","القيمة","الرصيد"],
    ["rows","items","records"]),
  "general-ledger": data => mapPdfFields(data,
    ["date","entryNumber","accountCode","accountName","description","debit","credit","balance"],
    ["التاريخ","رقم القيد","رمز الحساب","اسم الحساب","البيان","مدين","دائن","الرصيد"],
    ["rows","items","records"]),
  "account-movement": data => mapPdfFields(data,
    ["date","entryNumber","accountCode","accountName","description","debit","credit","balance"],
    ["التاريخ","رقم القيد","رمز الحساب","اسم الحساب","البيان","مدين","دائن","الرصيد"],
    ["rows","items","records"]),
  "inventory-valuation": data => mapPdfFields(data,
    ["id","productName","name","barcode","stockQuantity","unitCost"],
    ["المعرف","اسم الصنف","الصنف","الباركود","الكمية","تكلفة الوحدة"],
    ["rows","items","records"]),
  "customer-balances": data => mapPdfFields(data,
    ["id","name","customerName","balance","totalSales","paidAmount"],
    ["المعرف","الاسم","العميل","الرصيد","إجمالي المبيعات","المسدّد"],
    ["rows","items","records"]),
  "supplier-balances": data => mapPdfFields(data,
    ["id","name","supplierName","balance","totalPurchases","paidAmount"],
    ["المعرف","الاسم","المورد","الرصيد","إجمالي المشتريات","المدفوع"],
    ["rows","items","records"]),
  "tax-report": data => mapPdfFields(data,
    ["id","taxType","description","taxableAmount","taxRate","taxAmount"],
    ["المعرف","نوع الضريبة","البيان","الوعاء الضريبي","النسبة","قيمة الضريبة"],
    ["rows","items","records"]),
  "tax-reports": data => mapPdfFields(data,
    ["id","taxType","description","taxableAmount","taxRate","taxAmount"],
    ["المعرف","نوع الضريبة","البيان","الوعاء الضريبي","النسبة","قيمة الضريبة"],
    ["rows","items","records"]),
  "aging-customer": data => mapPdfFields(data,
    ["id","name","customerName","0-30","31-60","61-90","90+"],
    ["المعرف","الاسم","العميل","0-30","31-60","61-90","90+"],
    ["rows","items","records"]),
  "aging-supplier": data => mapPdfFields(data,
    ["id","name","supplierName","0-30","31-60","61-90","90+"],
    ["المعرف","الاسم","المورد","0-30","31-60","61-90","90+"],
    ["rows","items","records"]),
  "aging-reports-customer": data => mapPdfFields(data,
    ["id","name","customerName","0-30","31-60","61-90","90+"],
    ["المعرف","الاسم","العميل","0-30","31-60","61-90","90+"],
    ["rows","items","records"]),
  "aging-reports-supplier": data => mapPdfFields(data,
    ["id","name","supplierName","0-30","31-60","61-90","90+"],
    ["المعرف","الاسم","المورد","0-30","31-60","61-90","90+"],
    ["rows","items","records"]),
  "branch-consolidation": data => mapPdfFields(data,
    ["branchName","name","revenue","expenses","assets","liabilities"],
    ["الفرع","الاسم","الإيرادات","المصروفات","الأصول","الالتزامات"],["rows","items","records"]),
  "dashboard-kpis": data => mapPdfFields(data,
    ["label","name","value","change"],["المؤشر","الاسم","القيمة","التغير"],["rows","items","records"]),
  "remaining-stock": data => mapPdfFields(data,
    ["id","name","code","category","stock","minStock"],
    ["المعرف","الصنف","الرمز","الفئة","المخزون","الحد الأدنى"],["rows","items","records"]),
  "expiry-items": data => mapPdfFields(data,
    ["id","name","barcode","expiryDate","daysRemaining","stock"],
    ["المعرف","الصنف","الباركود","تاريخ الانتهاء","الأيام المتبقية","الكمية"],["rows","items","records"]),
  "item-sales-movement": data => mapPdfFields(data,
    ["id","name","quantitySold","totalSales","estimatedProfit","marginPct"],
    ["المعرف","الصنف","الكمية المباعة","إجمالي المبيعات","الربح التقديري","هامش الربح"],["rows","items","records"]),
  "audit-trail": data => mapPdfFields(data,
    ["id","date","timestamp","userName","action","entity"],
    ["المعرف","التاريخ","الوقت","المستخدم","العملية","الكيان"],["rows","items","records"])
};

const filterPdfTable = (table: ReportPdfTable, search?: string): ReportPdfTable => {
  const term = String(search || '').trim().toLocaleLowerCase();
  if (!term) return table;
  return {
    ...table,
    rows: table.rows.filter(row => row.some(value => String(value ?? '').toLocaleLowerCase().includes(term))),
    summaryRows: []
  };
};

const downloadReportBlob = (blob: Blob, filename: string): void => {
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => window.URL.revokeObjectURL(url), 1000);
};

export class EnterpriseReportingService {
  private static preparedPdf: { key: string; file: File } | null = null;
  private static pdfGenerationToken = 0;

  private static getPdfCacheKey(reportType: ReportType, filters: ClientReportFilterParams): string {
    const auth = this.getAuthContext();
    return JSON.stringify([auth.tenantId, filters.branchId || null, reportType, filters.startDate || '', filters.endDate || '', filters.accountingBasis || 'accrual', filters.search || '', filters.dataVersion ?? '']);
  }

  public static invalidatePreparedPdf(): void {
    this.pdfGenerationToken += 1;
    this.preparedPdf = null;
  }

  public static async buildReportPdfFile(reportType: ReportType, title: string, data: any, filters: ClientReportFilterParams): Promise<File> {
    const key = this.getPdfCacheKey(reportType, filters);
    this.invalidatePreparedPdf();
    const token = this.pdfGenerationToken;
    const table = filterPdfTable(REPORT_PDF_MAPPERS[reportType](data), filters.search);
    const filename = 'Financial_' + reportType + '_' + (filters.startDate || 'start') + '_to_' + (filters.endDate || 'end');
    const file = await ExportService.createPDFFile(title, table.columns, table.rows, filename, {
      startDate: filters.startDate, endDate: filters.endDate, branchName: filters.branchName,
      currency: filters.currency, summaryRows: table.summaryRows
    });
    if (token === this.pdfGenerationToken) this.preparedPdf = { key, file };
    return file;
  }

  public static shareReportPDF(reportType: ReportType, title: string, filters: ClientReportFilterParams) {
    const key = this.getPdfCacheKey(reportType, filters);
    const prepared = this.preparedPdf;
    if (!prepared || prepared.key !== key) throw new Error('PDF_NOT_PREPARED_FOR_CURRENT_REPORT_FILTERS');
    return ExportService.sharePDFFile(prepared.file, title);
  }
  private static getApiUrl(endpoint: string): string {
    const base = typeof window !== 'undefined' ? '' : 'http://localhost:3000';
    return `${base}/api/reports${endpoint}`;
  }

  /**
   * Retrieves active tenant and auth headers for reporting requests
   */
  private static getAuthContext() {
    const session = TokenProvider.getCurrentSession();
    const user = session.user;
    const token = TokenProvider.getAccessToken() || '';

    const tenantId = session.tenantId || user?.tenant_id || user?.tenantId || 'DEFAULT_PHARMA_TENANT';
    const userId = user?.id || user?.user_id || 'admin';
    const userRole = user?.Role || user?.role || 'ADMIN';

    return {
      tenantId,
      userId,
      userRole,
      token
    };
  }

  /**
   * Builds an enterprise financial report, preferring the authoritative backend engine
   * with seamless local fallback to client Dexie / IndexedDB if offline or server is unavailable.
   */
  public static async fetchReport(reportType: ReportType, filters: ClientReportFilterParams): Promise<EnterpriseReportResponse> {
    const startTime = Date.now();
    const localOnly: ReportType[] = ['remaining-stock','expiry-items','item-sales-movement','aging-customer','aging-supplier','aging-reports-customer','aging-reports-supplier'];
    const failed = (error: string): EnterpriseReportResponse => ({
      success:false, reportType, data:null,
      syncMetadata:{overallState:'CONFLICTED',hasUnsyncedData:false,hasConflictedData:false,authoritativeRecordsCount:0,syncedRecordsCount:0,unsyncedRecordsCount:0,conflictedRecordsCount:0,asOfServerTimestamp:Date.now(),source:'ENTERPRISE_CORE'},
      generatedAt:new Date().toISOString(),executionTimeMs:Date.now()-startTime,source:'ENTERPRISE_SERVER',error
    });
    if(localOnly.includes(reportType)){
      const alias:Record<string,ReportType>={'aging-reports-customer':'aging-customer','aging-reports-supplier':'aging-supplier'};
      const data=await this.buildLocalFallbackReport(alias[reportType]||reportType,filters);
      return {success:true,reportType,data,syncMetadata:{overallState:'LOCAL_OFFLINE',hasUnsyncedData:true,hasConflictedData:false,syncWarningArabic:'هذا التقرير محلي حالياً ولا يتوفر له مسار خادمي مخصص.',authoritativeRecordsCount:0,syncedRecordsCount:0,unsyncedRecordsCount:1,conflictedRecordsCount:0,asOfServerTimestamp:Date.now(),source:'LOCAL_CACHE',freshnessSeconds:0},generatedAt:new Date().toISOString(),executionTimeMs:Date.now()-startTime,source:'LOCAL_OFFLINE'};
    }
    const routes:Partial<Record<ReportType,string>>={'balance-sheet':'/balance-sheet','profit-loss':'/profit-loss','trial-balance':'/trial-balance','general-ledger':'/general-ledger','account-movement':'/general-ledger','inventory-valuation':'/inventory-valuation','customer-balances':'/customers','supplier-balances':'/suppliers','tax-report':'/tax','tax-reports':'/tax','cash-flow':'/cash-flow','audit-trail':'/audit-logs'};
    const endpoint=routes[reportType];
    if(!endpoint)return failed('لا يوجد مسار خادمي معتمد لهذا النوع من التقارير.');
    const params=new URLSearchParams();
    if(filters.startDate)params.set('startDate',filters.startDate);
    if(filters.endDate)params.set('endDate',filters.endDate);
    if(filters.asOfDate||filters.endDate)params.set('asOfDate',filters.asOfDate||filters.endDate!);
    if(filters.search)params.set('search',filters.search);
    if(filters.accountingBasis)params.set('accountingBasis',filters.accountingBasis);
    if(filters.bypassCache!==undefined)params.set('bypassCache',String(filters.bypassCache));
    if(filters.branchId&&filters.branchId!=='all')params.set('branchId',filters.branchId);
    const query=params.toString();
    try{
      const json=await unifiedTransport.get<any>(this.getApiUrl(endpoint)+(query?'?'+query:''));
      if(json?.success&&json.data!==undefined)return {success:true,reportType,data:json.data,syncMetadata:json.syncMetadata||{overallState:'CLOUD_AUTHORITATIVE',hasUnsyncedData:false,hasConflictedData:false,authoritativeRecordsCount:0,syncedRecordsCount:0,unsyncedRecordsCount:0,conflictedRecordsCount:0,asOfServerTimestamp:Date.now(),source:'ENTERPRISE_CORE',freshnessSeconds:0},generatedAt:json.generatedAt||new Date().toISOString(),executionTimeMs:json.executionTimeMs||(Date.now()-startTime),source:'ENTERPRISE_SERVER'};
      return failed(json?.message||json?.error||'لم يتمكن الخادم من إنشاء التقرير المطلوب.');
    }catch(err:any){
      const status=typeof err?.status==='number'?err.status:undefined;
      if(status!==undefined)return failed(status===403?'لا توجد صلاحية لعرض هذا التقرير أو الفرع.':status===401?'انتهت صلاحية الجلسة؛ يرجى تسجيل الدخول مجدداً.':`تعذر إنشاء التقرير؛ أعاد الخادم HTTP ${status}.`);
      const offline=(typeof navigator!=='undefined'&&navigator.onLine===false)||err?.code==='NETWORK_OFFLINE'||err?.code==='UNKNOWN_NETWORK_ERROR'||err?.code==='ECONNREFUSED'||err?.name==='TypeError';
      if(!offline)return failed('تعذر الاتصال بخادم التقارير بسبب خطأ غير متوقع.');
      console.warn('[EnterpriseReportingService] Network unavailable; using local report fallback:',err);
    }
    const data=await this.buildLocalFallbackReport(reportType,filters);
    return {success:true,reportType,data,syncMetadata:{overallState:'LOCAL_OFFLINE',hasUnsyncedData:true,hasConflictedData:false,syncWarningArabic:'يعمل التقرير حالياً بالوضع المحلي غير المتزامن بسبب انقطاع الاتصال بالخادم.',authoritativeRecordsCount:0,syncedRecordsCount:0,unsyncedRecordsCount:1,conflictedRecordsCount:0,asOfServerTimestamp:Date.now(),source:'LOCAL_CACHE',freshnessSeconds:0},generatedAt:new Date().toISOString(),executionTimeMs:Date.now()-startTime,source:'LOCAL_OFFLINE'};
  }

  /**
   * Local Client-Side Calculation Fallback
   */
  private static async buildLocalFallbackReport(
    reportType: ReportType,
    filters: ClientReportFilterParams
  ): Promise<any> {
    const startDate = filters.startDate || '2020-01-01';
    const endDate = filters.endDate || new Date().toISOString().substring(0, 10);
    const scope = getReportBranchScope(filters.branchId);

    try {
      switch (reportType) {
        case 'trial-balance':
          return await ReportEngine.getTrialBalance(startDate, endDate);
        case 'profit-loss':
          return await ReportEngine.getProfitLoss(startDate, endDate);
        case 'balance-sheet':
          return await ReportEngine.getBalanceSheet(endDate);
        case 'cash-flow':
          return await ReportEngine.getCashFlow(startDate, endDate);
        case 'general-ledger':
        case 'account-movement':
          return await ReportEngine.getAccountMovement(startDate, endDate);
        case 'inventory-valuation':
          try {
            return await ReportEngine.getInventoryValue();
          } catch {
            return { totalCost: 0, totalRetail: 0, itemCount: 0, estimatedProfit: 0 };
          }
        case 'remaining-stock': {
          try {
            const products = (await db.getProducts()).filter((p: any) => matchesReportBranch((p as any).branchId || (p as any).BranchID, scope));
            return products.map((p: any) => ({
              id: p.id,
              name: p.name,
              code: p.barcode || 'N/A',
              category: p.categoryName || 'عام',
              stock: Number(p.stock ?? p.StockQuantity ?? 0),
              minStock: Number(p.MinStockLevel ?? p.minStock ?? 5),
              costPrice: Number(p.CostPrice ?? p.LastPurchasePrice ?? 0),
              salePrice: Number(p.price ?? 0),
              status: Number(p.stock ?? p.StockQuantity ?? 0) <= 0 ? 'نفد المخزون' : (Number(p.stock ?? p.StockQuantity ?? 0) <= Number(p.MinStockLevel ?? 5) ? 'منخفض' : 'متوفر')
            }));
          } catch {
            return [];
          }
        }
        case 'expiry-items': {
          try {
            const products = (await db.getProducts()).filter((p: any) => matchesReportBranch((p as any).branchId || (p as any).BranchID, scope));
            const today = new Date();
            return products
              .filter((p: any) => p.expiryDate || p.ExpiryDate)
              .map((p: any) => {
                const exp = new Date(p.expiryDate || p.ExpiryDate);
                const diffDays = Math.ceil((exp.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
                return {
                  id: p.id,
                  name: p.name,
                  barcode: p.barcode || 'N/A',
                  expiryDate: (p.expiryDate || p.ExpiryDate || '').substring(0, 10),
                  daysRemaining: diffDays,
                  stock: Number(p.stock ?? p.StockQuantity ?? 0),
                  cost: Number(p.CostPrice ?? p.LastPurchasePrice ?? 0),
                  status: diffDays < 0 ? 'منتهي' : (diffDays <= 90 ? 'قريب الانتهاء' : 'صالح')
                };
              })
              .sort((a: any, b: any) => a.daysRemaining - b.daysRemaining);
          } catch {
            return [];
          }
        }
        case 'item-sales-movement': {
          try {
            const sales = (await db.invoices.where('type').equals('SALE').toArray()).filter((s: any) => matchesReportBranch((s as any).branchId || (s as any).BranchID, scope));
            const itemMap: Record<string, { name: string; qty: number; totalSales: number; profit: number }> = {};
            
            sales.forEach((s: any) => {
              const d = s.date || s.Date || '';
              if (startDate && d < startDate) return;
              if (endDate && d > endDate) return;

              (s.items || []).forEach((it: any) => {
                const key = it.productId || it.id || it.name;
                if (!itemMap[key]) {
                  itemMap[key] = { name: it.name || 'صنف', qty: 0, totalSales: 0, profit: 0 };
                }
                const itemQty = Number(it.quantity || it.qty || 1);
                const lineTotal = Number(it.total || (it.price * itemQty) || 0);
                const lineCost = Number(it.costPrice || 0) * itemQty;
                itemMap[key].qty += itemQty;
                itemMap[key].totalSales += lineTotal;
                itemMap[key].profit += (lineTotal - lineCost);
              });
            });

            return Object.entries(itemMap).map(([id, info]) => ({
              id,
              name: info.name,
              quantitySold: info.qty,
              totalSales: info.totalSales,
              estimatedProfit: info.profit,
              marginPct: info.totalSales > 0 ? (info.profit / info.totalSales) * 100 : 0
            })).sort((a, b) => b.totalSales - a.totalSales);
          } catch {
            return [];
          }
        }
        case 'customer-balances':
          try {
            return await ReportEngine.getCustomerBalances();
          } catch {
            return [];
          }
        case 'supplier-balances':
          try {
            return await ReportEngine.getSupplierBalances();
          } catch {
            return [];
          }
        case 'aging-customer':
          try {
            return await accountingService.getAgingReport('CUSTOMER', scope.branchId);
          } catch {
            return { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0, total: 0, details: [] };
          }
        case 'aging-supplier':
          try {
            return await accountingService.getAgingReport('SUPPLIER', scope.branchId);
          } catch {
            return { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0, total: 0, details: [] };
          }
        case 'tax-report':
          return await ReportEngine.getTaxReport(startDate, endDate);
        case 'audit-trail':
          return await ReportEngine.getAuditSummary(startDate, endDate, 300);
        default:
          return await ReportEngine.getTrialBalance(startDate, endDate);
      }
    } catch (e) {
      console.warn('[EnterpriseReportingService] Local fallback calculation error:', e);
      return [];
    }
  }

  /**
   * Retrieves available branches for consolidation filtering
   */
  public static async fetchBranches(): Promise<{ id:string; name:string; code?:string }[]> {
    try {
      const json=await unifiedTransport.get<any>(this.getApiUrl('/branches'));
      if(json?.success&&Array.isArray(json.data))return json.data;
    } catch(e) { console.warn('[EnterpriseReportingService] Failed to load authorized server branches:',e); }
    return [];
  }

  /**
   * Clear cache on the enterprise reporting engine
   */
  public static async clearCache(): Promise<boolean> {
    try {
      const json = await unifiedTransport.post<any>(this.getApiUrl('/cache/clear'), {});
      return !!json;
    } catch (e) {
      console.error('[EnterpriseReportingService] Cache clear error:', e);
      return false;
    }
  }

  /**
   * Unified Export Handler (Server-side or Client fallback)
   */
  public static async exportReport(
    format: ExportFormat,
    reportType: ReportType,
    reportTitle: string,
    data: any,
    filters: ClientReportFilterParams
  ): Promise<void> {
    const fileName = 'Financial_' + reportType + '_' + (filters.startDate || 'start') + '_to_' + (filters.endDate || 'end');
    const normalizedType = reportType === 'tax-reports' ? 'tax-report' : reportType === 'account-movement' ? 'general-ledger' : reportType;
    const table = filterPdfTable(REPORT_PDF_MAPPERS[reportType](data), filters.search);
    const rowsAsObjects = table.rows.map(row => Object.fromEntries(table.columns.map((column,index) => [column,row[index] ?? ''])));

    try {
      const response = await unifiedTransport.request<Response>({
        url: this.getApiUrl('/export'),
        method: 'POST',
        raw: true,
        body: {
          reportType: normalizedType,
          format,
          filters: {
            branchId: filters.branchId || null,
            startDate: filters.startDate,
            endDate: filters.endDate
          },
          customTitle: reportTitle
        }
      });
      if (!response.ok) {
        const status = response.status;
        const error: any = new Error(status === 403 ? 'لا توجد صلاحية لتصدير هذا التقرير.' :
          status === 401 ? 'انتهت صلاحية الجلسة؛ يرجى تسجيل الدخول مجدداً.' :
          'رفض الخادم تصدير التقرير (HTTP ' + status + ').');
        error.status = status;
        throw error;
      }
      const blob = await response.blob();
      const contentType = response.headers?.get('content-type')?.toLowerCase() || blob.type.toLowerCase();

      if (format === 'PDF') {
        const signature = new TextDecoder().decode(await blob.slice(0, 5).arrayBuffer());
        if (contentType.includes('application/pdf') && signature === '%PDF-') {
          downloadReportBlob(new File([blob], fileName + '.pdf', { type: 'application/pdf' }), fileName + '.pdf');
          return;
        }
        // HTML/text or an invalid PDF is never downloaded with a .pdf suffix.
        console.warn('[EnterpriseReportingService] Server did not return a valid binary PDF; using the local PDF engine.');
      } else if (format === 'EXCEL') {
        const signature = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
        const isZipContainer = signature[0] === 0x50 && signature[1] === 0x4B &&
          ((signature[2] === 0x03 && signature[3] === 0x04) || (signature[2] === 0x05 && signature[3] === 0x06));
        if (contentType.includes('spreadsheetml.sheet') && isZipContainer) {
          downloadReportBlob(blob, fileName + '.xlsx');
          return;
        }
        const excelText = (await blob.slice(0, 256).text()).trimStart();
        const isBiffWorkbook = signature[0] === 0xD0 && signature[1] === 0xCF && signature[2] === 0x11 && signature[3] === 0xE0;
        const isSpreadsheetXml = excelText.startsWith('<?xml') || excelText.startsWith('<Workbook');
        if (contentType.includes('application/vnd.ms-excel') && (isBiffWorkbook || isSpreadsheetXml)) {
          downloadReportBlob(blob, fileName + '.xls');
          return;
        }
        console.warn('[EnterpriseReportingService] Server Excel bytes did not match a supported XLS/XLSX format; using the local Spreadsheet XML export.');
      } else if (format === 'CSV') {
        const csvPreview = (await blob.slice(0, 256).text()).trimStart().toLowerCase();
        const isHtml = csvPreview.startsWith('<!doctype html') || csvPreview.startsWith('<html');
        if (contentType.includes('text/csv') && !isHtml) {
          downloadReportBlob(blob, fileName + '.csv');
          return;
        }
        console.warn('[EnterpriseReportingService] Server CSV bytes were not valid CSV content; using the local CSV export.');
      } else if (format === 'PRINT') {
        window.print();
        return;
      }
    } catch (serverErr: any) {
      const status = typeof serverErr?.status === 'number' ? serverErr.status : undefined;
      if (status !== undefined) throw new Error(serverErr.message || 'رفض الخادم تصدير التقرير (HTTP ' + status + ').');
      const offline = (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        serverErr?.code === 'NETWORK_OFFLINE' || serverErr?.code === 'UNKNOWN_NETWORK_ERROR' ||
        serverErr?.code === 'ECONNREFUSED' || serverErr?.name === 'TypeError';
      if (!offline) throw new Error('تعذر تصدير التقرير بسبب خطأ غير متوقع في الاتصال بالخادم.');
      console.warn('[EnterpriseReportingService] Network unavailable; using local export fallback:', serverErr);
    }

    if (format === 'EXCEL') {
      await ExportService.exportToExcel(rowsAsObjects, fileName, table.columns);
    } else if (format === 'CSV') {
      await ExportService.exportToCSV(rowsAsObjects, fileName, table.columns);
    } else if (format === 'PDF') {
      const file = await this.buildReportPdfFile(reportType, reportTitle, data, filters);
      downloadReportBlob(file, file.name);
    } else if (format === 'PRINT') {
      window.print();
    }
  }
}
