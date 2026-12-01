import { db } from "../lib/db";
import { entitlementsFor, Entitlements, Feature, TRIAL_BLOCKED_FEATURES, TRIAL_MAX_GROUPS, TRIAL_MAX_CAMPAIGNS } from "../shared";

/** Current entitlements for a workspace (trial / active / past_due / expired + what's allowed). */
export async function getEntitlements(orgId: string): Promise<Entitlements> {
  const [sub, org] = await Promise.all([db("subscriptions").where({ organization_id: orgId }).first(), db("organizations").where({ id: orgId }).first("suspended_at")]);
  const ent = entitlementsFor(sub);
  // Suspended by the platform admin: nothing works until reactivated.
  if (org?.suspended_at) return { ...ent, state: "suspended", features: [], canSend: false, canUseAi: false };
  return ent;
}

/** Error body for a blocked feature — the UI turns `error` into the right upgrade prompt. */
export function featureBlock(ent: Entitlements, feature: Feature) {
  if (ent.state === "suspended") return { error: "account_suspended", feature, state: ent.state };
  if (ent.state === "expired") return { error: "trial_expired", feature, state: ent.state };
  if (ent.state === "trial" && TRIAL_BLOCKED_FEATURES.includes(feature)) return { error: "trial_locked", feature, state: ent.state };
  return { error: "upgrade_required", feature, state: ent.state, upgradeTo: "pro_40" };
}
export const sendBlock = (ent: Entitlements) => ({ error: "trial_expired", state: ent.state,
  detail: "Your free trial has ended — choose a plan in Settings → Billing to keep sending." });
export const groupLimitBlock = (ent: Entitlements) => ({ error: "trial_group_limit", limit: ent.maxGroups ?? TRIAL_MAX_GROUPS, state: ent.state,
  detail: `The free trial includes up to ${ent.maxGroups ?? TRIAL_MAX_GROUPS} groups. Upgrade to manage more.` });
export const campaignLimitBlock = (ent: Entitlements) => ({ error: "trial_campaign_limit", limit: ent.maxCampaigns ?? TRIAL_MAX_CAMPAIGNS, state: ent.state,
  detail: `The free trial includes up to ${ent.maxCampaigns ?? TRIAL_MAX_CAMPAIGNS} campaigns. Choose a plan to send more.` });
