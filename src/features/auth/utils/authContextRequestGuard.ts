export interface AuthRequestContext {
  tenantId: string | null;
  branchId: string | null;
  token: string | null;
}

export function isAuthRequestContextCurrent(
  current: AuthRequestContext,
  expected: AuthRequestContext,
  cancelled: boolean
): boolean {
  return (
    !cancelled &&
    current.tenantId === expected.tenantId &&
    current.branchId === expected.branchId &&
    current.token === expected.token
  );
}
