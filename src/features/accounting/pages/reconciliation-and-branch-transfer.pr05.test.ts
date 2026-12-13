import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildReconciliationItems } from '../utils/reconciliationData';

const readSource = (relativePath: string) =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

describe('PR-05 reconciliation data safety (baseline RED)', () => {
  const source = readSource('./ReconciliationModule.tsx');

  it('does not contain demo reconciliation identifiers or hard-coded audit rows', () => {
    expect(source).not.toMatch(/AUD-10[1-3]/);
    expect(source).not.toContain('useState<AuditItem[]>([');
  });

  it('does not fabricate cash drawer or bank statement reconciliation categories', () => {
    expect(source).not.toContain('CASH_DRAWER');
    expect(source).not.toContain('BANK_STATEMENT');
  });

  it('provides real actions for non-matched rows and explicit loading/error states', () => {
    expect(source).toMatch(/onClick=\{[^}]*handleOpenDetails/);
    expect(source).toContain("item.status !== 'MATCHED'");
    expect(source).toContain('isLoading');
    expect(source).toContain('حدث خطأ');
  });
});

describe('PR-05 branch transfer cancellation guard (baseline RED)', () => {
  const source = readSource('../../branches/pages/BranchTransfers.tsx');

  it('requires explicit confirmation before every supported cancellation', () => {
    expect(source).toContain('pendingCancellation');
    expect(source).toContain('تأكيد إلغاء التحويل');
    expect(source).not.toMatch(/handleUpdateStatus\(transfer\.id,\s*'CANCELLED'\)/);
  });

  it('locks the specific transfer while cancellation is in progress', () => {
    expect(source).toContain('updatingTransferId');
    expect(source).toContain('finally');
  });

  it('shows inventory return warning only for IN_TRANSIT', () => {
    expect(source).toContain("pendingCancellation.status === 'IN_TRANSIT'");
    expect(source).toContain('إرجاع الكميات المشحونة إلى مخزون الفرع المصدر');
  });
});

describe('PR-05 reconciliation source ownership and classification', () => {
  const scope = { tenantId: 'tenant-a', branchId: 'branch-a' };
  const branches = [
    { id: 'branch-a', tenantId: 'tenant-a', name: 'A' },
    { id: 'branch-b', tenantId: 'tenant-a', name: 'B' },
    { id: 'branch-x', tenantId: 'tenant-b', name: 'X' },
  ];
  const correction = (overrides: Record<string, unknown> = {}) => ({
    id: 'case-a', tenantId: 'tenant-a', branchId: 'branch-a', caseNumber: 'CORR-1',
    productName: 'Medicine', status: 'OPEN', createdAt: '2026-12-01',
    details: { expectedQty: 10, actualQty: 8, variance: -2, diagnosticMessage: 'Count mismatch' },
    ...overrides,
  });
  const transfer = (overrides: Record<string, unknown> = {}) => ({
    id: 'transfer-a', tenantId: 'tenant-a', sourceBranchId: 'branch-a',
    targetBranchId: 'branch-b', status: 'IN_TRANSIT', createdAt: '2026-12-02',
    ...overrides,
  });

  it('fails closed for missing tenant, ownerless rows, foreign tenants, and out-of-scope branches', () => {
    expect(buildReconciliationItems({ tenantId: '', branchId: null }, {
      cases: [correction()], transfers: [transfer()], branches,
    })).toEqual([]);
    const items = buildReconciliationItems(scope, {
      cases: [
        correction(),
        correction({ id: 'ownerless', tenantId: undefined }),
        correction({ id: 'foreign', tenantId: 'tenant-b' }),
        correction({ id: 'other-branch', branchId: 'branch-b' }),
      ],
      transfers: [transfer()],
      branches,
    });
    expect(items.map(item => item.id)).toEqual(['case-a', 'transfer-a']);
  });

  it('requires both transfer branches to be owned by the trusted tenant', () => {
    const items = buildReconciliationItems(scope, {
      cases: [],
      transfers: [transfer({ id: 'foreign-target', targetBranchId: 'branch-x' })],
      branches,
    });
    expect(items).toEqual([]);
  });

  it('excludes cancelled transfers and keeps in-transit transfers pending without fabricated quantities', () => {
    const items = buildReconciliationItems(scope, {
      cases: [],
      transfers: [transfer(), transfer({ id: 'cancelled', status: 'CANCELLED' })],
      branches,
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'transfer-a', status: 'PENDING', systemValue: null, actualValue: null, difference: null,
    });
  });

  it('creates a discrepancy only when the recorded variance matches actual minus expected', () => {
    const items = buildReconciliationItems(scope, {
      cases: [
        correction(),
        correction({ id: 'forged-variance', details: { expectedQty: 10, actualQty: 8, variance: 9 } }),
      ],
      transfers: [],
      branches,
    });
    expect(items.map(item => item.id)).toEqual(['case-a']);
    expect(items[0]?.status).toBe('DISCREPANCY');
    expect(items[0]?.route).toBe('inventory-audit');
  });
});
