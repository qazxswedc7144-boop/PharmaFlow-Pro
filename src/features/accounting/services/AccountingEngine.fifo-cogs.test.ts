import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { AccountingEngine } from './AccountingEngine';
import { AccountingRepository } from '@/database/repositories/AccountingRepository';
import { CurrencyService } from '@/services/localization/CurrencyService';
import { db } from '@/core/db';

const ACCOUNTS = {
  CASH: 'ACC-101',
  RECEIVABLE: 'ACC-103',
  SALES_REVENUE: 'ACC-401',
  COGS: 'ACC-501',
  INVENTORY: 'ACC-102',
  TAX_PAYABLE: 'ACC-202'
};

const makeSale = (overrides: Record<string, unknown> = {}) => ({
  id: 'SALE-FIFO-001',
  SaleID: 'SALE-FIFO-001',
  date: '2026-12-07T00:00:00.000Z',
  paymentStatus: 'Credit',
  currencyCode: 'USD',
  totalAmount: 500,
  revenueAmount: 500,
  taxAmount: 0,
  tenantId: 'TENANT-FIFO-001',
  branchId: 'BRANCH-FIFO-001',
  items: [],
  ...overrides
} as any);

const sumSide = (entry: any, accountId: string, side: 'debit' | 'credit') =>
  entry.lines
    .filter((line: any) => line.accountId === accountId)
    .reduce((sum: number, line: any) => sum + line[side], 0);

