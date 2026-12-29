type SubscriptionLookupResult = { plan?: { code?: string | null } | null } | null;

/** Returns only a real active plan code; absent subscription/plan stays null. */
export async function fetchActiveSubscriptionPlan(
  lookup: () => Promise<SubscriptionLookupResult>
): Promise<string | null> {
  const subscription = await lookup();
  const code = subscription?.plan?.code;
  return typeof code === "string" && code.trim() ? code.trim() : null;
}
