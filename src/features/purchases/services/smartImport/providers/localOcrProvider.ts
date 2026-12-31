// src/features/purchases/services/smartImport/providers/localOcrProvider.ts
/**
 * PharmaFlow PRO ERP — Sovereign Enterprise Edition
 * Phase 2.5: Local OCR Provider
 */
import { IDocumentExtractionProvider, ExtractionProviderResult, ProviderHealthStatus, ExtractionProviderType } from './provider.types';
import { ImportParseContext, ImportSourceType, CanonicalImportDocument, CanonicalImportTable, CanonicalImportRawRow, ImportDiagnostic, ImportWarning } from '../types';
import { OCRDocumentParser, OCRResult, OCRRow } from '../ocrDocumentParser';

interface OcrQualityMetrics {
  score: number;
  validRowRatio: number;
  warningRowRatio: number;
  headerCompleteness: number;
  readableNameRatio: number;
  corruptedNameCount: number;
  detectedNumericLines: number;
  extractedRows: number;
  missingRowCount: number;
  reasons: string[];
}

function isCorruptedProductName(value: string): boolean {
  const name = value.trim();
  if (name.length < 3) return true;
  if (/[£$€"“”'’\x60|\\]/.test(name)) return true;
  const tokens = name.split(/\s+/).filter(Boolean);
  const isolatedTokens = tokens.filter(token => Array.from(token).length === 1);
  if (tokens.length >= 4 && isolatedTokens.length >= 2) return true;
  const hasMixedScriptToken = tokens.some(token =>
    /[\u0600-\u06FF]/.test(token) && /[A-Za-z]/.test(token)
  );
  if (hasMixedScriptToken && tokens.length >= 2) return true;
  return false;
}

function countNumericCandidateLines(rawText: string): number {
  return rawText.split(/\r?\n/).map(line => line.trim()).filter(line => {
    if (line.length < 4 || !/[\p{L}\u0600-\u06FF]/u.test(line)) return false;
    const numericTokens = line.match(/\d+(?:[.,]\d+)?/g) ?? [];
    return numericTokens.length >= 2;
  }).length;
}

function calculateOcrQuality(ocrResult: OCRResult): OcrQualityMetrics {
  const rows = ocrResult.rows ?? [];
  const totalRows = rows.length;
  const validRows = rows.filter(row => row.status === 'VALID').length;
  const warningRows = rows.filter(row => row.status === 'WARNING').length;
  const readableRows = rows.filter(row => {
    const name = typeof row.productName === 'string' ? row.productName : '';
    return name.length >= 3 && !isCorruptedProductName(name);
  }).length;
  const completedHeaderFields = [
    ocrResult.supplier?.trim(), ocrResult.invoiceNumber?.trim(), ocrResult.date?.trim()
  ].filter(Boolean).length;
  const detectedNumericLines = countNumericCandidateLines(ocrResult.rawText ?? '');
  const missingRowCount = Math.max(0, detectedNumericLines - totalRows);
  const validRowRatio = totalRows > 0 ? validRows / totalRows : 0;
  const warningRowRatio = totalRows > 0 ? warningRows / totalRows : 1;
  const headerCompleteness = completedHeaderFields / 3;
  const readableNameRatio = totalRows > 0 ? readableRows / totalRows : 0;
  const missingRowRatio = detectedNumericLines > 0
    ? Math.min(1, missingRowCount / detectedNumericLines)
    : (totalRows === 0 ? 1 : 0);
  let score = validRowRatio * 0.40 + headerCompleteness * 0.25 +
    readableNameRatio * 0.25 + (1 - missingRowRatio) * 0.10;
  const corruptedNameCount = totalRows - readableRows;
  if (corruptedNameCount > 0) score -= Math.min(0.45, corruptedNameCount * 0.15);
  if (totalRows === 0) score = 0;
  score = Math.max(0, Math.min(1, score));
  const reasons: string[] = [];
  if (completedHeaderFields < 3) reasons.push('بيانات ترويسة الفاتورة غير مكتملة');
  if (warningRows > 0) reasons.push('يوجد ' + warningRows + ' صف/صفوف بتحذير حسابي');
  if (corruptedNameCount > 0) reasons.push('تعذر قراءة أسماء ' + corruptedNameCount + ' صنف/أصناف بسبب تشوه OCR');
  if (missingRowCount > 0) reasons.push('قد توجد ' + missingRowCount + ' صفوف رقمية لم تُستخرج');
  if (totalRows === 0) reasons.push('لم يتم استخراج أي صف من صورة الفاتورة');
  return {
    score, validRowRatio, warningRowRatio, headerCompleteness, readableNameRatio,
    corruptedNameCount, detectedNumericLines, extractedRows: totalRows, missingRowCount, reasons
  };
}

export class LocalOcrProvider implements IDocumentExtractionProvider {
  public readonly name = 'LocalOcrEngine';
  public readonly type: ExtractionProviderType = 'OCR';
  public healthStatus: ProviderHealthStatus = 'HEALTHY';

  public canExtract(file: File | string, sourceType: ImportSourceType): boolean {
    return sourceType === 'IMAGE' || sourceType === 'CAMERA' || sourceType === 'PDF_SCANNED' ||
      sourceType === 'PDF' ||
      (typeof file === 'string' && (file.startsWith('data:') || file.endsWith('.jpg') || file.endsWith('.png')));
  }

  public static toCanonicalDocument(ocrResult: OCRResult, fileName = 'ocr_scan.png'): CanonicalImportDocument {
    const quality = calculateOcrQuality(ocrResult);
    const rawRows: CanonicalImportRawRow[] = (ocrResult.rows || []).map((row: OCRRow, idx) => ({
      sourceRowIndex: idx + 1,
      cells: {
        productName: row.productName || '', quantity: row.quantity || 1, unitPrice: row.unitPrice || 0,
        total: row.total, expiryDate: row.expiryDate, batchNumber: row.batchNumber,
        discount: row.discountPercent, barcode: row.barcode, bonusQty: row.bonusQty,
        productCode: row.productCode, unit: row.unit, notes: row.notes,
        status: row.status ?? 'WARNING', validationIssues: row.validationIssues ?? []
      },
      rawCells: [row.productCode, row.productName, row.quantity, row.unitPrice, row.total,
        row.expiryDate, row.batchNumber, row.barcode],
      sourceReference: { row: idx + 1 }
    }));
    const table: CanonicalImportTable = {
      id: 'ocr-tbl-' + Date.now(), sourceIndex: 0, name: 'Local_OCR_Items',
      headers: ['كود الصنف', 'اسم الصنف', 'الكمية', 'سعر الوحدة', 'الإجمالي', 'الصلاحية', 'التشغيلة', 'الباركود'],
      rows: rawRows, confidence: quality.score, isPrimaryInvoiceTable: true
    };
    const diagnostics: ImportDiagnostic[] = [{
      code: 'OCR_QUALITY_METRICS',
      severity: quality.score < 0.78 ? 'WARNING' : 'INFO',
      message: quality.reasons.length > 0 ? quality.reasons.join('؛ ') : 'مؤشرات جودة OCR المحلية ضمن الحدود المقبولة',
      metadata: {
        qualityScore: quality.score, validRowRatio: quality.validRowRatio,
        warningRowRatio: quality.warningRowRatio, headerCompleteness: quality.headerCompleteness,
        readableNameRatio: quality.readableNameRatio, corruptedNameCount: quality.corruptedNameCount,
        detectedNumericLines: quality.detectedNumericLines, extractedRows: quality.extractedRows,
        missingRowCount: quality.missingRowCount
      }
    }];
    const warnings: ImportWarning[] = quality.reasons.map((reason, index) => ({
      code: 'OCR_QUALITY_WARNING_' + (index + 1), message: reason, severity: 'WARNING'
    }));
    return {
      id: 'can-ocr-' + Date.now(),
      source: { type: 'IMAGE', fileName, size: 0 },
      metadata: { extractionMethod: 'OCR', extractedAt: new Date().toISOString(), parserVersion: '2.5.1', confidence: quality.score },
      documentFields: {
        supplierName: ocrResult.supplier, invoiceNumber: ocrResult.invoiceNumber,
        invoiceDate: ocrResult.date, notes: ocrResult.rawText
      },
      tables: [table], warnings, diagnostics
    };
  }

  public async extract(file: File | string, context: ImportParseContext): Promise<ExtractionProviderResult> {
    const startTime = Date.now();
    context.onProgress?.(35, 'جاري تشغيل محرك OCR المحلي للتعرف على محتويات المستند...');
    try {
      const ocrResult = await OCRDocumentParser.parseDocument(file);
      const executionTimeMs = Date.now() - startTime;
      const fileName = file instanceof File ? file.name : 'ocr_scan.png';
      const canonicalDoc = LocalOcrProvider.toCanonicalDocument(ocrResult, fileName);
      if (file instanceof File) canonicalDoc.source.size = file.size;
      const confidence = canonicalDoc.metadata.confidence ?? 0;
      return {
        canonicalDoc, providerType: this.type, providerName: this.name, executionTimeMs,
        rawText: ocrResult.rawText, diagnostics: canonicalDoc.diagnostics,
        confidence, isFallbackUsed: false
      };
    } catch (err: unknown) {
      this.healthStatus = 'DEGRADED';
      const message = err instanceof Error ? err.message : 'خطأ غير معروف';
      throw new Error('فشل محرك OCR المحلي: ' + message);
    }
  }
}
