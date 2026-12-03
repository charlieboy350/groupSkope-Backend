import { db } from "../lib/db";
import { paddle, paddleCfg, paddleEnabled, paddleEnvFor } from "./paddle";
import { PlanId } from "../shared";

/** Plans are billed per user per month: every user of the workspace is a seat. */
export async function seatCount(orgId: string): Promise<number> {
  const r = await db("users").where({ organization_id: orgId }).whereNot({ role: "PLATFORM_ADMIN" }).count("* as c").first();
  return Math.max(1, Number(r?.c || 0));
}

/**
 * Make the Paddle subscription's quantity match the number of users.
 *   prorated_immediately         → adding a user: the prorated difference is charged right away,
 *                                  then every user is billed on the next billing date.
 *   prorated_next_billing_period → removing a user: the unused time is credited on the next invoice.
 */
export async function syncPaddleSeats(orgId: string, proration: "prorated_immediately" | "prorated_next_billing_period"): Promise<"synced" | "no_subscription" | "approval_needed"> {
  const sub = await db("subscriptions").where({ organization_id: orgId }).first();
  // PayPal: new quantity from the next billing date; PayPal may ask the owner to approve it (shown in Billing).
  if (sub?.billing_provider === "paypal" && sub.paypal_subscription_id && sub.status !== "canceled") {
    const env = await paddleEnvFor(orgId);
    const { revisePaypal } = await import("../routes/billing");
    const r = await revisePaypal(env, orgId, sub, sub.plan_id as PlanId);
    return "approveUrl" in r ? "approval_needed" : "synced";
  }
  if (!sub?.paddle_subscription_id || sub.status === "canceled") return "no_subscription";
  const env = await paddleEnvFor(orgId); if (!paddleEnabled(env)) return "no_subscription";
  const priceId = sub.paddle_price_id || paddleCfg(env).prices[sub.plan_id as "core_29" | "pro_40"];
  await paddle(env, "PATCH", `/subscriptions/${sub.paddle_subscription_id}`, {
    items: [{ price_id: priceId, quantity: await seatCount(orgId) }], proration_billing_mode: proration });
  return "synced";
}
