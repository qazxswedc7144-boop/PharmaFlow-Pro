import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ExportService, type PdfShareResult, type ReportPdfMeta } from '@/services/data/exportService';

export interface ReportPdfShareInput {
  title: string;
  columns: string[];
  rows: any[][];
  filename: string;
  meta?: ReportPdfMeta;
  scopeKey?: string;
  enabled?: boolean;
  addToast: (message: string, type: 'success' | 'info' | 'error') => void;
}

export interface ReportPdfShareController {
  prepare: () => Promise<void>;
  share: () => Promise<PdfShareResult | null>;
  invalidate: () => void;
}

export function createReportPdfShareController(
  input: ReportPdfShareInput
): ReportPdfShareController {
  const snapshot = JSON.stringify({
    title: input.title,
    columns: input.columns,
    rows: input.rows,
    filename: input.filename,
    meta: input.meta ?? {},
    scopeKey: input.scopeKey ?? ''
  });
  let preparedFile: File | null = null;
  let preparedSnapshot: string | null = null;
  let lastPrepareError: unknown = null;
  let generation = 0;

  const invalidate = () => {
    generation += 1;
    preparedFile = null;
    preparedSnapshot = null;
    lastPrepareError = null;
  };

  const prepare = async () => {
    const currentGeneration = ++generation;
    preparedFile = null;
    preparedSnapshot = null;
    lastPrepareError = null;
    try {
      const file = await ExportService.createPDFFile(
        input.title,
        input.columns,
        input.rows,
        input.filename,
        input.meta
      );
      if (currentGeneration !== generation) return;
      preparedFile = file;
      preparedSnapshot = snapshot;
    } catch (error) {
      if (currentGeneration === generation) lastPrepareError = error;
      throw error;
    }
  };

  const share = async (): Promise<PdfShareResult | null> => {
    if (lastPrepareError) {
      input.addToast(
        lastPrepareError instanceof Error
          ? 'تعذر تجهيز ملف PDF: ' + lastPrepareError.message
          : 'تعذر تجهيز ملف PDF.',
        'error'
      );
      return null;
    }
    if (!preparedFile || preparedSnapshot !== snapshot) {
      input.addToast('ملف PDF غير جاهز أو تغيرت بيانات التقرير؛ يرجى المحاولة بعد اكتمال التجهيز.', 'error');
      return null;
    }
    const result = await ExportService.sharePDFFile(preparedFile, input.title);
    if (result.status === 'shared') input.addToast('تمت مشاركة التقرير بصيغة PDF بنجاح', 'success');
    else if (result.status === 'downloaded') input.addToast('تم تنزيل ملف PDF للمشاركة', 'info');
    return result;
  };

  return { prepare, share, invalidate };
}

export const REPORT_PDF_PREPARE_DEBOUNCE_MS = 600;

export function scheduleDebouncedReportPdfPreparation(
  prepare: () => Promise<void>,
  delay = REPORT_PDF_PREPARE_DEBOUNCE_MS
): () => void {
  const timeout = setTimeout(() => { void prepare().catch(() => undefined); }, delay);
  return () => clearTimeout(timeout);
}

export function useReportPdfShare(input: ReportPdfShareInput): () => void {
  const stableInput = useMemo(() => input, [
    input.title, input.filename, input.scopeKey, input.enabled,
    JSON.stringify(input.columns), JSON.stringify(input.rows), JSON.stringify(input.meta ?? {})
  ]);
  const controllerRef = useRef<ReportPdfShareController | null>(null);
  const addToastRef = useRef(input.addToast);
  addToastRef.current = input.addToast;

  useEffect(() => {
    const controller = createReportPdfShareController({
      ...stableInput,
      addToast: (message, type) => addToastRef.current(message, type)
    });
    controllerRef.current = controller;
    if (stableInput.enabled === false) return () => { controller.invalidate(); if (controllerRef.current === controller) controllerRef.current = null; };
    const cancelScheduledPrepare = scheduleDebouncedReportPdfPreparation(() => controller.prepare());
    return () => {
      cancelScheduledPrepare();
      controller.invalidate();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [stableInput]);

  return useCallback(() => {
    if (stableInput.enabled === false) {
      addToastRef.current('لا يمكن مشاركة التقرير قبل اكتمال تحميل بياناته.', 'info');
      return;
    }
    const controller = controllerRef.current;
    if (!controller) {
      addToastRef.current('ملف PDF قيد التجهيز؛ يرجى المحاولة بعد لحظات.', 'info');
      return;
    }
    void controller.share().catch(error => {
      addToastRef.current(
        error instanceof Error ? 'فشلت مشاركة ملف PDF: ' + error.message : 'فشلت مشاركة ملف PDF.',
        'error'
      );
    });
  }, [stableInput.enabled]);
}
