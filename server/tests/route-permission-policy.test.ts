import { describe, expect, it } from "vitest";
import {
  resolveInvoicePermission,
  resolveLockPermission,
  requiresAllBranchesPermission
} from "../services/rbac/route-permission.policy.js";

describe("dynamic invoice permission mapping", () => {
  it.each([
    ["SALE", "create", "sales.invoice.create"],
    ["RETURN_SALE", "create", "sales.invoice.create"],
    ["PURCHASE", "create", "purchases.invoice.create"],
    ["RETURN_PURCHASE", "create", "purchases.invoice.create"],
    ["SALE", "approve", "sales.invoice.approve"],
    ["RETURN_SALE", "approve", "sales.invoice.approve"],
    ["PURCHASE", "approve", "purchases.invoice.approve"],
    ["RETURN_PURCHASE", "approve", "purchases.invoice.approve"]
  ] as const)("maps %s %s to %s", (type, action, permission) => {
    expect(resolveInvoicePermission(type, action)).toBe(permission);
  });

  it("fails closed for unknown invoice types and actions", () => {
    expect(resolveInvoicePermission("UNKNOWN", "create")).toBeUndefined();
    expect(resolveInvoicePermission(undefined, "approve")).toBeUndefined();
  });
});

describe("operational lock permission mapping", () => {
  it.each([
    ["SALES", "sales.invoice.approve"],
    ["PURCHASE", "purchases.invoice.approve"],
    ["INVENTORY", "inventory.adjust"],
    ["BRANCH_TRANSFER", "inventory.transfer.create"],
    ["ACCOUNTING", "accounting.journal.post"]
  ] as const)("maps %s lock to %s", (lockType, permission) => {
    expect(resolveLockPermission(lockType)).toBe(permission);
  });

  it("fails closed for unknown lock types", () => {
    expect(resolveLockPermission("GENERIC")).toBeUndefined();
    expect(resolveLockPermission(undefined)).toBeUndefined();
  });
});

describe("replication branch scope", () => {
  it("allows a current-branch target without the all-branches capability", () => {
    expect(requiresAllBranchesPermission("branch-a", "branch-a", "branch-a")).toBe(false);
  });

  it("requires all-branches permission for a different target", () => {
    expect(requiresAllBranchesPermission("branch-a", "branch-b", "branch-a")).toBe(true);
  });

  it("does not require all-branches permission for an omitted target; the route pins it to the current branch", () => {
    expect(requiresAllBranchesPermission("branch-a", undefined, "branch-a")).toBe(false);
  });

  it("fails closed when the authenticated branch is missing", () => {
    expect(requiresAllBranchesPermission("branch-a", "branch-a", undefined)).toBe(true);
  });
});


describe("invoice read permission mapping", () => {
  it.each([
    ["SALE", "view", "sales.invoice.view"],
    ["RETURN_SALE", "view", "sales.invoice.view"],
    ["PURCHASE", "view", "purchases.invoice.view"],
    ["RETURN_PURCHASE", "view", "purchases.invoice.view"],
  ] as const)("maps %s %s to %s", (type, action, permission) => {
    expect(resolveInvoicePermission(type, action)).toBe(permission);
  });
});
