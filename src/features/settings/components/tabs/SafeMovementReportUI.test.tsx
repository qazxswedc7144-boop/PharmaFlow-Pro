import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import SafeMovementReportUI, {
  filterReportMovements, formatReportDateDisplay, normalizeReportDate, ReportDatePickerField
} from './SafeMovementReportUI';

const sampleMovement = {
  id: 'movement-1', date: '2026-12-10', amount: 125.5, direction: 'in' as const,
  note: 'إيداع تجريبي', balance: 500.25
};

function renderReport(movements = [sampleMovement]) {
  return renderToStaticMarkup(<SafeMovementReportUI user={{ id: 'user-1', name: 'مدير النظام' }} movements={movements} balance={500.25} />);
}

describe('SafeMovementReportUI', () => {
  it('keeps date fields out of the central search card and shows only the selected period summary', () => {
    const markup = renderReport();
    expect(markup).toContain('بحث في البيان أو المرجع');
    expect(markup).toContain('نوع الحركة');
    expect(markup).toContain('كل الفترات');
    expect(markup).not.toContain('aria-label="من تاريخ"');
    expect(markup).not.toContain('aria-label="إلى تاريخ"');
    expect(markup).not.toContain('cash-report-from-date');
    expect(markup).not.toContain('cash-report-to-date');
    expect(markup).not.toContain('type="date"');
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
  });

  it('renders report data and existing balance summary', () => {
    const markup = renderReport();
    expect(markup).toContain('إيداع تجريبي');
    expect(markup).toContain('500.25');
    expect(markup).toContain('تقرير حركة الصندوق');
  });
});
