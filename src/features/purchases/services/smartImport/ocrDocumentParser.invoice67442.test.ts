import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractDate, extractInvoiceNumber, parseNumber, OCRDocumentParser } from './ocrDocumentParser';

const invoice67442 = `
محلات اخوان جميل للأدوية و المستلزمات الطبية 0
GAMEEL BRTHERS STORES
اب شارع الادوية
تلفون: 04-427925    تلفون: 777469642    Tel: 777469642    04-427925
فاكس: Fax:
فرع: المركز الرئيسي
فاتورة بيع معلقة
رقم الصفحة: Page 1 of 1    عدد مرات الطباعة: 1
رقم الفاتورة: 67442    مندوب البيع: المحل
التاريخ: 2026/12/28    رقم القيد: 67656    المستودع: الرئيسي
رقم العميل: 010788    ملاحظات:
المطلوب من الأخوة/ عبد الله الكهلاني نقديات    العنوان: اب سائله جبله
اسم الصنف | الكمية | تاريخ الإنتهاء | السعر | البونص | الوحدة | القيمة
1) اسبرين 75 ملجم 56 قرص سبافارما | 1 | 2027/10/01 | 760 | 0 | باكت | 760.00
جاتوكير ام 50/1000 ملجم 30 قرص اليمنيه
المصريه | 1 | 2028/11/01 | 3,180 | 0 | باكت | 3,180.00
3) بيستول 5 ملغ اقراص عادي الجبل | 2 | 2028/07/01 | 1,200 | 0 | باكت | 2,400.00
سوفيكان اقراص 20 ملجم الجبل اتروليب
ليبتور | 1 | 2028/01/01 | 4,200 | 0 | باكت | 4,200.00
5) جليميبرايد دنك 3 ملجم الغزالي | 1 | 2028/11/30 | 3,400 | 0 | باكت | 3,400.00
6) فلوماكس كبسول 30 ك الاوربية الفتح | 1 | 2028/06/01 | 2,950 | 0 | باكت | 2,950.00
جاتوكير ام 50/1000 ملجم 30 قرص اليمنيه
المصريه | 1 | 2028/04/01 | 3,180 | 0 | باكت | 3,180.00
8) ديبوسلين 1.2 فيال (بنزاتين) الفتح الاوربي | 3 | 2027/09/01 | 420 | 0 | حبه | 1,260.00
الإجمالي: فقط واحد وعشرون ألف وثلاثمائة وثلاثون ريال يمني 21,330.00
استلمت البضاعة كاملة وسليمة وتصبح مديونيتي حتى تاريخ هذا المستند (186,533.00) ريال يمني وأتعهد بدفع ثمن هذه الفاتورة خلال 10
تنبيه هام:- الأصناف قريبة الإنتهاء ترد قبل سبعة اشهر من تاريخ الإنتهاء - ولن يتم اعتماد اي مبلغ الا بسند رسمي
أمين المخازن: مودرن    اسم المحصل    المبيعات    المستلم    الاسم:    التوقيع:
وقت الحفظ: 05:34:03م 29/12/2026
اضي - وقت طباعة الفاتورة : 05:34:54م 29/12/2026
`;

