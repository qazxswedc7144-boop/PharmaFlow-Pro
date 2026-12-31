import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@features/ai/services/gemini', () => ({
  ai: { getModel: vi.fn(), models: { generateContent: vi.fn() } },
  PHARMAFLOW_GEMINI_MODEL: 'gemini-3.8-flash'
}));
vi.mock('@/services/config/configurationService', () => ({
  configurationService: { getSync: vi.fn(() => undefined), set: vi.fn(() => Promise.resolve()) }
}));
vi.mock('@features/ai/services/ocrCache', () => ({ getOCRCache: vi.fn(() => ''), saveOCRCache: vi.fn() }));
vi.mock('@features/ai/services/learningService', () => ({ applyLearning: vi.fn((text: string) => text) }));
vi.mock('@features/ai/services/ocrService', () => ({ extractTextFromImage: vi.fn() }));
vi.mock('@features/ai/services/arabicProcessor', () => ({
  normalizeArabic: vi.fn((text: string) => text), cleanInvoiceText: vi.fn((text: string) => text)
}));
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, version: 'test', getDocument: vi.fn() }));
vi.mock('read-excel-file/browser', () => ({ default: vi.fn() }));
vi.mock('../performance/imageOptimizer', () => ({
  ImageOptimizer: { optimizeForOcr: vi.fn(async (file: File | string) => ({ isDownscaled: false, dataUrl: file })) }
}));

import * as smartImportEngine from '@/services/data/smartImportEngine';
import { ai, PHARMAFLOW_GEMINI_MODEL } from '@features/ai/services/gemini';
import { extractTextFromImage } from '@features/ai/services/ocrService';
import { configurationService } from '@/services/config/configurationService';
import { AiExtractionProvider } from './aiExtractionProvider';
import { CircuitBreaker } from './circuitBreaker';

const invoiceText = 'فاتورة مشتريات المورد رقم 67442 بتاريخ 2026-12-28';
const validInvoiceJson = JSON.stringify({
  type: 'cash', supplier: 'مورد تجريبي', invoice_number: '67442', date: '2026-12-28', currency: 'YER', notes: '',
  items: [{ name: 'صنف تجريبي', quantity: '٢', price: '١٠٫٥', total: '٢١', bonusQty: '٠', unit: 'علبة' }]
});

