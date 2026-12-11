import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
const m=vi.hoisted(()=>({get:vi.fn(),post:vi.fn(),request:vi.fn(),trial:vi.fn(),excel:vi.fn(),pdf:vi.fn()}));
vi.mock('@/services/reports/reportEngine',()=>({ReportEngine:{getTrialBalance:m.trial,getProfitLoss:vi.fn(),getBalanceSheet:vi.fn(),getCashFlow:vi.fn(),getAccountMovement:vi.fn()}}));
vi.mock('@/services/data/exportService',()=>({ExportService:{exportToExcel:m.excel,exportToPDFFile:m.pdf}}));
vi.mock('@/core/db',()=>({db:{getProducts:vi.fn().mockResolvedValue([]),invoices:{where:vi.fn()}}}));
vi.mock('@/services/auth/tokenProvider',()=>({TokenProvider:{getCurrentSession:()=>({tenantId:'TENANT-A',user:{id:'user-1',role:'ACCOUNTANT'}}),getAccessToken:()=>'token'}}));
vi.mock('@/shared/network/transport/unifiedTransport',()=>({unifiedTransport:{get:m.get,post:m.post,request:m.request}}));
import { EnterpriseReportingService } from './enterpriseReportingService';
describe('EnterpriseReportingService API contract and fail-closed behavior',()=>{
 beforeEach(()=>{vi.clearAllMocks();vi.stubGlobal('navigator',{onLine:true});m.trial.mockResolvedValue({accounts:[]});m.get.mockResolvedValue({success:true,data:{accounts:[]}});m.post.mockResolvedValue({success:true});});
 afterEach(()=>vi.unstubAllGlobals());
 it('uses real /api/reports endpoints only',async()=>{
  await EnterpriseReportingService.fetchReport('trial-balance',{startDate:'2026-01-01',endDate:'2026-01-31',asOfDate:'2026-01-31',search:'cash',bypassCache:true,branchId:'branch-a'});
  await EnterpriseReportingService.fetchBranches();await EnterpriseReportingService.clearCache();
  expect(m.get).toHaveBeenCalledWith(expect.stringMatching(/^\/api\/reports\/trial-balance\?/));
  expect(m.get).toHaveBeenCalledWith('/api/reports/branches');
  expect(m.post).toHaveBeenCalledWith('/api/reports/cache/clear',{tenantId:'TENANT-A'});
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
});
