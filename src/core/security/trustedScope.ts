import { TokenProvider } from '@/services/auth/tokenProvider';
import { useAuthStore } from '@/store/authStore';

export const FORBIDDEN_TENANT_SCOPE_IDS = new Set([
  '*',
  'default',
  'default-tenant',
  'TEN-DEV-001',
  'tenant_default'
]);

export const FORBIDDEN_BRANCH_SCOPE_IDS = new Set([
  '*',
  'default',
  'branch_default',
  'BR-MAIN',
  'main',
  'default-branch',
  'BRH-DEFAULT'
]);

export const normalizeScopeId = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

export const isForbiddenTenantId = (tenantId: string): boolean => {
  const normalized = normalizeScopeId(tenantId);
  return !normalized || FORBIDDEN_TENANT_SCOPE_IDS.has(normalized);
};

export const isForbiddenBranchId = (branchId: string): boolean => {
  const normalized = normalizeScopeId(branchId);
  return !normalized || FORBIDDEN_BRANCH_SCOPE_IDS.has(normalized);
};

export interface TrustedSessionScope {
  tenantId: string;
  branchId: string;
  userId: string;
  activeBranchIds: string[];
  branchContextLoaded: boolean;
}

export interface ResolveTrustedSessionOptions {
  requireAuth?: boolean;
  requireBranch?: boolean;
}

/**
 * Resolves the authenticated user's trusted tenant and branch scope from
 * TokenProvider + useAuthStore using a strict Fail-Closed policy.
 */
export function resolveTrustedSessionScope(
  options: ResolveTrustedSessionOptions = {}
): TrustedSessionScope {
  const { requireAuth = true, requireBranch = true } = options;
  const session = TokenProvider.getCurrentSession();
  const authState = useAuthStore.getState();

  const user = (session.user || authState.user) as Record<string, any> | null;
  const isAuthenticated = session.isAuthenticated === true || authState.isAuthenticated === true;

  if (requireAuth && (!isAuthenticated || !user)) {
    throw new Error('UNAUTHENTICATED: لم يتم العثور على جلسة مستخدم موثقة.');
  }

  const sessionTenantId = normalizeScopeId(session.tenantId);
  const storeTenantId = normalizeScopeId(authState.tenantId);
  const userTenantId = normalizeScopeId(user?.tenantId ?? user?.tenant_id);

  if (sessionTenantId && userTenantId && sessionTenantId !== userTenantId) {
    throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: تعارض معرف المؤسسة بين الجلسة وبيانات المستخدم.');
  }
  if (sessionTenantId && storeTenantId && sessionTenantId !== storeTenantId) {
    throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: تعارض معرف المؤسسة بين الجلسة ومخزن المصادقة.');
  }

  const tenantId = sessionTenantId || storeTenantId || userTenantId;
  if (isForbiddenTenantId(tenantId)) {
    throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: يتطلب الوصول وجود سياق مؤسسة موثوق.');
  }

  // Active branch is authoritative from session/authStore when set (supports authorized branch switching),
  // falling back to user.branchId only if no active branch is set on session/store.
  const sessionBranchId = normalizeScopeId(session.branchId);
  const storeBranchId = normalizeScopeId(authState.branchId);
  const userBranchId = normalizeScopeId(user?.branchId ?? user?.branch_id);

  if (sessionBranchId && storeBranchId && sessionBranchId !== storeBranchId) {
    throw new Error('BRANCH_CONTEXT_MISMATCH: تعارض معرف الفرع بين الجلسة ومخزن المصادقة.');
  }

  const branchId = sessionBranchId || storeBranchId || userBranchId;
  if (requireBranch && isForbiddenBranchId(branchId)) {
    throw new Error('FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED: يتطلب الوصول وجود سياق فرع موثوق.');
  }

  const activeBranchIds = Array.isArray(authState.activeBranchIds)
    ? authState.activeBranchIds.map(normalizeScopeId).filter(Boolean)
    : [];
  const branchContextLoaded = authState.branchContextLoaded === true;

  if (requireBranch && branchContextLoaded && !activeBranchIds.includes(branchId)) {
    throw new Error('BRANCH_CONTEXT_MISMATCH: الفرع النشط غير مدرج ضمن الفروع المخولة للمستخدم.');
  }

  const primaryUserId = normalizeScopeId(user?.id);
  const legacyUserId = normalizeScopeId(user?.user_id);
  if (primaryUserId && legacyUserId && primaryUserId !== legacyUserId) {
    throw new Error('FAIL_CLOSED: TRUSTED_USER_CONTEXT_REQUIRED: تعارض معرف المستخدم.');
  }
  const userId = primaryUserId || legacyUserId;
  if (requireAuth && !userId) {
    throw new Error('FAIL_CLOSED: TRUSTED_USER_CONTEXT_REQUIRED: يتطلب الوصول هوية مستخدم موثوقة.');
  }

  return {
    tenantId,
    branchId,
    userId,
    activeBranchIds,
    branchContextLoaded
  };
}

/**
 * Verifies that a WorkflowContext (or explicit caller scope) matches the
 * authenticated session's tenant and branch. Never trusts caller-supplied IDs.
 */
export function assertContextMatchesTrustedSession(
  ctx: { tenantId?: unknown; branchId?: unknown } | undefined | null,
  options: { requireBranch?: boolean } = {}
): TrustedSessionScope {
  const ctxTenantId = normalizeScopeId(ctx?.tenantId);
  if (isForbiddenTenantId(ctxTenantId)) {
    throw new Error('FAIL_CLOSED: TRUSTED_TENANT_CONTEXT_REQUIRED: يتطلب التنفيذ وجود سياق مؤسسة موثوق.');
  }

  const ctxBranchId = normalizeScopeId(ctx?.branchId);
  const mustVerifyBranch = options.requireBranch === true || Boolean(ctxBranchId);
  const sessionScope = resolveTrustedSessionScope({
    requireAuth: true,
    requireBranch: mustVerifyBranch
  });

  if (ctxTenantId !== sessionScope.tenantId) {
    throw new Error(`CROSS_TENANT_VIOLATION: معرف المؤسسة المرسل [${ctxTenantId}] لا يطابق الجلسة الموثقة.`);
  }

  if (mustVerifyBranch) {
    if (isForbiddenBranchId(ctxBranchId)) {
      throw new Error('FAIL_CLOSED: TRUSTED_BRANCH_CONTEXT_REQUIRED: يتطلب التنفيذ وجود سياق فرع موثوق.');
    }
    if (ctxBranchId !== sessionScope.branchId) {
      throw new Error(
        `BRANCH_CONTEXT_MISMATCH: معرف الفرع المرسل [${ctxBranchId}] لا يطابق فرع الجلسة الموثقة [${sessionScope.branchId}].`
      );
    }
  }

  return sessionScope;
}
