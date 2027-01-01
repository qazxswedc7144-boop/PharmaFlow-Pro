// src/features/purchases/services/smartImport/providers/multiStagePipeline.ts
/**
 * PharmaFlow PRO ERP — Sovereign Enterprise Edition
 * Phase 2.5: Multi-Stage Extraction Pipeline (Parse -> OCR -> AI -> Self-Healing -> Confidence Scoring)
 */

import { 
  ExtractionProviderResult, 
  ExtractionProviderType 
} from './provider.types';
import { 
  ImportParseContext, 
  ImportSourceType, 
  CanonicalImportDocument, 
  ExtractedImportRow, 
  ImportSummary,
  ImportDiagnostic
} from '../types';
import { SourceDetector } from '../sourceDetector';
import { ColumnIntelligence } from '../columnIntelligence';
import { ProviderRegistry } from './providerRegistry';
import { ExtractionCacheService } from '../cache/extractionCacheService';
import { SelfHealingEngine } from '../selfHealing/selfHealingEngine';
import { ConfidenceEngine } from '../confidence/confidenceEngine';
import { DocumentConfidenceReport } from '../confidence/confidence.types';

export interface MultiStageExtractionOptions extends ImportParseContext {
  forceReprocess?: boolean;
  minConfidenceThreshold?: number; // default 0.80
}

export interface MultiStageExtractionResult {
  canonicalDoc: CanonicalImportDocument;
  activeProvider: ExtractionProviderType;
  activeProviderName: string;
  isCached: boolean;
  isFallbackUsed: boolean;
  fallbackReason?: string;
  healingSummary: {
    healedRowCount: number;
    healedFieldCount: number;
    details: string[];
  };
  confidenceReport: DocumentConfidenceReport;
  executionTimeMs: number;
}

interface ExtractionQuality {
  readableRows: number;
  totalRows: number;
  completedHeaderFields: number;
  confidence: number;
}

