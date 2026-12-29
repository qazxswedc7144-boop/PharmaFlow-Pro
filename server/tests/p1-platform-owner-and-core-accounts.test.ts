import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const saasMocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  tenantSubscriptionFindFirst: vi.fn(),
}));

vi.mock("../database/prisma.js", () => ({
  prisma: {
    user: { findUnique: saasMocks.userFindUnique },
    tenantSubscription: { findFirst: saasMocks.tenantSubscriptionFindFirst },
  },
}));

import { SaasService } from "../modules/saas/saas.service.js";
import { ensureCoreTenantAccounts } from "../../src/core/db.js";

describe("P1 Fixes: PLATFORM_OWNER limits exemption & Tenant-isolated core accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exempts a database-verified active PLATFORM_OWNER from getTenantPlanLimits inside tx", async () => {
    const tx = {
      user: {
        findUnique: vi.fn().mockResolvedValue({ role: "PLATFORM_OWNER", isActive: true }),
      },
      tenantSubscription: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };

    const result = await SaasService.getTenantPlanLimits("TENANT-DEFAULT", tx, "owner-1");
    expect(result).toEqual({
      allowed: true,
      planCode: "ENTERPRISE",
      maxBranches: -1,
      maxUsers: -1,
    });
    expect(tx.tenantSubscription.findFirst).not.toHaveBeenCalled();
  });

  it("rejects non-PLATFORM_OWNER when tenant has no active subscription", async () => {
    const tx = {
      user: {
        findUnique: vi.fn().mockResolvedValue({ role: "TENANT_ADMIN", isActive: true }),
      },
      tenantSubscription: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };

    const result = await SaasService.getTenantPlanLimits("TENANT-A", tx, "admin-1");
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("لا يوجد اشتراك نشط للمؤسسة.");
  });

  it("seeds isolated core accounts per tenant idempotently without touching existing balances", async () => {
    const rows: any[] = [
      { id: "acc-cash", code: "101", name: "الصندوق الرئيسي", balance: 1500, tenantId: "TENANT-A" },
    ];

    const fakeDb = {
      accounts: {
        where: (_field: string) => ({
          equals: (tenantId: string) => ({
            toArray: async () => rows.filter((r) => r.tenantId === tenantId),
          }),
        }),
        bulkPut: async (items: any[]) => {
          for (const item of items) {
            if (!rows.some((r) => r.id === item.id)) rows.push(item);
          }
        },
      },
    };

    // First run for TENANT-A: preserves acc-cash (101, balance 1500) and adds missing 8 core accounts
    await ensureCoreTenantAccounts(fakeDb, "TENANT-A");
    const tenantARows = rows.filter((r) => r.tenantId === "TENANT-A");
    expect(tenantARows.find((r) => r.id === "acc-cash")?.balance).toBe(1500);
    expect(tenantARows.find((r) => r.id === "TENANT-A::ACC-102")?.code).toBe("102");
    expect(tenantARows.find((r) => r.id === "TENANT-A::ACC-201")?.code).toBe("201");
    expect(tenantARows.length).toBe(9);

    // Second run (idempotency): no duplicates
    await ensureCoreTenantAccounts(fakeDb, "TENANT-A");
    expect(rows.filter((r) => r.tenantId === "TENANT-A").length).toBe(9);

    // Run for TENANT-B: creates completely separate primary keys (zero collision)
    await ensureCoreTenantAccounts(fakeDb, "TENANT-B");
    const tenantBRows = rows.filter((r) => r.tenantId === "TENANT-B");
    expect(tenantBRows.length).toBe(9);
    expect(tenantBRows.find((r) => r.id === "TENANT-B::ACC-102")?.tenantId).toBe("TENANT-B");
  });
  it("generates platform license suffixes with a cryptographic RNG and preserves the key format", () => {
    const source = readFileSync(resolve(process.cwd(), "server/modules/platform/platform.service.ts"), "utf8");
    expect(source).toContain("licenseKey: `LIC-${tenantId.slice(0, 6).toUpperCase()}-${crypto.randomInt(100000, 1000000)}`");
    expect(source).not.toContain("Math.random()");
  });

});
