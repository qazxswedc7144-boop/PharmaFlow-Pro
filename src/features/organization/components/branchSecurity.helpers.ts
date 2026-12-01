export interface BranchMembershipRecord {
  tenantId: string;
  branchId: string;
  branch?: { id: string } | null;
}

export interface BranchMembershipUser {
  id: string;
  branchId?: string | null;
  branchUsers?: BranchMembershipRecord[];
}

export function hasVerifiedBranchMembership(
  user: BranchMembershipUser,
  tenantId: string,
  branchId: string,
): boolean {
  if (!tenantId || !branchId || !Array.isArray(user.branchUsers)) return false;
  return user.branchUsers.some((membership) =>
    membership.tenantId === tenantId &&
    membership.branchId === branchId &&
    membership.branch?.id === branchId,
  );
}

export function getVerifiedBranchMembers<T extends BranchMembershipUser>(
  users: T[],
  tenantId: string,
  branchId: string,
): T[] {
  return users.filter((user) => hasVerifiedBranchMembership(user, tenantId, branchId));
}
