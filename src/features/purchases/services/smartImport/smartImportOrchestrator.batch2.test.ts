import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ColumnIntelligence } from './columnIntelligence';
import { SmartImportOrchestrator } from './smartImportOrchestrator';
import { MultiStagePipeline } from './providers/multiStagePipeline';
import type { ExtractedImportRow } from './types';

const row = (overrides: Partial<ExtractedImportRow> = {}): ExtractedImportRow => ({
  rowNumber: 1,
  rawCells: {},
  productName: 'دواء تجريبي',
  quantity: 1,
  unitPrice: 10_000,
  status: 'VALID',
  validationIssues: [],
  ...overrides
});

describe('purchase smart import batch 2 integrity', () => {
  it('maps percentage and fixed discount columns independently, including generic % headings', () => {
    expect(ColumnIntelligence.matchColumnHeader('نسبة الخصم').targetField).toBe('discount');
    expect(ColumnIntelligence.matchColumnHeader('Discount %').targetField).toBe('discount');
    expect(ColumnIntelligence.matchColumnHeader('الخصم').targetField).toBe('discountAmount');
    expect(ColumnIntelligence.matchColumnHeader('قيمة الخصم').targetField).toBe('discountAmount');
    expect(ColumnIntelligence.matchColumnHeader('Discount Amount').targetField).toBe('discountAmount');
  });

  it('classifies legacy canonical discount values using the source header marker', () => {
    const makeDoc = (header: string) => ({
      tables: [{
        headers: [header],
        isPrimaryInvoiceTable: true,
        rows: [{ cells: { productName: 'دواء', quantity: 1, unitPrice: 1_000, discount: 10 }, rawCells: ['10'] }]
      }]
    }) as any;
    const percentageRows = MultiStagePipeline.extractRowsFromCanonicalDoc(makeDoc('Discount %'));
    expect(percentageRows).toHaveLength(1);
    const percentage = percentageRows[0]!;
    const fixedRows = MultiStagePipeline.extractRowsFromCanonicalDoc(makeDoc('Discount'));
    expect(fixedRows).toHaveLength(1);
    const fixed = fixedRows[0]!;
    expect(percentage.discountPercent).toBe(10);
    expect(percentage.discountAmount).toBeUndefined();
    expect(fixed.discountPercent).toBe(0);
    expect(fixed.discountAmount).toBe(10);
  });

  it('converts 10% of 10,000 into a fixed discount amount of 1,000 and net 9,000', () => {
    const items = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ discountPercent: 10 })],
      'PUR-TEST-1'
    );
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.discount_val).toBe(1_000);
    expect(item.sum).toBe(9_000);
  });

  it('prefers an explicit fixed discount amount and does not subtract it twice from an authoritative net total', () => {
    const fixedItems = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ discountAmount: 500 })],
      'PUR-TEST-2'
    );
    expect(fixedItems).toHaveLength(1);
    const fixed = fixedItems[0]!;
    expect(fixed.discount_val).toBe(500);
    expect(fixed.sum).toBe(9_500);

    const netTotalItems = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ discountPercent: 10, total: 9_000 })],
      'PUR-TEST-3'
    );
    expect(netTotalItems).toHaveLength(1);
    const netTotal = netTotalItems[0]!;
    expect(netTotal.discount_val).toBe(1_000);
    expect(netTotal.sum).toBe(9_000);
  });

  it('passes batchNumber and bonusQty as structured informational item fields without changing stock quantity', () => {
    const items = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ batchNumber: 'BATCH-42', bonusQty: 3 })],
      'PUR-TEST-4'
    );
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.batchNumber).toBe('BATCH-42');
    expect(item.bonusQty).toBe(3);
    expect(item.qty).toBe(1);
    expect(item.quantity).toBe(1);

    const negativeBonusItems = SmartImportOrchestrator.convertToInvoiceItems(
      [row({ bonusQty: -4 })],
      'PUR-TEST-5'
    );
    expect(negativeBonusItems[0]!.bonusQty).toBe(0);
    expect(negativeBonusItems[0]!.qty).toBe(1);
  });

  it('guards otherFees before addInvoice only for existing invoice edits', () => {
    const source = readFileSync(new URL('../../hooks/usePurchases.ts', import.meta.url), 'utf8');
    const guardStart = source.indexOf('if (editingInvoiceId && Number(currentAdjData.otherFees) > 0)');
    const addInvoiceCall = source.indexOf('await addInvoice(', guardStart);
    expect(guardStart).toBeGreaterThan(-1);
    expect(addInvoiceCall).toBeGreaterThan(guardStart);
    expect(source.slice(guardStart, addInvoiceCall)).toContain(
      'لا يمكن تعديل فاتورة مشتريات تتضمن رسوماً إضافية (otherFees) لأن نموذج الفاتورة الحالي لا يحفظها بشكل مستقل.'
    );
  });

  it('subtracts fixed line discounts before the invoice-level discount and sends its amount to sync', () => {
    const source = readFileSync(new URL('../../hooks/usePurchases.ts', import.meta.url), 'utf8');
    expect(source).toContain('const lineDiscountAmount = currentItems.reduce(');
    expect(source).toContain('const netLineSubtotal = Math.max(0, subtotal - lineDiscountAmount)');
    expect(source).toContain('discountAmount: discount');
  });
});
