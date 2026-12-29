import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  getBranches: vi.fn().mockResolvedValue([]),
  getBranchScopedReports: vi.fn().mockResolvedValue({
    inventoryValue: 0, totalSales: 0, totalProfit: 0, lowStockCount: 0, itemsProcessed: 0
  }),
  generateAIInventoryPredictions: vi.fn().mockResolvedValue({
    lowStockPredictions: [], demandForecasts: [], autoReorders: []
  }),
  exportToCSV: vi.fn(),
  exportToPDFFile: vi.fn(),
  sharePdf: vi.fn(),
  permissions: new Set<string>()
}));

vi.mock('@/contexts/AppContext', () => ({
  useUI: () => ({ addToast: mocks.addToast, currency: 'ر.س' })
}));
vi.mock('@/store/authStore', () => ({
  useAuthStore: (selector: (state: any) => unknown) => selector({
    hasPermission: (permission: string) => mocks.permissions.has(permission),
    permissions: [...mocks.permissions],
    permissionsLoaded: true
  })
}));
vi.mock('../services/BranchService', () => ({
  BranchService: {
    getBranches: mocks.getBranches,
    getBranchScopedReports: mocks.getBranchScopedReports,
    generateAIInventoryPredictions: mocks.generateAIInventoryPredictions,
    getAuthorizedBranchIdsForCurrentSession: () => ['branch-a']
  }
}));
vi.mock('@/services/data/exportService', () => ({
  ExportService: { exportToCSV: mocks.exportToCSV, exportToPDFFile: mocks.exportToPDFFile }
}));
vi.mock('@/features/reports/utils/reportPdfShare', () => ({
  useReportPdfShare: () => mocks.sharePdf
}));
vi.mock('@/components/shared/ModuleBackButton', () => ({ ModuleBackButton: 'button' }));
vi.mock('lucide-react', () => ({
  PieChart: 'span', TrendingUp: 'span', Sparkles: 'span', AlertTriangle: 'span',
  Package: 'span', DollarSign: 'span', Wallet2: 'span', RefreshCw: 'span',
  Zap: 'span', MoreVertical: 'span', FileDown: 'span', Share2: 'span',
  FileSpreadsheet: 'span', Check: 'span'
}));
vi.mock('recharts', () => ({
  BarChart: 'div', Bar: 'div', XAxis: 'div', YAxis: 'div', CartesianGrid: 'div',
  Tooltip: 'div', ResponsiveContainer: 'div', PieChart: 'div', Pie: 'div',
  Cell: 'div', Legend: 'div'
}));

import {
  BranchReports, BranchReportKpiCards, buildBranchReportExportMatrix,
  buildBranchReportExportRows, createBranchReportExportActions,
  getReportSectionVisibility, isLatestReportRequest, normalizeSectionFilter,
  resolvePredictionBranchId, resolveBranchReportPermissions, createGuardedBranchReportExportActions
} from './BranchReports';

const source = readFileSync(resolve(process.cwd(), 'src/features/branches/pages/BranchReports.tsx'), 'utf8');

beforeEach(() => {
  mocks.permissions.clear();
  vi.clearAllMocks();
});

describe('BranchReports server rendering and mobile layout', () => {
  it('server-renders the emerald hero and keeps the horizontal tab strip absent', () => {
    const markup = renderToStaticMarkup(React.createElement(BranchReports, { onNavigate: vi.fn() }));
    expect(markup).toContain('from-[#0c312d] via-[#0f3834] to-[#08221f]');
    expect(markup).toContain('تقارير وتحليلات الفروع');
    expect(markup).not.toContain('role="tablist"');
  });

  it('server-renders the four KPI cards in the responsive two-column mobile grid', () => {
    const markup = renderToStaticMarkup(React.createElement(BranchReportKpiCards, {
      currency: 'ر.س',
      metrics: { inventoryValue: 1200, totalSales: 450, totalProfit: 0, lowStockCount: 2, itemsProcessed: 8 }
    }));
    expect(markup).toContain('grid-cols-2 lg:grid-cols-4');
    expect(markup).toContain('قيمة بضاعة المخازن');
    expect(markup).toContain('إجمالي المبيعات');
    expect(markup).toContain('أصناف تحت حد إعادة الطلب');
  });
});

