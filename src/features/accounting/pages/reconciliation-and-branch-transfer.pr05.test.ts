import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
