import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ can: vi.fn(), canAny: vi.fn() }));
vi.mock("../services/rbac/authorization.service.js", () => ({
  AuthorizationService: { can: mocks.can, canAny: mocks.canAny }
}));
import { requireAnyPermission, requirePermission } from "./permission.middleware.js";
const req = () => ({ headers: {}, query: {}, body: {}, user: {
  userId: "no-permissions", username: "empty", role: "NO_ACCESS", tenantId: "tenant-a", branchId: "branch-a"
} }) as any;
const res = () => { const value: any = {}; value.status = vi.fn(() => value); value.json = vi.fn(() => value); return value; };
describe("API permission middleware — default deny", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.can.mockResolvedValue(false); mocks.canAny.mockResolvedValue(false); });
  it("returns 403 for a user without a section permission", async () => {
    const response = res(), next = vi.fn();
    await requirePermission("inventory.product.view")(req(), response, next);
    expect(response.status).toHaveBeenCalledWith(403);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ error: "PERMISSION_DENIED" }));
    expect(next).not.toHaveBeenCalled();
  });
  it("returns 403 when no alternative invoice permission is granted", async () => {
    const response = res(), next = vi.fn();
    await requireAnyPermission(["sales.invoice.view", "purchases.invoice.view"])(req(), response, next);
    expect(response.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("requireAnyPermission authenticated branch scope", () => {
  it("ignores client branch header and body and evaluates only the authenticated branch", async () => {
    mocks.canAny.mockResolvedValue(true);
    const request = req();
    request.headers["x-branch-id"] = "branch-spoofed-header";
    request.body.branchId = "branch-spoofed-body";
    const response = res(), next = vi.fn();

    await requireAnyPermission(["sales.invoice.view"])(request, response, next);

    expect(mocks.canAny).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: "branch-a" }),
      ["sales.invoice.view"],
      expect.objectContaining({ branchId: "branch-a" })
    );
    expect(next).toHaveBeenCalledOnce();
  });
});
