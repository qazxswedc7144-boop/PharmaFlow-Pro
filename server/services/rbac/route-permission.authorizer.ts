import { AuthorizationService } from "./authorization.service.js";
import { resolveInvoicePermission, type InvoicePermissionAction } from "./route-permission.policy.js";
import type { UserIdentityContext } from "./types.js";

export interface InvoicePermissionDecision {
  allowed: boolean;
  permission?: string;
}

/**
 * Shared authoritative invoice authorization for both creation and posting.
 * The caller must supply a trusted branch derived from the session or invoice row.
 */
export async function authorizeInvoiceTypePermission(
  user: UserIdentityContext | undefined | null,
  invoiceType: unknown,
  action: InvoicePermissionAction,
  trustedBranchId: string | undefined
): Promise<InvoicePermissionDecision> {
  const tenantId = user?.tenantId?.trim();
  const branchId = trustedBranchId?.trim();
  const permission = resolveInvoicePermission(invoiceType, action);

  if (!user || !user.userId || !tenantId || !branchId || !permission) {
    return { allowed: false, permission };
  }

  const allowed = await AuthorizationService.can(
    {
      userId: user.userId,
      username: user.username,
      role: user.role,
      tenantId,
      branchId
    },
    permission,
    { tenantId, branchId }
  );

  return { allowed, permission };
}
