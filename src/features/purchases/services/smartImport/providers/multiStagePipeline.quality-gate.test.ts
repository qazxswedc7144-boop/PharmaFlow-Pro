import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalImportDocument } from '../types';
import type { ExtractionProviderResult, IDocumentExtractionProvider } from './provider.types';

const mocks = vi.hoisted(() => ({
  validateFile: vi.fn(),
  getCachedDocument: vi.fn(),
  saveCachedDocument: vi.fn(),
  getProvider: vi.fn(),
  scoreDocument: vi.fn(),
  healRow: vi.fn()
}));

vi.mock('../sourceDetector', () => ({
  SourceDetector: { validateFile: mocks.validateFile }
}));
vi.mock('../cache/extractionCacheService', () => ({
  ExtractionCacheService: {
    getCachedDocument: mocks.getCachedDocument,
    saveCachedDocument: mocks.saveCachedDocument
  }
}));
vi.mock('../selfHealing/selfHealingEngine', () => ({
  SelfHealingEngine: { healRow: mocks.healRow }
}));
vi.mock('../confidence/confidenceEngine', () => ({
  ConfidenceEngine: { scoreDocument: mocks.scoreDocument }
}));
vi.mock('./providerRegistry', () => ({
  ProviderRegistry: { getProvider: mocks.getProvider }
}));
vi.mock('../ocrDocumentParser', () => ({
  OCRDocumentParser: { parseDocument: vi.fn() }
}));

import { MultiStagePipeline } from './multiStagePipeline';
import { LocalOcrProvider } from './localOcrProvider';

function makeDocument(
  names: string[],
  fields: { supplierName?: string; invoiceNumber?: string; invoiceDate?: string } = {},
  confidence = 0.35
): CanonicalImportDocument {
  return {
    id: 'test-document',
    source: { type: 'IMAGE', fileName: 'invoice.png', size: 100 },
    metadata: {
      extractionMethod: 'OCR',
      extractedAt: '2026-12-28T00:00:00.000Z',
      parserVersion: 'test',
      confidence
    },
    documentFields: fields,
    tables: [{
      id: 'test-table',
      sourceIndex: 0,
      headers: ['اسم الصنف', 'الكمية', 'سعر الوحدة', 'الإجمالي'],
      isPrimaryInvoiceTable: true,
      rows: names.map((name, index) => ({
        sourceRowIndex: index + 1,
        cells: { productName: name, quantity: 2, unitPrice: 10, total: 20 },
        rawCells: [name, 2, 10, 20]
      }))
    }],
    warnings: [],
    diagnostics: []
  };
}

function makeResult(
  providerType: 'OCR' | 'AI',
  document: CanonicalImportDocument,
  confidence = document.metadata.confidence ?? 0.3
): ExtractionProviderResult {
  return {
    canonicalDoc: document,
    providerType,
    providerName: providerType === 'AI' ? 'GeminiAiExtractionEngine' : 'LocalOcrEngine',
    executionTimeMs: 10,
    diagnostics: document.diagnostics,
    confidence,
    isFallbackUsed: false
  };
}

const lowQualityNames = ['SN ow A i E', 'اخ ع bo ع', 'ل " E ل b £'];

function makeProviders(
  localResult: ExtractionProviderResult,
  aiExtract: IDocumentExtractionProvider['extract']
): {
  local: IDocumentExtractionProvider;
  ai: IDocumentExtractionProvider;
  fallback: IDocumentExtractionProvider;
} {
  const local: IDocumentExtractionProvider = {
    name: 'LocalOcrEngine',
    type: 'OCR',
    healthStatus: 'HEALTHY',
    canExtract: () => true,
    extract: vi.fn().mockResolvedValue(localResult)
  };
  const ai: IDocumentExtractionProvider = {
    name: 'GeminiAiExtractionEngine',
    type: 'AI',
    healthStatus: 'HEALTHY',
    canExtract: () => true,
    extract: aiExtract
  };
  const fallback: IDocumentExtractionProvider = {
    name: 'SafeLocalFallbackEngine',
    type: 'FALLBACK',
    healthStatus: 'HEALTHY',
    canExtract: () => true,
    extract: vi.fn().mockResolvedValue(localResult)
  };
  return { local, ai, fallback };
}

