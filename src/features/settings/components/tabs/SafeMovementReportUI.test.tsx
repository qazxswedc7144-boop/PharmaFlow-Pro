import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pdfMocks = vi.hoisted(() => ({ createPDFFile: vi.fn(), sharePDFFile: vi.fn() }));
vi.mock('@/services/data/exportService', () => ({ ExportService: {
  createPDFFile: pdfMocks.createPDFFile,
  sharePDFFile: pdfMocks.sharePDFFile,
  exportToCSV: vi.fn(), downloadPDFFile: vi.fn(), printReportDocument: vi.fn()
} }));
import SafeMovementReportUI, {
  filterReportMovements, formatReportDateDisplay, normalizeReportDate, ReportDatePickerField, getClearedReportFilters, buildCashReportFilename, REPORT_COLUMNS,
  createReportPdfPreparationController, shareReportPdfWithController
} from './SafeMovementReportUI';

const sampleMovement = {
  id: 'movement-1', date: '2026-12-10', amount: 125.5, direction: 'in' as const,
  note: 'إيداع تجريبي', balance: 500.25
};

function renderReport(movements = [sampleMovement]) {
  return renderToStaticMarkup(<SafeMovementReportUI user={{ id: 'user-1', name: 'مدير النظام' }} movements={movements} balance={500.25} />);
}

