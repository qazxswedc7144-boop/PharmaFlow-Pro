// src/features/purchases/services/smartImport/providers/aiExtractionProvider.ts
/**
 * PharmaFlow PRO ERP — Sovereign Enterprise Edition
 * Phase 2.6: Resilient AI Extraction Provider with Image Optimization & Circuit Breaker
 */

import { 
  IDocumentExtractionProvider, 
  ExtractionProviderResult, 
  ProviderHealthStatus, 
  ExtractionProviderType 
} from './provider.types';
import { 
  ImportParseContext, 
  ImportSourceType, 
  CanonicalImportDocument, 
  CanonicalImportTable, 
  CanonicalImportRawRow 
} from '../types';
import { CircuitBreaker } from './circuitBreaker';
import { RateLimiter } from './rateLimiter';
import { ImageOptimizer } from '../performance/imageOptimizer';

function createAbortError(message = 'تم إلغاء عملية استخراج الفاتورة.'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

export class AiExtractionProvider implements IDocumentExtractionProvider {
  public readonly name = 'GeminiAiExtractionEngine';
  public readonly type: ExtractionProviderType = 'AI';
  
  private circuitBreaker = new CircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 15000
  });

  private rateLimiter = new RateLimiter({
    minIntervalMs: 1200,
    maxRetries: 1,
    initialBackoffMs: 800
  });

  public get healthStatus(): ProviderHealthStatus {
    return this.circuitBreaker.getHealthStatus();
  }

  public set healthStatus(status: ProviderHealthStatus) {
    if (status === 'CIRCUIT_OPEN') {
      this.circuitBreaker.recordFailure();
    }
  }

  public canExtract(_file: File | string, sourceType: ImportSourceType): boolean {
    return (
      sourceType === 'IMAGE' ||
      sourceType === 'CAMERA' ||
      sourceType === 'PDF' ||
      sourceType === 'PDF_SCANNED' ||
      sourceType === 'TXT'
    );
  }

  public async extract(
    file: File | string, 
    context: ImportParseContext
  ): Promise<ExtractionProviderResult> {
    const startTime = Date.now();
    const { onProgress, signal } = context;

    throwIfAborted(signal);
    // Check circuit breaker first
    if (this.circuitBreaker.isOpen()) {
      throw new Error('قاطع الدائرة (Circuit Breaker) مفتوح بسبب أخطاء متكررة في خادم الذكاء الاصطناعي. تم التحويل الاحتياطي.');
    }

    onProgress?.(40, 'جاري تحسين الصورة والتواصل مع نموذج الذكاء الاصطناعي...');

    try {
      // 1. Image Optimization & Smart Downscaling if image
      let processedFile: File | string = file;
      try {
        if (
          (typeof file === 'string' && file.startsWith('data:image/')) ||
          (file instanceof File && file.type.startsWith('image/'))
        ) {
          const opt = await ImageOptimizer.optimizeForOcr(file, { maxDimension: 1600, targetQuality: 0.82 });
          // Always use the browser-produced JPEG when available, even if dimensions were already below the limit.
          if (opt.dataUrl.startsWith('data:image/jpeg;base64,') && opt.dataUrl.length > 32) {
            processedFile = opt.dataUrl;
          }
        }
      } catch (optErr) {
        if (signal?.aborted) throw createAbortError();
        console.warn('[AiExtractionProvider] Image optimization skipped, using raw file:', optErr);
      }
      throwIfAborted(signal);

      // 2. Execute with timeout and rate limiter
      const result = await this.rateLimiter.executeWithRetry(async () => {
        throwIfAborted(signal);
        const combinedController = new AbortController();
        let timedOut = false;
        const abortFromCaller = () => combinedController.abort(signal?.reason);
        signal?.addEventListener('abort', abortFromCaller, { once: true });
        const timeoutId = setTimeout(() => {
          timedOut = true;
          combinedController.abort(createAbortError('انتهت مهلة استجابة نموذج الذكاء الاصطناعي (AI Timeout: 45s).'));
        }, 45000);
        try {
          const { processInvoice } = await import('@/services/data/smartImportEngine');
          throwIfAborted(combinedController.signal);
          const parsed = await processInvoice(processedFile, { signal: combinedController.signal });
          throwIfAborted(combinedController.signal);
          if (!Array.isArray(parsed?.items) || parsed.items.length === 0) {
            throw new Error('لم يُرجع Gemini أي أصناف صالحة؛ لا يمكن اعتبار الاستخراج ناجحاً.');
          }
          return parsed;
        } catch (callErr) {
          if (signal?.aborted) throw createAbortError();
          if (timedOut) throw createAbortError('انتهت مهلة استجابة نموذج الذكاء الاصطناعي (AI Timeout: 45s).');
          throw callErr;
        } finally {
          clearTimeout(timeoutId);
          signal?.removeEventListener('abort', abortFromCaller);
        }
      }, (error) => !signal?.aborted && (error as { name?: string })?.name !== 'AbortError');

      const executionTimeMs = Date.now() - startTime;

      const extractedItems = result.items || [];
      if (extractedItems.length === 0 || extractedItems.some((item) =>
        typeof item.name !== 'string' || !item.name.trim() ||
        !Number.isFinite(item.quantity) || item.quantity <= 0 ||
        !Number.isFinite(item.price) || item.price < 0
      )) {
        throw new Error('نتيجة Gemini تحتوي أصنافاً فارغة أو قيماً غير صالحة؛ تم رفضها.');
      }

      const rawRows: CanonicalImportRawRow[] = extractedItems.map((item, idx) => {
        const q = Number(item.quantity ?? 0);
        const p = Number(item.price || 0);
        const disc = Number(item.discountPercent || 0);
        const calculatedTotal = disc > 0 ? (q * p) * (1 - disc / 100) : (q * p);

        return {
          sourceRowIndex: idx + 1,
          cells: {
            productName: item.name || '',
            itemCode: item.itemCode,
            strength: item.strength,
            dosageForm: item.dosageForm,
            agent: item.agent,
            quantity: q,
            unitPrice: p,
            total: typeof item.total === 'number' && Number.isFinite(item.total) && item.total >= 0 ? item.total : calculatedTotal,
            expiryDate: item.expiryDate,
            batchNumber: item.batchNumber,
            discount: disc,
            barcode: item.barcode,
            bonusQty: item.bonusQty,
            unit: item.unit,
            notes: item.notes
          },
          rawCells: [
            item.name,
            q,
            p,
            typeof item.total === 'number' && Number.isFinite(item.total) && item.total >= 0 ? item.total : calculatedTotal,
            item.expiryDate,
            item.batchNumber,
            item.barcode
          ],
          sourceReference: { row: idx + 1 }
        };
      });

      if (rawRows.length === 0) throw new Error('لم يتم استخراج أي صف صالح من الفاتورة؛ لن يُسجل ذلك كنجاح.');

      const table: CanonicalImportTable = {
        id: `ai-tbl-${Date.now()}`,
        sourceIndex: 0,
        name: 'AI_Extracted_Items',
        headers: ['اسم الدواء', 'رقم الصنف', 'التركيز', 'الشكل الصيدلاني', 'الوكيل', 'الكمية', 'سعر الوحدة', 'الإجمالي', 'الصلاحية', 'التشغيلة', 'الباركود'],
        rows: rawRows,
        confidence: 0.90,
        isPrimaryInvoiceTable: true
      };

      const canonicalDoc: CanonicalImportDocument = {
        id: `can-ai-${Date.now()}`,
        source: {
          type: 'IMAGE',
          fileName: file instanceof File ? file.name : 'ai_scan.png',
          size: file instanceof File ? file.size : 0
        },
        metadata: {
          extractionMethod: 'AI_DOCUMENT',
          extractedAt: new Date().toISOString(),
          parserVersion: '2.6.0',
          confidence: 0.90
        },
        documentFields: {
          supplierName: result.supplier,
          invoiceNumber: result.invoice_number,
          invoiceDate: result.date,
          currency: result.currency,
          notes: result.notes
        },
        tables: [table],
        warnings: [],
        diagnostics: []
      };

      this.circuitBreaker.recordSuccess();
      return {
        canonicalDoc,
        providerType: this.type,
        providerName: this.name,
        executionTimeMs,
        rawText: result.notes,
        diagnostics: [],
        confidence: 0.90,
        isFallbackUsed: false
      };
    } catch (err: any) {
      this.circuitBreaker.recordFailure();
      // Sanitized error without leaking API keys
      const safeErrorMsg = err?.message?.replace(/key=[a-zA-Z0-9_\-]+/gi, 'key=***') || 'خطأ في معالجة الذكاء الاصطناعي';
      const wrappedError = new Error(`تعذر استكمال استخراج AI: ${safeErrorMsg}`);
      if (signal?.aborted || err?.name === 'AbortError') wrappedError.name = 'AbortError';
      throw wrappedError;
    }
  }

  public resetCircuit(): void {
    this.circuitBreaker.reset();
  }
}
