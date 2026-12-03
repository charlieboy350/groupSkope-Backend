import { db } from "../lib/db";
import { PlanId } from "../shared";

/** Plans are billed per user per month: every user of the workspace is a seat. */
export async function seatCount(orgId: string): Promise<number> {
  const r = await db("users").where({ organization_id: orgId }).whereNot({ role: "PLATFORM_ADMIN" }).count("* as c").first();
  return Math.max(1, Number(r?.c || 0));
}

/**
 * Make the PayPal subscription's quantity match the number of users. The new amount applies from the next billing
 * date; PayPal may ask the owner to approve it first (Billing shows "Approve in PayPal").
 */
export async function syncSeats(orgId: string): Promise<"synced" | "no_subscription" | "approval_needed"> {
  const sub = await db("subscriptions").where({ organization_id: orgId }).first();
  if (!sub?.paypal_subscription_id || sub.status === "canceled") return "no_subscription";
  const { paypalEnvFor, providerFor } = await import("./paypal");
  const env = await paypalEnvFor(orgId); if (!providerFor(env)) return "no_subscription";
  const { revisePaypal } = await import("../routes/billing");
  const r = await revisePaypal(env, orgId, sub, sub.plan_id as PlanId);
  return "approveUrl" in r ? "approval_needed" : "synced";
}
