import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/features/accounting/services/AccountingPeriodSyncService', () => ({
  AccountingPeriodSyncService: { getPeriods: vi.fn(async () => [{
    id: 'TRANSFER-OPEN-PERIOD', Start_Date: '2020-01-01T00:00:00.000Z',
    End_Date: '2035-12-31T23:59:59.999Z', Is_Locked: false
  }]) }
}));
vi.mock('@/services/audit/auditLog', () => ({ auditLogService: { log: vi.fn(async () => undefined) } }));
vi.mock('@/services/system/ProjectionEventBus', () => ({ ProjectionEventBus: { publish: vi.fn(async () => undefined) } }));
vi.mock('@/services/integrity/FaultService', () => ({ FaultService: { logTransactionFault: vi.fn() } }));

import { db, bindTransferLedgerCapability } from '@/core/db';
import { useAuthStore } from '@/store/authStore';
import { PeriodLockEngine } from '@/services/transactions/PeriodLockEngine';
import { InventoryTransferWorkflow } from './InventoryTransferWorkflow';
import { UnifiedBusinessWorkflowOrchestrator } from '@/services/orchestration/UnifiedBusinessWorkflowOrchestrator';

const TENANT='tenant-transfer-it', FOREIGN_TENANT='tenant-transfer-foreign', USER='user-transfer-it';
const PRODUCT='product-transfer-it', SOURCE='branch-transfer-source', TARGET='branch-transfer-target', FOREIGN='branch-transfer-foreign';
const SOURCE_WH='WH-branch-transfer-source', TARGET_WH='WH-branch-transfer-target', DATE='2026-12-28T12:00:00.000Z';
const workflow=new InventoryTransferWorkflow();

function setSession(branchId=SOURCE, roles:string[]=['ADMIN'], permissions:string[] = []) {
  useAuthStore.setState({
    user:{id:USER,user_id:USER,tenantId:TENANT,tenant_id:TENANT,branchId,branch_id:branchId,role:roles[0]||'USER',email:'transfer-it@example.test'} as any,
    token:'transfer-it-token',refreshToken:null,tenantId:TENANT,branchId,roles,permissions,isAuthenticated:true
  } as any);
}

async function seedStock() {
  await db.safeTransaction('rw',['branches','products','warehouseStock','branchInventory','medicineBatches','inventory_layers'],async tx=>{
    await tx.table('branches').bulkPut([
      {id:SOURCE,code:SOURCE,tenantId:TENANT,tenant_id:TENANT},
      {id:TARGET,code:TARGET,tenantId:TENANT,tenant_id:TENANT},
      {id:FOREIGN,code:FOREIGN,tenantId:FOREIGN_TENANT,tenant_id:FOREIGN_TENANT}
    ]);
    await tx.table('products').put({
      id:PRODUCT,tenantId:TENANT,tenant_id:TENANT,name:'Transfer integration item',
      stock:10,StockQuantity:10,costPrice:2,is_active:true,isActive:true
    });
    await tx.table('warehouseStock').put({
      id:'WS-SOURCE',warehouseId:SOURCE_WH,productId:PRODUCT,quantity:10,
      tenantId:TENANT,tenant_id:TENANT,branchId:SOURCE
    });
    await tx.table('branchInventory').put({
      id:'INV-'+SOURCE+'-'+PRODUCT,branchId:SOURCE,productId:PRODUCT,
      stockQuantity:10,tenantId:TENANT,tenant_id:TENANT
    });
    await tx.table('medicineBatches').put({
      id:'BATCH-SOURCE',batchId:'BATCH-IT',batchNumber:'BATCH-IT',productId:PRODUCT,
      warehouseId:SOURCE_WH,warehouse_id:SOURCE_WH,branchId:SOURCE,branch_id:SOURCE,
      quantity:10,tenantId:TENANT,tenant_id:TENANT,expiryDate:'2027-05-01'
    });
    await tx.table('inventory_layers').put({
      id:'LAYER-SOURCE',product_id:PRODUCT,item_id:PRODUCT,quantity_initial:10,
      quantity_remaining:10,unit_cost:2,unit_cost_currency:'BASE',reference_id:'PUR-SEED',
      purchase_id:'PUR-SEED',expiry_date:'2027-05-01',batch_number:'BATCH-IT',
      created_at:DATE,tenantId:TENANT,tenant_id:TENANT,branchId:SOURCE,branch_id:SOURCE
    });
  });
}