function isCorruptedOcrName(value: string): boolean {
  const name = value.trim();
  if (name.length < 3 || /[£$€"“”'’\x60|\\]/.test(name)) return true;
  const tokens = name.split(/\s+/).filter(Boolean);
  const isolated = tokens.filter(token => Array.from(token).length === 1);
  if (tokens.length >= 4 && isolated.length >= 2) return true;
  const hasMixedScriptToken = tokens.some(token =>
    /[\u0600-\u06FF]/.test(token) && /[A-Za-z]/.test(token)
  );
  return hasMixedScriptToken && tokens.length >= 2;
}

function getExtractionQuality(result: ExtractionProviderResult): ExtractionQuality {
  const table = result.canonicalDoc.tables.find(item => item.isPrimaryInvoiceTable) ?? result.canonicalDoc.tables[0];
  const rows = table?.rows ?? [];
  const readableRows = rows.filter(row => {
    const name = typeof row.cells.productName === 'string' ? row.cells.productName : '';
    return name.trim().length >= 3 && !isCorruptedOcrName(name);
  }).length;
  const fields = result.canonicalDoc.documentFields;
  const completedHeaderFields = [fields.supplierName, fields.invoiceNumber, fields.invoiceDate]
    .filter(value => typeof value === 'string' && value.trim().length > 0).length;
  return { readableRows, totalRows: rows.length, completedHeaderFields, confidence: result.confidence };
}

function shouldEscalateOcr(result: ExtractionProviderResult, threshold: number): boolean {
  const quality = getExtractionQuality(result);
  if (quality.confidence < threshold || quality.completedHeaderFields < 3 ||
      quality.readableRows < quality.totalRows || quality.totalRows === 0) return true;

  const metrics = result.canonicalDoc.diagnostics.find(item => item.code === 'OCR_QUALITY_METRICS')?.metadata;
  const warningRatio = typeof metrics?.warningRowRatio === 'number' ? metrics.warningRowRatio : 0;
  const missingRows = typeof metrics?.missingRowCount === 'number' ? metrics.missingRowCount : 0;
  return warningRatio >= 0.20 || missingRows > 0;
}

function isAiResultUsable(result: ExtractionProviderResult): boolean {
  return result.providerType === 'AI' && getExtractionQuality(result).readableRows > 0;
}

function isCandidateBetter(candidate: ExtractionProviderResult, baseline: ExtractionProviderResult): boolean {
  const next = getExtractionQuality(candidate);
  const current = getExtractionQuality(baseline);
  if (next.readableRows !== current.readableRows) return next.readableRows > current.readableRows;
  if (next.completedHeaderFields !== current.completedHeaderFields) {
    return next.completedHeaderFields > current.completedHeaderFields;
  }
  return next.confidence > current.confidence;
}

function getSafeAiFailureReason(error?: unknown): string {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (/429|quota|resource_exhausted|تجاوز حد الاستخدام/i.test(message)) {
    return 'تم تجاوز حصة الذكاء الاصطناعي مؤقتاً؛ حاول بعد دقيقة';
  }
  if (/timeout|timed out|مهلة|انتهت مهلة/.test(message)) return 'انتهت مهلة الاستجابة';
  if (/api.?key|unauthorized|forbidden|مفتاح|صلاحية|401|403/.test(message)) return 'مفتاح الخدمة غير متاح أو غير صالح';
  if (/network|fetch|offline|connection|اتصال|شبكة|503|502|504/.test(message)) return 'تعذر الاتصال بخدمة الذكاء الاصطناعي';
  if (/empty|no items|نتيجة فارغة|أي أصناف/.test(message)) return 'لم تُرجع خدمة الذكاء الاصطناعي أصنافاً صالحة';
  if (error) return 'تعذر إكمال استخراج الذكاء الاصطناعي';
  return 'مزود الذكاء الاصطناعي غير متاح حالياً';
}

function attachAiFallbackWarning(result: ExtractionProviderResult, reason: string): void {
  const code = 'AI_PRIMARY_FALLBACK_TO_OCR';
  result.isFallbackUsed = true;
  result.fallbackReason = reason;
  result.canonicalDoc.warnings.push({
    code,
    message: reason,
    severity: 'WARNING'
  });
  const diagnostic: ImportDiagnostic = {
    code,
    severity: 'WARNING',
    message: reason
  };
  result.canonicalDoc.diagnostics.push(diagnostic);
}

export class MultiStagePipeline {
  /**
   * Executes complete resilient multi-stage extraction pipeline
   */
  public static async execute(
    file: File | string,
    options: MultiStageExtractionOptions
  ): Promise<MultiStageExtractionResult> {
    const pipelineStartTime = Date.now();
    const { tenantId, branchId, onProgress, forceReprocess } = options;

    // Step 1: Detect Source Type
    onProgress?.(10, 'جاري فحص مصدر وصيغة المستند...');
    const validation = SourceDetector.validateFile(file);
    const sourceType: ImportSourceType = validation.sourceType;

    // Image invoices must always start with Gemini; never reuse an older OCR cache entry.
    const imageAiFirst = sourceType === 'IMAGE';

    // Step 2: Check Tenant-Scoped Cache (structured and non-image sources only).
    if (!forceReprocess && !imageAiFirst) {
      onProgress?.(15, 'جاري التحقق من الذاكرة المؤقتة للمستندات...');
      const cached = await ExtractionCacheService.getCachedDocument(file, {
        tenantId,
        branchId,
        forceReprocess
      });

      if (cached) {
        onProgress?.(100, 'تم استرجاع بيانات المستند من الذاكرة المؤقتة المعزولة!');
        const cachedDoc = cached.document;

        // Re-score confidence
        const rows = this.extractRowsFromCanonicalDoc(cachedDoc);
        const summary = this.buildSummaryFromCanonicalDoc(cachedDoc, rows);
        const confidenceReport = ConfidenceEngine.scoreDocument(summary, rows);

        return {
          canonicalDoc: cachedDoc,
          activeProvider: (cachedDoc.metadata.extractionMethod === 'AI_DOCUMENT' ? 'AI' : (cachedDoc.metadata.extractionMethod === 'OCR' ? 'OCR' : 'LOCAL_PARSER')),
          activeProviderName: `Cached [${cached.providerName}]`,
          isCached: true,
          isFallbackUsed: false,
          healingSummary: { healedRowCount: 0, healedFieldCount: 0, details: ['تم استرجاع النتيجة من الكاش المعزول'] },
          confidenceReport,
          executionTimeMs: Date.now() - pipelineStartTime
        };
      }
    }

    // Step 3: Multi-Stage Provider Execution
    let extractionResult: ExtractionProviderResult | null = null;
    let lastProviderError: any = null;

    // IMAGE: AI-first. A caller cancellation is terminal; all other AI failures fall back to local OCR.
    let imageAiFailureReason: string | null = null;
    if (imageAiFirst) {
      const aiProvider = ProviderRegistry.getProvider('AI');
      try {
        if (aiProvider.canExtract(file, sourceType) && aiProvider.healthStatus !== 'CIRCUIT_OPEN') {
          onProgress?.(35, 'جاري قراءة صورة الفاتورة مباشرةً باستخدام Gemini AI Vision...');
          const aiResult = await aiProvider.extract(file, options);
          if (options.signal?.aborted) {
            const abortError = new Error('تم إلغاء عملية استخراج الفاتورة بناءً على طلب المستخدم.');
            abortError.name = 'AbortError';
            throw abortError;
          }
          if (!isAiResultUsable(aiResult)) {
            throw new Error('أعاد Gemini نتيجة فارغة أو دون أصناف مقروءة صالحة.');
          }
          extractionResult = aiResult;
        } else {
          imageAiFailureReason = getSafeAiFailureReason();
        }
      } catch (aiError: unknown) {
        if (options.signal?.aborted) {
          const abortError = aiError instanceof Error ? aiError : new Error('تم إلغاء عملية استخراج الفاتورة.');
          abortError.name = 'AbortError';
          throw abortError;
        }
        lastProviderError = aiError;
        imageAiFailureReason = getSafeAiFailureReason(aiError);
      }

      if (!extractionResult) {
        const localOcr = ProviderRegistry.getProvider('OCR');
        try {
          if (!localOcr.canExtract(file, sourceType)) {
            throw new Error('محرك OCR المحلي غير متاح لهذه الصورة.');
          }
          onProgress?.(55, 'تعذر استخراج الصورة بالذكاء الاصطناعي؛ جاري التراجع الآمن إلى OCR المحلي...');
          extractionResult = await localOcr.extract(file, options);
          const reason = 'تعذرت القراءة بالذكاء الاصطناعي؛ تم الاعتماد على القارئ المحلي OCR. السبب: ' + imageAiFailureReason;
          attachAiFallbackWarning(extractionResult, reason);
        } catch (ocrError: unknown) {
          if (options.signal?.aborted) {
            const abortError = ocrError instanceof Error ? ocrError : new Error('تم إلغاء عملية استخراج الفاتورة.');
            abortError.name = 'AbortError';
            throw abortError;
          }
          lastProviderError = ocrError;
        }
      }
    }

    // Stage A: Deterministic Local Parser
    const localParser = ProviderRegistry.getProvider('LOCAL_PARSER');
    if (!imageAiFirst && localParser.canExtract(file, sourceType)) {
      try {
        onProgress?.(25, 'جاري القراءة المباشرة والتحليل الحتمي للجداول بدون ذكاء اصطناعي...');
        const res = await localParser.extract(file, options);
        // If local parser extracted items with good confidence, use it immediately
        if (res.canonicalDoc.tables.length > 0 && (res.canonicalDoc.tables[0]?.rows?.length ?? 0) > 0) {
          extractionResult = res;
        }
      } catch (err: any) {
        lastProviderError = err;
        console.warn('[MultiStagePipeline] Local parser failed or not applicable, advancing to next stage:', err.message);
      }
    }

    // Stage B: Local OCR Provider + explicit quality gate for image/scanned invoices.
    if (!extractionResult && !imageAiFirst) {
      const localOcr = ProviderRegistry.getProvider('OCR');
      if (localOcr.canExtract(file, sourceType)) {
        try {
          onProgress?.(40, 'جاري تشغيل محرك OCR للتعرف على محتويات الفاتورة...');
          const localResult = await localOcr.extract(file, options);
          const imageSource = sourceType === 'PDF_SCANNED';

          if (localResult.canonicalDoc.tables.length > 0 &&
              ((localResult.canonicalDoc.tables[0]?.rows?.length ?? 0) > 0 || imageSource)) {
            extractionResult = localResult;
          }

          if (imageSource && extractionResult === localResult &&
              shouldEscalateOcr(localResult, options.minConfidenceThreshold ?? 0.78)) {
            onProgress?.(55, 'جودة OCR منخفضة؛ جاري تصعيد صورة الفاتورة إلى Gemini AI Vision...');
            const aiProvider = ProviderRegistry.getProvider('AI');
            if (aiProvider.canExtract(file, sourceType) && aiProvider.healthStatus !== 'CIRCUIT_OPEN') {
              try {
                const aiResult = await aiProvider.extract(file, options);
                if (!isAiResultUsable(aiResult)) {
                  throw new Error('أعاد Gemini نتيجة فارغة أو دون أصناف مقروءة صالحة.');
                }
                if (isCandidateBetter(aiResult, localResult)) {
                  extractionResult = aiResult;
                } else {
                  attachAiFallbackWarning(
                    localResult,
                    'تم الاحتفاظ بنتيجة OCR المحلية لأن نتيجة Gemini لم تحقق جودة واكتمالاً أعلى.'
                  );
                }
              } catch (aiError: unknown) {
                const message = aiError instanceof Error ? aiError.message : 'سبب غير معروف';
                const reason = 'تعذر تصعيد الفاتورة إلى Gemini AI؛ تم الاحتفاظ بنتيجة OCR المحلية بأمان. السبب: ' + message;
                attachAiFallbackWarning(localResult, reason);
                lastProviderError = aiError;
              }
            } else {
              const reason = 'تعذر تشغيل Gemini AI (قاطع الدائرة مفتوح أو المزود غير متاح)؛ تم الاحتفاظ بنتيجة OCR المحلية بأمان.';
              attachAiFallbackWarning(localResult, reason);
            }
          }
        } catch (err: unknown) {
          lastProviderError = err;
          const message = err instanceof Error ? err.message : 'خطأ غير معروف';
          console.warn('[MultiStagePipeline] Local OCR failed, advancing to AI stage:', message);
        }
      }
    }

    // Stage C: AI Extraction Provider (Gemini API) for sources without a retained local OCR result.
    if (!extractionResult && !imageAiFirst) {
      const aiProvider = ProviderRegistry.getProvider('AI');
      if (aiProvider.canExtract(file, sourceType) && aiProvider.healthStatus !== 'CIRCUIT_OPEN') {
        try {
          onProgress?.(55, 'جاري استخدام نموذج الذكاء الاصطناعي لاستخراج وتحليل بيانات الفاتورة...');
          const res = await aiProvider.extract(file, options);
          if (isAiResultUsable(res)) {
            extractionResult = res;
          } else {
            throw new Error('أعاد Gemini نتيجة فارغة أو دون أصناف مقروءة صالحة.');
          }
        } catch (err: unknown) {
          lastProviderError = err;
          const message = err instanceof Error ? err.message : 'خطأ غير معروف';
          console.warn('[MultiStagePipeline] AI extraction failed, falling back to safe backup engine:', message);
        }
      }
    }

    // Stage D: Fallback Provider (Guaranteed safe fallback)
    if (!extractionResult) {
      onProgress?.(70, 'جاري تشغيل المحرك الاحتياطي لضمان استمرار عملية الاستيراد...');
      const fallbackProvider = ProviderRegistry.getProvider('FALLBACK');
      extractionResult = await fallbackProvider.extract(file, options);
      if (lastProviderError) {
        extractionResult.fallbackReason = getSafeAiFailureReason(lastProviderError);
      }
      if (imageAiFirst) {
        attachAiFallbackWarning(
          extractionResult,
          'تعذرت القراءة بالذكاء الاصطناعي (' +
            (imageAiFailureReason ?? getSafeAiFailureReason(lastProviderError)) +
            ')، وتعذر إكمال OCR المحلي؛ تم استخدام المحرك الاحتياطي الآمن.'
        );
      }
    }

    // Step 4: Field-Level Self-Healing & Cross-Validation
    onProgress?.(85, 'جاري فحص وتطهير الحقول ومعالجة الحسابات ذاتياً (Self-Healing)...');
    const rawRows = this.extractRowsFromCanonicalDoc(extractionResult.canonicalDoc);
    const healedRows: ExtractedImportRow[] = [];
    const healingDetails: string[] = [];
    let healedRowCount = 0;
    let healedFieldCount = 0;

    for (const r of rawRows) {
      const healingRes = SelfHealingEngine.healRow(r);
      const isHealed = r.isHealed || healingRes.healingResult.isModified;
      healedRows.push({
        ...healingRes.healedRow,
        isHealed,
        healingExplanations: [
          ...(r.healingExplanations || []),
          ...healingRes.healingResult.explanations
        ]
      });
      if (isHealed) {
        healedRowCount++;
        healedFieldCount += healingRes.healingResult.healedFields.length;
        healingDetails.push(...healingRes.healingResult.explanations);
      }
    }

    // Update table rows in canonical document with healed data
    if (extractionResult.canonicalDoc.tables.length > 0 && extractionResult.canonicalDoc.tables[0]) {
      extractionResult.canonicalDoc.tables[0].rows = healedRows.map(hr => ({
        sourceRowIndex: hr.rowNumber,
        cells: {
          productName: hr.productName,
          quantity: hr.quantity,
          unitPrice: hr.unitPrice,
          total: hr.total,
          expiryDate: hr.expiryDate,
          batchNumber: hr.batchNumber,
          barcode: hr.barcode,
          productCode: hr.productCode,
          bonusQty: hr.bonusQty,
          discount: hr.discountPercent,
          isHealed: hr.isHealed,
          healingExplanations: hr.healingExplanations
        },
        rawCells: [
          hr.productCode,
          hr.productName,
          hr.quantity,
          hr.unitPrice,
          hr.total,
          hr.expiryDate,
          hr.batchNumber,
          hr.barcode
        ]
      }));
    }

    // Step 5: Multi-Field Confidence Scoring
    onProgress?.(95, 'جاري حساب مستويات الثقة لكل حقل وصنف...');
    const summary = this.buildSummaryFromCanonicalDoc(extractionResult.canonicalDoc, healedRows);
    const confidenceReport = ConfidenceEngine.scoreDocument(summary, healedRows);

    // Step 6: Save to Isolated Cache
    await ExtractionCacheService.saveCachedDocument(file, extractionResult.canonicalDoc, {
      tenantId,
      branchId,
      providerName: extractionResult.providerName,
      confidence: confidenceReport.overallScore
    });

    onProgress?.(100, 'اكتملت المعالجة بنجاح!');

    return {
      canonicalDoc: extractionResult.canonicalDoc,
      activeProvider: extractionResult.providerType,
      activeProviderName: extractionResult.providerName,
      isCached: false,
      isFallbackUsed: extractionResult.isFallbackUsed || false,
      fallbackReason: extractionResult.fallbackReason,
      healingSummary: {
        healedRowCount,
        healedFieldCount,
        details: healingDetails
      },
      confidenceReport,
      executionTimeMs: Date.now() - pipelineStartTime
    };
  }

  /**
   * Helper: converts canonical document table rows into ExtractedImportRow array
   */
  public static extractRowsFromCanonicalDoc(doc: CanonicalImportDocument): ExtractedImportRow[] {
    const table = doc.tables.find(t => t.isPrimaryInvoiceTable) || doc.tables[0];
    if (!table) return [];

    const discountHeaderFields = table.headers
      .map(header => ColumnIntelligence.matchColumnHeader(header).targetField)
      .filter(field => field === 'discount' || field === 'discountAmount');
    // A legacy canonical "discount" value is only safe to classify when one discount column exists.
    const discountHeaderField = discountHeaderFields.length === 1 ? discountHeaderFields[0] : undefined;

    return table.rows.map((row, idx) => {
      const c = row.cells || {};
      const q = typeof c.quantity === 'number' ? c.quantity : Number(c.quantity ?? 0);
      const p = typeof c.unitPrice === 'number' ? c.unitPrice : Number(c.unitPrice || 0);
      const t = typeof c.total === 'number' ? c.total : (c.total !== undefined && c.total !== null && String(c.total).trim() !== '' ? Number(c.total) : undefined);
      const isHealed = c.isHealed === true;
      const healingExplanations = Array.isArray(c.healingExplanations) 
        ? (c.healingExplanations as string[]) 
        : (Array.isArray(c.healingNotes) ? (c.healingNotes as string[]) : undefined);

      return {
        rowNumber: idx + 1,
        rawCells: (row.rawCells as any) || {},
        productName: String(c.productName || '').trim(),
        quantity: Number.isFinite(q) && q > 0 ? q : 0,
        unitPrice: p >= 0 ? p : 0,
        total: t,
        expiryDate: c.expiryDate ? String(c.expiryDate).trim() : undefined,
        batchNumber: c.batchNumber ? String(c.batchNumber).trim() : undefined,
        barcode: c.barcode ? String(c.barcode).trim() : undefined,
        productCode: c.productCode ? String(c.productCode).trim() : undefined,
        itemCode: c.itemCode ? String(c.itemCode).trim() : undefined,
        strength: c.strength ? String(c.strength).trim() : undefined,
        dosageForm: c.dosageForm ? String(c.dosageForm).trim() : undefined,
        agent: c.agent ? String(c.agent).trim() : undefined,
        bonusQty: typeof c.bonusQty === 'number' ? c.bonusQty : (c.bonusQty ? Number(c.bonusQty) : undefined),
        discountPercent: c.discountPercent !== undefined
          ? Number(c.discountPercent)
          : (discountHeaderField === 'discount' || !discountHeaderField
              ? (typeof c.discount === 'number' ? c.discount : (c.discount ? Number(c.discount) : 0))
              : 0),
        discountAmount: c.discountAmount !== undefined
          ? Number(c.discountAmount)
          : (discountHeaderField === 'discountAmount' && c.discount !== undefined ? Number(c.discount) : undefined),
        status: Number.isFinite(q) && q > 0 ? 'VALID' : 'WARNING',
        validationIssues: Number.isFinite(q) && q > 0 ? [] : ['الكمية مفقودة أو غير مقروءة؛ أدخلها يدوياً قبل التطبيق'],
        isHealed,
        healingExplanations
      };
    });
  }

  /**
   * Helper: constructs ImportSummary from canonical doc and rows
   */
  public static buildSummaryFromCanonicalDoc(
    doc: CanonicalImportDocument,
    rows: ExtractedImportRow[]
  ): ImportSummary {
    const totalAmount = rows.reduce((acc, r) => acc + (r.total || (r.quantity * r.unitPrice)), 0);

    return {
      totalRowsDetected: rows.length,
      validRowsCount: rows.length,
      reviewRequiredCount: 0,
      skippedRowsCount: 0,
      newProductCandidatesCount: 0,
      duplicateCandidatesCount: 0,
      totalInvoiceAmount: Number(totalAmount.toFixed(2)),
      detectedSupplier: doc.documentFields.supplierName,
      detectedInvoiceNumber: doc.documentFields.invoiceNumber,
      detectedDate: doc.documentFields.invoiceDate
    };
  }
}
