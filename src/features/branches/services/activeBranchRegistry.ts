import { db } from '@/core/db';
import { unifiedTransport } from '@/shared/network/transport/unifiedTransport';
import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';
import {
  isForbiddenBranchId,
  isForbiddenTenantId,
  normalizeScopeId
} from '@/core/security/trustedScope';

export interface ActiveBranchContext {
  tenantId: string;
  branchId: string;
}

export function validateActiveBranchRecord(
  record: any,
  expected: ActiveBranchContext
): any {
  const expectedTenantId = normalizeScopeId(expected.tenantId);
  const expectedBranchId = normalizeScopeId(expected.branchId);

  if (isForbiddenTenantId(expectedTenantId)) {
    throw new Error('TRUSTED_TENANT_CONTEXT_REQUIRED: Tenant is required.');
  }
  if (isForbiddenBranchId(expectedBranchId)) {
    throw new Error('TRUSTED_BRANCH_CONTEXT_REQUIRED: Valid branch is required.');
  }

  if (!record || String(record.id || '').trim() !== expectedBranchId) {
    throw new Error('BRANCH_CONTEXT_MISMATCH: The registered branch does not match the active session branch.');
  }

  const recordTenantId = normalizeScopeId(record.tenantId ?? record.tenant_id);
  if (!recordTenantId || recordTenantId !== expectedTenantId) {
    throw new Error('CROSS_TENANT_VIOLATION: Active branch is not bound to the authenticated tenant.');
  }

  if (record.isActive !== true && record.is_active !== true) {
    throw new Error('BRANCH_INACTIVE: The authenticated branch is not confirmed active.');
  }

  return {
    ...record,
    id: expectedBranchId,
    tenantId: expectedTenantId,
    tenant_id: expectedTenantId,
    isActive: true
  };
}

/**
 * Ensures the JWT-selected branch exists in the local branch registry before
 * a transactional workflow starts. Missing records are hydrated only from the
 * authenticated server endpoint; offline execution binds the requested branch
 * strictly to the authenticated session and verified local membership.
 */
