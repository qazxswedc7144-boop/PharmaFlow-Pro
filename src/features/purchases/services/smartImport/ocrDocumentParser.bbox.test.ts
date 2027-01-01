import { describe, expect, it, vi } from 'vitest';
import { extractOCRWordsFromResult, extractRowsFromOCRWords, extractRowComponents, extractRowsFromOCRText, extractSupplier, parseNumber } from './ocrDocumentParser';
import { prepareImageForOCR } from './ocrImagePreprocessor';
type Field = { text: string; x: number; y: number };
function makeWords(fields: Field[]) {
  return fields.map(({ text, x, y }) => ({ text, confidence: 95, bbox: { x0: x, y0: y, x1: x + Math.max(12, text.length * 7), y1: y + 16 } }));
}
describe('OCR bounding-box column parser', () => {
  it('maps LTR columns and separates quantity, price and total', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'Product', x: 10, y: 10 }, { text: 'Qty', x: 220, y: 10 }, { text: 'Price', x: 330, y: 10 }, { text: 'Total', x: 440, y: 10 },
      { text: 'Amoxicillin', x: 10, y: 50 }, { text: '2', x: 220, y: 50 }, { text: '15.5', x: 330, y: 50 }, { text: '31', x: 440, y: 50 }
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ productName: 'Amoxicillin', quantity: 2, unitPrice: 15.5, total: 31, status: 'VALID' });
  });
  it('maps RTL Arabic columns', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'الإجمالي', x: 10, y: 10 }, { text: 'السعر', x: 140, y: 10 }, { text: 'الكمية', x: 260, y: 10 },
      { text: 'اسم', x: 400, y: 10 }, { text: 'الصنف', x: 440, y: 10 },
      { text: '30', x: 10, y: 50 }, { text: '10', x: 140, y: 50 }, { text: '3', x: 260, y: 50 }, { text: 'أموكسيسيلين', x: 400, y: 50 }
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ productName: 'أموكسيسيلين', quantity: 3, unitPrice: 10, total: 30 });
  });
  it('keeps batch, expiry and barcode out of financial columns', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'Item', x: 10, y: 10 }, { text: 'Qty', x: 150, y: 10 }, { text: 'Price', x: 230, y: 10 },
      { text: 'Total', x: 310, y: 10 }, { text: 'Batch', x: 390, y: 10 }, { text: 'Expiry', x: 490, y: 10 }, { text: 'Barcode', x: 590, y: 10 },
      { text: 'Vitamin C 500mg', x: 10, y: 50 }, { text: '2', x: 150, y: 50 }, { text: '5', x: 230, y: 50 },
      { text: '10', x: 310, y: 50 }, { text: 'LOT77', x: 390, y: 50 }, { text: '12/2027', x: 490, y: 50 }, { text: '6221234567890', x: 590, y: 50 }
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 2, unitPrice: 5, total: 10, batchNumber: 'LOT77', expiryDate: '2027-12-01', barcode: '6221234567890' });
  });
  it('maps MM-YYYY expiry and Arabic batch marker through spatial columns', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'Item', x: 10, y: 10 }, { text: 'Qty', x: 150, y: 10 }, { text: 'Price', x: 230, y: 10 },
      { text: 'Total', x: 310, y: 10 }, { text: 'Batch', x: 390, y: 10 }, { text: 'Expiry', x: 490, y: 10 },
      { text: 'Panadol', x: 10, y: 50 }, { text: '2', x: 150, y: 50 }, { text: '5', x: 230, y: 50 },
      { text: '10', x: 310, y: 50 }, { text: 'A12', x: 390, y: 50 }, { text: '06-2027', x: 490, y: 50 }
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ batchNumber: 'A12', expiryDate: '2027-06-01' });
  });

  it('excludes supplier and footer lines', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'Supplier', x: 10, y: 0 }, { text: 'Health Depot', x: 100, y: 0 },
      { text: 'Product', x: 10, y: 30 }, { text: 'Qty', x: 220, y: 30 }, { text: 'Price', x: 330, y: 30 }, { text: 'Total', x: 440, y: 30 },
      { text: 'Paracetamol', x: 10, y: 60 }, { text: '1', x: 220, y: 60 }, { text: '4', x: 330, y: 60 }, { text: '4', x: 440, y: 60 },
      { text: 'Grand', x: 10, y: 90 }, { text: 'Total', x: 50, y: 90 }, { text: '4', x: 440, y: 90 }
    ]));
    expect(rows).toHaveLength(1); expect(rows[0]?.productName).toBe('Paracetamol');
  });
  it('marks ambiguous numeric values as WARNING', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'Product', x: 10, y: 10 }, { text: 'Qty', x: 220, y: 10 }, { text: 'Price', x: 330, y: 10 }, { text: 'Total', x: 440, y: 10 },
      { text: 'Amoxicillin', x: 10, y: 50 }, { text: '2', x: 220, y: 50 }, { text: '15', x: 380, y: 50 }
    ]));
    expect(rows).toHaveLength(1); expect(rows[0]?.status).toBe('WARNING');
  });
  it('joins wrapped product names across physical lines', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'Product', x: 10, y: 10 }, { text: 'Qty', x: 220, y: 10 }, { text: 'Price', x: 330, y: 10 }, { text: 'Total', x: 440, y: 10 },
      { text: 'Amoxicillin', x: 10, y: 50 }, { text: '500mg', x: 10, y: 72 },
      { text: '2', x: 220, y: 72 }, { text: '5', x: 330, y: 72 }, { text: '10', x: 440, y: 72 }
    ]));
    expect(rows).toHaveLength(1); expect(rows[0]?.productName).toContain('Amoxicillin 500mg');
  });
  it('returns no spatial rows when bbox data is absent so caller can use text fallback', () => {
    expect(extractRowsFromOCRWords([{ text: 'Product Qty Price Total' }])).toEqual([]);
  });

  it('extracts Tesseract.js v7 hierarchical words and safely falls back to flat words', () => {
    const bbox = { x0: 10, y0: 20, x1: 40, y1: 35 };
    const nested = extractOCRWordsFromResult({ blocks: [{ paragraphs: [{ lines: [{ words: [
      { text: 'Panadol', confidence: 97, bbox }, { text: '', bbox }, { text: 'bad-box', bbox: { x0: 2, y0: 3, x1: 1, y1: 4 } }
    ] }] }] }] });
    expect(nested).toEqual([{ text: 'Panadol', confidence: 97, bbox }]);
    expect(extractOCRWordsFromResult({ blocks: [], words: [{ text: 'Fallback', bbox }] })).toEqual([{ text: 'Fallback', bbox }]);
    expect(extractOCRWordsFromResult({ blocks: [{ paragraphs: [] }] })).toEqual([]);
    expect(extractOCRWordsFromResult(undefined)).toEqual([]);
  });

  it('keeps a wide RTL product name intact without mixing adjacent numeric columns', () => {
    const rows = extractRowsFromOCRWords(makeWords([
      { text: 'الإجمالي', x: 15, y: 10 }, { text: 'السعر', x: 115, y: 10 },
      { text: 'الكمية', x: 165, y: 10 }, { text: 'رقم التشغيلة', x: 260, y: 10 },
      { text: 'اسم الصنف', x: 555, y: 10 },
      { text: 'أموكسيسيلين', x: 575, y: 50 }, { text: 'كلافولانيك', x: 480, y: 50 }, { text: '625mg', x: 400, y: 50 },
      { text: '625', x: 15, y: 50 }, { text: '12.5', x: 115, y: 50 },
      { text: '2', x: 165, y: 50 }, { text: 'LOT-778', x: 260, y: 50 }
    ]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ productName: 'أموكسيسيلين كلافولانيك 625mg', quantity: 2, unitPrice: 12.5, total: 625, batchNumber: 'LOT-778' });
  });

  it('does not interpret decimal prices as expiry dates', () => {
    const parsed = extractRowComponents('Panadol 2 5.25 12.00 112.25');
    expect(parsed?.expiryDate).toBeUndefined();
    expect(parsed?.numbers).toEqual([2, 5.25, 12, 112.25]);
  });

  it('extracts supplier before the buyer line labelled السادة', () => {
    expect(extractSupplier('مستودع الشفاء\nالسادة/ صيدلية الأمل')).toBe('مستودع الشفاء');
  });

  it('does not stop at فاتورة المبيعات before the table and first item row', () => {
    const rows = extractRowsFromOCRText('فاتورة المبيعات\nالصنف الكمية سعر الاجمالي\nباراسيتامول 2 5 10\nاجمالي الفاتورة 10');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.productName).toContain('باراسيتامول');
  });

  it('extracts Arabic batch marker and MM/YYYY or MM-YYYY expiry without treating codes as numbers', () => {
    expect(extractRowComponents('Panadol تشغيلة A12 06/2027 2 5 10')).toMatchObject({ batchNumber: 'A12', expiryDate: '2027-06-01' });
    expect(extractRowComponents('Panadol تشغيلة A12 06-2027 2 5 10')).toMatchObject({ batchNumber: 'A12', expiryDate: '2027-06-01' });
    const codes = extractRowComponents('Panadol B12345 A12 2 5 10');
    expect(codes?.batchNumber).toBeUndefined();
    expect(codes?.numbers).toEqual([2, 5, 10]);
  });

  it('normalizes Arabic-Indic digits', () => { expect(parseNumber('٣')).toBe(3); expect(parseNumber('١٥٫٥')).toBe(15.5); });
});
describe('OCR image preprocessing fallback', () => {
  it('returns original string source in Node', async () => {
    const original = 'data:image/png;base64,AA==';
    await expect(prepareImageForOCR(original)).resolves.toBe(original);
  });
  it('returns original File when browser APIs are unavailable', async () => {
    const original = new File(['image'], 'invoice.png', { type: 'image/png' });
    const doc = globalThis.document; vi.stubGlobal('document', undefined);
    await expect(prepareImageForOCR(original)).resolves.toBe(original);
    vi.stubGlobal('document', doc);
  });
});
