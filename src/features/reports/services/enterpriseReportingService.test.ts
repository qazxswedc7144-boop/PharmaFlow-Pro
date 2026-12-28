import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
const m=vi.hoisted(()=>({
 get:vi.fn(),post:vi.fn(),request:vi.fn(),trial:vi.fn(),excel:vi.fn(),pdf:vi.fn(),csv:vi.fn(),createPdf:vi.fn(),sharePdf:vi.fn(),
 products:vi.fn(),sales:vi.fn(),aging:vi.fn(),
 session:{tenantId:'TENANT-A',branchId:'branch-a' as string|null,roles:[] as string[],permissions:[] as string[],user:{id:'user-1',role:'ACCOUNTANT'},isAuthenticated:true}
}));
vi.mock('@/services/reports/reportEngine',()=>({ReportEngine:{getTrialBalance:m.trial,getProfitLoss:vi.fn(),getBalanceSheet:vi.fn(),getCashFlow:vi.fn(),getAccountMovement:vi.fn()}}));
vi.mock('@/services/data/exportService',()=>({ExportService:{exportToExcel:m.excel,exportToCSV:m.csv,exportToPDFFile:m.pdf,createPDFFile:m.createPdf,sharePDFFile:m.sharePdf}}));
vi.mock('@/core/db',()=>({db:{getProducts:m.products,invoices:{where:vi.fn(()=>({equals:vi.fn(()=>({toArray:m.sales}))}))}}}));
vi.mock('@/services/auth/tokenProvider',()=>({TokenProvider:{getCurrentSession:()=>m.session,getAccessToken:()=>'token'}}));
vi.mock('@/shared/network/transport/unifiedTransport',()=>({unifiedTransport:{get:m.get,post:m.post,request:m.request}}));
vi.mock('@features/accounting/services/accountingService',()=>({accountingService:{getAgingReport:m.aging}}));
import { EnterpriseReportingService, getFinancialReportDisplayValues, isValidReportDateRange, filterReportRows, scheduleDebouncedReportSearch, REPORT_SEARCH_DEBOUNCE_MS } from './enterpriseReportingService';


const stubReportDownload = () => {
 const anchor:any={click:vi.fn(),href:'',download:'',style:{}};
 const createObjectURL=vi.fn(()=>'blob:report');
 const revokeObjectURL=vi.fn();
 vi.stubGlobal('window',{URL:{createObjectURL,revokeObjectURL},setTimeout:vi.fn()});
 vi.stubGlobal('document',{createElement:vi.fn(()=>anchor),body:{appendChild:vi.fn(),removeChild:vi.fn()}});
 return {anchor,createObjectURL,revokeObjectURL};
};