export async function ensureActiveBranchRegistered(
  expected: ActiveBranchContext
): Promise<any> {
  const expectedTenantId = normalizeScopeId(expected.tenantId);
  if (isForbiddenTenantId(expectedTenantId)) {
    throw new Error('TRUSTED_TENANT_CONTEXT_REQUIRED: Tenant is required.');
  }

  const session = TokenProvider.getCurrentSession();
  const authState = useAuthStore.getState();
  const isAuthenticated = session.isAuthenticated === true || authState.isAuthenticated === true;
  if (!isAuthenticated) {
    throw new Error('UNAUTHENTICATED: Authenticated session is required to verify active branch.');
  }

  const sessionTenantId = normalizeScopeId(
    session.tenantId ?? authState.tenantId ?? (session.user as any)?.tenantId ?? (session.user as any)?.tenant_id
  );
  if (isForbiddenTenantId(sessionTenantId)) {
    throw new Error('TRUSTED_TENANT_CONTEXT_REQUIRED: Authenticated session lacks a valid tenant.');
  }
  if (sessionTenantId !== expectedTenantId) {
    throw new Error('CROSS_TENANT_VIOLATION: Requested tenant does not match authenticated session.');
  }

  const sessionBranchId = normalizeScopeId(
    session.branchId ?? authState.branchId ?? (session.user as any)?.branchId ?? (session.user as any)?.branch_id
  );
  const sessionUserId = normalizeScopeId(
    (session.user as any)?.id ?? (session.user as any)?.user_id
  );
  const authUserId = normalizeScopeId(
    (authState.user as any)?.id ?? (authState.user as any)?.user_id
  );
  if (!sessionUserId) {
    throw new Error('SESSION_USER_REQUIRED: Authenticated session user ID is required to verify active branch.');
  }
  if (!authUserId || sessionUserId !== authUserId) {
    throw new Error('SESSION_USER_MISMATCH: Authenticated session user does not match a valid auth store user ID.');
  }

  const expectedBranchId = normalizeScopeId(expected.branchId);
  if (expectedBranchId && isForbiddenBranchId(expectedBranchId)) {
    throw new Error('TRUSTED_BRANCH_CONTEXT_REQUIRED: Forbidden or default branch identifier.');
  }

  const normalizedExpected: ActiveBranchContext = {
    tenantId: expectedTenantId,
    branchId: expectedBranchId
  };

  const localBranch = expectedBranchId ? await db.branches.get(expectedBranchId) : null;
  let trustedLocalBranch: any = null;

  if (localBranch) {
    const localTenantId = normalizeScopeId((localBranch as any).tenantId ?? (localBranch as any).tenant_id);
    if (localTenantId && localTenantId !== expectedTenantId) {
      throw new Error('CROSS_TENANT_VIOLATION: Local branch belongs to another tenant.');
    }
    if (localBranch.isActive === false || (localBranch as any).is_active === false) {
      throw new Error('BRANCH_INACTIVE: The local branch is inactive.');
    }
    if (localTenantId === expectedTenantId && (localBranch.isActive === true || (localBranch as any).is_active === true)) {
      trustedLocalBranch = validateActiveBranchRecord(localBranch, normalizedExpected);
    }
  }

  // Online posting revalidates that the selected branch is still assigned to
  // this user. Offline posting may use only a cached local branch that matches
  // the authenticated session branch and any verified user membership metadata.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (isForbiddenBranchId(expectedBranchId) || isForbiddenBranchId(sessionBranchId)) {
      throw new Error('TRUSTED_BRANCH_CONTEXT_REQUIRED: Valid authenticated branch is required offline.');
    }
    if (expectedBranchId !== sessionBranchId) {
      throw new Error('BRANCH_CONTEXT_MISMATCH: Offline branch does not match the authenticated session branch.');
    }
    if (authState.branchContextLoaded === true && !authState.activeBranchIds.includes(expectedBranchId)) {
      throw new Error('BRANCH_CONTEXT_MISMATCH: Authenticated user is not authorized for this branch offline.');
    }
    if (!trustedLocalBranch) {
      throw new Error('BRANCH_CONTEXT_UNAVAILABLE_OFFLINE: No trusted local branch is registered for this tenant.');
    }
    const verifiedUsers: string[] = Array.isArray((trustedLocalBranch as any).verifiedUserIds)
      ? (trustedLocalBranch as any).verifiedUserIds.map(normalizeScopeId).filter(Boolean)
      : [];
    const verifiedSingleUser = normalizeScopeId((trustedLocalBranch as any).verifiedForUserId);
    if (!sessionUserId) {
      throw new Error('OFFLINE_MEMBERSHIP_UNVERIFIABLE: Authenticated session user ID is required offline.');
    }
    if (verifiedUsers.length === 0 && !verifiedSingleUser) {
      throw new Error('OFFLINE_MEMBERSHIP_UNVERIFIABLE: Cached branch has no verified user membership.');
    }
    const isUserVerifiedForBranch =
      verifiedUsers.includes(sessionUserId) || verifiedSingleUser === sessionUserId;
    if (!isUserVerifiedForBranch) {
      throw new Error('BRANCH_CONTEXT_MISMATCH: Cached local branch is not verified for the current user.');
    }
    return trustedLocalBranch;
  }

  const response = await unifiedTransport.get<any>('/api/auth/branch-context');
  const responseBody = response?.data ?? response;
  const serverBranch = responseBody?.branch || responseBody?.data || responseBody;
  const contextCorrected = response?.contextCorrected === true || responseBody?.contextCorrected === true;
  const resolvedBranchId = normalizeScopeId(serverBranch?.id);

  let resolvedContext = normalizedExpected;
  if (resolvedBranchId && resolvedBranchId !== expectedBranchId) {
    if (!contextCorrected) {
      validateActiveBranchRecord(serverBranch, normalizedExpected);
    }

    // The server may correct a stale client branch only after proving that the
    // user has exactly one active membership. Persist that authoritative choice
    // in auth state and rotate the JWT before the workflow continues.
    useAuthStore.getState().setTenantContext({
      tenantId: expectedTenantId,
      branchId: resolvedBranchId
    });
    await TokenProvider.refreshAccessToken();
    resolvedContext = { tenantId: expectedTenantId, branchId: resolvedBranchId };
  } else if (sessionBranchId && expectedBranchId && expectedBranchId !== sessionBranchId && !contextCorrected) {
    throw new Error('BRANCH_CONTEXT_MISMATCH: Requested branch does not match the authenticated session branch.');
  }

  const trustedBranch = validateActiveBranchRecord(serverBranch, resolvedContext);
  const existingVerifiedUsers: string[] = Array.isArray((localBranch as any)?.verifiedUserIds)
    ? (localBranch as any).verifiedUserIds.map(normalizeScopeId).filter(Boolean)
    : [];
  const nextVerifiedUsers = sessionUserId
    ? Array.from(new Set([...existingVerifiedUsers, sessionUserId]))
    : existingVerifiedUsers;

  await db.branches.put({
    ...trustedBranch,
    ...(sessionUserId ? { verifiedForUserId: sessionUserId, verifiedUserIds: nextVerifiedUsers } : {})
  });

  const persistedBranch = await db.branches.get(resolvedContext.branchId);
  return validateActiveBranchRecord(persistedBranch, resolvedContext);
}
