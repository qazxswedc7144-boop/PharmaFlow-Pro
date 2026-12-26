import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  session: { tenantId: "tenant-A" as string | undefined, branchId: "branch-1" as string | undefined, userId: "user-A" },
  invoices: [] as any[],
  sales: [] as any[],
  purchases: [] as any[],
  priceHistory: [] as any[],
  itemUsageLog: [] as any[],
  products: [] as any[],
}));

vi.mock("@/core/db", () => ({
  getCurrentUserSession: () => state.session,
  db: {
    invoices: { toArray: vi.fn(async () => [...state.invoices]) },
    sales: { toArray: vi.fn(async () => [...state.sales]) },
    purchases: { toArray: vi.fn(async () => [...state.purchases]) },
    priceHistory: {
      toArray: vi.fn(async () => [...state.priceHistory]),
      add: vi.fn(async (record: any) => { state.priceHistory.push(record); return record.id; }),
    },
    itemUsageLog: {
      add: vi.fn(async (record: any) => { state.itemUsageLog.push(record); return record.id; }),
    },
    products: { get: vi.fn(async (id: string) => state.products.find(product => product.id === id)) },
    generateId: vi.fn((prefix: string) => `${prefix}-test-${state.priceHistory.length}-${state.itemUsageLog.length}`),
  },
}));

import { db } from "@/core/db";
import { PriceHistoryRepository } from "@/database/repositories/PriceHistoryRepository";
import { priceIntelligenceService } from "./priceIntelligenceService";

const scopedRecord = (price: number, overrides: Record<string, unknown> = {}) => ({
  id: `invoice-${price}`,
  type: "SALE",
  tenantId: "tenant-A",
  branchId: "branch-1",
  documentStatus: "POSTED",
  date: "2026-12-20T10:00:00.000Z",
  items: [{ productId: "product-1", price }],
  ...overrides,
});

