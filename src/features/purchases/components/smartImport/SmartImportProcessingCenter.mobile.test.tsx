// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = readFileSync(
  resolve(process.cwd(), 'src/features/purchases/components/smartImport/SmartImportProcessingCenter.tsx'),
  'utf8'
);

describe('SmartImportProcessingCenter mobile review layout', () => {
  it('keeps the complete batch summary free from the former 90px clipping wrapper', () => {
    expect(source).not.toContain('max-h-[90px]');
    expect(source).not.toContain('max-h-[90px] overflow-y-auto');
    expect(source).toContain('<SmartImportBatchSummary');
  });

  it('places supplier, summary, bulk actions and product review inside one scroll container', () => {
    const scrollStart = source.indexOf(
      'className="flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain"'
    );
    const footerStart = source.indexOf('{/* Compact footer actions */}');
    expect(scrollStart).toBeGreaterThan(-1);
    expect(footerStart).toBeGreaterThan(scrollStart);

    const reviewContent = source.slice(scrollStart, footerStart);
    for (const component of [
      '<SmartImportSupplierResolution',
      '<SmartImportBatchSummary',
      '<SmartImportBulkActions',
      '<SmartImportProductResolution'
    ]) {
      expect(reviewContent).toContain(component);
    }
  });

  it('keeps the header and action footer outside the review scroll area', () => {
    const headerStart = source.indexOf('{/* Compact header:');
    const scrollStart = source.indexOf(
      'className="flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain"'
    );
    const footerStart = source.indexOf('{/* Compact footer actions */}');
    const footerEnd = source.indexOf('id="btn-cancel-processing-center"', footerStart);

    expect(headerStart).toBeGreaterThan(-1);
    expect(headerStart).toBeLessThan(scrollStart);
    expect(footerStart).toBeGreaterThan(scrollStart);
    expect(footerEnd).toBeGreaterThan(footerStart);
    expect(source.slice(headerStart, scrollStart)).toContain('shrink-0');
    expect(source.slice(footerStart)).toContain('shrink-0');
    expect(source.slice(footerStart)).toContain('btn-apply-import-invoice');
    expect(source.slice(footerStart)).toContain('btn-cancel-processing-center');
    expect(source.slice(footerStart)).toContain('handleExecuteApply(false)');
  });

  it('preserves the existing apply and batch orchestration contract', () => {
    const applyStart = source.indexOf('const handleExecuteApply = async');
    const cancelStart = source.indexOf('const handleCancel = async', applyStart);
    expect(applyStart).toBeGreaterThan(-1);
    expect(cancelStart).toBeGreaterThan(applyStart);

    const applyHandler = source.slice(applyStart, cancelStart);
    expect(applyHandler).toContain("hasPermission('purchases.invoice.create')");
    expect(applyHandler).toContain('BatchProcessingOrchestrator.validateSession(session)');
    expect(applyHandler).toContain('BatchProcessingOrchestrator.applyBatchSession(session)');
    expect(applyHandler).toContain('onApplyAndSaveImmediately');
    expect(applyHandler).toContain('onApply(approvedRows');

    for (const operation of [
      'BatchProcessingOrchestrator.startSession',
      'BatchProcessingOrchestrator.updateSupplier',
      'BatchProcessingOrchestrator.updateProduct',
      'BatchProcessingOrchestrator.applyBulkAction',
      'BatchProcessingOrchestrator.cancelSession'
    ]) {
      expect(source).toContain(operation);
    }
  });
});
