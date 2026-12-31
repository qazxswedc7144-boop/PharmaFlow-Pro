// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const batchSummarySource = readFileSync(
  resolve(process.cwd(), 'src/features/purchases/components/smartImport/SmartImportBatchSummary.tsx'),
  'utf8'
);
const source = readFileSync(
  resolve(process.cwd(), 'src/features/purchases/components/smartImport/SmartImportProcessingCenter.tsx'),
  'utf8'
);
const productSource = readFileSync(
  resolve(process.cwd(), 'src/features/purchases/components/smartImport/SmartImportProductResolution.tsx'),
  'utf8'
);
const invoiceSource = readFileSync(
  resolve(process.cwd(), 'src/features/purchases/pages/PurchasesInvoice.tsx'),
  'utf8'
);
const modalSource = readFileSync(
  resolve(process.cwd(), 'src/features/purchases/components/SmartImportModal.tsx'),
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


describe('Smart import currency and compact footer regression', () => {
  it('removes the fixed Egyptian currency and supports a configurable currency', () => {
    expect(productSource).not.toContain('ج.م');
    expect(productSource).toContain('currency?: string');
    expect(productSource).toContain("currency = 'YER'");
    expect(productSource).toContain('{currency}');
  });

  it('passes the invoice currency through to product resolution', () => {
    expect(source).toContain('currency?: string');
    expect(source).toContain("currency={currency || 'YER'}");
    expect(source).not.toContain('canonicalDoc');
    expect(modalSource).toContain('currency?: string;');
    expect(modalSource).toContain('currency={currency}');
    expect(invoiceSource).toContain("import { SmartImportModal } from '../components/SmartImportModal';");
    expect(invoiceSource).toContain('<SmartImportModal');
    expect(invoiceSource).toContain('currency={currency}');
  });

  it('keeps the apply action label on one line with balanced mobile button sizing', () => {
    const applyButtonStart = source.indexOf('id="btn-apply-import-invoice"');
    const saveButtonStart = source.indexOf('id="btn-apply-and-save-immediately"');
    expect(applyButtonStart).toBeGreaterThan(-1);
    expect(saveButtonStart).toBeGreaterThan(applyButtonStart);
    const applyButton = source.slice(applyButtonStart, saveButtonStart);
    expect(applyButton).toContain('px-2.5 sm:px-4');
    expect(applyButton).toContain('text-[11px] sm:text-sm');
    expect(applyButton).toContain('whitespace-nowrap');
    expect(applyButton).not.toContain('truncate');
    expect(applyButton).toContain('flex-[1.7]');
  });
});


describe('Smart import mobile keyboard layout regression', () => {
  it('anchors the modal above the mobile keyboard and tracks visualViewport height', () => {
    expect(source).toContain('items-start sm:items-center');
    expect(source).toContain('h-[calc(100dvh-1rem)] max-h-[calc(100dvh-1rem)] sm:h-[90vh] sm:max-h-[90vh]');
    expect(source).toContain('window.visualViewport');
    expect(source).toContain("viewport?.addEventListener('resize', updateViewportHeight)");
    expect(source).toContain('Math.max(320, Math.floor(viewport.height - 16))');
  });

  it('renders all four summary metric cards in one compact mobile row', () => {
    expect(batchSummarySource).not.toContain('grid-cols-2 sm:grid-cols-4');
    expect(batchSummarySource).toContain('grid-cols-4');
    expect(batchSummarySource).toContain('gap-1.5 sm:gap-2');
    expect(batchSummarySource).toContain('px-1.5 py-2 sm:p-2.5 min-w-0');
    expect(batchSummarySource).toContain('text-[10px] sm:text-xs');
    expect(batchSummarySource).toContain('text-sm sm:text-lg');
  });
});