describe('BranchReports operational pure helpers', () => {
  it('filters all sections, sales/inventory, and smart insights correctly', () => {
    expect(getReportSectionVisibility(normalizeSectionFilter('ALL'))).toMatchObject({
      showKpis: true, showSalesChart: true, showInventoryChart: true, showAiHub: true
    });
    expect(getReportSectionVisibility(normalizeSectionFilter('SALES_INVENTORY'))).toMatchObject({
      showKpis: true, showSalesChart: true, showInventoryChart: true, showAiHub: false
    });
    expect(getReportSectionVisibility(normalizeSectionFilter('SMART_INSIGHTS'))).toMatchObject({
      showKpis: false, showSalesChart: false, showInventoryChart: false, showAiHub: true
    });
  });

  it('builds CSV/PDF rows and matrix from the same report payload', () => {
    const rows = buildBranchReportExportRows('فرع أ', {
      inventoryValue: 1200, totalSales: 450, totalProfit: 0, lowStockCount: 2, itemsProcessed: 8
    }, [{ productName: 'دواء أ', suggestedReorderQuantity: 12, currentStock: 3, estimatedCost: 24 }], 'ر.س');
    expect(rows[2]!['القيمة']).toBe('450 ر.س');
    expect(rows[5]!['التفاصيل']).toContain('المخزون الحالي: 3');
    expect(buildBranchReportExportMatrix(rows, ['البند / المؤشر', 'القيمة', 'التفاصيل'])[5]).toEqual([
      'إعادة تموين: دواء أ', '12 عبوة', 'المخزون الحالي: 3 | التكلفة التقديرية: 24 ر.س'
    ]);
  });

  it('invokes CSV, PDF, and share actions with their report payloads', () => {
    const exportCsv = vi.fn(), exportPdf = vi.fn(), sharePdf = vi.fn();
    const rows = [{ 'البند / المؤشر': 'إجمالي المبيعات', 'القيمة': '450 ر.س', 'التفاصيل': 'صافي المبيعات' }];
    const headers = ['البند / المؤشر', 'القيمة', 'التفاصيل'];
    const matrixRows = [['إجمالي المبيعات', '450 ر.س', 'صافي المبيعات']];
    const actions = createBranchReportExportActions({
      rows, headers, matrixRows, filename: 'branch-report', title: 'Branch report',
      currency: 'ر.س', exportCsv, exportPdf, sharePdf
    });
    actions.exportCsv(); actions.exportPdf(); actions.sharePdf();
    expect(exportCsv).toHaveBeenCalledWith(rows, 'branch-report', headers);
    expect(exportPdf).toHaveBeenCalledWith('Branch report', headers, matrixRows, 'branch-report', { currency: 'ر.س' });
    expect(sharePdf).toHaveBeenCalledOnce();
  });

  it('chooses an authorized prediction branch when ALL is selected', () => {
    const branches = [{ id: 'branch-main', isMain: true }, { id: 'branch-a', isMain: false }] as any;
    expect(resolvePredictionBranchId('ALL', branches, ['branch-a'])).toBe('branch-a');
    expect(resolvePredictionBranchId('branch-main', branches, ['branch-a'])).toBeNull();
  });

  it('ignores a late response after a newer request has started', async () => {
    let latestRequestId = 0;
    const firstId = ++latestRequestId, secondId = ++latestRequestId;
    const applied: string[] = [];
    let resolveFirst!: (value: string) => void, resolveSecond!: (value: string) => void;
    const first = new Promise<string>(resolve => { resolveFirst = resolve; });
    const second = new Promise<string>(resolve => { resolveSecond = resolve; });
    const applyIfCurrent = async (id: number, pending: Promise<string>) => {
      const value = await pending;
      if (isLatestReportRequest(id, latestRequestId)) applied.push(value);
    };
    const firstTask = applyIfCurrent(firstId, first), secondTask = applyIfCurrent(secondId, second);
    resolveSecond('branch-b'); await secondTask;
    resolveFirst('branch-a'); await firstTask;
    expect(applied).toEqual(['branch-b']);
  });
});