describe('EnterpriseReportingService API contract and fail-closed behavior',()=>{
 beforeEach(()=>{
  vi.clearAllMocks();
  vi.stubGlobal('navigator',{onLine:true});
  m.session={tenantId:'TENANT-A',branchId:'branch-a',roles:[],permissions:[],user:{id:'user-1',role:'ACCOUNTANT'},isAuthenticated:true};
  m.trial.mockResolvedValue({accounts:[]});
  m.get.mockResolvedValue({success:true,data:{accounts:[]}});
  m.post.mockResolvedValue({success:true});
  m.products.mockResolvedValue([]);
  m.sales.mockResolvedValue([]);
  m.aging.mockResolvedValue([]);
 });
 afterEach(()=>vi.unstubAllGlobals());

 it('uses real /api/reports endpoints only',async()=>{
  await EnterpriseReportingService.fetchReport('trial-balance',{startDate:'2026-01-01',endDate:'2026-01-31',asOfDate:'2026-01-31',search:'cash',bypassCache:true,branchId:'branch-a'});
  await EnterpriseReportingService.fetchBranches();await EnterpriseReportingService.clearCache();
  expect(m.get.mock.calls[0]?.[0]).toContain('/api/reports/trial-balance?');
  expect(m.get.mock.calls.some(([url])=>String(url).endsWith('/api/reports/branches'))).toBe(true);
  expect(m.post).toHaveBeenCalledWith('http://localhost:3000/api/reports/cache/clear',{});
  const urls=m.get.mock.calls.map(([url])=>url).concat(m.post.mock.calls.map(([url])=>url)).join(' ');
  expect(urls).not.toContain('/api/v1/reports');expect(urls).toContain('branchId=branch-a');
 });
 it('omits all-branches branchId from query parameters',async()=>{await EnterpriseReportingService.fetchReport('trial-balance',{branchId:'all'});expect(m.get.mock.calls[0]?.[0]).not.toContain('branchId=');});
 it('sends format and normalized reportType to export',async()=>{
  vi.stubGlobal('window',{URL:{createObjectURL:vi.fn(()=>'blob:x'),revokeObjectURL:vi.fn()},print:vi.fn()});
  vi.stubGlobal('document',{createElement:()=>({click:vi.fn()}),body:{appendChild:vi.fn(),removeChild:vi.fn()}});
  m.request.mockResolvedValue({ok:true,blob:async()=>new Blob(['x'])});
  await EnterpriseReportingService.exportReport('CSV','account-movement','حركة الحسابات',[],{});
  const cfg=m.request.mock.calls[0]?.[0] as any;expect(cfg.url).toBe('/api/reports/export');expect(cfg.body.format).toBe('CSV');expect(cfg.body.reportType).toBe('general-ledger');expect(cfg.body).not.toHaveProperty('exportFormat');
 });
 it.each([400,401,403,404,500])('fails fetchReport closed for HTTP %s',async status=>{m.get.mockRejectedValue({status});const result=await EnterpriseReportingService.fetchReport('trial-balance',{});expect(result.success).toBe(false);expect(result.data).toBeNull();expect(result.source).toBe('ENTERPRISE_SERVER');expect(result.syncMetadata.overallState).not.toBe('LOCAL_OFFLINE');expect(m.trial).not.toHaveBeenCalled();});
 it.each([400,401,403,404,500])('fails export closed for HTTP %s',async status=>{m.request.mockRejectedValue({status});await expect(EnterpriseReportingService.exportReport('CSV','trial-balance','ميزان المراجعة',[],{})).rejects.toThrow();expect(m.excel).not.toHaveBeenCalled();expect(m.pdf).not.toHaveBeenCalled();});
 it('falls back locally only on a network failure without HTTP status',async()=>{m.get.mockRejectedValue(new TypeError('Failed to fetch'));const result=await EnterpriseReportingService.fetchReport('trial-balance',{});expect(result.success).toBe(true);expect(result.source).toBe('LOCAL_OFFLINE');expect(m.trial).toHaveBeenCalledOnce();});

 it('scopes remaining-stock local fallback to the authenticated branch',async()=>{
  m.products.mockResolvedValue([{id:'a',name:'Branch A item',branchId:'branch-a',stock:4},{id:'b',name:'Branch B item',branchId:'branch-b',stock:9},{id:'unknown',name:'Unscoped item',stock:2}]);
  const result=await EnterpriseReportingService.fetchReport('remaining-stock',{branchId:'branch-a'});
  expect(result.data.map((row:any)=>row.name)).toEqual(['Branch A item']);
 });
 it('scopes expiry-items local fallback to the authenticated branch',async()=>{
  m.products.mockResolvedValue([{id:'a',name:'Branch A expiry',branchId:'branch-a',expiryDate:'2099-01-01',stock:4},{id:'b',name:'Branch B expiry',branchId:'branch-b',expiryDate:'2099-01-01',stock:9},{id:'unknown',name:'Unscoped expiry',expiryDate:'2099-01-01',stock:2}]);
  const result=await EnterpriseReportingService.fetchReport('expiry-items',{branchId:'branch-a'});
  expect(result.data.map((row:any)=>row.name)).toEqual(['Branch A expiry']);
 });
 it('scopes item-sales-movement local fallback to the authenticated branch',async()=>{
  m.sales.mockResolvedValue([
   {id:'a',branchId:'branch-a',date:'2026-01-10',items:[{productId:'product-a',name:'Branch A product',quantity:2,price:10}]},
   {id:'b',branchId:'branch-b',date:'2026-01-10',items:[{productId:'product-b',name:'Branch B product',quantity:3,price:20}]},
   {id:'unknown',date:'2026-01-10',items:[{productId:'unknown',name:'Unscoped product',quantity:1,price:5}]}
  ]);
  const result=await EnterpriseReportingService.fetchReport('item-sales-movement',{branchId:'branch-a'});
  expect(result.data.map((row:any)=>row.name)).toEqual(['Branch A product']);
 });
 it.each(['remaining-stock','aging-customer','item-sales-movement'] as const)('fails closed for %s when the authenticated branchId is absent',async reportType=>{
  m.session={...m.session,branchId:null};
  m.products.mockResolvedValue([{id:'b',name:'Branch B item',branchId:'branch-b',expiryDate:'2099-01-01'}]);
  m.sales.mockResolvedValue([{id:'b',branchId:'branch-b',date:'2026-01-10',items:[{productId:'b',name:'Branch B product',quantity:1,price:10}]}]);
  const result=await EnterpriseReportingService.fetchReport(reportType,{});
  expect(result.success).toBe(true);
  expect(result.data).toEqual([]);
 });
 it('passes the scoped branch to customer and supplier aging reports',async()=>{
  await EnterpriseReportingService.fetchReport('aging-customer',{branchId:'branch-b'});
  await EnterpriseReportingService.fetchReport('aging-supplier',{branchId:'branch-b'});
  expect(m.aging).toHaveBeenNthCalledWith(1,'CUSTOMER','branch-a');
  expect(m.aging).toHaveBeenNthCalledWith(2,'SUPPLIER','branch-a');
 });
});


