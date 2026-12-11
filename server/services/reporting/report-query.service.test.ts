import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks=vi.hoisted(()=>({productFindMany:vi.fn(),inventoryLayerFindMany:vi.fn(),invoiceFindMany:vi.fn()}));
vi.mock('../../database/prisma.js',()=>({prisma:{product:{findMany:mocks.productFindMany},
 inventoryLayer:{findMany:mocks.inventoryLayerFindMany},invoice:{findMany:mocks.invoiceFindMany}}}));
import {ReportQueryService} from './report-query.service.js';
import {FinancialReportEngine} from './financial-report.engine.js';
const tenantA='tenant-A',branchA='branch-A';
const product=(o:Record<string,unknown>={})=>({id:'product-1',name:'Product 1',barcode:null,sku:null,cost:10,price:15,
 stockQuantity:0,tenantId:tenantA,inventoryBatches:[],branchInventories:[],...o});
const layer=(o:Record<string,unknown>={})=>({id:'layer-1',productId:'product-1',quantityRemaining:1,unitCost:10,
 expiryDate:null,branchId:branchA,tenantId:tenantA,isLegacyBaseline:false,...o});
const invoice=(o:Record<string,unknown>={})=>({id:'invoice-1',invoiceNumber:'INV-1',date:new Date('2026-12-11T12:30:00Z'),
 type:'SALE',partnerId:null,partnerType:null,subtotalAmount:100,taxAmount:0,totalAmount:100,paidAmount:0,paymentStatus:'UNPAID',
 status:'ACTIVE',branchId:branchA,tenantId:tenantA,isSynced:true,items:[],...o});
