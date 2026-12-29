import { describe, expect, it } from "vitest";
import { GrantCeilingService } from "./grant-ceiling.service.js";

describe("GrantCeilingService owner self operational permission allowlist", () => {
  it("allows reports.branch.view as an operational report permission", () => {
    expect(GrantCeilingService.isOwnerSelfOperationalPermissionAllowed("reports.branch.view")).toBe(true);
  });

  it("does not broaden the allowlist to wildcard or platform permissions", () => {
    expect(GrantCeilingService.isOwnerSelfOperationalPermissionAllowed("*")).toBe(false);
    expect(GrantCeilingService.isOwnerSelfOperationalPermissionAllowed("platform.licenses.create")).toBe(false);
  });
});
