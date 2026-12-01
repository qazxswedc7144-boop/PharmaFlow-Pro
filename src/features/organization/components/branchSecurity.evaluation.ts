export type BranchPermissionEvaluationOutcome =
  | "ALLOWED"
  | "PERMISSION_DENIED"
  | "BRANCH_MEMBERSHIP_REQUIRED"
  | "RESOURCE_NOT_FOUND";

export interface BranchPermissionEvaluationSource {
  type: string;
  roleName?: string;
  roleId?: string;
  scope?: string;
  effect?: string;
}

export interface BranchPermissionEvaluation {
  userId: string;
  branchId: string;
  permissionKey: string;
  outcome: BranchPermissionEvaluationOutcome;
  allowed: boolean;
  reasonCode: string;
  reason?: string;
  permissionSource?: BranchPermissionEvaluationSource[] | null;
}

export interface BranchPermissionEvaluationSelection {
  userId: string;
  branchId: string;
  permissionKey: string;
}

export function buildBranchPermissionEvaluationSelectionKey(
  selection: BranchPermissionEvaluationSelection,
): string {
  return [selection.userId, selection.branchId, selection.permissionKey].join("\u0000");
}

export function buildBranchPermissionEvaluationUrl(
  userId: string,
  branchId: string,
  permissionKey: string,
): string {
  if (!userId || !branchId || !permissionKey) {
    throw new Error("BRANCH_PERMISSION_EVALUATION_INPUT_REQUIRED");
  }
  return `/api/rbac/users/${encodeURIComponent(userId)}/effective-permissions?branchId=${encodeURIComponent(branchId)}&permissionKey=${encodeURIComponent(permissionKey)}`;
}

export function canStartBranchPermissionEvaluation(
  selection: BranchPermissionEvaluationSelection,
  inFlight: boolean,
): boolean {
  return !inFlight &&
    selection.userId.trim().length > 0 &&
    selection.branchId.trim().length > 0 &&
    selection.permissionKey.trim().length > 0;
}

export function isCurrentBranchPermissionEvaluation(
  requestId: number,
  currentRequestId: number,
  requestSelectionKey: string,
  currentSelectionKey: string,
): boolean {
  return requestId === currentRequestId && requestSelectionKey === currentSelectionKey;
}

export function getBranchPermissionEvaluationOutcomeLabel(
  outcome: BranchPermissionEvaluationOutcome,
): string {
  switch (outcome) {
    case "ALLOWED": return "مسموح";
    case "PERMISSION_DENIED": return "مرفوض";
    case "BRANCH_MEMBERSHIP_REQUIRED": return "لا توجد عضوية فرع";
    case "RESOURCE_NOT_FOUND": return "المستخدم أو الفرع غير متاح";
  }
}
