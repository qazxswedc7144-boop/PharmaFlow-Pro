import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkflowAuthorization } from './workflowAuthorization';
import { useAuthStore } from '@/store/authStore';

vi.mock('@/services/security/GlobalGuard', () => ({
  GlobalGuard: {
    checkSystemState: vi.fn().mockResolvedValue(undefined)
  }
}));

describe('WorkflowAuthorization - fail closed permission claims', () => {
  afterEach(() => vi.restoreAllMocks());

  const authorizeWithClaims = async (requiredPermissions: string[]) => {
    vi.spyOn(useAuthStore, 'getState').mockReturnValue({
      user: {
        id: 'user-1',
        tenantId: 'tenant-1',
        permissions: ['ALL']
      },
      isAuthenticated: true,
      hasPermission: vi.fn(() => false)
    } as any);

    return WorkflowAuthorization.authorize(
      {
        name: 'Protected workflow',
        operationType: 'PROTECTED_TEST',
        requiredPermissions
      } as any,
      {
        tenantId: 'tenant-1',
        userId: 'user-1',
        startedAt: new Date().toISOString()
      } as any
    );
  };

  it('rejects ALL as an invalid required-permission sentinel', async () => {
    await expect(authorizeWithClaims(['ALL'])).rejects.toThrow(
      'غير مصرح لك بـ [ALL]'
    );
  });

  it('does not let a legacy ALL user claim satisfy an explicit permission', async () => {
    await expect(authorizeWithClaims(['accounting.journal.post'])).rejects.toThrow(
      'غير مصرح لك بـ [accounting.journal.post]'
    );
  });
});