describe("price intelligence tenant and branch isolation", () => {
  beforeEach(() => {
    state.session = { tenantId: "tenant-A", branchId: "branch-1", userId: "user-A" };
    state.invoices = [];
    state.sales = [];
    state.purchases = [];
    state.priceHistory = [];
    state.itemUsageLog = [];
    state.products = [];
    vi.clearAllMocks();
  });

  it("uses only invoices belonging to the active tenant and branch", async () => {
    state.invoices = [
      scopedRecord(100),
      scopedRecord(900, { id: "other-branch", branchId: "branch-2", date: "2026-12-25" }),
      scopedRecord(800, { id: "other-tenant", tenantId: "tenant-B", date: "2026-12-26" }),
      scopedRecord(700, { id: "legacy-no-branch", branchId: undefined, date: "2026-12-27" }),
    ];
    await expect(priceIntelligenceService.getSuggestedPrice("product-1", "SALE"))
      .resolves.toMatchObject({ suggestedPrice: 100, basis: "preferred" });
  });

  it("isolates legacy sales and excludes records without branch ownership", async () => {
    state.sales = [
      scopedRecord(110, { id: "sale-local" }),
      scopedRecord(910, { id: "sale-foreign-branch", branchId: "branch-2" }),
      scopedRecord(810, { id: "sale-foreign-tenant", tenantId: "tenant-B" }),
      scopedRecord(710, { id: "sale-legacy", branchId: undefined }),
    ];
    await expect(priceIntelligenceService.getSuggestedPrice("product-1", "SALE"))
      .resolves.toMatchObject({ suggestedPrice: 110, basis: "preferred" });
  });

  it("isolates legacy purchases and excludes records without branch ownership", async () => {
    state.purchases = [
      scopedRecord(120, { id: "purchase-local", type: "PURCHASE" }),
      scopedRecord(920, { id: "purchase-foreign-branch", type: "PURCHASE", branchId: "branch-2" }),
      scopedRecord(820, { id: "purchase-foreign-tenant", type: "PURCHASE", tenantId: "tenant-B" }),
      scopedRecord(720, { id: "purchase-legacy", type: "PURCHASE", branchId: undefined }),
    ];
    await expect(priceIntelligenceService.getSuggestedPrice("product-1", "PURCHASE"))
      .resolves.toMatchObject({ suggestedPrice: 120, basis: "preferred" });
  });

  it("uses only exact tenant and branch rows from PriceHistoryRepository", async () => {
    state.priceHistory = [
      { productId: "product-1", partnerId: "supplier-A", Price: 130, date: "2026-12-20", tenantId: "tenant-A", branchId: "branch-1" },
      { productId: "product-1", partnerId: "supplier-A", Price: 930, date: "2026-12-29", tenantId: "tenant-A", branchId: "branch-2" },
      { productId: "product-1", partnerId: "supplier-A", Price: 830, date: "2026-12-30", tenantId: "tenant-B", branchId: "branch-1" },
      { productId: "product-1", partnerId: "supplier-A", Price: 730, date: "2026-12-31", tenantId: "tenant-A" },
    ];
    await expect(PriceHistoryRepository.getDetailedLastPrice("product-1", "supplier-A"))
      .resolves.toMatchObject({ Price: 130, branchId: "branch-1" });
    await expect(PriceHistoryRepository.getPreferredPartnerPrice("product-1"))
      .resolves.toEqual({ price: 130, partner: "supplier-A" });
    await expect(PriceHistoryRepository.getRecentInsights("product-1"))
      .resolves.toHaveLength(1);
  });

  it("isolates average sales prices by tenant and branch", async () => {
    state.sales = [
      scopedRecord(140),
      scopedRecord(940, { branchId: "branch-2" }),
      scopedRecord(840, { tenantId: "tenant-B" }),
      scopedRecord(740, { branchId: undefined }),
    ];
    await expect(PriceHistoryRepository.getAveragePriceForProduct("product-1")).resolves.toBe(140);
  });

  it("fails closed without tenant or branch and performs no database reads", async () => {
    state.session = { tenantId: undefined, branchId: "branch-1", userId: "user-A" };
    await expect(priceIntelligenceService.getSuggestedPrice("product-1", "SALE"))
      .resolves.toEqual({ suggestedPrice: null, basis: "none" });
    expect(db.invoices.toArray).not.toHaveBeenCalled();

    state.session = { tenantId: "tenant-A", branchId: undefined, userId: "user-A" };
    await expect(priceIntelligenceService.getSuggestedPrice("product-1", "SALE"))
      .resolves.toEqual({ suggestedPrice: null, basis: "none" });
    expect(db.invoices.toArray).not.toHaveBeenCalled();
  });

  it("does not fall back to shared product master prices", async () => {
    state.products = [{ id: "product-1", UnitPrice: 777, LastPurchasePrice: 666, CostPrice: 555 }];
    await expect(priceIntelligenceService.getSuggestedPrice("product-1", "SALE"))
      .resolves.toEqual({ suggestedPrice: null, basis: "none" });
    expect(db.products.get).not.toHaveBeenCalled();
  });

  it("writes usage and price history with the trusted tenant and branch", async () => {
    await priceIntelligenceService.recordInvoiceUsage(
      [{ product_id: "product-1", name: "Product", qty: 2, price: 150 } as any],
      "PURCHASE",
      "supplier-A",
      "untrusted-caller-user"
    );
    expect(state.priceHistory[0]).toMatchObject({ tenantId: "tenant-A", branchId: "branch-1" });
    expect(state.itemUsageLog[0]).toMatchObject({
      tenantId: "tenant-A",
      branchId: "branch-1",
      userId: "user-A",
    });
    expect(db.products.get).not.toHaveBeenCalled();
  });

  it("does not write usage or history without an active branch", async () => {
    state.session.branchId = undefined;
    await priceIntelligenceService.recordInvoiceUsage(
      [{ product_id: "product-1", qty: 1, price: 10 } as any],
      "SALE",
      "customer-A",
      "user-A"
    );
    expect(state.priceHistory).toHaveLength(0);
    expect(state.itemUsageLog).toHaveLength(0);
  });
});