describe('AccountingEngine FIFO COGS alignment', () => {
  beforeEach(() => {
    vi.spyOn(AccountingEngine, 'getCoreAccount').mockImplementation(async (type: any) => ACCOUNTS[type] || 'ACC-GENERIC');
    vi.spyOn(CurrencyService, 'convertToBase').mockImplementation(async (amount: number) => ({
      baseAmount: amount * 3,
      rate: 3
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('posts the exact aggregate cost of multiple consumed FIFO layers, not the product default cost', async () => {
    const consumedLayers = [
      { quantity: 2, unitCost: 10 },
      { quantity: 3, unitCost: 20 }
    ];
    const fifoTotal = consumedLayers.reduce((sum, layer) => sum + layer.quantity * layer.unitCost, 0);
    const convertSpy = vi.mocked(CurrencyService.convertToBase);

    const entry = await AccountingEngine.generateSalesEntry(
      makeSale({ items: [{ productId: 'PRODUCT-FIFO-001', qty: 5, batchId: 'BATCH-DEFAULT-999' }] }),
      [{ productId: 'PRODUCT-FIFO-001', qty: 5, batchId: 'BATCH-DEFAULT-999' } as any],
      { totalCost: fifoTotal, currency: 'BASE', itemCosts: { 'PRODUCT-FIFO-001': fifoTotal } }
    );

    // FIFO layers are already normalized to base currency; COGS must not be converted again.
    expect(fifoTotal).toBe(80);
    expect(convertSpy).toHaveBeenCalledWith(500, 'USD', '2026-12-07T00:00:00.000Z');
    expect(convertSpy).not.toHaveBeenCalledWith(80, 'USD', '2026-12-07T00:00:00.000Z');
    expect(sumSide(entry, ACCOUNTS.COGS, 'debit')).toBe(80);
    expect(sumSide(entry, ACCOUNTS.INVENTORY, 'credit')).toBe(80);
    expect(entry.lines.reduce((sum, line) => sum + line.debit, 0))
      .toBe(entry.lines.reduce((sum, line) => sum + line.credit, 0));
  });

  it('reverses FIFO COGS for a sales return using the returned-layer cost', async () => {
    const returnedLayerCost = 2 * 10 + 3 * 20;
    const convertSpy = vi.mocked(CurrencyService.convertToBase);

    const entry = await AccountingEngine.generateReturnEntry(
      makeSale({ id: 'SALE-RETURN-FIFO-001', SaleID: 'SALE-RETURN-FIFO-001' }),
      [{ productId: 'PRODUCT-FIFO-001', qty: 5 } as any],
      { totalCost: returnedLayerCost, currency: 'BASE', itemCosts: { 'PRODUCT-FIFO-001': returnedLayerCost } }
    );

    expect(convertSpy).toHaveBeenCalledWith(500, 'USD', '2026-12-07T00:00:00.000Z');
    expect(convertSpy).not.toHaveBeenCalledWith(80, 'USD', '2026-12-07T00:00:00.000Z');
    expect(sumSide(entry, ACCOUNTS.INVENTORY, 'debit')).toBe(80);
    expect(sumSide(entry, ACCOUNTS.COGS, 'credit')).toBe(80);
    expect(entry.lines.reduce((sum, line) => sum + line.debit, 0))
      .toBe(entry.lines.reduce((sum, line) => sum + line.credit, 0));
  });

  it('keeps the legacy batch-cost fallback only when no costResult is supplied', async () => {
    vi.spyOn(db.medicineBatches, 'get').mockResolvedValue({ id: 'BATCH-LEGACY-001', unitCost: 7 } as any);
    const entry = await AccountingEngine.generateSalesEntry(
      makeSale(),
      [{ productId: 'PRODUCT-LEGACY-001', qty: 4, batchId: 'BATCH-LEGACY-001' } as any]
    );

    expect(sumSide(entry, ACCOUNTS.COGS, 'debit')).toBe(28);
    expect(sumSide(entry, ACCOUNTS.INVENTORY, 'credit')).toBe(28);
  });

  it('passes the supplied FIFO result through postInvoice to the sales journal builder', async () => {
    const generated = {
      id: 'JE-TEMP',
      entry_id: 'JE-TEMP',
      lines: [{ id: 'JL-TEMP', entryId: 'JE-TEMP', entry_id: 'JE-TEMP', debit: 10, credit: 10 }]
    } as any;
    const generateSpy = vi.spyOn(AccountingEngine, 'generateSalesEntry').mockResolvedValue(generated);
    const addSpy = vi.spyOn(AccountingRepository, 'addEntry').mockResolvedValue(undefined as any);
    const costResult = { totalCost: 80, currency: 'BASE' as const };

    await AccountingEngine.postInvoice({
      ...makeSale(),
      type: 'SALE',
      transactionUuid: 'FIFO-POST-001'
    }, costResult, {} as any);

    expect(generateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SALE' }),
      expect.any(Array),
      costResult
    );
    expect(addSpy).toHaveBeenCalledOnce();
  });

  it('keeps edit reversals on the persisted-entry reversal path without recalculating FIFO', async () => {
    const entriesTable = {
      where: vi.fn(() => ({
        equals: vi.fn(() => ({
          and: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) }))
        }))
      }))
    };
    const tx = { table: vi.fn(() => entriesTable) };
    const generateSpy = vi.spyOn(AccountingEngine, 'generateSalesEntry');

    await AccountingEngine.postInvoice({
      id: 'SALE-REVERSAL-001',
      type: 'SALE',
      isReversal: true,
      tenantId: 'TENANT-FIFO-001',
      branchId: 'BRANCH-FIFO-001',
      transactionUuid: 'FIFO-REVERSAL-001'
    } as any, { totalCost: 80 }, tx as any);

    expect(tx.table).toHaveBeenCalledWith('journalEntries');
    expect(generateSpy).not.toHaveBeenCalled();
  });

  it('fails closed on an invalid supplied FIFO total instead of silently falling back', async () => {
    await expect(AccountingEngine.generateSalesEntry(
      makeSale(),
      [],
      { totalCost: Number.NaN }
    )).rejects.toThrow('Invalid FIFO cost result supplied for sales journal posting.');
  });
  it('rejects a zero or invalid FIFO line cost instead of accepting it as a valid COGS result', async () => {
    await expect(AccountingEngine.generateSalesEntry(
      makeSale(),
      [{ productId: 'PRODUCT-FIFO-001', qty: 1 } as any],
      { totalCost: 0, currency: 'BASE', itemCosts: { 'PRODUCT-FIFO-001': 0 } }
    )).rejects.toThrow('Invalid FIFO cost result supplied for sales journal posting.');
  });

});
