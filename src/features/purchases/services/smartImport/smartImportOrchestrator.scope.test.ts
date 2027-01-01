import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractedImportRow } from './types';
import { MultiStagePipeline } from './providers/multiStagePipeline';
import { ColumnIntelligence } from './columnIntelligence';
import { readFileSync } from 'node:fs';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { SmartImportOrchestrator } from './smartImportOrchestrator';
import { SourceDetector } from './sourceDetector';
import { parseDrugLine, parseDrugLines } from './drugLineParser';
import { extractRowsFromOCRText, extractRowsFromOCRWords, parseOCRDate, parseRow } from './ocrDocumentParser';
import { DataValidator } from './dataValidator';
import { ImageOptimizer } from './performance/imageOptimizer';

const activateSession = (scope: { tenantId: string; branchId: string; userId: string }) => {
  const user = {
    id: scope.userId,
    User_Email: `${scope.userId}@example.com`,
    tenantId: scope.tenantId,
    branchId: scope.branchId,
    role: 'TENANT_ADMIN'
  } as any;

  TokenProvider.setSession(user, `token-${scope.userId}`, {
    tenantId: scope.tenantId,
    branchId: scope.branchId,
    roles: ['TENANT_ADMIN']
  });
  useAuthStore.getState().setActiveBranches(scope.branchId ? [scope.branchId] : [], true);
};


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

describe('SmartImportOrchestrator fail-closed session scope', () => {
  beforeEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().setActiveBranches([], false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
    useAuthStore.getState().setActiveBranches([], false);
  });

  it('rejects analyzeInvoice and parseToCanonicalDocument when no authenticated session exists', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');

    await expect(SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc')).rejects.toThrow(
      /UNAUTHENTICATED/
    );
    await expect(SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')).rejects.toThrow(
      /UNAUTHENTICATED/
    );
    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('rejects legacy DEFAULT_TENANT and WH-MAIN placeholders in session or caller options', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');

    activateSession({ tenantId: 'DEFAULT_TENANT', branchId: 'branch-a', userId: 'user-a' });
    await expect(SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc')).rejects.toThrow(
      /TRUSTED_TENANT_CONTEXT_REQUIRED/
    );

    activateSession({ tenantId: 'tenant-a', branchId: 'WH-MAIN', userId: 'user-a' });
    await expect(SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')).rejects.toThrow(
      /TRUSTED_BRANCH_CONTEXT_REQUIRED/
    );

    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });
    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', { tenantId: 'DEFAULT_TENANT' })
    ).rejects.toThrow(/TRUSTED_TENANT_CONTEXT_REQUIRED/);
    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc', { branchId: 'WH-MAIN' })
    ).rejects.toThrow(/TRUSTED_BRANCH_CONTEXT_REQUIRED/);

    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('rejects mismatched caller-supplied tenantId or branchId', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');
    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', { tenantId: 'tenant-b' })
    ).rejects.toThrow(/CROSS_TENANT_VIOLATION/);

    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc', { branchId: 'branch-b' })
    ).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);

    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('passes the scope gate when a valid trusted session is active', async () => {
    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    const validateSpy = vi.spyOn(SourceDetector, 'validateFile').mockReturnValue({
      isValid: false,
      sourceType: 'CSV' as any,
      fileName: 'invoice.csv',
      fileSize: 0,
      errorMessage: 'STOP_AFTER_SCOPE_CHECK'
    });

    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', {
        tenantId: 'tenant-a',
        branchId: 'branch-a'
      })
    ).rejects.toThrow('STOP_AFTER_SCOPE_CHECK');

    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')
    ).rejects.toThrow('STOP_AFTER_SCOPE_CHECK');

    expect(validateSpy).toHaveBeenCalledTimes(2);
  });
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

