import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
const m=vi.hoisted(()=>({
 get:vi.fn(),post:vi.fn(),request:vi.fn(),trial:vi.fn(),excel:vi.fn(),pdf:vi.fn(),
 products:vi.fn(),sales:vi.fn(),aging:vi.fn(),
 session:{tenantId:'TENANT-A',branchId:'branch-a' as string|null,roles:[] as string[],permissions:[] as string[],user:{id:'user-1',role:'ACCOUNTANT'}}
}));
vi.mock('@/services/reports/reportEngine',()=>({ReportEngine:{getTrialBalance:m.trial,getProfitLoss:vi.fn(),getBalanceSheet:vi.fn(),getCashFlow:vi.fn(),getAccountMovement:vi.fn()}}));
vi.mock('@/services/data/exportService',()=>({ExportService:{exportToExcel:m.excel,exportToPDFFile:m.pdf}}));
vi.mock('@/core/db',()=>({db:{getProducts:m.products,invoices:{where:vi.fn(()=>({equals:vi.fn(()=>({toArray:m.sales}))}))}}}));
vi.mock('@/services/auth/tokenProvider',()=>({TokenProvider:{getCurrentSession:()=>m.session,getAccessToken:()=>'token'}}));
vi.mock('@/shared/network/transport/unifiedTransport',()=>({unifiedTransport:{get:m.get,post:m.post,request:m.request}}));
vi.mock('@features/accounting/services/accountingService',()=>({accountingService:{getAgingReport:m.aging}}));
import { EnterpriseReportingService } from './enterpriseReportingService';

describe('EnterpriseReportingService API contract and fail-closed behavior',()=>{
 beforeEach(()=>{
  vi.clearAllMocks();
  vi.stubGlobal('navigator',{onLine:true});
  m.session={tenantId:'TENANT-A',branchId:'branch-a',roles:[],permissions:[],user:{id:'user-1',role:'ACCOUNTANT'}};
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
  expect(m.post).toHaveBeenCalledWith('http://localhost:3000/api/reports/cache/clear',{tenantId:'TENANT-A'});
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
 it.each(['remaining-stock','expiry-items','item-sales-movement'] as const)('fails closed for %s when the authenticated branchId is absent',async reportType=>{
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
