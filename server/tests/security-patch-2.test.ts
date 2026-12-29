import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { getTenantScopedPrisma } from "../database/tenantPrisma.js";
import { tenantStorage } from "../context/tenantContext.js";
import { ReplicationPublisher } from "../modules/replication/replication.publisher.js";

describe("Security Closure Patch 2 Regression Tests", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it("1. Rejects explicitTenantId override when it conflicts with active trusted tenant context", async () => {
    const scopedPrisma = getTenantScopedPrisma("tenant-attacker");

    await expect(
      tenantStorage.run({ tenantId: "tenant-trusted" }, async () => {
        await scopedPrisma.product.findMany({});
      })
    ).rejects.toThrow(/SECURITY_VIOLATION/i);
  });

  it("2. ReplicationPublisher rejects publishing with conflicting tenantId", async () => {
    await expect(
      tenantStorage.run({ tenantId: "tenant-trusted" }, async () => {
        await ReplicationPublisher.publish({
          type: "INVENTORY_UPDATED" as any,
          branchId: "branch-1",
          tenantId: "tenant-attacker",
          payload: { id: "evt-1" },
        });
      })
    ).rejects.toThrow(/SECURITY_VIOLATION/i);
  });

  it("3. Rejects missing tenant context in production mode", async () => {
    process.env.NODE_ENV = "production";
    const scopedPrisma = getTenantScopedPrisma("tenant-untrusted");

    await expect(scopedPrisma.product.findMany({})).rejects.toThrow(/SECURITY_VIOLATION/i);

    await expect(
      ReplicationPublisher.publish({
        type: "INVENTORY_UPDATED" as any,
        branchId: "branch-1",
        tenantId: "tenant-untrusted",
        payload: { id: "evt-prod-1" },
      })
    ).rejects.toThrow(/SECURITY_VIOLATION/i);
  });
  it("4. Firestore branch reads require admin access or a matching trusted tenant claim", () => {
    const rules = readFileSync(resolve(process.cwd(), "firestore.rules"), "utf8");
    expect(rules).toContain("allow get, list: if isValidId(branchId) && (");
    expect(rules).toContain("isAdmin() || (");
    expect(rules).toContain("request.auth.token.tenantId is string");
    expect(rules).toContain("resource.data.tenantId == request.auth.token.tenantId");
    expect(rules).not.toContain("allow get, list: if isVerifiedUser() && isValidId(branchId);");
    // Keep the bootstrap-email fallback until all active admins are confirmed in /admins/{uid}.
    expect(rules).toContain("request.auth.token.email == 'qazxswedc7144@gmail.com'");
    expect(rules).toContain("exists(/databases/$(database)/documents/admins/$(request.auth.uid))");
  });

});
