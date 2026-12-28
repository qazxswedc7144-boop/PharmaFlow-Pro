import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { SmartImportOrchestrator } from './smartImportOrchestrator';
import { SourceDetector } from './sourceDetector';

const activateSession = (scope: { tenantId: string; branchId: string; userId: string }) => {
  const user = {
    id: scope.userId,
    User_Email: `${scope.userId}@example.com`,
    tenantId: scope.tenantId,
    branchId: scope.branchId,
    role: 'TENANT_ADMIN'
  } as any;

  TokenProvider.setSession(user, `token-${scope.userId}`, {
    tenantId: scope.tenantId,
    branchId: scope.branchId,
    roles: ['TENANT_ADMIN']
  });
  useAuthStore.getState().setActiveBranches(scope.branchId ? [scope.branchId] : [], true);
};

describe('SmartImportOrchestrator fail-closed session scope', () => {
  beforeEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().setActiveBranches([], false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TokenProvider.clearSession();
    useAuthStore.getState().setActiveBranches([], false);
  });

  it('rejects analyzeInvoice and parseToCanonicalDocument when no authenticated session exists', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');

    await expect(SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc')).rejects.toThrow(
      /UNAUTHENTICATED/
    );
    await expect(SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')).rejects.toThrow(
      /UNAUTHENTICATED/
    );
    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('rejects legacy DEFAULT_TENANT and WH-MAIN placeholders in session or caller options', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');

    activateSession({ tenantId: 'DEFAULT_TENANT', branchId: 'branch-a', userId: 'user-a' });
    await expect(SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc')).rejects.toThrow(
      /TRUSTED_TENANT_CONTEXT_REQUIRED/
    );

    activateSession({ tenantId: 'tenant-a', branchId: 'WH-MAIN', userId: 'user-a' });
    await expect(SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')).rejects.toThrow(
      /TRUSTED_BRANCH_CONTEXT_REQUIRED/
    );

    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });
    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', { tenantId: 'DEFAULT_TENANT' })
    ).rejects.toThrow(/TRUSTED_TENANT_CONTEXT_REQUIRED/);
    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc', { branchId: 'WH-MAIN' })
    ).rejects.toThrow(/TRUSTED_BRANCH_CONTEXT_REQUIRED/);

    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('rejects mismatched caller-supplied tenantId or branchId', async () => {
    const validateSpy = vi.spyOn(SourceDetector, 'validateFile');
    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', { tenantId: 'tenant-b' })
    ).rejects.toThrow(/CROSS_TENANT_VIOLATION/);

    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc', { branchId: 'branch-b' })
    ).rejects.toThrow(/BRANCH_CONTEXT_MISMATCH/);

    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('passes the scope gate when a valid trusted session is active', async () => {
    activateSession({ tenantId: 'tenant-a', branchId: 'branch-a', userId: 'user-a' });

    const validateSpy = vi.spyOn(SourceDetector, 'validateFile').mockReturnValue({
      isValid: false,
      sourceType: 'CSV' as any,
      fileName: 'invoice.csv',
      fileSize: 0,
      errorMessage: 'STOP_AFTER_SCOPE_CHECK'
    });

    await expect(
      SmartImportOrchestrator.analyzeInvoice('data:image/png;base64,abc', {
        tenantId: 'tenant-a',
        branchId: 'branch-a'
      })
    ).rejects.toThrow('STOP_AFTER_SCOPE_CHECK');

    await expect(
      SmartImportOrchestrator.parseToCanonicalDocument('data:image/png;base64,abc')
    ).rejects.toThrow('STOP_AFTER_SCOPE_CHECK');

    expect(validateSpy).toHaveBeenCalledTimes(2);
  });
});
