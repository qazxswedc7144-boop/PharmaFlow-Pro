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
  providerType: 'OCR' | 'AI' | 'LOCAL_PARSER',
  document: CanonicalImportDocument,
  confidence = document.metadata.confidence ?? 0.3
): ExtractionProviderResult {
  return {
    canonicalDoc: document,
    providerType,
    providerName: providerType === 'AI' ? 'GeminiAiExtractionEngine' : providerType === 'OCR' ? 'LocalOcrEngine' : 'DeterministicLocalParser',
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

async function executePipeline(
  sourceType: 'IMAGE' | 'PDF_SCANNED' | 'CSV' = 'IMAGE',
  signal?: AbortSignal
): ReturnType<typeof MultiStagePipeline.execute> {
  const file = sourceType === 'CSV'
    ? new File(['name,qty,price\\nPanadol,2,10'], 'invoice.csv', { type: 'text/csv' })
    : new File(['invoice-image'], 'invoice.png', { type: 'image/png' });
  return MultiStagePipeline.execute(file, {
    tenantId: 'tenant-test',
    branchId: 'branch-test',
    forceReprocess: true,
    signal
  });
}

describe('MultiStagePipeline AI-first image extraction and PDF quality gate', () => {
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

  function wireProviders(
    localResult: ExtractionProviderResult,
    aiExtract: IDocumentExtractionProvider['extract'],
    sourceType: 'IMAGE' | 'PDF_SCANNED' | 'CSV' = 'IMAGE',
    localParserResult?: ExtractionProviderResult
  ) {
    mocks.validateFile.mockReturnValue({ sourceType });
    const providers = makeProviders(localResult, aiExtract);
    const localParser: IDocumentExtractionProvider = {
      name: 'DeterministicLocalParser',
      type: 'LOCAL_PARSER',
      healthStatus: 'HEALTHY',
      canExtract: () => Boolean(localParserResult),
      extract: vi.fn<IDocumentExtractionProvider['extract']>().mockResolvedValue(
        localParserResult ?? localResult
      )
    };
    mocks.getProvider.mockImplementation((type: string) => ({
      LOCAL_PARSER: localParser,
      OCR: providers.local,
      AI: providers.ai,
      FALLBACK: providers.fallback
    }[type as 'LOCAL_PARSER' | 'OCR' | 'AI' | 'FALLBACK']));
    return { ...providers, localParser };
  }

  it('runs AI first for IMAGE and returns all 8 clean rows without invoking local OCR', async () => {
    const localResult = makeResult('OCR', makeDocument(lowQualityNames), 0.2);
    const aiDoc = makeDocument(
      ['صنف 1', 'صنف 2', 'صنف 3', 'صنف 4', 'صنف 5', 'صنف 6', 'صنف 7', 'صنف 8'],
      { supplierName: 'المورد التجريبي', invoiceNumber: '67442', invoiceDate: '2026-12-28' },
      0.96
    );
    aiDoc.metadata.extractionMethod = 'AI_DOCUMENT';
    const aiResult = makeResult('AI', aiDoc, 0.96);
    const aiExtract = vi.fn<IDocumentExtractionProvider['extract']>().mockResolvedValue(aiResult);
    const providers = wireProviders(localResult, aiExtract);

    const result = await executePipeline('IMAGE');

    expect(providers.ai.extract).toHaveBeenCalledTimes(1);
    expect(providers.local.extract).not.toHaveBeenCalled();
    expect(result.activeProvider).toBe('AI');
    expect(result.canonicalDoc.tables[0]?.rows).toHaveLength(8);
  });

  it.each([
    ['network failure', new Error('network fetch failed')],
    ['missing API key', new Error('API key unauthorized')],
    ['AI timeout', Object.assign(new Error('AI timeout'), { name: 'AbortError' })],
    ['empty AI result', null]
  ])('falls back from IMAGE AI to local OCR on %s and attaches the warning', async (_label, failure) => {
    const localDoc = makeDocument(lowQualityNames);
    const localResult = makeResult('OCR', localDoc, 0.2);
    const aiExtract = vi.fn<IDocumentExtractionProvider['extract']>();
    if (failure === null) {
      aiExtract.mockResolvedValue(makeResult('AI', makeDocument([]), 0.9));
    } else {
      aiExtract.mockRejectedValue(failure);
    }
    const providers = wireProviders(localResult, aiExtract);

    const result = await executePipeline('IMAGE');

    expect(providers.ai.extract).toHaveBeenCalledTimes(1);
    expect(providers.local.extract).toHaveBeenCalledTimes(1);
    expect(result.activeProvider).toBe('OCR');
    expect(result.isFallbackUsed).toBe(true);
    expect(result.canonicalDoc.warnings.some(w => w.code === 'AI_PRIMARY_FALLBACK_TO_OCR')).toBe(true);
    expect(result.canonicalDoc.diagnostics.some(d => d.code === 'AI_PRIMARY_FALLBACK_TO_OCR')).toBe(true);
    expect(result.fallbackReason).toContain('تم الاعتماد على القارئ المحلي OCR');
    expect(result.fallbackReason).not.toMatch(/api.?key|secret|token/i);
  });

  it('does not invoke local OCR when the caller explicitly aborts IMAGE AI extraction', async () => {
    const controller = new AbortController();
    const localResult = makeResult('OCR', makeDocument(lowQualityNames), 0.2);
    const aiExtract = vi.fn<IDocumentExtractionProvider['extract']>().mockImplementation(async () => {
      controller.abort();
      const error = new Error('caller cancelled');
      error.name = 'AbortError';
      throw error;
    });
    const providers = wireProviders(localResult, aiExtract);

    await expect(executePipeline('IMAGE', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(providers.ai.extract).toHaveBeenCalledTimes(1);
    expect(providers.local.extract).not.toHaveBeenCalled();
  });

  it('keeps Excel/CSV on the deterministic local parser without invoking AI or OCR', async () => {
    const localDoc = makeDocument(['Panadol 500mg'], {
      supplierName: 'Supplier', invoiceNumber: 'CSV-22', invoiceDate: '2026-12-28'
    }, 0.98);
    const localResult = makeResult('OCR', localDoc, 0.98);
    const parserResult = makeResult('LOCAL_PARSER', localDoc, 0.98);
    const aiExtract = vi.fn<IDocumentExtractionProvider['extract']>();
    const providers = wireProviders(localResult, aiExtract, 'CSV', parserResult);

    const result = await executePipeline('CSV');

    expect(providers.localParser.extract).toHaveBeenCalledTimes(1);
    expect(providers.local.extract).not.toHaveBeenCalled();
    expect(providers.ai.extract).not.toHaveBeenCalled();
    expect(result.activeProvider).toBe('LOCAL_PARSER');
  });

  it('keeps the existing OCR-then-AI quality gate for scanned PDFs', async () => {
    const localDoc = makeDocument(lowQualityNames);
    localDoc.diagnostics.push({
      code: 'OCR_QUALITY_METRICS',
      severity: 'WARNING',
      message: 'جودة OCR منخفضة',
      metadata: { qualityScore: 0.2, warningRowRatio: 0.5, missingRowCount: 1 }
    });
    const localResult = makeResult('OCR', localDoc, 0.2);
    const aiDoc = makeDocument(['صنف 1', 'صنف 2'], {
      supplierName: 'Supplier', invoiceNumber: 'PDF-22', invoiceDate: '2026-12-28'
    }, 0.95);
    aiDoc.metadata.extractionMethod = 'AI_DOCUMENT';
    const aiExtract = vi.fn<IDocumentExtractionProvider['extract']>().mockResolvedValue(
      makeResult('AI', aiDoc, 0.95)
    );
    const providers = wireProviders(localResult, aiExtract, 'PDF_SCANNED');

    const result = await executePipeline('PDF_SCANNED');

    expect(providers.local.extract).toHaveBeenCalledTimes(1);
    expect(providers.ai.extract).toHaveBeenCalledTimes(1);
    expect(result.activeProvider).toBe('AI');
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