async function executePipeline(): ReturnType<typeof MultiStagePipeline.execute> {
  return MultiStagePipeline.execute(
    new File(['invoice-image'], 'invoice.png', { type: 'image/png' }),
    { tenantId: 'tenant-test', branchId: 'branch-test', forceReprocess: true }
  );
}

describe('MultiStagePipeline quality-gated AI escalation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.validateFile.mockReturnValue({ sourceType: 'IMAGE' });
    mocks.getCachedDocument.mockResolvedValue(null);
    mocks.saveCachedDocument.mockResolvedValue(undefined);
    mocks.scoreDocument.mockReturnValue({ overallScore: 0.8 });
    mocks.healRow.mockImplementation((row: unknown) => ({
      healedRow: row,
      healingResult: { isModified: false, explanations: [], healedFields: [] }
    }));
  });

  it('escalates the observed corrupted OCR invoice and returns the complete 8-item AI result', async () => {
    const localDoc = makeDocument(lowQualityNames);
    localDoc.diagnostics.push({
      code: 'OCR_QUALITY_METRICS',
      severity: 'WARNING',
      message: 'أسماء مشوهة وترويسة ناقصة',
      metadata: { qualityScore: 0.2, warningRowRatio: 0.34, missingRowCount: 2 }
    });
    const localResult = makeResult('OCR', localDoc, 0.2);
    const aiDoc = makeDocument(
      ['صنف 1', 'صنف 2', 'صنف 3', 'صنف 4', 'صنف 5', 'صنف 6', 'صنف 7', 'صنف 8'],
      { supplierName: 'المورد التجريبي', invoiceNumber: '67442', invoiceDate: '2026-12-28' },
      0.96
    );
    aiDoc.metadata.extractionMethod = 'AI_DOCUMENT';
    const aiResult = makeResult('AI', aiDoc, 0.96);
    const providers = makeProviders(localResult, vi.fn<IDocumentExtractionProvider['extract']>().mockResolvedValue(aiResult));
    mocks.getProvider.mockImplementation((type: string) => ({
      LOCAL_PARSER: { canExtract: () => false },
      OCR: providers.local,
      AI: providers.ai,
      FALLBACK: providers.fallback
    }[type as 'LOCAL_PARSER' | 'OCR' | 'AI' | 'FALLBACK']));

    const result = await executePipeline();

    expect(providers.ai.extract).toHaveBeenCalledTimes(1);
    expect(result.activeProvider).toBe('AI');
    expect(result.canonicalDoc.documentFields.invoiceNumber).toBe('67442');
    expect(result.canonicalDoc.documentFields.invoiceDate).toBe('2026-12-28');
    expect(result.canonicalDoc.tables[0]?.rows).toHaveLength(8);
  });

  it('does not call AI for a complete, high-quality local OCR result', async () => {
    const localDoc = makeDocument(
      ['بانادول Extra 500mg', 'Vitamin C 1000mg'],
      { supplierName: 'Supplier', invoiceNumber: 'INV-2026-22', invoiceDate: '2026-12-28' },
      0.95
    );
    localDoc.diagnostics.push({
      code: 'OCR_QUALITY_METRICS',
      severity: 'INFO',
      message: 'جودة جيدة',
      metadata: { qualityScore: 0.95, warningRowRatio: 0, missingRowCount: 0 }
    });
    const localResult = makeResult('OCR', localDoc, 0.95);
    const providers = makeProviders(localResult, vi.fn<IDocumentExtractionProvider['extract']>());
    mocks.getProvider.mockImplementation((type: string) => ({
      LOCAL_PARSER: { canExtract: () => false },
      OCR: providers.local,
      AI: providers.ai,
      FALLBACK: providers.fallback
    }[type as 'LOCAL_PARSER' | 'OCR' | 'AI' | 'FALLBACK']));

    const result = await executePipeline();

    expect(providers.ai.extract).not.toHaveBeenCalled();
    expect(result.activeProvider).toBe('OCR');
    expect(result.canonicalDoc.documentFields.invoiceNumber).toBe('INV-2026-22');
  });

  it.each([
    ['API error', new Error('HTTP 503')],
    ['offline', new Error('Offline: لا يوجد اتصال')],
    ['cancelled', Object.assign(new Error('تم الإلغاء'), { name: 'AbortError' })],
    ['empty AI result', null]
  ])('safely retains local OCR when AI escalation fails: %s', async (_label, failure) => {
    const localDoc = makeDocument(lowQualityNames);
    localDoc.diagnostics.push({
      code: 'OCR_QUALITY_METRICS',
      severity: 'WARNING',
      message: 'جودة OCR منخفضة',
      metadata: { qualityScore: 0.2, warningRowRatio: 0.5, missingRowCount: 1 }
    });
    const localResult = makeResult('OCR', localDoc, 0.2);
    const aiExtract = vi.fn<IDocumentExtractionProvider['extract']>();
    if (failure === null) {
      aiExtract.mockResolvedValue(makeResult('AI', makeDocument([]), 0.9));
    } else {
      aiExtract.mockRejectedValue(failure);
    }
    const providers = makeProviders(localResult, aiExtract);
    mocks.getProvider.mockImplementation((type: string) => ({
      LOCAL_PARSER: { canExtract: () => false },
      OCR: providers.local,
      AI: providers.ai,
      FALLBACK: providers.fallback
    }[type as 'LOCAL_PARSER' | 'OCR' | 'AI' | 'FALLBACK']));

    const result = await executePipeline();

    expect(result.activeProvider).toBe('OCR');
    expect(result.isFallbackUsed).toBe(true);
    expect(result.fallbackReason).toContain('تم الاحتفاظ بنتيجة OCR المحلية بأمان');
    expect(result.canonicalDoc.warnings.some(warning => warning.code === 'AI_QUALITY_ESCALATION_FALLBACK')).toBe(true);
  });
});

