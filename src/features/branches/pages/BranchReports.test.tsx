import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  resolve(process.cwd(), 'src/features/branches/pages/BranchReports.tsx'),
  'utf8'
);

describe('BranchReports UI, RTL dropdown, copy, export, and section filter contracts', () => {
  it('fixes all 5 Arabic copy typos and removes invalid Tailwind color classes', () => {
    expect(source).toContain('تقارير وتحليلات الفروع');
    expect(source).toContain('إجمالي المبيعات');
    expect(source).toContain('المبيعات والأرباح الشهرية حسب الفرع');
    expect(source).toContain('اسم الصنف الدوائي');

    expect(source).not.toContain('لوحة التحليلات تقارير الفروع الفروع');
    expect(source).not.toContain('إجمالي مبيعات المبيعات');
    expect(source).not.toContain('منحنى نمو مبيعات الربح الشهري بالفروع');
    expect(source).not.toContain('اسم المستحضر العقاري');
    expect(source).not.toContain('Excel بالإنجليزية');

    expect(source).not.toContain('text-slate-450');
    expect(source).not.toContain('text-slate-350');
  });

  it('matches the compact emerald hero header identity and removes the hardcoded BRH-MAIN-001 fallback', () => {
    expect(source).toContain('from-[#0c312d] via-[#0f3834] to-[#08221f]');
    expect(source).toContain('variant="dark"');
    expect(source).not.toContain('BRH-MAIN-001');
    expect(source).toContain('const resolvePredictionBranchId =');
    expect(source).toContain('loadedBranches.find(b => b.isMain)');
  });

  it('wires working CSV export, PDF export, and PDF share in the RTL dropdown without advanced search', () => {
    expect(source).toContain('ExportService.exportToCSV(');
    expect(source).toContain('ExportService.exportToPDFFile(');
    expect(source).toContain('useReportPdfShare(');
    expect(source).toContain('تصدير Excel (CSV)');
    expect(source).toContain('تصدير PDF');
    expect(source).toContain('مشاركة كملف PDF');
    expect(source).not.toContain('بحث متقدم');
    expect(source).not.toContain('التصدير الفعلي قيد التطوير');

    expect(source).toContain('flex items-center gap-2 w-full md:w-auto flex-nowrap');
    expect(source).toContain('max-w-[calc(100vw-2rem)]');
    expect(source).toContain('dropdownRef');
    expect(source).toContain("document.addEventListener('mousedown', handleOutsideClick)");
    expect(source).toContain("document.addEventListener('keydown', handleEscape)");
  });

  it('removes the horizontal tab strip and moves section filters plus branch comparison into the dropdown menu', () => {
    expect(source).not.toContain('role="tablist"');
    expect(source).toContain('عرض الأقسام');
    expect(source).toContain('عرض الكل');
    expect(source).toContain('المبيعات والمخزون');
    expect(source).toContain('التنبيهات الذكية');
    expect(source).toContain('مقارنة الفروع');
    expect(source).toContain('const showKpis =');
    expect(source).toContain('const showSalesChart =');
    expect(source).toContain('const showInventoryChart =');
    expect(source).toContain('const showAiHub =');
    expect(source).toContain("{showKpis && (");
    expect(source).toContain("{showCharts && (");
    expect(source).toContain("{showAiHub && (");
    expect(source).toContain("onNavigate('consolidation')");
  });

  it('uses a 2-column KPI grid on mobile, compact chart empty states, and higher contrast dark AI card text', () => {
    expect(source).toContain('grid-cols-2 lg:grid-cols-4');
    expect(source).toContain('h-28 sm:h-36');
    expect(source).not.toContain('text-slate-500 font-bold bg-white/5');
    expect(source).toContain('text-slate-200 font-bold bg-white/10');
    expect(source).toContain('ModuleBackButton');
    expect(source).toContain('dir="rtl"');
  });
});
