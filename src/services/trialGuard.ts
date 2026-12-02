import crypto from "crypto";
import { db, newId } from "../lib/db";

/**
 * One free trial per WhatsApp number.
 * Emails are free to make; a WhatsApp number needs a real SIM, and the app is useless without linking one. So every
 * number a workspace links is remembered (as a hash + last 4 digits, kept even if the workspace is deleted), and when
 * a workspace ON A FREE TRIAL links a number that already belonged to another workspace that never paid, its trial
 * ends at once and it must choose a plan. The number still links, so nothing is lost when they pay.
 * Never affects paying workspaces, numbers whose earlier workspace paid, or workspaces a superadmin marked exempt.
 */
export const phoneHash = (digits: string) => crypto.createHash("sha256").update("groupskope-trial-v1:" + digits).digest("hex"); // same as the migration
const digitsOf = (phone: string) => String(phone || "").split("@")[0].split(":")[0].replace(/\D/g, "");

/** Has this workspace ever paid (Paddle subscription, or a plan set by the platform admin)? */
async function everPaid(orgId: string): Promise<boolean | null> {
  const sub = await db("subscriptions").where({ organization_id: orgId }).first();
  if (!sub) return null; // workspace deleted
  return !!sub.paddle_subscription_id || !["trialing", "awaiting_payment"].includes(String(sub.status || "trialing"));
}

/** Keep the paid snapshot current (used once a workspace is deleted). Call when a workspace starts paying. */
export async function markOrgPaid(orgId: string) { await db("trial_numbers").where({ organization_id: orgId }).update({ org_paid: true }).catch(() => {}); }

/**
 * A number was just linked. Records it, and ends the trial if it already used one elsewhere.
 * Returns why the trial ended, or null. Only the first link of a number to a workspace is checked, so it's safe to call on every reconnect.
 */
export async function checkLinkedNumber(orgId: string, phone: string): Promise<string | null> {
  const digits = digitsOf(phone); if (digits.length < 8) return null;
  const hash = phoneHash(digits); const last4 = digits.slice(-4);
  const paid = !!(await everPaid(orgId));
  const added = await db("trial_numbers").insert({ id: newId(), phone_hash: hash, last4, organization_id: orgId, org_paid: paid })
    .onConflict(["phone_hash", "organization_id"]).ignore().returning("id");
  if (!added.length) { // already linked here before: reconnects and restarts never end a trial
    if (paid) await db("trial_numbers").where({ phone_hash: hash, organization_id: orgId }).update({ org_paid: true });
    return null;
  }

  const [org, sub] = await Promise.all([db("organizations").where({ id: orgId }).first(), db("subscriptions").where({ organization_id: orgId }).first()]);
  if (!org || !sub || org.trial_exempt || paid || sub.status !== "trialing") return null; // only free trials are checked

  const earlier = await db("trial_numbers").where({ phone_hash: hash }).whereNot({ organization_id: orgId }).orderBy("first_linked_at");
  for (const e of earlier) {
    const p = await everPaid(e.organization_id);
    if (p === true || (p === null && e.org_paid)) continue; // that workspace paid: fine to trial again
    const reason = `The WhatsApp number ending ${last4} has already used its free trial in another workspace.`;
    await db.transaction(async trx => {
      await trx("subscriptions").where({ id: sub.id }).update({ status: "awaiting_payment", current_period_end: new Date(), updated_at: new Date() });
      await trx("organizations").where({ id: orgId }).update({ trial_blocked_at: new Date(), trial_blocked_reason: reason, updated_at: new Date() });
    });
    console.log(`[trial] ${orgId.slice(0, 8)}: trial ended, number …${last4} already trialled in ${String(e.organization_id).slice(0, 8)}`);
    return reason;
  }
  return null;
}

/** For the admin portal: where else this workspace's numbers were linked, and whether those workspaces paid. */
export async function numberHistory(orgId: string) {
  const mine = await db("trial_numbers").where({ organization_id: orgId });
  const out: { last4: string | null; firstLinkedAt: Date; others: { organizationId: string; name: string | null; paid: boolean; firstLinkedAt: Date }[] }[] = [];
  for (const n of mine) {
    const others = await db("trial_numbers as t").leftJoin("organizations as o", "o.id", "t.organization_id")
      .where("t.phone_hash", n.phone_hash).whereNot("t.organization_id", orgId).orderBy("t.first_linked_at").select("t.*", "o.name as org_name");
    out.push({ last4: n.last4, firstLinkedAt: n.first_linked_at, others: await Promise.all(others.map(async (x: any) => ({
      organizationId: x.organization_id, name: x.org_name || null, paid: (await everPaid(x.organization_id)) ?? !!x.org_paid, firstLinkedAt: x.first_linked_at }))) });
  }
  return out;
}
