export type InvoicePermissionAction = "create" | "approve" | "view";

const INVOICE_PERMISSION_BY_TYPE: Record<string, { create: string; approve: string; view: string }> = {
  SALE: { create: "sales.invoice.create", approve: "sales.invoice.approve", view: "sales.invoice.view" },
  RETURN_SALE: { create: "sales.invoice.create", approve: "sales.invoice.approve", view: "sales.invoice.view" },
  PURCHASE: { create: "purchases.invoice.create", approve: "purchases.invoice.approve", view: "purchases.invoice.view" },
  RETURN_PURCHASE: { create: "purchases.invoice.create", approve: "purchases.invoice.approve", view: "purchases.invoice.view" }
};

export function resolveInvoicePermission(
  invoiceType: unknown,
  action: InvoicePermissionAction
): string | undefined {
  if (typeof invoiceType !== "string") return undefined;
  return INVOICE_PERMISSION_BY_TYPE[invoiceType.trim().toUpperCase()]?.[action];
}

const LOCK_PERMISSION_BY_TYPE: Record<string, string> = {
  SALES: "sales.invoice.approve",
  SALE: "sales.invoice.approve",
  PURCHASE: "purchases.invoice.approve",
  PURCHASES: "purchases.invoice.approve",
  INVENTORY: "inventory.adjust",
  BRANCH_TRANSFER: "inventory.transfer.create",
  ACCOUNTING: "accounting.journal.post"
};

export function resolveLockPermission(lockType: unknown): string | undefined {
  if (typeof lockType !== "string") return undefined;
  return LOCK_PERMISSION_BY_TYPE[lockType.trim().toUpperCase()];
}

export function requiresAllBranchesPermission(
  originBranchId: string,
  targetBranchId: string | undefined,
  authenticatedBranchId: string | undefined
): boolean {
  if (!authenticatedBranchId) return true;
  if (originBranchId !== authenticatedBranchId) return true;
  // The route pins an omitted target to the authenticated branch unless the
  // caller separately holds sync.all_branches.
  if (!targetBranchId) return false;
  return targetBranchId !== authenticatedBranchId;
}