describe('ReportQueryService branch isolation',()=>{
 beforeEach(()=>{ReportQueryService.clearMockData();mocks.productFindMany.mockReset().mockResolvedValue([]);
  mocks.inventoryLayerFindMany.mockReset().mockResolvedValue([]);mocks.invoiceFindMany.mockReset().mockResolvedValue([]);});
 it('filters inventory batches through their branch-linked inventory movements',async()=>{
  await ReportQueryService.getProducts({tenantId:tenantA,branchId:branchA} as any);
  expect(mocks.productFindMany).toHaveBeenCalledWith(expect.objectContaining({include:{
   inventoryBatches:expect.objectContaining({where:{quantity:{gt:0},inventoryMovements:{some:{branchId:branchA},every:{branchId:branchA}}}}),
   branchInventories:{where:{tenantId:tenantA,branchId:branchA},select:{stockQuantity:true}}
  }}));
 });
 it('returns selected branch stock instead of tenant-wide product stock',async()=>{
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:900,branchInventories:[{stockQuantity:23}]})]);
  expect((await ReportQueryService.getProducts({tenantId:tenantA,branchId:branchA} as any))[0]?.stockQuantity).toBe(23);
 });
 it('returns zero when selected branch has no BranchInventory row',async()=>{
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:900,branchInventories:[]})]);
  expect((await ReportQueryService.getProducts({tenantId:tenantA,branchId:branchA} as any))[0]?.stockQuantity).toBe(0);
 });
});
describe('ReportQueryService.getInvoices',()=>{
 beforeEach(()=>{ReportQueryService.clearMockData();mocks.invoiceFindMany.mockReset().mockResolvedValue([]);});
 it('uses stored zero tax/subtotal and sums item costs',async()=>{
  mocks.invoiceFindMany.mockResolvedValue([invoice({subtotalAmount:0,taxAmount:0,items:[{qty:2,cost:7},{qty:3,cost:4}]})]);
  const [r]=await ReportQueryService.getInvoices({tenantId:tenantA} as any);
  expect(r?.taxAmount).toBe(0);expect(r?.subtotal).toBe(0);expect(r?.costAmount).toBe(26);
 });
 it('returns zero cost without items and falls back only when subtotal is null',async()=>{
  mocks.invoiceFindMany.mockResolvedValue([invoice({subtotalAmount:null,taxAmount:12,totalAmount:100,items:[]})]);
  const [r]=await ReportQueryService.getInvoices({tenantId:tenantA} as any);
  expect(r?.subtotal).toBe(88);expect(r?.costAmount).toBe(0);
 });
 it.each(['endDate','asOfDate'] as const)('includes a midday invoice on the full %s day',async field=>{
  mocks.invoiceFindMany.mockResolvedValue([invoice()]);
  const rows=await ReportQueryService.getInvoices({tenantId:tenantA,[field]:'2026-12-11'} as any);
  expect(rows).toHaveLength(1);expect(mocks.invoiceFindMany.mock.calls[0][0].where.date.lt).toEqual(new Date('2026-12-12T00:00:00Z'));
 });
 it('uses the earlier upper date and UTC start of day',async()=>{
  await ReportQueryService.getInvoices({tenantId:tenantA,startDate:'2026-12-10',endDate:'2026-12-13',asOfDate:'2026-12-11'} as any);
  const w=mocks.invoiceFindMany.mock.calls[0][0].where.date;
  expect(w.gte).toEqual(new Date('2026-12-10T00:00:00Z'));expect(w.lt).toEqual(new Date('2026-12-12T00:00:00Z'));
 });
 it('throws on Prisma invoice query failure',async()=>{
  mocks.invoiceFindMany.mockRejectedValueOnce(new Error('invoice read failed'));
  await expect(ReportQueryService.getInvoices({tenantId:tenantA} as any)).rejects.toThrow('invoice read failed');
 });
});
describe('FinancialReportEngine.generateInventoryValuation',()=>{
 beforeEach(()=>{ReportQueryService.clearMockData();mocks.productFindMany.mockReset().mockResolvedValue([]);
  mocks.inventoryLayerFindMany.mockReset().mockResolvedValue([]);vi.useRealTimers();});
 const run=()=>FinancialReportEngine.generateInventoryValuation({tenantId:tenantA,branchId:branchA} as any,'user-1');
 it('queries scoped tenant/branch layers and retains legacy baseline',async()=>{
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:2,branchInventories:[{stockQuantity:2}]})]);
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({quantityRemaining:2,unitCost:5,isLegacyBaseline:true})]);
  const r=await run();expect(mocks.inventoryLayerFindMany.mock.calls[0][0].where).toEqual({tenantId:tenantA,quantityRemaining:{gt:0},branchId:branchA});
  expect(mocks.inventoryLayerFindMany.mock.calls[0][0].select.isLegacyBaseline).toBe(true);
  expect(r.valuationMethod).toBe('FIFO');expect(r.summary.totalCostValuation).toBe(10);
 });
 it('rejects layer rows from another branch or tenant',async()=>{
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:1,branchInventories:[{stockQuantity:1}]})]);
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({branchId:'branch-B'})]);
  await expect(run()).rejects.toThrow('violates branch scope');
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({tenantId:'tenant-B'})]);
  await expect(run()).rejects.toThrow('violates tenant scope');
 });
 it('calculates FIFO and expiry per layer at UTC days 0, 1, 90 and 91',async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-12-11T23:55:00Z'));
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:5,branchInventories:[{stockQuantity:5}]})]);
  mocks.inventoryLayerFindMany.mockResolvedValue([
   layer({id:'d0',quantityRemaining:1,unitCost:10,expiryDate:new Date('2026-12-11T00:00:00Z')}),
   layer({id:'d1',quantityRemaining:1,unitCost:20,expiryDate:new Date('2026-12-12T00:00:00Z')}),
   layer({id:'d90',quantityRemaining:1,unitCost:30,expiryDate:new Date('2027-03-11T00:00:00Z')}),
   layer({id:'d91',quantityRemaining:1,unitCost:40,expiryDate:new Date('2027-03-12T00:00:00Z')}),
   layer({id:'null',quantityRemaining:1,unitCost:50,expiryDate:null})]);
  const r=await run();expect(r.valuationMethod).toBe('FIFO');expect(r.summary.totalCostValuation).toBe(150);
  expect(r.items[0]?.unitCost).toBe(30);expect(r.summary.expiredValue).toBe(10);expect(r.summary.nearExpiryValue).toBe(50);
  expect(r.items[0]?.expiryStatus).toBe('EXPIRED');expect(r.items[0]?.nearestExpiryDate).toBe('2026-12-11');
 });
 it('uses weighted average and warns that detailed expiry valuation is unavailable',async()=>{
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:4,cost:6,branchInventories:[{stockQuantity:4}],inventoryBatches:[{expiryDate:new Date('2026-12-10T00:00:00Z')}]})]);
  const r=await run();expect(r.valuationMethod).toBe('WEIGHTED_AVERAGE');expect(r.summary.totalCostValuation).toBe(24);
  expect(r.summary.expiredValue).toBe(0);expect(r.summary.nearExpiryValue).toBe(0);
  expect(r.header.syncMetadata.syncWarningArabic).toContain('تقييم الصلاحية التفصيلي غير متاح');
  expect(r.header.syncMetadata.syncWarningEnglish).toContain('Detailed expiry valuation is unavailable');
 });
 it('fails closed on layer or product read errors',async()=>{
  mocks.inventoryLayerFindMany.mockRejectedValueOnce(new Error('layer read failed'));await expect(run()).rejects.toThrow('layer read failed');
  mocks.inventoryLayerFindMany.mockResolvedValue([]);mocks.productFindMany.mockRejectedValueOnce(new Error('product read failed'));
  await expect(run()).rejects.toThrow('product read failed');
 });
 it('rejects orphan layers, incomplete coverage and quantity mismatches',async()=>{
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:1,branchInventories:[{stockQuantity:1}]})]);
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({productId:'missing'})]);await expect(run()).rejects.toThrow('Orphan inventory layer');
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:1,branchInventories:[{stockQuantity:1}]}),product({id:'product-2',stockQuantity:3,branchInventories:[{stockQuantity:3}]})]);
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({quantityRemaining:1})]);await expect(run()).rejects.toThrow('Incomplete FIFO coverage');
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:1.000002,branchInventories:[{stockQuantity:1.000002}]})]);
  await expect(run()).rejects.toThrow('FIFO quantity mismatch');
 });
 it('rejects invalid or negative layer quantities and costs',async()=>{
  mocks.productFindMany.mockResolvedValue([product({stockQuantity:1,branchInventories:[{stockQuantity:1}]})]);
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({quantityRemaining:-1})]);await expect(run()).rejects.toThrow('Invalid quantityRemaining');
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({quantityRemaining:Number.NaN})]);await expect(run()).rejects.toThrow('Invalid quantityRemaining');
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({unitCost:-1})]);await expect(run()).rejects.toThrow('Invalid unitCost');
  mocks.inventoryLayerFindMany.mockResolvedValue([layer({unitCost:Number.NaN})]);await expect(run()).rejects.toThrow('Invalid unitCost');
 });
});
