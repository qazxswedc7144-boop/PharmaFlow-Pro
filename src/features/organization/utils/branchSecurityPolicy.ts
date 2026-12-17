// src/features/organization/utils/branchSecurityPolicy.ts

export interface BranchSecurityBranch {
  id: string;
  name: string;
  isActive?: boolean;
}

export interface BranchSecurityUser {
  id: string;
  isActive: boolean;
  accountIsActive?: boolean;
  branchId?: string | null;
  branchName?: string | null;
}

export interface BranchAccessPolicyInput {
  user: BranchSecurityUser | null | undefined;
  targetBranchId: string;
  tenantBranches: BranchSecurityBranch[];
  actionKey: string;
  effectivePermissions: string[] | null;
}

export interface BranchAccessPolicyDecision {
  allowed: boolean;
  reason: string;
}

export const EXTERNAL_BRANCH_TEST_ID = '__EXTERNAL_BRANCH_TEST__';

export function buildEffectivePermissionsUrl(
  userId: string,
  targetBranchId: string,
  tenantBranches: BranchSecurityBranch[]
): string | null {
  if (
    typeof userId !== 'string' ||
    userId.trim().length === 0 ||
    typeof targetBranchId !== 'string' ||
    targetBranchId.trim().length === 0 ||
    targetBranchId === EXTERNAL_BRANCH_TEST_ID ||
    !Array.isArray(tenantBranches) ||
    !tenantBranches.some((branch) => branch?.id === targetBranchId)
  ) {
    return null;
  }

  return '/api/rbac/users/' + encodeURIComponent(userId) +
    '/effective-permissions?branchId=' + encodeURIComponent(targetBranchId);
}

export function parseEffectivePermissionsResponse(payload: unknown): string[] | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const response = payload as {
    success?: unknown;
    data?: { effectivePermissions?: unknown } | null;
  };

  if (response.success !== true || !response.data || typeof response.data !== 'object' ||
      Array.isArray(response.data)) {
    return null;
  }

  const permissions = response.data.effectivePermissions;
  if (!Array.isArray(permissions)) return null;

  if (!permissions.every((key) =>
    typeof key === 'string' && key.trim().length > 0
  )) {
    return null;
  }

  return permissions;
}

export function evaluateBranchAccessPolicy(
  input: BranchAccessPolicyInput
): BranchAccessPolicyDecision {
  const {
    user,
    targetBranchId,
    tenantBranches,
    actionKey,
    effectivePermissions
  } = input;

  if (!user) {
    return { allowed: false, reason: 'المستخدم غير موجود' };
  }

  if (user.isActive !== true || user.accountIsActive === false) {
    return {
      allowed: false,
      reason: 'الحساب معطل أمنياً (Deactivated). جميع العمليات محجوبة تلقائياً.'
    };
  }

  const targetBranch = Array.isArray(tenantBranches)
    ? tenantBranches.find((branch) => branch?.id === targetBranchId)
    : undefined;

  if (!targetBranch || targetBranchId === EXTERNAL_BRANCH_TEST_ID) {
    return {
      allowed: false,
      reason: 'مرفوض (403): الفرع المستهدف غير موجود ضمن فروع المؤسسة الموثوقة.'
    };
  }

  if (targetBranch.isActive === false) {
    return {
      allowed: false,
      reason: 'مرفوض (403): الفرع المستهدف (' + targetBranch.name + ') غير نشط.'
    };
  }

  // The current M22 endpoint requires a real branch membership for the requested branch.
  // Do not infer tenant-wide scope from client-side role names.
  if (!user.branchId || user.branchId !== targetBranchId) {
    return {
      allowed: false,
      reason: 'مرفوض (403): المستخدم مقيد بفرعه المعين (' +
        (user.branchName || user.branchId || 'غير محدد') +
        ') ولا يملك نطاقاً مثبتاً للفرع المستهدف (' + targetBranch.name + ').'
    };
  }

  if (effectivePermissions === null || !Array.isArray(effectivePermissions)) {
    return {
      allowed: false,
      reason: 'تعذر التحقق من الصلاحيات الفعلية من الخادم؛ تم الرفض احترازياً (Fail-Closed).'
    };
  }

  if (
    typeof actionKey !== 'string' ||
    actionKey.trim().length === 0 ||
    actionKey === '*' ||
    effectivePermissions.includes('*') ||
    !effectivePermissions.includes(actionKey)
  ) {
    return {
      allowed: false,
      reason: 'مرفوض (403): لا توجد صلاحية صريحة للإجراء (' + String(actionKey) + ').'
    };
  }

  return {
    allowed: true,
    reason: 'مسموح تشخيصياً: الصلاحية (' + actionKey +
      ') موجودة ضمن صلاحيات الخادم المحسوبة للفرع (' + targetBranch.name + ').'
  };
}
