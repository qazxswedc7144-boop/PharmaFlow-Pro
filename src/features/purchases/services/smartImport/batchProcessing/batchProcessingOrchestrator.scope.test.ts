import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import { BatchProcessingOrchestrator } from './batchProcessingOrchestrator';

function activateSession() {
  const user = { id: 'user-a', tenantId: 'tenant-a', branchId: 'branch-a', role: 'TENANT_ADMIN' } as any;
  TokenProvider.setSession(user, 'token-user-a', { tenantId: 'tenant-a', branchId: 'branch-a', roles: ['TENANT_ADMIN'] });
  useAuthStore.setState({
    user, isAuthenticated: true, tenantId: 'tenant-a', branchId: 'branch-a',
    activeBranchIds: ['branch-a'], branchContextLoaded: true
  } as any);
}

describe('BatchProcessingOrchestrator trusted session scope', () => {
  beforeEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().logout();
  });
  afterEach(() => {
    TokenProvider.clearSession();
    useAuthStore.getState().logout();
  });
  it('rejects session creation without authenticated trusted scope', async () => {
    await expect(BatchProcessingOrchestrator.startSession({ analysis: { rows: [] } as any }))
      .rejects.toThrow('UNAUTHENTICATED');
  });
  it('rejects mismatched caller tenant or branch values', async () => {
    activateSession();
    await expect(BatchProcessingOrchestrator.startSession({ analysis: { rows: [] } as any, tenantId: 'tenant-b' }))
      .rejects.toThrow('CROSS_TENANT_VIOLATION');
    await expect(BatchProcessingOrchestrator.startSession({ analysis: { rows: [] } as any, branchId: 'branch-b' }))
      .rejects.toThrow('BRANCH_CONTEXT_MISMATCH');
  });
  it('rejects applying a batch created under another tenant or branch', async () => {
    activateSession();
    await expect(BatchProcessingOrchestrator.applyBatchSession({
      tenantId: 'tenant-b', branchId: 'branch-a', userId: 'user-a'
    } as any)).rejects.toThrow('CROSS_TENANT_VIOLATION');
    await expect(BatchProcessingOrchestrator.applyBatchSession({
      tenantId: 'tenant-a', branchId: 'branch-b', userId: 'user-a'
    } as any)).rejects.toThrow('BRANCH_CONTEXT_MISMATCH');
  });
});
