import { db } from "../lib/db";
import { entitlementsFor, Entitlements, Feature, TRIAL_BLOCKED_FEATURES, TRIAL_MAX_GROUPS } from "../shared";

/** Current entitlements for a workspace (trial / active / past_due / expired + what's allowed). */
export async function getEntitlements(orgId: string): Promise<Entitlements> {
  return entitlementsFor(await db("subscriptions").where({ organization_id: orgId }).first());
}

/** Error body for a blocked feature — the UI turns `error` into the right upgrade prompt. */
export function featureBlock(ent: Entitlements, feature: Feature) {
  if (ent.state === "expired") return { error: "trial_expired", feature, state: ent.state };
  if (ent.state === "trial" && TRIAL_BLOCKED_FEATURES.includes(feature)) return { error: "trial_locked", feature, state: ent.state };
  return { error: "upgrade_required", feature, state: ent.state, upgradeTo: "pro_40" };
}
export const sendBlock = (ent: Entitlements) => ({ error: "trial_expired", state: ent.state,
  detail: "Your free trial has ended — choose a plan in Settings → Billing to keep sending." });
export const groupLimitBlock = (ent: Entitlements) => ({ error: "trial_group_limit", limit: ent.maxGroups ?? TRIAL_MAX_GROUPS, state: ent.state,
  detail: `The free trial includes up to ${ent.maxGroups ?? TRIAL_MAX_GROUPS} groups. Upgrade to manage more.` });