async function createTransfer(autoExecute=false,targetBranchId=TARGET) {
  const period=await PeriodLockEngine.verifyOpenPeriodForTransaction(DATE,TENANT);
  const ctx:any={userId:USER,tenantId:TENANT,startedAt:DATE,correlationId:'transfer-it',
    metadata:{verifiedAccountingPeriods:{[DATE]:period}}};
  const input:any={
    sourceBranchId:SOURCE,targetBranchId,sourceWarehouseId:SOURCE_WH,
    targetWarehouseId:targetBranchId===TARGET?TARGET_WH:'WH-'+targetBranchId,
    autoExecute,items:[{productId:PRODUCT,qty:10,batchNumber:'BATCH-IT',expiryDate:'2027-05-01'}]
  };
  const run=()=>workflow.executeDomainSteps(input,ctx);
  const result=autoExecute
    ? await db.transaction('rw',workflow.tables.map(name=>db.table(name)),run)
    : await db.transaction('rw',[db.branchTransfers,db.branchTransferItems,db.products],run);
  return result.transferId;
}

async function updateStatus(id:string,next:any,receivedQuantities?:Record<string,number>) {
  return UnifiedBusinessWorkflowOrchestrator.processStockTransferStatusUpdate({
    transferId:id,newStatus:next,updatedBy:'untrusted-client-user',receivedQuantities
  });
}
async function branchQty(id:string) {
  const row=await db.branchInventory.where('[branchId+productId]').equals([id,PRODUCT]).first();
  return Number(row?.stockQuantity||0);
}
async function warehouseQty(id:string) {
  const row=await db.warehouseStock.where('[warehouseId+productId]').equals([id,PRODUCT]).first();
  return Number(row?.quantity||0);
}

