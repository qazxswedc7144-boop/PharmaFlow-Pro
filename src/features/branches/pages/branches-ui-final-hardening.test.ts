// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
const read = (path: string) => readFileSync(path, 'utf8');
describe('branches UI final hardening contracts', () => {
  it('keeps global document height scroll-safe and main scroll containment', () => {
    const css = read('src/styles/index.css');
    const app = read('src/app/App.tsx');
    const rootRules = css.split('html, body, #root {')[1]?.split('}')[0] || '';
    expect(rootRules).toContain('width: 100%');
    expect(rootRules).toContain('min-height: 100dvh');
    expect(rootRules).toContain('margin: 0');
    expect(rootRules).not.toContain('overflow: hidden');
    expect(rootRules).not.toContain('max-height: 100dvh');
    expect(css).toContain('overflow-x: hidden;');
    expect(css).toContain('@media print');
    expect(app).toContain('overscroll-contain');
    expect(app).toContain('min-h-0');
  });
  it('guards branch actions with effective RBAC permissions', () => {
    const source = read('src/features/branches/pages/BranchesList.tsx');
    for (const permission of ['branches.create', 'branches.update', 'reports.branch.view', 'inventory.transfer.create']) expect(source).toContain(permission);
    expect(source).toContain('permissionsLoaded && hasPermission');
    expect(source).toContain('useAuthStore.getState()');
    expect(source).toContain('requirePermission(');
  });
  it('uses only real source batches for inter-branch transfers', () => {
    const source = read('src/features/branches/pages/BranchModals.tsx');
    expect(source).not.toContain('365 * 24 * 60 * 60 * 1000');
    expect(source).not.toContain('BATCH-AUTO');
    expect(source).toContain('batchId: item.batchId');
    expect(source).toContain('availableQty ?? selectedProduct.stockQuantity');
    expect(source).toContain('batchNumber: item.batchNumber');
    expect(source).toContain('expiryDate: item.expiryDate');
    expect(source).toContain('max-h-[calc(100dvh-2rem)]');
    expect(source).toContain('fixed inset-0');
  });
});