describe('Enterprise report PDF mapping, cache and binary export contract', () => {
 beforeEach(() => {
  m.createPdf.mockReset().mockResolvedValue({name:'report.pdf',type:'application/pdf'});
  m.sharePdf.mockReset().mockResolvedValue({status:'shared'});
  m.excel.mockReset();m.csv.mockReset();
 });

 it('never saves a server HTML response as PDF and uses the local binary PDF builder', async () => {
  const env=stubReportDownload();
  const localPdf={name:'Financial_trial-balance_start_to_end.pdf',type:'application/pdf'};
  m.createPdf.mockResolvedValue(localPdf);
  m.request.mockResolvedValue({
   ok:true,status:200,
   headers:{get:()=> 'text/html; charset=utf-8'},
   blob:async()=>new Blob(['<html>not a PDF</html>'],{type:'text/html'})
  });
  await EnterpriseReportingService.exportReport('PDF','trial-balance','ميزان المراجعة',[{name:'حساب'}],{});
  expect(m.createPdf).toHaveBeenCalledOnce();
  expect(env.createObjectURL).toHaveBeenCalledWith(localPdf);
  expect(env.anchor.download).toMatch(/\.pdf$/);
 });

 it('uses the dedicated mapper and preserves report-provided values without recalculating them', async () => {
  const data={accounts:[{code:'100',name:'النقدية',type:'ASSET',endingDebit:125,endingCredit:0}]};
  await EnterpriseReportingService.buildReportPdfFile('trial-balance','ميزان المراجعة',data,{startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'accrual',search:'نقد',dataVersion:7});
  const args=m.createPdf.mock.calls[0];
  expect(args?.[1]).toEqual(['رمز الحساب','اسم الحساب','النوع','مدين منتهي','دائن منتهي']);
  expect(args?.[2]?.[0]).toEqual(['100','النقدية','ASSET','125','0']);
 });

 it('uses the same P&L presentation values as the screen when gross and net profit are absent',async()=>{
  const data={revenue:100,cogs:40,expenses:20};
  const screenValues=getFinancialReportDisplayValues('profit-loss',data);
  await EnterpriseReportingService.buildReportPdfFile('profit-loss','الأرباح والخسائر',data,{});
  expect(m.createPdf.mock.calls[0]?.[1]).toEqual(['البند','القيمة']);
  expect(m.createPdf.mock.calls[0]?.[2]).toEqual([
   ['إجمالي الإيرادات',String(screenValues.revenue)],
   ['تكلفة المبيعات',String(screenValues.cogs)],
   ['مجمل الربح',String(screenValues.grossProfit)],
   ['المصاريف التشغيلية',String(screenValues.expenses)],
   ['صافي الربح',String(screenValues.netProfit)]
  ]);
 });

 it('uses the same balance-sheet equity presentation value as the screen when equity is absent',async()=>{
  const data={assets:150,liabilities:55};
  const screenValues=getFinancialReportDisplayValues('balance-sheet',data);
  await EnterpriseReportingService.buildReportPdfFile('balance-sheet','الميزانية العمومية',data,{});
  expect(m.createPdf.mock.calls[0]?.[2]).toEqual([
   ['إجمالي الأصول',String(screenValues.assets)],
   ['إجمالي الالتزامات',String(screenValues.liabilities)],
   ['حقوق الملكية',String(screenValues.equity)]
  ]);
 });

 it.each([
  ['trial-balance','رمز الحساب'],['profit-loss','البند'],['balance-sheet','البند'],['cash-flow','التاريخ'],
  ['general-ledger','التاريخ'],['account-movement','التاريخ'],['inventory-valuation','المعرف'],
  ['customer-balances','المعرف'],['supplier-balances','المعرف'],['tax-report','المعرف'],
  ['tax-reports','المعرف'],['aging-customer','المعرف'],['aging-supplier','المعرف'],
  ['aging-reports-customer','المعرف'],['aging-reports-supplier','المعرف'],['branch-consolidation','الفرع'],
  ['dashboard-kpis','المؤشر'],['remaining-stock','المعرف'],['expiry-items','المعرف'],
  ['item-sales-movement','المعرف'],['audit-trail','المعرف']
 ] as const)('has a dedicated column mapping for %s',async(reportType,firstColumn)=>{
  await EnterpriseReportingService.buildReportPdfFile(reportType as any,'تقرير',[{name:'سجل',code:'1'}],{});
  expect(m.createPdf.mock.calls[m.createPdf.mock.calls.length - 1]?.[1][0]).toBe(firstColumn);
 });

 it('shares only the cached PDF whose complete report/filter cache key still matches',async()=>{
  const prepared={name:'ready.pdf',type:'application/pdf'};
  m.createPdf.mockResolvedValue(prepared);
  const filters={startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'cash' as const,search:'عميل',dataVersion:'v1'};
  await EnterpriseReportingService.buildReportPdfFile('customer-balances','أرصدة العملاء',[],filters);
  await EnterpriseReportingService.shareReportPDF('customer-balances','أرصدة العملاء',filters);
  expect(m.sharePdf).toHaveBeenCalledWith(prepared,'أرصدة العملاء');
  expect(()=>EnterpriseReportingService.shareReportPDF('customer-balances','أرصدة العملاء',{...filters,branchId:'branch-b'})).toThrow('PDF_NOT_PREPARED_FOR_CURRENT_REPORT_FILTERS');
  EnterpriseReportingService.invalidatePreparedPdf();
  expect(()=>EnterpriseReportingService.shareReportPDF('customer-balances','أرصدة العملاء',filters)).toThrow('PDF_NOT_PREPARED_FOR_CURRENT_REPORT_FILTERS');
 });

 it.each([
  ['report type','supplier-balances',{startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'cash' as const,search:'عميل',dataVersion:'v1'}],
  ['start date','customer-balances',{startDate:'2026-02-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'cash' as const,search:'عميل',dataVersion:'v1'}],
  ['end date','customer-balances',{startDate:'2026-01-01',endDate:'2026-02-28',branchId:'branch-a',accountingBasis:'cash' as const,search:'عميل',dataVersion:'v1'}],
  ['accounting basis','customer-balances',{startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'accrual' as const,search:'عميل',dataVersion:'v1'}],
  ['search term','customer-balances',{startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'cash' as const,search:'مورد',dataVersion:'v1'}],
  ['data version','customer-balances',{startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'cash' as const,search:'عميل',dataVersion:'v2'}],
  ['branch','customer-balances',{startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-b',accountingBasis:'cash' as const,search:'عميل',dataVersion:'v1'}]
 ] as const)('invalidates a prepared PDF when %s changes',async(_dimension,changedReportType,changedFilters)=>{
  const baseFilters={startDate:'2026-01-01',endDate:'2026-01-31',branchId:'branch-a',accountingBasis:'cash' as const,search:'عميل',dataVersion:'v1'};
  await EnterpriseReportingService.buildReportPdfFile('customer-balances','أرصدة العملاء',[],baseFilters);
  expect(()=>EnterpriseReportingService.shareReportPDF(changedReportType as any,'أرصدة العملاء',changedFilters)).toThrow('PDF_NOT_PREPARED_FOR_CURRENT_REPORT_FILTERS');
 });

 it('matches the server Excel MIME type to the .xls extension, not .xlsx',async()=>{
  const env=stubReportDownload();
  m.request.mockResolvedValue({ok:true,status:200,headers:{get:()=> 'application/vnd.ms-excel'},blob:async()=>new Blob(['<?xml version="1.0"?>'],{type:'application/vnd.ms-excel'})});
  await EnterpriseReportingService.exportReport('EXCEL','trial-balance','ميزان المراجعة',[],{});
  expect(env.anchor.download).toMatch(/\.xls$/);
  expect(env.anchor.download).not.toMatch(/\.xlsx$/);
 });

 it('uses .xlsx only for the XLSX MIME type and .csv only for text/csv',async()=>{
  const env=stubReportDownload();
  m.request.mockResolvedValue({ok:true,status:200,headers:{get:()=> 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},blob:async()=>new Blob([new Uint8Array([0x50,0x4B,0x03,0x04,0x00,0x00,0x00,0x00])],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'})});
  await EnterpriseReportingService.exportReport('EXCEL','trial-balance','ميزان المراجعة',[],{});
  expect(env.anchor.download).toMatch(/\.xlsx$/);
  m.request.mockResolvedValue({ok:true,status:200,headers:{get:()=> 'text/csv; charset=utf-8'},blob:async()=>new Blob(['a,b'],{type:'text/csv'})});
  await EnterpriseReportingService.exportReport('CSV','trial-balance','ميزان المراجعة',[],{});
  expect(env.anchor.download).toMatch(/\.csv$/);
 });
});

describe('financial report filter contracts',()=>{
 it('filters local rows immediately without waiting for the server debounce',()=>{
  const rows=[{name:'نقدية الصندوق'},{name:'حساب الموردين'},{name:'نقدية البنك'}];
  expect(filterReportRows(rows,'نقدية')).toEqual([rows[0],rows[2]]);
  expect(filterReportRows(rows,'')).toBe(rows);
 });
 it('debounces server-side search by 350ms and cancels superseded refreshes',()=>{
  vi.useFakeTimers();
  try {
   expect(REPORT_SEARCH_DEBOUNCE_MS).toBe(350);
   const callback=vi.fn();
   const cancelFirst=scheduleDebouncedReportSearch(callback);
   vi.advanceTimersByTime(200);
   cancelFirst();
   scheduleDebouncedReportSearch(callback);
   vi.advanceTimersByTime(349);
   expect(callback).not.toHaveBeenCalled();
   vi.advanceTimersByTime(1);
   expect(callback).toHaveBeenCalledOnce();
  } finally {
   vi.useRealTimers();
  }
 });
 it('rejects reversed date ranges and accepts valid ISO date ranges',()=>{
  expect(isValidReportDateRange('2026-01-01','2026-01-31')).toBe(true);
  expect(isValidReportDateRange('2026-01-31','2026-01-01')).toBe(false);
  expect(isValidReportDateRange('','2026-01-01')).toBe(true);
 });
});