describe('Inventory transfer real Dexie integration',()=>{
  beforeEach(async()=>{
    vi.stubGlobal('navigator',{onLine:false,userAgent:'transfer integration'});
    setSession(); db.close(); await db.delete(); await db.open(); await seedStock();
  });
  afterEach(()=>{db.close();vi.unstubAllGlobals();});

  it('runs autoExecute through real nested Dexie scope and records destination stock under targetBranchId',async()=>{
    const id=await createTransfer(true);
    expect(await warehouseQty(SOURCE_WH)).toBe(0);
    expect(await warehouseQty(TARGET_WH)).toBe(10);
    expect(await branchQty(SOURCE)).toBe(0);
    expect(await branchQty(TARGET)).toBe(10);
    const ledger=await db.inventoryTransactions.where('source_doc_id').equals(id).toArray();
    expect(ledger.some((row:any)=>row.branchId===TARGET&&row.QuantityChange===10)).toBe(true);
  });

  it('allows SUPER_ADMIN outside both branches to complete the transfer shipment ledger',async()=>{
    setSession('branch-transfer-outsider',['SUPER_ADMIN']);
    const id=await createTransfer();
    await updateStatus(id,'APPROVED');
    await updateStatus(id,'IN_TRANSIT');

    expect(await db.branchTransfers.get(id)).toMatchObject({status:'IN_TRANSIT'});
    expect(await warehouseQty(SOURCE_WH)).toBe(0);
    expect(await warehouseQty(TARGET_WH)).toBe(0);
    const ledger=await db.inventoryTransactions.where('source_doc_id').equals(id).toArray();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      tenantId:TENANT,branchId:SOURCE,SourceDocumentType:'TRANSFER',
      SourceDocumentID:id,TransactionType:'TRANSFER_OUT',QuantityChange:-10
    });
  });

  it('rejects a cross-tenant target branch and rolls back autoExecute writes',async()=>{
    await expect(createTransfer(true,FOREIGN)).rejects.toThrow(/CROSS_TENANT_VIOLATION/);
    expect(await warehouseQty(SOURCE_WH)).toBe(10);
    expect(await branchQty(SOURCE)).toBe(10);
    expect(await db.branchTransfers.count()).toBe(0);
    expect(await db.inventoryTransactions.count()).toBe(0);
  });

  it('completes DRAFT -> APPROVED -> IN_TRANSIT -> RECEIVED and conserves stock after partial receipt',async()=>{
    const id=await createTransfer(); await updateStatus(id,'APPROVED'); await updateStatus(id,'IN_TRANSIT');
    setSession(TARGET,[]);
    const item=await db.branchTransferItems.where('transferId').equals(id).first() as any;
    await updateStatus(id,'RECEIVED',{[item.id]:6});
    expect(await db.branchTransfers.get(id)).toMatchObject({status:'RECEIVED'});
    expect(await warehouseQty(SOURCE_WH)).toBe(4); expect(await warehouseQty(TARGET_WH)).toBe(6);
    expect(await branchQty(SOURCE)).toBe(4); expect(await branchQty(TARGET)).toBe(6);
    const ledger=await db.inventoryTransactions.where('source_doc_id').equals(id).toArray();
    expect(ledger.map((row:any)=>row.idempotencyKey)).toEqual(expect.arrayContaining([
      id+'-'+item.id+'-OUT',id+'-'+item.id+'-IN',id+'-'+item.id+'-SHORTAGE-RETURN'
    ]));
    await expect(updateStatus(id,'RECEIVED')).resolves.toMatchObject({success:true});
  });

  it('conserves stock for zero receipt and restores source on cancellation from IN_TRANSIT',async()=>{
    const id=await createTransfer(); await updateStatus(id,'APPROVED'); await updateStatus(id,'IN_TRANSIT');
    setSession(TARGET,[]);
    const item=await db.branchTransferItems.where('transferId').equals(id).first() as any;
    await updateStatus(id,'RECEIVED',{[item.id]:0});
    expect(await warehouseQty(SOURCE_WH)).toBe(10); expect(await warehouseQty(TARGET_WH)).toBe(0);
    const returned=await db.inventoryTransactions.where('source_doc_id').equals(id)
      .filter((row:any)=>row.idempotencyKey===id+'-'+item.id+'-SHORTAGE-RETURN').first();
    expect(returned?.QuantityChange).toBe(10);

    db.close(); await db.delete(); await db.open(); setSession(); await seedStock();
    const cancelId=await createTransfer(); await updateStatus(cancelId,'APPROVED');
    await updateStatus(cancelId,'IN_TRANSIT'); await updateStatus(cancelId,'CANCELLED');
    expect(await db.branchTransfers.get(cancelId)).toMatchObject({status:'CANCELLED'});
    expect(await warehouseQty(SOURCE_WH)).toBe(10); expect(await warehouseQty(TARGET_WH)).toBe(0);
  });

  it('serializes concurrent RECEIVED and CANCELLED transitions without duplicate stock',async()=>{
    const id=await createTransfer(); await updateStatus(id,'APPROVED'); await updateStatus(id,'IN_TRANSIT');
    const results=await Promise.allSettled([updateStatus(id,'RECEIVED'),updateStatus(id,'CANCELLED')]);
    expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    const rejected=results.find(result=>result.status==='rejected') as PromiseRejectedResult;
    expect(String(rejected.reason?.message||rejected.reason)).toMatch(/INVALID_TRANSFER_STATUS_TRANSITION/);
    expect(['RECEIVED','CANCELLED']).toContain((await db.branchTransfers.get(id))?.status);
    expect(await warehouseQty(SOURCE_WH)+await warehouseQty(TARGET_WH)).toBe(10);
  });

  it('rolls back partial receipt when a later real inventory ledger insert fails',async()=>{
    const id=await createTransfer(); await updateStatus(id,'APPROVED'); await updateStatus(id,'IN_TRANSIT');
    setSession(TARGET,[]);
    const item=await db.branchTransferItems.where('transferId').equals(id).first() as any;
    let count=0;
    const creatingHook=db.inventoryTransactions.hook('creating');
    const failSecondLedgerInsert=()=>{
      count++; if(count===2) throw new Error('INJECTED_TRANSFER_FAILURE');
    };
    creatingHook.subscribe(failSecondLedgerInsert);
    try {
      await expect(updateStatus(id,'RECEIVED',{[item.id]:6})).rejects.toThrow(/INJECTED_TRANSFER_FAILURE/);
    } finally { creatingHook.unsubscribe(failSecondLedgerInsert); }
    expect(await db.branchTransfers.get(id)).toMatchObject({status:'IN_TRANSIT'});
    expect((await db.branchTransferItems.get(item.id))?.receivedQty).toBe(0);
    expect(await warehouseQty(SOURCE_WH)).toBe(0); expect(await warehouseQty(TARGET_WH)).toBe(0);
    expect(await db.inventoryTransactions.where('source_doc_id').equals(id).count()).toBe(1);
  });

  it('limits transfer ledger capability to one transfer, its two branches, and add/create only',async()=>{
    const id=await createTransfer();
    const makeLedgerRow=(rowId:string,branchId:string,documentId=id,movementType='TRANSFER_IN')=>({
      id:rowId,TransactionID:rowId,tenantId:TENANT,tenant_id:TENANT,
      branchId,branch_id:branchId,SourceDocumentType:'TRANSFER',
      sourceDocType:'TRANSFER',source_doc_type:'TRANSFER',
      SourceDocumentID:documentId,sourceDocId:documentId,source_doc_id:documentId,
      TransactionType:movementType,transactionType:movementType,transaction_type:movementType,
      QuantityChange:1,quantityChange:1,idempotencyKey:rowId
    });

    setSession('branch-transfer-outsider',['USER'],['*']);
    await db.transaction('rw',[db.branches,db.branchTransfers,db.inventoryTransactions],async()=>{
      await expect(bindTransferLedgerCapability({
        transferId:id,tenantId:TENANT,sourceBranchId:SOURCE,targetBranchId:TARGET
      })).rejects.toThrow(/FAIL_CLOSED/);
    });

    setSession(SOURCE,['ADMIN']);
    await db.transaction('rw',[db.branches,db.branchTransfers,db.inventoryTransactions],async()=>{
      await bindTransferLedgerCapability({
        transferId:id,tenantId:TENANT,sourceBranchId:SOURCE,targetBranchId:TARGET
      });
      await expect(db.inventoryTransactions.add(
        makeLedgerRow('ITX-THIRD-BRANCH','branch-transfer-outsider')
      )).rejects.toThrow(/FAIL_CLOSED/);
      await expect(db.inventoryTransactions.add(
        makeLedgerRow('ITX-OTHER-DOCUMENT',SOURCE,id+'-NOT-THE-TRANSFER')
      )).rejects.toThrow(/FAIL_CLOSED/);
      await expect(db.inventoryTransactions.add(
        makeLedgerRow('ITX-NON-TRANSFER-MOVEMENT',SOURCE,id,'ADJUSTMENT')
      )).rejects.toThrow(/FAIL_CLOSED/);
      await expect(db.inventoryTransactions.put(
        makeLedgerRow('ITX-PUT-NOT-ADD',TARGET)
      )).rejects.toThrow(/FAIL_CLOSED/);
      await db.inventoryTransactions.add(makeLedgerRow('ITX-VALID-TRANSFER',SOURCE));
    });

    // The same transfer identity cannot reuse a capability after its
    // originating Dexie transaction has completed.
    setSession(TARGET,[]);
    await expect(db.inventoryTransactions.add(
      makeLedgerRow('ITX-AFTER-TRANSACTION',SOURCE)
    )).rejects.toThrow(/FAIL_CLOSED/);

    // The capability is table- and operation-specific; it never grants
    // update/delete rights or creation rights on other core ledgers.
    await expect(db.inventoryTransactions.update('ITX-VALID-TRANSFER',{notes:'forbidden'}))
      .rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.inventoryTransactions.delete('ITX-VALID-TRANSFER'))
      .rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.settlements.add({
      id:'SETTLEMENT-TRANSFER-CAPABILITY',tenantId:TENANT,branchId:SOURCE
    })).rejects.toThrow(/FAIL_CLOSED/);
    await expect(db.financialTransactions.add({
      id:'FINANCIAL-TRANSFER-CAPABILITY',tenantId:TENANT,branchId:SOURCE
    })).rejects.toThrow(/FAIL_CLOSED/);
  });

  it('denies a branch user outside the transfer branches before mutation',async()=>{
    const id=await createTransfer(); setSession('branch-outsider',[]);
    await expect(updateStatus(id,'APPROVED')).rejects.toThrow(/^BRANCH_AUTHORIZATION_DENIED/);
    expect(await db.branchTransfers.get(id)).toMatchObject({status:'DRAFT'});
    expect(await db.inventoryTransactions.count()).toBe(0);
  });
});