describe('OCR invoice parser regression — invoice 67442', () => {
  it('extracts only the eight product rows and keeps header metadata separate from expiry dates', () => {
    const result = OCRDocumentParser.parseText(invoice67442);
    expect(result.invoiceNumber).toBe('67442');
    expect(result.date).toBe('2026-12-28');
    expect(result.supplier).toBe('محلات اخوان جميل للأدوية و المستلزمات الطبية');
    expect(result.rows).toHaveLength(8);
    expect(result.rows.map(row => row.quantity)).toEqual([1, 1, 2, 1, 1, 1, 1, 3]);
    expect(result.rows.map(row => row.unitPrice)).toEqual([760, 3180, 1200, 4200, 3400, 2950, 3180, 420]);
    expect(result.rows.map(row => row.total)).toEqual([760, 3180, 2400, 4200, 3400, 2950, 3180, 1260]);
    expect(result.rows.map(row => row.bonusQty)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(result.rows.map(row => row.expiryDate)).toEqual([
      '2027-10-01', '2028-11-01', '2028-07-01', '2028-01-01',
      '2028-11-30', '2028-06-01', '2028-04-01', '2027-09-01'
    ]);
    expect(result.rows[1]?.productName).toContain('المصريه');
    expect(result.rows[3]?.productName).toContain('ليبتور');
    expect(result.rows.reduce((sum, row) => sum + (row.total ?? 0), 0)).toBe(21330);
    expect(result.rows.every(row => row.unit)).toBe(true);
  });


  it('parses Tesseract-style space-delimited rows, kashida headers, reversed date labels, and trailing wrapped names', () => {
    const text = `
محلات اخوان جميل للأدوية و المستلزمات الطبية 0
رقم الفاتورة: 67442
2026/12/28 التاريخ:
اسم الصــــنف    الكمية    تاريخ الإنتهاء    السعر    البونص    الوحدة    القيمة
1 اسبرين 75 ملجم 56 قرص سبافارما 1 2027/10/01 760 0 باكت 760.00
جاتوكير ام 50/1000 ملجم 30 قرص اليمنيه 1 2028/11/01 3,180 0 باكت 3,180.00
المصريه
3 بيستول 5 ملغ اقراص عادي الجبل 2 2028/07/01 1,200 0 باكت 2,400.00
سوفيكان اقراص 20 ملجم الجبل اتروليب 1 2028/01/01 4,200 0 باكت 4,200.00
ليبتور
5 جليميبرايد دنك 3 ملجم الغزالي 1 2028/11/30 3,400 0 باكت 3,400.00
6 فلوماكس كبسول 30 ك الاوربية الفتح 1 2028/06/01 2,950 0 باكت 2,950.00
جاتوكير ام 50/1000 ملجم 30 قرص اليمنيه 1 2028/04/01 3,180 0 باكت 3,180.00
المصريه
8 ديبوسلين 1.2 فيال (بنزاتين) الفتح الاوربي 3 2027/09/01 420 0 حبه 1,260.00
الإجمـــــالي: فقط واحد وعشرون ألف وثلاثمائة وثلاثون ريال يمني 21,330.00
استلمت البضاعة كاملة وسليمة وتصبح مديونيتي حتى تاريخ هذا المستند (186,533.00) ريال يمني
`;
    const result = OCRDocumentParser.parseText(text);
    expect(result.invoiceNumber).toBe('67442');
    expect(result.date).toBe('2026-12-28');
    expect(result.rows).toHaveLength(8);
    expect(result.rows[1]?.productName).toContain('جاتوكير ام');
    expect(result.rows[1]?.productName).toContain('المصريه');
    expect(result.rows[3]?.productName).toContain('سوفيكان');
    expect(result.rows[3]?.productName).toContain('ليبتور');
    expect(result.rows[4]?.productName).not.toContain('ليبتور');
    expect(result.rows[6]?.productName).toContain('المصريه');
    expect(result.rows.reduce((sum, row) => sum + (row.total ?? 0), 0)).toBe(21330);
  });

  it('uses a strict arithmetic fallback when the table header is missing', () => {
    const result = OCRDocumentParser.parseText(`
تلفون: 777469642
اسم دواء تجريبي 2 2028/07/01 1200 0 باكت 2400.00
الإجمـــــالي: فقط ألفان وأربعمائة ريال يمني 2,400.00
`);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ productName: 'اسم دواء تجريبي', quantity: 2, unitPrice: 1200, total: 2400 });
  });

  it('parses reversed RTL/LTR column order without treating expiry as the invoice date', () => {
    const text = `
فاتورة رقم: 67442
التاريخ: 2026-12-28
اسم الصنف | القيمة | الوحدة | البونص | السعر | تاريخ الانتهاء | الكمية
اسبرين 75 ملجم 56 قرص سبافارما | 760.00 | باكت | 0 | 760 | 2027-10-01 | 1
الإجمالي: 760.00
`;
    const result = OCRDocumentParser.parseText(text);
    expect(result.invoiceNumber).toBe('67442');
    expect(result.date).toBe('2026-12-28');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      quantity: 1, unitPrice: 760, total: 760, bonusQty: 0, expiryDate: '2027-10-01'
    });
  });

  it('keeps thousands groups intact across Arabic commas and OCR dot separators', () => {
    expect(parseNumber('1،200')).toBe(1200);
    expect(parseNumber('3.400')).toBe(3400);
    expect(parseNumber('2,950')).toBe(2950);
    expect(parseNumber('2,400.00')).toBe(2400);

    const result = OCRDocumentParser.parseText(`
اسم الصنف | الكمية | السعر | القيمة
دواء ألف 1 1،200 0 باكت 1،200.00
دواء باء 1 3.400 0 باكت 3.400
دواء جيم 1 2,950 0 باكت 2,950.00
`);
    expect(result.rows.map(row => row.unitPrice)).toEqual([1200, 3400, 2950]);
    expect(result.rows.map(row => row.total)).toEqual([1200, 3400, 2950]);
  });

  it('extracts invoice number in reversed order and from the adjacent header line', () => {
    expect(extractInvoiceNumber('67442 رقم الفاتورة:\nاسم الصنف | الكمية | السعر')).toBe('67442');
    expect(extractInvoiceNumber('رقم الفاتورة:\n67442\nاسم الصنف | الكمية | السعر')).toBe('67442');
    expect(extractInvoiceNumber('رقم العميل: 123456\nرقم القيد: 765432\nرقم الفاتورة:\n67442\nاسم الصنف | الكمية | السعر')).toBe('67442');
    expect(extractInvoiceNumber('تلفون: 04-427925\n777469642\nاسم الصنف | الكمية | السعر')).toBeUndefined();
  });

  it('preserves alphanumeric invoice references while excluding dates and phone numbers', () => {
    expect(extractInvoiceNumber('رقم الفاتورة: INV-2026-001\nاسم الصنف | الكمية | السعر')).toBe('INV-2026-001');
    expect(extractInvoiceNumber('INV-2026-001 رقم الفاتورة:\nاسم الصنف | الكمية | السعر')).toBe('INV-2026-001');
    expect(extractInvoiceNumber('رقم الفاتورة:\nINV-2026-001\nاسم الصنف | الكمية | السعر')).toBe('INV-2026-001');
    expect(extractInvoiceNumber('رقم الفاتورة: 2026-12-28\nاسم الصنف | الكمية | السعر')).toBeUndefined();
    expect(extractInvoiceNumber('رقم الفاتورة: 777469642\nاسم الصنف | الكمية | السعر')).toBeUndefined();
  });

  it('keeps decimal values distinct from dot-grouped thousands', () => {
    expect(parseNumber('3.400')).toBe(3400);
    expect(parseNumber('1.2')).toBe(1.2);
    expect(parseNumber('760.00')).toBe(760);
    expect(parseNumber('2,400.00')).toBe(2400);
  });

  it('uses a plausible header date fallback but never an expiry date below the table header', () => {
    expect(extractDate('2026-12-28\nاسم الصنف | الكمية | تاريخ الانتهاء | السعر')).toBe('2026-12-28');
    expect(extractDate('تاريخ\n2026 / 12 / 28\nاسم الصنف | الكمية | تاريخ الانتهاء | السعر')).toBe('2026-12-28');
    expect(extractDate('اسم الصنف | الكمية | تاريخ الانتهاء | السعر\nدواء 1 2028-07-01 100')).toBeUndefined();
  });

  it('keeps the invoice date input LTR, initialized to today, and within the mobile card', () => {
    const componentSource = readFileSync(
      new URL('../../components/smartImport/SmartImportSupplierResolution.tsx', import.meta.url),
      'utf8'
    );
    expect(componentSource).toMatch(/<input\s+type="date"\s+dir="ltr"/);
    expect(componentSource).toContain('defaultValue={new Date().toISOString().slice(0, 10)}');
    expect(componentSource).toContain('min-w-0 max-w-full text-left');
    expect(componentSource).not.toContain('min-w-[130px]');
    expect(componentSource).toContain('placeholder="رقم الفاتورة"');
    expect(componentSource).toContain('min-w-[105px]');
  });

  it('does not parse header phone lines or footer totals as products', () => {
    const result = OCRDocumentParser.parseText(`
محلات اخوان جميل للأدوية و المستلزمات الطبية 0
تلفون: 04-427925
اسم الصنف | الكمية | السعر | القيمة
تلفون 2 7469642
الإجمالي: 21,330.00
استلمت البضاعة كاملة وسليمة
مودرن وقت الحفظ: التوقيع
`);
    expect(result.rows).toEqual([]);
  });
});
