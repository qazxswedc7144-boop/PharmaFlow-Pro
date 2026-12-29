import { describe, expect, it, vi } from "vitest";
import { fetchActiveSubscriptionPlan } from "./subscriptionPlan.js";

describe("active subscription plan resolution", () => {
  it("returns the active plan code", async () => {
    await expect(fetchActiveSubscriptionPlan(async () => ({ plan: { code: "PRO" } }))).resolves.toBe("PRO");
  });
  it("returns null when there is no active subscription", async () => {
    await expect(fetchActiveSubscriptionPlan(async () => null)).resolves.toBeNull();
  });
  it("returns null when the active subscription has no usable plan code", async () => {
    await expect(fetchActiveSubscriptionPlan(async () => ({ plan: { code: " " } }))).resolves.toBeNull();
  });
  it("propagates lookup failures so the login route can refuse token issuance", async () => {
    const failure = new Error("database lookup unavailable");
    await expect(fetchActiveSubscriptionPlan(vi.fn().mockRejectedValue(failure))).rejects.toBe(failure);
  });
});
