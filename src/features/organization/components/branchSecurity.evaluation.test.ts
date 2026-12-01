import { describe, expect, it } from "vitest";
import {
  buildBranchPermissionEvaluationSelectionKey,
  buildBranchPermissionEvaluationUrl,
  canStartBranchPermissionEvaluation,
  getBranchPermissionEvaluationOutcomeLabel,
  isCurrentBranchPermissionEvaluation,
} from "./branchSecurity.evaluation";

describe("BranchSecurityManager permission evaluation contract", () => {
  it("builds a server-only evaluation URL with encoded user, branch, and permission key", () => {
    expect(buildBranchPermissionEvaluationUrl("user / 1", "branch&2", "inventory.adjust")).toBe(
      "/api/rbac/users/user%20%2F%201/effective-permissions?branchId=branch%262&permissionKey=inventory.adjust",
    );
  });

  it("rejects an incomplete selection instead of issuing a partial request", () => {
    expect(() => buildBranchPermissionEvaluationUrl("user-1", "", "sales.invoice.create"))
      .toThrow("BRANCH_PERMISSION_EVALUATION_INPUT_REQUIRED");
  });

  it("prevents duplicate or incomplete evaluation requests", () => {
    const complete = { userId: "user-1", branchId: "branch-1", permissionKey: "inventory.adjust" };
    expect(canStartBranchPermissionEvaluation(complete, false)).toBe(true);
    expect(canStartBranchPermissionEvaluation(complete, true)).toBe(false);
    expect(canStartBranchPermissionEvaluation({ ...complete, branchId: "" }, false)).toBe(false);
    expect(canStartBranchPermissionEvaluation({ ...complete, permissionKey: "" }, false)).toBe(false);
  });

  it("invalidates an old response when the selected user, branch, or permission changes", () => {
    const first = buildBranchPermissionEvaluationSelectionKey({
      userId: "user-1", branchId: "branch-1", permissionKey: "sales.invoice.create",
    });
    const changed = buildBranchPermissionEvaluationSelectionKey({
      userId: "user-1", branchId: "branch-2", permissionKey: "sales.invoice.create",
    });
    expect(isCurrentBranchPermissionEvaluation(7, 7, first, first)).toBe(true);
    expect(isCurrentBranchPermissionEvaluation(7, 8, first, first)).toBe(false);
    expect(isCurrentBranchPermissionEvaluation(7, 7, first, changed)).toBe(false);
  });

  it("renders the four server outcome labels without deriving an allow decision locally", () => {
    expect(getBranchPermissionEvaluationOutcomeLabel("ALLOWED")).toBe("مسموح");
    expect(getBranchPermissionEvaluationOutcomeLabel("PERMISSION_DENIED")).toBe("مرفوض");
    expect(getBranchPermissionEvaluationOutcomeLabel("BRANCH_MEMBERSHIP_REQUIRED")).toBe("لا توجد عضوية فرع");
    expect(getBranchPermissionEvaluationOutcomeLabel("RESOURCE_NOT_FOUND")).toBe("المستخدم أو الفرع غير متاح");
  });
});