describe('Smart Import AI extraction integrity', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('hashes complete File content when the first 64 bytes and metadata match', async () => {
    const prefix = 'A'.repeat(64);
    const first = new File([prefix + 'X'], 'invoice.jpg', { type: 'image/jpeg', lastModified: 1234 });
    const second = new File([prefix + 'Y'], 'invoice.jpg', { type: 'image/jpeg', lastModified: 1234 });
    expect(first.size).toBe(second.size);
    expect(await smartImportEngine.generateFileHash(first)).not.toBe(await smartImportEngine.generateFileHash(second));
  });

  it('hashes complete string content when Data URLs share the same prefix', async () => {
    const prefix = 'data:image/jpeg;base64,' + 'A'.repeat(64);
    expect(await smartImportEngine.generateFileHash(prefix + 'X')).not.toBe(await smartImportEngine.generateFileHash(prefix + 'Y'));
  });

  it('fails closed on Gemini API and schema errors, then preserves normalized invoice fields', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
    const { parseInvoice } = await import('@features/ai/services/aiInvoiceParser');

    vi.mocked(ai.models.generateContent).mockRejectedValueOnce(new Error('Gemini API unavailable'));
    await expect(parseInvoice(invoiceText)).rejects.toThrow('Gemini API unavailable');

    vi.advanceTimersByTime(3001);
    vi.mocked(ai.models.generateContent).mockResolvedValueOnce({
      text: JSON.stringify({ type: 'cash', supplier: 'مورد تجريبي', invoice_number: '67442', items: [] }),
      candidates: []
    });
    await expect(parseInvoice(invoiceText)).rejects.toThrow(/صنف واحد على الأقل/);

    vi.advanceTimersByTime(3001);
    vi.mocked(ai.models.generateContent).mockResolvedValueOnce({ text: validInvoiceJson, candidates: [] });
    const parsed = await parseInvoice(invoiceText);
    expect(parsed.date).toBe('2026-12-28');
    expect(parsed.currency).toBe('YER');
    expect(parsed.items[0]?.quantity).toBe(2);
    expect(parsed.items[0]?.price).toBe(10.5);
    expect(parsed.items[0]?.total).toBe(21);

    vi.advanceTimersByTime(3001);
    vi.mocked(extractTextFromImage).mockResolvedValueOnce(invoiceText);
    vi.mocked(ai.models.generateContent).mockRejectedValueOnce(new Error('Gemini API unavailable'));
    await expect(smartImportEngine.processInvoice('data:image/jpeg;base64,ZmFrZQ==')).rejects.toThrow('Gemini API unavailable');
    expect(configurationService.set).not.toHaveBeenCalled();
  });

  it('propagates strict OCR failures instead of returning an empty string', async () => {
    vi.mocked(ai.getModel).mockReturnValue({
      generateContent: vi.fn().mockRejectedValue(new Error('Gemini network failure'))
    });
    await expect(extractTextFromImage('data:image/jpeg;base64,ZmFrZQ==')).rejects.toThrow('Gemini network failure');
    expect(ai.getModel).toHaveBeenCalledWith(PHARMAFLOW_GEMINI_MODEL, expect.objectContaining({ throwOnError: true }));
  });

  it('does not record CircuitBreaker success for an empty extraction result', async () => {
    const processSpy = vi.spyOn(smartImportEngine, 'processInvoice').mockResolvedValueOnce({
      type: 'cash', supplier: '', invoice_number: '', notes: '', items: [], status: 'Draft', warning: 'review'
    });
    const successSpy = vi.spyOn(CircuitBreaker.prototype, 'recordSuccess');
    const failureSpy = vi.spyOn(CircuitBreaker.prototype, 'recordFailure');
    const provider = new AiExtractionProvider();
    await expect(provider.extract('data:text/plain,invoice', { tenantId: 'tenant-test', branchId: 'branch-test' }))
      .rejects.toThrow(/أي أصناف صالحة/);
    expect(processSpy).toHaveBeenCalledTimes(1);
    expect(successSpy).not.toHaveBeenCalled();
    expect(failureSpy).toHaveBeenCalledTimes(1);
  });

  it('records success only after valid non-empty extraction and preserves total/currency', async () => {
    vi.spyOn(smartImportEngine, 'processInvoice').mockResolvedValueOnce({
      type: 'cash', supplier: 'مورد تجريبي', invoice_number: '67442', date: '2026-12-28', currency: 'YER',
      notes: '', items: [
        { name: 'صنف تجريبي', quantity: 2, price: 10, total: 20 },
        { name: 'صنف ثانٍ', quantity: 3, price: 10 }
      ],
      status: 'Draft', warning: 'review'
    });
    const successSpy = vi.spyOn(CircuitBreaker.prototype, 'recordSuccess');
    const provider = new AiExtractionProvider();
    const result = await provider.extract('data:text/plain,invoice', { tenantId: 'tenant-test', branchId: 'branch-test' });
    expect(result.canonicalDoc.tables[0]?.rows).toHaveLength(2);
    expect(result.canonicalDoc.documentFields.currency).toBe('YER');
    expect(result.canonicalDoc.tables[0]?.rows[0]?.cells.total).toBe(20);
    expect(result.canonicalDoc.tables[0]?.rows[1]?.cells.total).toBe(30);
    expect(successSpy).toHaveBeenCalledTimes(1);
  });


  it('keeps the AI extraction request alive for 45 seconds before timing out', async () => {
    vi.useFakeTimers();
    let receivedSignal: AbortSignal | undefined;
    vi.spyOn(smartImportEngine, 'processInvoice').mockImplementationOnce((_file, options) => {
      receivedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(options.signal?.reason ?? new Error('aborted'));
        }, { once: true });
      });
    });

    const provider = new AiExtractionProvider();
    const extraction = provider.extract('data:text/plain,invoice', {
      tenantId: 'tenant-test', branchId: 'branch-test'
    });
    await vi.waitFor(() => expect(receivedSignal).toBeDefined());

    await vi.advanceTimersByTimeAsync(44999);
    expect(receivedSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(extraction).rejects.toThrow(/AI Timeout: 45s/);
  });

  it('forwards AbortSignal and aborts the in-flight extraction', async () => {
    let receivedSignal: AbortSignal | undefined;
    vi.spyOn(smartImportEngine, 'processInvoice').mockImplementationOnce((_file, options) => {
      receivedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          const error = new Error('cancelled');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      });
    });
    const provider = new AiExtractionProvider();
    const controller = new AbortController();
    const extraction = provider.extract('data:text/plain,invoice', {
      tenantId: 'tenant-test', branchId: 'branch-test', signal: controller.signal
    });
    await vi.waitFor(() => expect(receivedSignal).toBeDefined());
    controller.abort();
    await expect(extraction).rejects.toThrow();
    expect(receivedSignal?.aborted).toBe(true);
  });
  it('strict Gemini rejects offline responses and promptly respects AbortSignal', async () => {
    vi.doUnmock('@features/ai/services/gemini');
    let accessToken: string | null = 'test-token';
    const post = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => new Promise(() => undefined));
    vi.doMock('@/services/auth/tokenProvider', () => ({
      TokenProvider: { getAccessToken: () => accessToken }
    }));
    vi.doMock('@/shared/network/transport/unifiedTransport', () => ({
      unifiedTransport: { post }
    }));
    vi.resetModules();
    const { ai: strictAi } = await import('@features/ai/services/gemini');
    const controller = new AbortController();
    const request = strictAi.getModel('gemini-3.8-flash', { throwOnError: true, signal: controller.signal })
      .generateContent('invoice OCR');
    expect(post).toHaveBeenCalledWith(
      '/api/ai/generate-content',
      { model: 'gemini-3.8-flash', contents: 'invoice OCR' },
      expect.objectContaining({ profile: 'AI', signal: controller.signal })
    );
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });

    post.mockImplementationOnce(async () => ({ offline: true, text: 'offline response' }));
    await expect(strictAi.getModel('gemini-3.8-flash', { throwOnError: true }).generateContent('invoice OCR'))
      .rejects.toThrow(/offline/);

    accessToken = null;
    await expect(strictAi.getModel('gemini-3.8-flash', { throwOnError: true }).generateContent('invoice OCR'))
      .rejects.toThrow(/no access token/);
  });

});
