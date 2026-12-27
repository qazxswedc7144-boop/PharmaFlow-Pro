import { describe, expect, it } from 'vitest';
import {
  deriveBranchInvoiceTag,
  getNextBranchSalesInvoiceNumber,
  normalizeLegacySalesInvoiceNumber,
  normalizeSalesTechnicalId,
  resolveArchiveInvoiceDisplayNumber
} from './salesInvoiceNumber';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('sales invoice numbering and display identity', () => {
  it('allocates short SAL numbers only from the exact active tenant and branch', () => {
    const records = [
      { tenantId: 'tenant-a', branchId: 'branch-a', invoiceNumber: 'SAL-1' },
      { tenantId: 'tenant-a', branchId: 'branch-a', invoice_number: 'SAL-4' },
      { tenantId: 'tenant-a', branchId: 'branch-b', invoiceNumber: 'SAL-90' },
      { tenantId: 'tenant-b', branchId: 'branch-a', invoiceNumber: 'SAL-70' }
    ];
    const tag = deriveBranchInvoiceTag('branch-a');
    expect(getNextBranchSalesInvoiceNumber(records, 'tenant-a', 'branch-a')).toBe(`SAL-${tag}-5`);
    expect(getNextBranchSalesInvoiceNumber([], 'tenant-a', 'branch-a')).toBe(`SAL-${tag}-1`);
  });

  it('generates deterministic compact distinct first numbers for two branches in one tenant', () => {
    const branchOneTag = deriveBranchInvoiceTag('branch-1');
    const branchTwoTag = deriveBranchInvoiceTag('branch-2');
    const branchOneFirst = getNextBranchSalesInvoiceNumber([], 'tenant-a', 'branch-1');
    const branchTwoFirst = getNextBranchSalesInvoiceNumber([], 'tenant-a', 'branch-2');

    expect(branchOneTag).toMatch(/^[A-Z0-9]{6}$/);
    expect(branchTwoTag).toMatch(/^[A-Z0-9]{6}$/);
    expect(branchOneFirst).toBe(`SAL-${branchOneTag}-1`);
    expect(branchTwoFirst).toBe(`SAL-${branchTwoTag}-1`);
    expect(branchOneFirst).not.toBe(branchTwoFirst);
    expect(getNextBranchSalesInvoiceNumber([], 'tenant-a', 'branch-1')).toBe(branchOneFirst);
    expect(deriveBranchInvoiceTag('MAIN')).toBe('MAIN');
    expect(deriveBranchInvoiceTag('main')).toBe('MAIN');
  });

  it('fails closed when the branch identifier is missing', () => {
    expect(() => deriveBranchInvoiceTag('')).toThrow('BRANCH_ID_REQUIRED_FOR_INVOICE_NUMBER');
    expect(() => getNextBranchSalesInvoiceNumber([], 'tenant-a', '')).toThrow('BRANCH_ID_REQUIRED_FOR_INVOICE_NUMBER');
  });

  it('normalizes repeated legacy SALE prefixes without mutating the original value', () => {
    const legacy = 'SALE-SALE-SALE-abc123';
    expect(normalizeLegacySalesInvoiceNumber(legacy)).toBe('SALE-abc123');
    expect(legacy).toBe('SALE-SALE-SALE-abc123');
  });

  it('keeps a deterministic technical ID distinct from the short invoice number', () => {
    const id = normalizeSalesTechnicalId('SALE-abc123');
    expect(id).toBe('SALE-abc123');
    expect(id).not.toBe('SAL-MAIN-1');
    expect(id).not.toMatch(/^SALE-SALE-/);
  });

  it('prefers readable sale and supplier invoice numbers over internal IDs', () => {
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'SALE-tech', SaleID: 'SALE-tech', invoiceNumber: 'SAL-MAIN-1' }, 'SALE')).toBe('SAL-MAIN-1');
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'SALE-tech', invoice_number: 'SAL-7K9M2P-1' }, 'SALE')).toBe('SAL-7K9M2P-1');
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'SALE-SALE-legacy' }, 'SALE')).toBe('SALE-legacy');
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'PUR-internal', invoiceNumber: 'PUR-7', supplierInvoiceNumber: 'SUP-55' }, 'PURCHASE')).toBe('SUP-55');
    expect(resolveArchiveInvoiceDisplayNumber({ id: 'PUR-internal', invoiceNumber: 'PUR-8' }, 'PURCHASE')).toBe('PUR-8');
  });

  it('wires the readable number through the sale form, workflow, and persisted projection', () => {
    const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
    expect(read('src/features/sales/hooks/useSales.ts')).toContain('invoiceNumber: header.invoice_number');
    expect(read('src/services/orchestration/UnifiedBusinessWorkflowOrchestrator.ts')).toContain('normalizeSalesTechnicalId(transactionUuid)');
    expect(read('src/services/orchestration/UnifiedBusinessWorkflowOrchestrator.ts')).toContain("await InvoiceRepository.generateInvoiceNumber('SALE')");
    expect(read('src/features/sales/workflows/SalesWorkflow.ts')).toContain('input.invoiceNumber');
    expect(read('src/core/db.ts')).toContain('invoiceNumber?: string');
    expect(read('src/database/repositories/invoice.repository.ts')).toContain('getNextBranchSalesInvoiceNumber');
  });
});
