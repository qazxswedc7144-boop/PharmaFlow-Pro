import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportService } from '@/services/data/exportService';
import {
  createReportPdfShareController,
  scheduleDebouncedReportPdfPreparation
} from './reportPdfShare';

vi.mock('@/services/data/exportService', () => ({
  ExportService: {
    createPDFFile: vi.fn(),
    sharePDFFile: vi.fn()
  }
}));

const makeInput = (overrides: Record<string, any> = {}) => ({
  title: 'تقرير تجريبي',
  columns: ['الصنف', 'الكمية'],
  rows: [['دواء', 4]],
  filename: 'sample-report',
  meta: { startDate: '2026-01-01', endDate: '2026-01-31', currency: 'YER' },
  scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'دواء' }),
  addToast: vi.fn(),
  ...overrides
});

describe('report PDF share controller', () => {
  beforeEach(() => vi.clearAllMocks());

  it('prepares a real PDF through ExportService and shares the prepared file', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'shared' });
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    await expect(controller.share()).resolves.toEqual({ status: 'shared' });
    expect(ExportService.createPDFFile).toHaveBeenCalledWith(
      input.title, input.columns, input.rows, input.filename, input.meta
    );
    expect(ExportService.sharePDFFile).toHaveBeenCalledWith(file, input.title);
    expect(input.addToast).toHaveBeenCalledWith('تمت مشاركة التقرير بصيغة PDF بنجاح', 'success');
  });

  it('shows an informational toast when sharing falls back to a real PDF download', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'downloaded', reason: 'FILE_SHARING_UNAVAILABLE' });
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    await expect(controller.share()).resolves.toMatchObject({ status: 'downloaded' });
    expect(input.addToast).toHaveBeenCalledWith('تم تنزيل ملف PDF للمشاركة', 'info');
  });

  it('does not show an error toast or trigger a download when the user cancels', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'cancelled' });
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    await expect(controller.share()).resolves.toEqual({ status: 'cancelled' });
    expect(input.addToast).not.toHaveBeenCalled();
  });

  it.each([
    ['search', { scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'مورد' }) }],
    ['branch', { scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-B', search: 'دواء' }) }],
    ['tenant', { scopeKey: JSON.stringify({ tenantId: 'tenant-B', branchId: 'branch-A', search: 'دواء' }) }],
    ['rows', { rows: [['دواء', 5]] }],
    ['date filter', { meta: { startDate: '2026-02-01', endDate: '2026-02-28', currency: 'YER' } }]
  ])('does not reuse a prepared file after %s changes', async (_dimension, change) => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    vi.mocked(ExportService.sharePDFFile).mockResolvedValue({ status: 'shared' });
    const original = createReportPdfShareController(makeInput());
    await original.prepare();
    const changed = createReportPdfShareController(makeInput(change));
    await expect(changed.share()).resolves.toBeNull();
    expect(ExportService.sharePDFFile).not.toHaveBeenCalled();
  });

  it('invalidates a prepared file when the controller is disposed', async () => {
    const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
    vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);
    const input = makeInput();
    const controller = createReportPdfShareController(input);
    await controller.prepare();
    controller.invalidate();
    await expect(controller.share()).resolves.toBeNull();
    expect(ExportService.sharePDFFile).not.toHaveBeenCalled();
  });

  it('debounces rapid report input changes and prepares only the latest PDF once', async () => {
    vi.useFakeTimers();
    try {
      const file = new File(['%PDF-1.7'], 'sample-report.pdf', { type: 'application/pdf' });
      vi.mocked(ExportService.createPDFFile).mockResolvedValue(file);

      const first = createReportPdfShareController(makeInput());
      const cancelFirst = scheduleDebouncedReportPdfPreparation(() => first.prepare());
      cancelFirst();

      const second = createReportPdfShareController(makeInput({
        scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'مورد' })
      }));
      const cancelSecond = scheduleDebouncedReportPdfPreparation(() => second.prepare());
      cancelSecond();

      const latestInput = makeInput({
        scopeKey: JSON.stringify({ tenantId: 'tenant-A', branchId: 'branch-A', search: 'دواء جديد' }),
        rows: [['دواء جديد', 8]]
      });
      const latest = createReportPdfShareController(latestInput);
      scheduleDebouncedReportPdfPreparation(() => latest.prepare());

      await vi.advanceTimersByTimeAsync(599);
      expect(ExportService.createPDFFile).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(ExportService.createPDFFile).toHaveBeenCalledTimes(1);
      expect(ExportService.createPDFFile).toHaveBeenCalledWith(
        latestInput.title, latestInput.columns, latestInput.rows, latestInput.filename, latestInput.meta
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps automatic preparation errors silent until the user presses share', async () => {
    vi.mocked(ExportService.createPDFFile).mockRejectedValueOnce(new Error('render failed'));
    const input = makeInput();
    const controller = createReportPdfShareController(input);

    await expect(controller.prepare()).rejects.toThrow('render failed');
    expect(input.addToast).not.toHaveBeenCalled();

    await expect(controller.share()).resolves.toBeNull();
    expect(input.addToast).toHaveBeenCalledTimes(1);
    expect(input.addToast).toHaveBeenCalledWith('تعذر تجهيز ملف PDF: render failed', 'error');
  });
});
