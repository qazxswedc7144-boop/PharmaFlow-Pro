import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import SafeMovementReportUI, { filterReportMovements, normalizeReportDate } from './SafeMovementReportUI';

const sampleMovement = {
  id: 'movement-1',
  date: '2026-12-10',
  amount: 125.5,
  direction: 'in' as const,
  note: 'إيداع تجريبي',
  balance: 500.25
};

function renderReport(movements = [sampleMovement]) {
  return renderToStaticMarkup(
    <SafeMovementReportUI user={{ name: 'مدير النظام' }} movements={movements} balance={500.25} />
  );
}

describe('SafeMovementReportUI', () => {
  it('removes the dark green report header, PDF action, and duplicate back button', () => {
    const markup = renderReport();

    expect(markup).not.toContain('تصدير PDF');
    expect(markup).not.toContain('aria-label="رجوع"');
    expect(markup).not.toContain('bg-[#1E4D4D] p-4 text-white shadow-sm');
    expect(markup).toContain('تقرير حركة الصندوق');
  });

  it('renders left-to-right text date fields and normalizes slash or dash formats safely', () => {
    const markup = renderReport();

    expect(markup).toContain('type="text"');
    expect(markup).toContain('dir="ltr"');
    expect(markup).toMatch(/inputmode="numeric"/i);
    expect(markup).toContain('placeholder="YYYY/MM/DD"');
    expect(markup).not.toContain('type="date"');
    expect(normalizeReportDate('2026/12/10')).toBe('2026-12-10');
    expect(normalizeReportDate('2026-12-10')).toBe('2026-12-10');
    expect(normalizeReportDate('2024/02/29')).toBe('2024-02-29');
    expect(normalizeReportDate('2025/02/29')).toBeNull();
    expect(normalizeReportDate('2026/12')).toBeNull();
    expect(normalizeReportDate('')).toBeNull();

    const datedMovements = [
      { ...sampleMovement, id: 'before', date: '2026-12-09' },
      { ...sampleMovement, id: 'inside', date: '2026-12-10' },
      { ...sampleMovement, id: 'after', date: '2026-12-11' }
    ];
    expect(filterReportMovements(datedMovements, {
      search: '',
      direction: 'all',
      fromDate: '2026/12/10',
      toDate: '2026-12-10'
    }).map((item) => item.id)).toEqual(['inside']);
    expect(filterReportMovements(datedMovements, {
      search: '',
      direction: 'all',
      fromDate: '2026/12',
      toDate: ''
    })).toHaveLength(3);
  });

  it('keeps the empty state borderless while preserving the table border when movements exist', () => {
    const emptyMarkup = renderReport([]);
    expect(emptyMarkup).toContain('لا توجد حركات مطابقة لخيارات التصفية');
    expect(emptyMarkup).not.toContain('border-dashed');
    expect(emptyMarkup).not.toContain('border-slate-200 bg-white md:block');

    const populatedMarkup = renderReport([sampleMovement]);
    expect(populatedMarkup).toContain('border-slate-200 bg-white');
    expect(populatedMarkup).toContain('إيداع تجريبي');
  });
});
