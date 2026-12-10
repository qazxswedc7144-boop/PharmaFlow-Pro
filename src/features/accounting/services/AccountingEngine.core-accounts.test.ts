import "fake-indexeddb/auto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ tenantId: "tenant-core-a" }));
vi.mock("@/services/auth/tokenProvider", () => ({
  TokenProvider: {
    getCurrentSession: () => ({
      isAuthenticated: true, token: "core-account-test-token",
      tenantId: session.tenantId, branchId: `branch-${session.tenantId}`,
      user: { id: `user-${session.tenantId}`, tenantId: session.tenantId, branchId: `branch-${session.tenantId}`, role: "admin" }
    })
  }
}));

import { db } from "@/core/db";
import { AccountingEngine } from "./AccountingEngine";
import { AccountingRepository } from "@/database/repositories/AccountingRepository";
import { CurrencyService } from "@/services/localization/CurrencyService";

describe("tenant-owned core accounting accounts", () => {
  beforeAll(async () => { await db.delete(); await db.open(); });
  afterAll(async () => { db.close(); await db.delete(); vi.restoreAllMocks(); });

  it("initializes separate deterministic core account IDs for each tenant", async () => {
    session.tenantId = "tenant-core-a";
    await db.init();
    const accountA = await AccountingEngine.getCoreAccount("INVENTORY", "tenant-core-a");
    await db.init();
    expect(await db.accounts.count()).toBe(9);
    session.tenantId = "tenant-core-b";
    await db.init();
    const accountB = await AccountingEngine.getCoreAccount("INVENTORY", "tenant-core-b");
    expect(accountA).not.toBe(accountB);
    session.tenantId = "tenant-core-a";
    expect(await db.accounts.get(accountA)).toMatchObject({ tenantId: "tenant-core-a", code: "102" });
    session.tenantId = "tenant-core-b";
    expect(await db.accounts.get(accountB)).toMatchObject({ tenantId: "tenant-core-b", code: "102" });
  });

  it("fails closed rather than resolving another tenant's inventory account", async () => {
    session.tenantId = "tenant-core-isolation-b";
    await db.accounts.put({
      id: "tenant-core-isolation-b-inventory", code: "102", name: "المخزون السلعي",
      type: "ASSET", balance: 0, tenantId: "tenant-core-isolation-b", isActive: true
    } as any);
    session.tenantId = "tenant-core-isolation-a";
    await expect(AccountingEngine.getCoreAccount("INVENTORY", "tenant-core-isolation-a"))
      .rejects.toThrow(/No tenant-owned active INVENTORY account/);
  });

  it("builds and persists a balanced purchase journal against tenant-owned accounts", async () => {
    session.tenantId = "tenant-core-purchase";
    await db.init();
    vi.spyOn(CurrencyService, "convertToBase").mockResolvedValue({ baseAmount: 250, rate: 1 } as any);
    const entry = await AccountingEngine.generatePurchaseEntry({
      id: "PUR-CORE-001", invoiceId: "PUR-CORE-001", date: "2026-12-10T00:00:00.000Z",
      status: "UNPAID", totalAmount: 250, currencyCode: "YER",
      tenantId: "tenant-core-purchase", branchId: "branch-tenant-core-purchase", items: []
    } as any);
    expect(entry.lines.reduce((sum, line) => sum + line.debit, 0)).toBe(250);
    expect(entry.lines.reduce((sum, line) => sum + line.credit, 0)).toBe(250);
    const inventoryLine = entry.lines.find(line => line.debit > 0)!;
    const inventoryAccount = await db.accounts.get(inventoryLine.accountId);
    expect(inventoryAccount?.tenantId).toBe("tenant-core-purchase");
    await db.runTransaction(async tx => AccountingRepository.addEntry(entry, tx), ["journalEntries", "accounts", "journalLines"]);
    expect(await db.journalEntries.get(entry.id)).toBeDefined();
    expect((await db.accounts.get(inventoryLine.accountId))?.balance).toBe(250);
  });

  it("rolls back the journal and account balances if any purchase line references a missing account", async () => {
    session.tenantId = "tenant-core-rollback";
    await db.init();
    const inventoryId = await AccountingEngine.getCoreAccount("INVENTORY", "tenant-core-rollback");
    const before = await db.accounts.get(inventoryId);
    const entryId = "JE-CORE-ROLLBACK";
    const badEntry: any = {
      id: entryId, entry_id: entryId, tenantId: "tenant-core-rollback",
      branchId: "branch-tenant-core-rollback", status: "Posted",
      sourceId: "PUR-ROLLBACK", sourceType: "PURCHASE",
      lines: [
        { id: "JL-CORE-VALID", entryId, accountId: inventoryId, debit: 99, credit: 0 },
        { id: "JL-CORE-MISSING", entryId, accountId: "missing-account", debit: 0, credit: 99 }
      ]
    };
    await expect(db.runTransaction(async tx => AccountingRepository.addEntry(badEntry, tx), ["journalEntries", "accounts", "journalLines"]))
      .rejects.toThrow(/ACCOUNT_BALANCE_ACCOUNT_NOT_FOUND/);
    expect(await db.journalEntries.get(entryId)).toBeUndefined();
    expect(await db.accounts.get(inventoryId)).toMatchObject({ balance: before?.balance ?? 0 });
  });
});