describe('BranchReports menu interaction contracts', () => {
  it('closes the dropdown on outside click and Escape and routes consolidation', () => {
    expect(source).toContain("document.addEventListener('mousedown', handleOutsideClick)");
    expect(source).toContain("document.addEventListener('keydown', handleEscape)");
    expect(source).toContain("if (event.key === 'Escape')");
    expect(source).toContain("onNavigate('consolidation')");
  });

  it('binds the visible CSV, PDF, and share menu actions', () => {
    expect(source).toContain('handleExportCSV();');
    expect(source).toContain('handleExportPDF();');
    expect(source).toContain('exportActions.sharePdf();');
    expect(source).toContain('تصدير Excel (CSV)');
    expect(source).toContain('تصدير PDF');
    expect(source).toContain('مشاركة كملف PDF');
  });
});

describe('BranchReports RBAC UI permission gates', () => {
  it('denies CSV/PDF/share to a branch-report viewer and guards the action callbacks', () => {
    mocks.permissions.add('reports.branch.view');
    const hasPermission = (key: string) => mocks.permissions.has(key);
    const visibility = resolveBranchReportPermissions(hasPermission);
    const actions = { exportCsv: vi.fn(), exportPdf: vi.fn(), sharePdf: vi.fn() };
    const guarded = createGuardedBranchReportExportActions(hasPermission, actions);

    expect(visibility).toMatchObject({
      canExportCsv: false, canExportPdf: false, canCompareBranches: false
    });
    expect(guarded.exportCsv()).toBe(false);
    expect(guarded.exportPdf()).toBe(false);
    expect(guarded.sharePdf()).toBe(false);
    expect(actions.exportCsv).not.toHaveBeenCalled();
    expect(actions.exportPdf).not.toHaveBeenCalled();
    expect(actions.sharePdf).not.toHaveBeenCalled();
    expect(source).toContain('{reportPermissions.canExportCsv && (');
    expect(source).toContain('{reportPermissions.canExportPdf && (');
  });

  it('hides branch comparison without reports.financial.view', () => {
    mocks.permissions.add('reports.branch.view');
    expect(resolveBranchReportPermissions((key) => mocks.permissions.has(key)).canCompareBranches).toBe(false);
    expect(source).toContain('onNavigate && reportPermissions.canCompareBranches && (');
    expect(source).toContain("if (!hasPermission('reports.financial.view')) return;");
  });

  it('allows the explicitly granted CSV, PDF/share, and comparison actions', () => {
    mocks.permissions.add('reports.export.excel');
    mocks.permissions.add('reports.export.pdf');
    mocks.permissions.add('reports.financial.view');
    const hasPermission = (key: string) => mocks.permissions.has(key);
    const visibility = resolveBranchReportPermissions(hasPermission);
    const actions = { exportCsv: vi.fn(), exportPdf: vi.fn(), sharePdf: vi.fn() };
    const guarded = createGuardedBranchReportExportActions(hasPermission, actions);

    expect(visibility).toMatchObject({
      canExportCsv: true, canExportPdf: true, canCompareBranches: true
    });
    expect(guarded.exportCsv()).toBe(true);
    expect(guarded.exportPdf()).toBe(true);
    expect(guarded.sharePdf()).toBe(true);
    expect(actions.exportCsv).toHaveBeenCalledOnce();
    expect(actions.exportPdf).toHaveBeenCalledOnce();
    expect(actions.sharePdf).toHaveBeenCalledOnce();
  });
});