describe('Yemeni pharmaceutical drug-line parsing regressions', () => {
  afterEach(() => vi.restoreAllMocks());
  it('separates item code, clean drug name, strength, dosage form and agent', () => {
    const parsed = parseDrugLine('12 جليمبرايد دنك 3 ملجم اقراص الغزالي');
    expect(parsed.itemCode).toBe('12');
    expect(parsed.drugName).toBe('جليمبرايد دنك');
    expect(parsed.strength).toBe('3 ملجم');
    expect(parsed.dosageForm).toBe('اقراص');
    expect(parsed.agent).toBe('الغزالي');
    expect(parsed.lineBoundary).toBe(true);
  });

  it('recognizes common Yemeni Arabic and Latin strengths without mixing them into the name', () => {
    const examples: Array<[string, string]> = [
      ['دواء 500 ملجم اقراص', '500 ملجم'],
      ['دواء 100 مل شراب', '100 مل'],
      ['دواء 5% كريم', '5%'],
      ['دواء 1 جم فوار', '1 جم'],
      ['دواء 250 mg cap', '250 mg']
    ];
    for (const [line, expected] of examples) {
      expect(parseDrugLine(line).strength).toBe(expected);
      expect(parseDrugLine(line).drugName).toBe('دواء');
    }
  });

  it('removes noisy OCR fragments without deleting the actual medicine name', () => {
    const parsed = parseDrugLine('[ESE II * EY LV 12 جليمبرايد دنك 500 mg tab سبافارما');
    expect(parsed.itemCode).toBe('12');
    expect(parsed.drugName).toBe('جليمبرايد دنك');
    expect(parsed.strength).toBe('500 mg');
    expect(parsed.dosageForm?.toLowerCase()).toBe('tab');
    expect(parsed.agent).toBe('سبافارما');
    expect(parsed.drugName).not.toMatch(/ESE|EY|LV|\bII\b/);
  });

  it('keeps adjacent physical OCR lines as separate drug rows and boundaries', () => {
    const rows = parseDrugLines(['جليمبرايد 3 ملجم اقراص الغزالي', 'ميتفورمين 500 ملجم اقراص سبافارما'].join(String.fromCharCode(10)));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.drugName).toBe('جليمبرايد');
    expect(rows[1]?.drugName).toBe('ميتفورمين');
    expect(rows.every(row => row.lineBoundary)).toBe(true);
    const ocrRows = extractRowsFromOCRText([
      'جليمبرايد 3 ملجم اقراص الغزالي',
      'ميتفورمين 500 ملجم اقراص سبافارما'
    ].join(String.fromCharCode(10)));
    expect(ocrRows).toHaveLength(2);
    expect(ocrRows[0]?.productName).toBe('جليمبرايد');
    expect(ocrRows[1]?.productName).toBe('ميتفورمين');
    expect(ocrRows.every(row => row.status === 'WARNING')).toBe(true);
  });

  it('rejects OCR dates before 2020 while accepting dates from 2020 onward', () => {
    expect(parseOCRDate('2001-07-01')).toBeUndefined();
    expect(parseOCRDate('2019-12-31')).toBeUndefined();
    expect(parseOCRDate('2020-01-01')).toBe('2020-01-01');
  });

  it('preserves missing quantity as zero and marks the row for human review', () => {
    const validated = DataValidator.validateRow({
      productName: 'جليمبرايد دنك',
      unitPrice: 500
    }, 1, new Map());
    expect(validated.quantity).toBe(0);
    expect(validated.status).toBe('WARNING');
    expect(validated.validationIssues.join(' ')).toContain('الكمية مفقودة أو غير مقروءة');
    const canonicalRows = MultiStagePipeline.extractRowsFromCanonicalDoc({
      tables: [{ headers: [], isPrimaryInvoiceTable: true, rows: [{ cells: { productName: 'دواء', unitPrice: 500 }, rawCells: [] }] }]
    } as any);
    expect(canonicalRows[0]?.quantity).toBe(0);
    expect(canonicalRows[0]?.status).toBe('WARNING');
    const draftItems = SmartImportOrchestrator.convertToInvoiceItems([row({ quantity: 0 })], 'PUR-MISSING-QTY');
    expect(draftItems[0]?.qty).toBe(0);
    const applyGuard = readFileSync(new URL('./batchProcessing/batchResolutionService.ts', import.meta.url), 'utf8');
    expect(applyGuard).toContain('SMART_IMPORT_QUANTITY_REVIEW_REQUIRED');
  });

  it('uses compressed JPEG camera data before Gemini and retains the AbortController timeout contract', async () => {
    const optimizeSpy = vi.spyOn(ImageOptimizer, 'optimizeForOcr').mockResolvedValue({
      dataUrl: 'data:image/jpeg;base64,compressed-camera-image',
      width: 1600,
      height: 1200,
      originalSize: 800_000,
      optimizedSize: 140_000,
      hash: 'test-hash',
      isDownscaled: false,
      compressionRatio: 0.175
    });
    const processInvoice = vi.fn().mockResolvedValue({
      type: 'cash',
      supplier: 'مورد',
      invoice_number: '1',
      notes: '',
      items: [{ name: 'دواء', quantity: 0, price: 500 }],
      status: 'Draft',
      warning: 'review'
    });
    vi.doMock('@/services/data/smartImportEngine', () => ({ processInvoice }));
    try {
      const provider = new (await import('./providers/aiExtractionProvider')).AiExtractionProvider();
      const result = await provider.extract('data:image/png;base64,original-camera-image', {
        tenantId: 'tenant-test',
        branchId: 'branch-test'
      });
      expect(optimizeSpy).toHaveBeenCalledWith(
        'data:image/png;base64,original-camera-image',
        { maxDimension: 1600, targetQuality: 0.82 }
      );
      expect(processInvoice.mock.calls[0]?.[0]).toBe('data:image/jpeg;base64,compressed-camera-image');
      expect(processInvoice.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
      expect(result.canonicalDoc.tables[0]?.rows[0]?.cells.quantity).toBe(0);
      const providerSource = readFileSync(new URL('./providers/aiExtractionProvider.ts', import.meta.url), 'utf8');
      expect(providerSource).toContain('new AbortController()');
      expect(providerSource).toContain('combinedController.abort');
      expect(providerSource).toContain('45000');
      expect(providerSource).toContain('signal?.addEventListener');
    } finally {
      vi.doUnmock('@/services/data/smartImportEngine');
      vi.resetModules();
    }
  });

  it('skips overloaded or invalid Gemini models instead of retrying the same candidate', () => {
    const source = readFileSync(new URL('../../../../../server/routes/ai.routes.ts', import.meta.url), 'utf8');
    expect(source).toContain('const isInvalidModel =');
    expect(source).toContain('fallbackOnQuota && (isUnavailable || isInvalidModel || isTimedOut)');
    expect(source).toContain('advance immediately to the next candidate');
    expect(source).toContain('getAiClient(12_000)');
    expect(source).toContain('timeout: timeoutMs');
    expect(source).toContain('retryOptions: { attempts: 1 }');
    expect(source).toContain('isTimedOut');
    expect(source).toContain('gemini-3.8-flash');
    expect(source).toContain('gemini-3.6-flash');
    const prompt = readFileSync(new URL('../../../../features/ai/services/aiInvoiceParser.ts', import.meta.url), 'utf8');
    expect(prompt).toContain('itemCode (رقم الصنف/السطر فقط)');
    expect(prompt).toContain('strength');
    expect(prompt).toContain('dosageForm');
    expect(prompt).toContain('agent');
    expect(prompt).toContain('quantity: 0');
  });

  it('keeps invoice metadata, product name, live progress and close protection editable in review UI', () => {
    const processing = readFileSync(new URL('../../components/smartImport/SmartImportProcessingCenter.tsx', import.meta.url), 'utf8');
    const supplier = readFileSync(new URL('../../components/smartImport/SmartImportSupplierResolution.tsx', import.meta.url), 'utf8');
    const product = readFileSync(new URL('../../components/smartImport/SmartImportProductResolution.tsx', import.meta.url), 'utf8');
    expect(processing).toContain('progressMessage ||');
    expect(processing).toContain('progressStage ?');
    expect(processing).toContain('disabled={isApplying}');
    expect(processing).toContain('customInvoiceNumber || canonicalResult.appliedInvoiceNumber || session.summary.detectedInvoiceNumber');
    expect(processing).toContain('customInvoiceDate || canonicalResult.appliedDate || session.summary.detectedDate');
    expect(processing).toContain('onUpdateInvoiceNumber={setCustomInvoiceNumber}');
    expect(processing).toContain('onUpdateInvoiceDate={setCustomInvoiceDate}');
    expect(processing).toContain('<span>تعبئة مسودة</span>');
    expect(processing).not.toContain('تعبئة مسودة للمراجعة');
    expect(supplier).toContain('onUpdateInvoiceNumber?.(e.target.value)');
    expect(supplier).toContain('onUpdateInvoiceDate?.(e.target.value)');
    expect(supplier).toContain('value={detectedInvoiceNumber || \'\'}');
    expect(supplier).toContain('value={detectedDate || \'\'}');
    expect(product).toContain('aria-label={`تعديل اسم الدواء للسطر ${row.sourceRowId}`}');
    expect(product).toContain('importedProductName: name');
  });
  it('retains Arabic-only drug rows and extracts quantity, unit price and total', () => {
    const parsed = parseRow('جليمبرايد دنك 3 ملجم اقراص الغزالي 2 1500 3000');
    expect(parsed).not.toBeNull();
    expect(parsed?.productName).toBe('جليمبرايد دنك');
    expect(parsed?.quantity).toBe(2);
    expect(parsed?.unitPrice).toBe(1500);
    expect(parsed?.total).toBe(3000);
  });

  it('extracts Arabic spatial OCR rows from word bounding boxes', () => {
    const word = (text: string, x0: number, y0: number, x1: number, y1: number) => ({
      text, bbox: { x0, y0, x1, y1 }, confidence: 98
    });
    const words = [
      word('الصنف', 315, 10, 385, 30),
      word('الكمية', 190, 10, 250, 30),
      word('السعر', 100, 10, 155, 30),
      word('الاجمالي', 15, 10, 80, 30),
      word('جليمبرايد', 310, 45, 390, 65),
      word('2', 215, 45, 230, 65),
      word('1500', 105, 45, 145, 65),
      word('3000', 25, 45, 65, 65)
    ];
    const rows = extractRowsFromOCRWords(words);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.productName).toBe('جليمبرايد');
    expect(rows[0]?.quantity).toBe(2);
    expect(rows[0]?.unitPrice).toBe(1500);
    expect(rows[0]?.total).toBe(3000);
  });

  it('does not classify a leading drug strength as an item code', () => {
    const parsed = parseDrugLine('500 ملجم اقراص');
    expect(parsed.itemCode).toBeUndefined();
    expect(parsed.strength).toBe('500 ملجم');
  });

});