describe('LocalOcrProvider quality scoring', () => {
  it('keeps valid Arabic-English medicine names readable in local OCR quality scoring', () => {
    const document = LocalOcrProvider.toCanonicalDocument({
      supplier: 'Supplier',
      invoiceNumber: 'INV-2026-28',
      date: '2026-12-28',
      rows: [{
        productName: 'بانادول Extra 500mg',
        quantity: 2,
        unitPrice: 10,
        total: 20,
        status: 'VALID',
        validationIssues: []
      }],
      rawText: 'بانادول Extra 500mg 2 10 20'
    });

    expect(document.metadata.confidence).toBe(1);
    expect(document.warnings).toHaveLength(0);
  });

  it('does not assign the fixed 0.82 confidence to corrupted or incomplete OCR', () => {
    const document = LocalOcrProvider.toCanonicalDocument({
      rows: lowQualityNames.map(productName => ({
        productName,
        quantity: 2,
        unitPrice: 10,
        total: 20,
        status: 'WARNING' as const,
        validationIssues: ['تعذر التحقق الحسابي']
      })),
      rawText: 'SN ow A i E 2 10 20\nاخ ع bo ع 2 10 20\nل " E ل b £ 2 10 20'
    });

    expect(document.metadata.confidence).toBeDefined();
    expect(document.metadata.confidence).not.toBe(0.82);
    expect(document.metadata.confidence ?? 1).toBeLessThan(0.78);
    expect(document.warnings.length).toBeGreaterThan(0);
  });
});