describe('SafeMovementReportUI', () => {
  beforeEach(() => {
    pdfMocks.createPDFFile.mockReset();
    pdfMocks.sharePDFFile.mockReset();
  });

  it('does not create a PDF when the report mounts', () => {
    pdfMocks.createPDFFile.mockResolvedValue(new File(['%PDF-'], 'report.pdf', { type: 'application/pdf' }));
    renderReport();
    expect(pdfMocks.createPDFFile).not.toHaveBeenCalled();
  });

  it('starts one background PDF preparation when the actions menu opens', () => {
    const controller = createReportPdfPreparationController();
    const input = { title: 'تقرير حركة الصندوق', columns: REPORT_COLUMNS, rows: [], filename: 'report', meta: {} };
    let resolvePreparation!: (file: File) => void;
    pdfMocks.createPDFFile.mockReturnValue(new Promise<File>((resolve) => { resolvePreparation = resolve; }));
    const onMenuOpen = () => { void controller.prepare('snapshot-1', input); };
    onMenuOpen();
    expect(pdfMocks.createPDFFile).toHaveBeenCalledTimes(1);
    expect(pdfMocks.createPDFFile).toHaveBeenCalledWith(input.title, input.columns, input.rows, input.filename, input.meta);
    resolvePreparation(new File(['%PDF-'], 'report.pdf', { type: 'application/pdf' }));
  });

  it('waits for pending preparation and shares the resolved PDF after an immediate share tap', async () => {
    const controller = createReportPdfPreparationController();
    const input = { title: 'تقرير حركة الصندوق', columns: REPORT_COLUMNS, rows: [], filename: 'report', meta: {} };
    let resolvePreparation!: (file: File) => void;
    const file = new File(['%PDF-'], 'report.pdf', { type: 'application/pdf' });
    pdfMocks.createPDFFile.mockReturnValue(new Promise<File>((resolve) => { resolvePreparation = resolve; }));
    pdfMocks.sharePDFFile.mockResolvedValue({ status: 'shared' });
    const toasts: Array<[string, string]> = [];
    const pending = controller.prepare('snapshot-2', input);
    const sharing = shareReportPdfWithController(controller, 'snapshot-2', input, (message, type) => toasts.push([message, type]));
    expect(pdfMocks.createPDFFile).toHaveBeenCalledTimes(1);
    expect(pdfMocks.sharePDFFile).not.toHaveBeenCalled();
    resolvePreparation(file);
    await pending;
    await sharing;
    expect(pdfMocks.sharePDFFile).toHaveBeenCalledWith(file, 'تقرير حركة الصندوق');
    expect(toasts).toEqual([['تمت مشاركة التقرير بصيغة PDF بنجاح', 'success']]);
  });

  it('creates the PDF on demand when share is tapped before menu warm-up starts', async () => {
    const controller = createReportPdfPreparationController();
    const input = { title: 'تقرير حركة الصندوق', columns: REPORT_COLUMNS, rows: [], filename: 'report', meta: {} };
    const file = new File(['%PDF-'], 'report.pdf', { type: 'application/pdf' });
    pdfMocks.createPDFFile.mockResolvedValue(file);
    pdfMocks.sharePDFFile.mockResolvedValue({ status: 'downloaded', reason: 'FILE_SHARING_UNAVAILABLE' });
    const toasts: Array<[string, string]> = [];
    await shareReportPdfWithController(controller, 'snapshot-3', input, (message, type) => toasts.push([message, type]));
    expect(pdfMocks.createPDFFile).toHaveBeenCalledTimes(1);
    expect(pdfMocks.sharePDFFile).toHaveBeenCalledWith(file, 'تقرير حركة الصندوق');
    expect(toasts).toEqual([['تم تنزيل ملف PDF للمشاركة', 'success']]);
  });

  it('keeps the main search card limited to the text search field', () => {
    const markup = renderReport();
    expect(markup).toContain('بحث في البيان أو المرجع');
    expect(markup).not.toContain('كل الفترات');
    expect(markup).not.toContain('تعديل فترة التقرير');
    expect(markup).not.toContain('aria-label="نوع الحركة"');
    expect(markup).not.toContain('<select');
    expect(markup).not.toContain('cash-report-from-date');
    expect(markup).not.toContain('cash-report-to-date');
    expect(markup).not.toContain('type="date"');
  });

  it('places two native date pickers side-by-side and movement type below them in the advanced modal', () => {
    const source = readFileSync(new URL('./SafeMovementReportUI.tsx', import.meta.url), 'utf8');
    const modalStart = source.indexOf('{isAdvancedSearchOpen && (');
    const modalSource = source.slice(modalStart);
    expect(modalSource).toContain('grid grid-cols-2 gap-2.5');
    expect(source).toContain('type="date"');
    expect(source).toContain('YYYY/MM/DD');
    expect(modalSource).toContain('ReportDatePickerField id="cash-report-from-date"');
    expect(modalSource).toContain('ReportDatePickerField id="cash-report-to-date"');
    expect(modalSource).toContain('aria-label="نوع الحركة"');
    expect(modalSource).not.toContain('aria-label="إغلاق"');
    expect(modalSource.indexOf('grid grid-cols-2 gap-2.5')).toBeLessThan(modalSource.indexOf('aria-label="نوع الحركة"'));
  });

  it('clears both date fields and resets movement type to all movements', () => {
    expect(getClearedReportFilters()).toEqual({ fromDate: '', toDate: '', direction: 'all' });
  });

  it('renders native calendar fields under a stable YYYY/MM/DD display layer', () => {
    const markup = renderToStaticMarkup(<div>
      <ReportDatePickerField id="from-date" label="من تاريخ" value="2026-12-20" onChange={() => undefined} />
      <ReportDatePickerField id="to-date" label="إلى تاريخ" value="" onChange={() => undefined} />
    </div>);
    expect(markup).toContain('type="date"');
    expect(markup).toContain('opacity-0');
    expect(markup).toContain('dir="ltr"');
    expect(markup).toContain('2026/12/20');
    expect(markup).toContain('YYYY/MM/DD');
    expect(formatReportDateDisplay('2026-12-20')).toBe('2026/12/20');
    expect(formatReportDateDisplay('')).toBe('YYYY/MM/DD');
  });

  it('normalizes valid dates and rejects impossible or incomplete dates', () => {
    expect(normalizeReportDate('2026/12/10')).toBe('2026-12-10');
    expect(normalizeReportDate('2026-12-10')).toBe('2026-12-10');
    expect(normalizeReportDate('2024/02/29')).toBe('2024-02-29');
    expect(normalizeReportDate('2025/02/29')).toBeNull();
    expect(normalizeReportDate('2026/12')).toBeNull();
    expect(normalizeReportDate('')).toBeNull();
  });

  it('filters inclusive date boundaries together with search and movement type', () => {
    const dated = [
      { ...sampleMovement, id: 'before', date: '2026-12-09' },
      { ...sampleMovement, id: 'inside', date: '2026-12-10' },
      { ...sampleMovement, id: 'after', date: '2026-12-11' },
      { ...sampleMovement, id: 'outgoing', date: '2026-12-10', direction: 'out' as const }
    ];
    expect(filterReportMovements(dated, { search: '', direction: 'all', fromDate: '2026/12/10', toDate: '2026-12-10' }).map(x => x.id)).toEqual(['inside', 'outgoing']);
    expect(filterReportMovements(dated, { search: 'inside', direction: 'in', fromDate: '2026-12-10', toDate: '2026-12-10' }).map(x => x.id)).toEqual(['inside']);
    expect(filterReportMovements(dated, { search: '', direction: 'all', fromDate: '2026/12', toDate: '' })).toHaveLength(4);
    const outgoingOnly = filterReportMovements(dated, { search: '', direction: 'out', fromDate: '2026-12-10', toDate: '2026-12-10' });
    expect(outgoingOnly.map(x => x.id)).toEqual(['outgoing']);
    expect(outgoingOnly).toHaveLength(1);
    expect(outgoingOnly[0]?.balance).toBe(dated[3].balance);
  });

  it('renders report data and existing balance summary', () => {
    const markup = renderReport();
    expect(markup).toContain('إيداع تجريبي');
    expect(markup).toContain('500.25');
    expect(markup).toContain('تقرير حركة الصندوق');
  });
  it('builds a safe Arabic filename with name priority, username fallback, and empty fallback', () => {
    expect(buildCashReportFilename({ name: " عبدالله / مدير ", username: "fallback" })).toBe("تقرير_حركة_الصندوق_عبدالله__مدير");
    expect(buildCashReportFilename({ name: "  ", username: "Cashier:01" })).toBe("تقرير_حركة_الصندوق_Cashier01");
    expect(buildCashReportFilename({ name: '***', username: '///' })).toBe("تقرير_حركة_الصندوق");
    expect(buildCashReportFilename(null)).toBe("تقرير_حركة_الصندوق");
  });

  it('wires direct PDF download and dedicated iframe printing with user-facing error handling', () => {
    const source = readFileSync(new URL('./SafeMovementReportUI.tsx', import.meta.url), 'utf8');
    expect(source).toContain('ExportService.downloadPDFFile(REPORT_TITLE, REPORT_COLUMNS, exportRows, reportFilename, reportMeta)');
    expect(source).toContain('ExportService.printReportDocument(REPORT_TITLE, REPORT_COLUMNS, exportRows, reportFilename, reportMeta)');
    expect(source).not.toContain('window.print()');
    expect(source).toContain('تعذر تصدير PDF:');
    expect(source).toContain('تعذرت طباعة التقرير:');
    expect(source).toContain('const reportFilename = buildCashReportFilename(user)');
    expect(source).toContain('filename: reportFilename');
    expect(source).toContain('buildCashReportFilename(user), REPORT_COLUMNS');
  });

  it('preserves original movement balances after report filtering without recalculation', () => {
    const source = [
      { ...sampleMovement, id: 'first', balance: 900.75, date: '2026-12-10' },
      { ...sampleMovement, id: 'second', balance: 825.25, date: '2026-12-11' }
    ];
    const filtered = filterReportMovements(source, { search: '', direction: 'all', fromDate: '2026-12-11', toDate: '' });
    expect(filtered).toEqual([source[1]]);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.balance).toBe(825.25);
  });

  it('passes branch, user, role and cashbox metadata through PDF, share and print paths without timestamp overrides', () => {
    const source = readFileSync(new URL('./SafeMovementReportUI.tsx', import.meta.url), 'utf8');
    expect(source).toContain('branchName: branch?.name || undefined');
    expect(source).toContain('branchAddress: branch?.location || undefined');
    expect(source).toContain('branchPhone: branch?.phone || undefined');
    expect(source).toContain('userName: user?.name || user?.username || undefined');
    expect(source).toContain('userRole: user?.role || undefined');
    expect(source).toContain('cashboxName: cashboxName || undefined');
    expect(source).toContain('meta: reportMeta');
    expect(source).toContain('exportToCSV(rows, buildCashReportFilename(user), REPORT_COLUMNS)');
    expect(source).toContain('downloadPDFFile(REPORT_TITLE, REPORT_COLUMNS, exportRows, reportFilename, reportMeta)');
    expect(source).toContain('printReportDocument(REPORT_TITLE, REPORT_COLUMNS, exportRows, reportFilename, reportMeta)');
    expect(source).not.toContain('timestampLabel:');
    expect(REPORT_COLUMNS).toEqual(['التاريخ', 'نوع الحركة', 'المبلغ', 'البيان / المرجع', 'الرصيد التراكمي']);
    expect(source).toContain('REPORT_COLUMNS.map');
    expect(source).toContain('item.balance');
  });

});