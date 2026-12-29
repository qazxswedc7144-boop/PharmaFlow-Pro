import { afterEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { UnifiedInventoryMutationEngine } from './UnifiedInventoryMutationEngine';
import { FIFOEngine } from './fifoEngine';

const TENANT_ID = 'TENANT-RETURN-001';
const CUSTOMER_ID = 'CUSTOMER-RETURN-001';
const PRODUCT_ID = 'PRODUCT-RETURN-001';

const makeSale = (id: string, date: string) => ({
  id,
  type: 'SALE',
  isReturn: false,
  documentStatus: 'POSTED',
  tenantId: TENANT_ID,
  branchId: 'BRANCH-001',
  partnerId: CUSTOMER_ID,
  date,
  items: [{ productId: PRODUCT_ID, qty: 5 }]
});

function makeTx(options: {
  sales?: any[];
  explicitSale?: any;
  logs?: any[];
  returnRows?: any[];
  layers?: any[];
  batches?: any[];
} = {}) {
  const sales = options.sales || [];
  const invoicesTable = {
    get: vi.fn(async (id: string) => options.explicitSale?.id === id ? options.explicitSale : sales.find(sale => sale.id === id)),
    where: vi.fn((field: string) => ({
      equals: (value: string) => ({
        toArray: async () => field === 'partnerId'
          ? sales.filter(sale => sale.partnerId === value)
          : field === 'invoice_number'
            ? sales.filter(sale => sale.invoice_number === value)
            : [],
        first: async () => field === 'invoice_number'
          ? sales.find(sale => sale.invoice_number === value)
          : undefined
      })
    }))
  };
  const fifoLogTable = {
    where: vi.fn((field: string) => ({
      equals: (value: string) => ({
        toArray: async () => field === 'sale_id'
          ? (options.logs || []).filter(log => log.sale_id === value)
          : []
      })
    }))
  };
  const returnTable = { toArray: vi.fn().mockResolvedValue(options.returnRows || []) };
  const layersTable = { toArray: vi.fn().mockResolvedValue(options.layers || []), get: vi.fn(async (id: string) => (options.layers || []).find(layer => layer.id === id)) };
  const batchesTable = { filter: vi.fn((predicate: (batch: any) => boolean) => ({ toArray: async () => (options.batches || []).filter(predicate) })) };
  const tables: Record<string, any> = {
    invoices: invoicesTable,
    fifo_consumption_log: fifoLogTable,
    inventoryTransactions: returnTable,
    inventory_layers: layersTable,
    medicineBatches: batchesTable
  };
  return { table: vi.fn((name: string) => tables[name]) };
}

function prepareEngine() {
  const engine = UnifiedInventoryMutationEngine.getInstance();
  vi.spyOn(engine as any, 'validateCommandBasics').mockResolvedValue(undefined);
  const mutationSpy = vi.spyOn(engine as any, 'mutateSingleItem').mockImplementation(async (params: any) => ({
    success: true,
    transactionId: `ITX-${params.idempotencyKey}`,
    productId: params.productId,
    warehouseId: params.warehouseId,
    previousStock: 0,
    newStock: params.delta,
    delta: params.delta,
    calculatedCost: params.unitCost,
    timestamp: params.timestamp
  }));
  return { engine, mutationSpy };
}

const makeCommand = (overrides: Record<string, unknown> = {}) => ({
  returnInvoiceId: 'RETURN-INVOICE-001',
  originalSaleId: 'SALE-ORIGINAL-001',
  customerId: CUSTOMER_ID,
  warehouseId: 'WAREHOUSE-001',
  items: [{ productId: PRODUCT_ID, quantity: 3 }],
  transactionUuid: 'RETURN-TX-001',
  tenantId: TENANT_ID,
  branchId: 'BRANCH-001',
  userId: 'USER-001',
  ...overrides
} as any);

describe('UnifiedInventoryMutationEngine sales-return FIFO provenance', () => {
  afterEach(() => vi.restoreAllMocks());

  it('allocates a partial return across the original FIFO layers and preserves each layer cost', async () => {
    const sale = makeSale('SALE-ORIGINAL-001', '2026-12-01T00:00:00.000Z');
    const tx = makeTx({
      explicitSale: sale,
      logs: [
        { sale_id: sale.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'LAYER-10', quantity_consumed: 2, unit_cost: 10, created_at: '2026-12-01T01:00:00.000Z' },
        { sale_id: sale.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'LAYER-20', quantity_consumed: 3, unit_cost: 20, created_at: '2026-12-01T02:00:00.000Z' }
      ]
    });
    const { engine, mutationSpy } = prepareEngine();

    const results = await engine.executeSalesReturn(makeCommand(), tx);

    expect(results).toHaveLength(2);
    expect(mutationSpy.mock.calls.map((call) => {
      const params = call[0] as any;
      return {
        quantity: params.delta,
        unitCost: params.unitCost,
        originalLayerId: params.originalLayerId
      };
    })).toEqual([
      { quantity: 2, unitCost: 10, originalLayerId: 'LAYER-10' },
      { quantity: 1, unitCost: 20, originalLayerId: 'LAYER-20' }
    ]);
  });

  it('resolves the latest posted sale for the customer and item when no original invoice id is supplied', async () => {
    const older = makeSale('SALE-OLDER', '2026-12-01T00:00:00.000Z');
    const latest = makeSale('SALE-LATEST', '2026-12-07T00:00:00.000Z');
    const tx = makeTx({
      sales: [older, latest],
      logs: [
        { sale_id: latest.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'LAYER-LATEST', quantity_consumed: 2, unit_cost: 17, created_at: '2026-12-07T01:00:00.000Z' }
      ]
    });
    const { engine, mutationSpy } = prepareEngine();

    await engine.executeSalesReturn(makeCommand({ originalSaleId: undefined, returnInvoiceId: 'RETURN-AUTO', items: [{ productId: PRODUCT_ID, quantity: 1 }] }), tx);

    expect(mutationSpy).toHaveBeenCalledOnce();
    expect(mutationSpy.mock.calls[0]?.[0] as any).toMatchObject({
      delta: 1,
      unitCost: 17,
      originalReferenceId: 'SALE-LATEST',
      originalLayerId: 'LAYER-LATEST'
    });
  });

  it('accepts a return without an original invoice and uses the latest valid non-zero FIFO cost', async () => {
    const tx = makeTx({
      sales: [],
      layers: [
        { id: 'LAYER-OLD', product_id: PRODUCT_ID, tenant_id: TENANT_ID, unit_cost: 7.5, unit_cost_currency: 'BASE', created_at: '2026-12-01T00:00:00.000Z' },
        { id: 'LAYER-ZERO', product_id: PRODUCT_ID, tenant_id: TENANT_ID, unit_cost: 0, unit_cost_currency: 'BASE', created_at: '2026-12-07T00:00:00.000Z' }
      ]
    });
    const { engine, mutationSpy } = prepareEngine();

    await engine.executeSalesReturn(makeCommand({ originalSaleId: undefined, customerId: undefined, returnInvoiceId: 'RETURN-NO-ORIGINAL', items: [{ productId: PRODUCT_ID, quantity: 2 }] }), tx);

    expect(mutationSpy).toHaveBeenCalledOnce();
    expect(mutationSpy.mock.calls[0]?.[0] as any).toMatchObject({ delta: 2, unitCost: 7.5, originalLayerId: 'LAYER-OLD' });
  });

  it('fails closed when no valid non-zero FIFO cost exists for a return without a source invoice', async () => {
    const tx = makeTx({
      sales: [],
      layers: [{ id: 'LAYER-ZERO', product_id: PRODUCT_ID, tenant_id: TENANT_ID, unit_cost: 0, unit_cost_currency: 'BASE' }]
    });
    const { engine, mutationSpy } = prepareEngine();

    await expect(engine.executeSalesReturn(makeCommand({ originalSaleId: undefined, customerId: undefined }), tx))
      .rejects.toThrow('FIFO_RETURN_COST_UNAVAILABLE');
    expect(mutationSpy).not.toHaveBeenCalled();
  });


  it('restores original batch metadata from a tenant-matched FIFO layer when omitted by the return', async () => {
    const sale = makeSale('SALE-BATCH-METADATA', '2026-12-01T00:00:00.000Z');
    const tx = makeTx({ explicitSale: sale, logs: [{ sale_id: sale.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'LAYER-BATCH-1', quantity_consumed: 4, unit_cost: 12.5 }], layers: [{ id: 'LAYER-BATCH-1', product_id: PRODUCT_ID, tenant_id: TENANT_ID, batch_number: 'BATCH-ORIGINAL', expiry_date: '2000-01-01' }] });
    const { engine, mutationSpy } = prepareEngine();
    await engine.executeSalesReturn(makeCommand({ originalSaleId: sale.id, items: [{ productId: PRODUCT_ID, quantity: 4 }] }), tx);
    expect(mutationSpy.mock.calls[0]?.[0] as any).toMatchObject({ batchNumber: 'BATCH-ORIGINAL', expiryDate: '2000-01-01', unitCost: 12.5 });
  });

  it('uses a stable traceable return batch when source metadata is missing but tenant warehouse batches exist', async () => {
    const sale = makeSale('SALE-BATCH-FALLBACK', '2026-12-01T00:00:00.000Z');
    const tx = makeTx({ explicitSale: sale, logs: [{ sale_id: sale.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'LAYER-NO-BATCH', quantity_consumed: 2, unit_cost: 9 }], layers: [{ id: 'LAYER-NO-BATCH', product_id: PRODUCT_ID, tenant_id: TENANT_ID }], batches: [{ id: 'EXISTING', productId: PRODUCT_ID, tenantId: TENANT_ID, warehouseId: 'WAREHOUSE-001', branchId: 'BRANCH-001', quantity: 0 }] });
    const { engine, mutationSpy } = prepareEngine();
    await engine.executeSalesReturn(makeCommand({ originalSaleId: sale.id, returnInvoiceId: 'RETURN-FALLBACK-01', items: [{ productId: PRODUCT_ID, quantity: 2 }] }), tx);
    expect(mutationSpy.mock.calls[0]?.[0] as any).toMatchObject({ batchNumber: 'RET-RETURN-FALLBACK-01-LAYER-NO-BATCH', unitCost: 9 });
  });

  it('does not create a fallback batch for a product with no batch records', async () => {
    const sale = makeSale('SALE-NON-BATCHED', '2026-12-01T00:00:00.000Z');
    const tx = makeTx({ explicitSale: sale, logs: [{ sale_id: sale.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'LAYER-NON-BATCHED', quantity_consumed: 1, unit_cost: 6 }], layers: [{ id: 'LAYER-NON-BATCHED', product_id: PRODUCT_ID, tenant_id: TENANT_ID }] });
    const { engine, mutationSpy } = prepareEngine();
    await engine.executeSalesReturn(makeCommand({ originalSaleId: sale.id, items: [{ productId: PRODUCT_ID, quantity: 1 }] }), tx);
    expect((mutationSpy.mock.calls[0]?.[0] as any).batchNumber).toBeUndefined();
    expect((mutationSpy.mock.calls[0]?.[0] as any).expiryDate).toBeUndefined();
  });

  it('passes expired batch metadata through the purchase-return stock-out path', async () => {
    const tx = makeTx();
    const { engine, mutationSpy } = prepareEngine();

    await engine.executePurchaseReturn(makeCommand({
      items: [{
        productId: PRODUCT_ID,
        quantity: 2,
        batchNumber: 'PURCHASE-RETURN-EXPIRED',
        expiryDate: '2000-01-01'
      }]
    }), tx);

    expect(mutationSpy).toHaveBeenCalledWith(expect.objectContaining({
      delta: -2,
      docType: 'PURCHASE_RETURN',
      movementType: 'RETURN',
      batchNumber: 'PURCHASE-RETURN-EXPIRED',
      expiryDate: '2000-01-01'
    }), tx);
  });

  it('fails closed when the original FIFO layer belongs to another tenant', async () => {
    const sale = makeSale('SALE-FOREIGN-LAYER', '2026-12-01T00:00:00.000Z');
    const tx = makeTx({ explicitSale: sale, logs: [{ sale_id: sale.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'FOREIGN-LAYER', quantity_consumed: 1, unit_cost: 6 }], layers: [{ id: 'FOREIGN-LAYER', product_id: PRODUCT_ID, tenant_id: 'TENANT-OTHER', batch_number: 'FOREIGN-BATCH' }] });
    const { engine, mutationSpy } = prepareEngine();
    await expect(engine.executeSalesReturn(makeCommand({ originalSaleId: sale.id, items: [{ productId: PRODUCT_ID, quantity: 1 }] }), tx)).rejects.toThrow('CROSS_TENANT_VIOLATION');
    expect(mutationSpy).not.toHaveBeenCalled();
  });


  it('does not treat another tenant warehouse batch as evidence that this product is batch-tracked', async () => {
    const sale = makeSale('SALE-FOREIGN-BATCH', '2026-12-01T00:00:00.000Z');
    const tx = makeTx({ explicitSale: sale,
      logs: [{ sale_id: sale.id, product_id: PRODUCT_ID, tenant_id: TENANT_ID, layer_id: 'LAYER-FOREIGN-BATCH', quantity_consumed: 1, unit_cost: 6 }],
      layers: [{ id: 'LAYER-FOREIGN-BATCH', product_id: PRODUCT_ID, tenant_id: TENANT_ID }],
      batches: [{ id: 'FOREIGN-BATCH', productId: PRODUCT_ID, tenantId: 'TENANT-OTHER', warehouseId: 'WAREHOUSE-001', branchId: 'BRANCH-001', quantity: 8 }]
    });
    const { engine, mutationSpy } = prepareEngine();
    await engine.executeSalesReturn(makeCommand({ originalSaleId: sale.id, items: [{ productId: PRODUCT_ID, quantity: 1 }] }), tx);
    expect((mutationSpy.mock.calls[0]?.[0] as any).batchNumber).toBeUndefined();
  });

  it('does not apply medicine batch mutations when the same SALE_RETURN idempotency key is replayed', async () => {
    const engine = UnifiedInventoryMutationEngine.getInstance();
    const existing = {
      id: 'ITX-RETURN-REPLAY',
      TransactionID: 'ITX-RETURN-REPLAY',
      idempotencyKey: 'RETURN-REPLAY-KEY',
      tenantId: TENANT_ID,
      before_qty: 0,
      after_qty: 4,
      QuantityChange: 4,
      unit_cost: 11,
      TransactionDate: '2026-12-10T00:00:00.000Z'
    };
    const transactions = { filter: vi.fn(() => ({ toArray: async () => [existing] })) };
    const tx = { table: (name: string) => name === 'inventoryTransactions' ? transactions : {} };
    const batchMutationSpy = vi.spyOn(engine as any, 'mutateMedicineBatch');
    const result = await (engine as any).mutateSingleItem({
      productId: PRODUCT_ID,
      warehouseId: 'WAREHOUSE-001',
      delta: 4,
      docType: 'SALE_RETURN',
      docId: 'RETURN-REPLAY',
      movementType: 'RETURN',
      unitCost: 11,
      userId: 'USER-001',
      tenantId: TENANT_ID,
      branchId: 'BRANCH-001',
      idempotencyKey: 'RETURN-REPLAY-KEY',
      timestamp: '2026-12-10T00:00:00.000Z'
    }, tx);
    expect(result).toMatchObject({ success: true, transactionId: 'ITX-RETURN-REPLAY', delta: 4 });
    expect(batchMutationSpy).not.toHaveBeenCalled();
  });

  it('rejects a zero-cost FIFO layer before any consumption writes', async () => {
    const layer = { id: 'LAYER-ZERO', product_id: PRODUCT_ID, tenant_id: TENANT_ID, quantity_remaining: 2, unit_cost: 0, unit_cost_currency: 'BASE' };
    const layerTable = {
      filter: vi.fn(() => ({ toArray: async () => [layer] })),
      update: vi.fn()
    };
    const logTable = { bulkAdd: vi.fn() };
    const tx = { table: (name: string) => name === 'inventory_layers' ? layerTable : logTable };

    await expect(FIFOEngine.consumeFIFO('SALE-001', PRODUCT_ID, 1, TENANT_ID, tx))
      .rejects.toThrow('FIFO_INVALID_LAYER_COST');
    expect(layerTable.update).not.toHaveBeenCalled();
    expect(logTable.bulkAdd).not.toHaveBeenCalled();
  });

  it('rejects a zero-cost FIFO layer at creation', async () => {
    const layerTable = { add: vi.fn() };
    const tx = { table: () => layerTable };

    await expect(FIFOEngine.addPurchaseLayer(PRODUCT_ID, 1, 0, 'PURCHASE-001', TENANT_ID, tx))
      .rejects.toThrow('FIFO_INVALID_LAYER_COST');
    expect(layerTable.add).not.toHaveBeenCalled();
  });
});
