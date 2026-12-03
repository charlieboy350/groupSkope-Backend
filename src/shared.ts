// Plans, feature flags, shared types and the template renderer.
// NOTE: an identical copy lives in the other app (backend/src/shared.ts <-> frontend/lib/shared.ts).
// Keep the two in sync when you change plans or prices.

export type PlanTier = "core" | "pro";
export type PlanId = "core_29" | "pro_40";
export type Feature = "inbox" | "campaigns" | "ticketing" | "integrations" | "automation_rules" | "ai_robot";
export interface PlanDef { id: PlanId; tier: PlanTier; name: string; priceUsd: number; features: Feature[]; blurb: string }
export const PRODUCT = { name: 'GroupSkope', tagline: 'Your support team’s best friend in WhatsApp groups — shared inbox, campaigns, tickets and AI replies in one place.' } as const;
export const PLANS: Record<PlanId, PlanDef> = {
  core_29: { id: "core_29", tier: "core", name: "Core", priceUsd: 20, blurb: "WhatsApp connect, selected groups, shared inbox & campaigns.",
    features: ["inbox", "campaigns"] },
  pro_40: { id: "pro_40", tier: "pro", name: "Pro", priceUsd: 30, blurb: "Everything in Core + ticketing, Slack/ClickUp/Jira sync & the AI robot (AI usage paid from your prepaid wallet).",
    features: ["inbox", "campaigns", "ticketing", "integrations", "automation_rules", "ai_robot"] },
};
export const PLAN_LIST = Object.values(PLANS);
export const planTier = (planId?: string | null): PlanTier => (planId === "pro_40" ? "pro" : "core");
export const hasFeature = (planId: string | null | undefined, f: Feature) => (PLANS[(planId as PlanId)] ?? PLANS.core_29).features.includes(f);
export type Role = "OWNER" | "ADMIN" | "AGENT" | "PLATFORM_ADMIN";
export type TicketStatus = "OPEN" | "IN_PROGRESS" | "RESOLVED" | "CLOSED";
export type TicketPriority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";
export type CampaignStatus = "DRAFT" | "SCHEDULED" | "PAUSED" | "SENDING" | "SENT" | "FAILED" | "MISSED" | "CANCELLED";
export type CampaignRepeat = "none" | "daily" | "weekly" | "monthly";
export type DeliveryStatus = "QUEUED" | "SENDING" | "SENT" | "FAILED" | "SKIPPED";
export type IntegrationProvider = "SLACK" | "CLICKUP" | "JIRA";
export const INTEGRATION_PROVIDERS: IntegrationProvider[] = ["SLACK", "CLICKUP", "JIRA"];
export const DEFAULT_THROTTLE_PER_MINUTE = 20; // stay well under WhatsApp limits; raise carefully
export const CAMPAIGN_VARIABLES = ["{{name}}", "{{group}}", "{{business}}"] as const;
export interface AuthUser { id: string; organizationId: string; email: string; name: string; role: Role; isSuperAdmin?: boolean }
export interface WaGroupDTO { id: string; waGroupId: string; name: string; participantCount: number; selected: boolean }
// ── Free trial & access ─────────────────────────────────────────────────────
// New workspaces get a TRIAL_DAYS free trial (no card). During the trial only the inbox (chats), campaigns and
// WhatsApp numbers work: at most TRIAL_MAX_GROUPS groups, at most TRIAL_MAX_CAMPAIGNS campaigns, and no tickets,
// integrations, AI or automations. When the trial (or a cancelled plan) ends without a paid subscription, every
// screen shows the plans until they subscribe.
export const TRIAL_DAYS = 14;
/** Version of the Terms of Service & Privacy Policy users accept (keep in sync with LEGAL.version in frontend/lib/legal.ts). */
export const TERMS_VERSION = "2026-12-02";
export const TRIAL_MAX_GROUPS = 3;
export const TRIAL_MAX_CAMPAIGNS = 5;
/** Plans are billed per user per month; the free trial is for the owner only. */
export const TRIAL_MAX_USERS = 1;
/** One WhatsApp number during the free trial (more numbers = a paid plan). */
export const TRIAL_MAX_NUMBERS = 1;
export const TRIAL_BLOCKED_FEATURES: Feature[] = ["ticketing", "integrations", "automation_rules", "ai_robot"];
export const FEATURE_NAMES: Record<Feature, string> = { inbox: "Shared inbox", campaigns: "Campaigns", ticketing: "Tickets",
  integrations: "Slack / ClickUp / Jira", automation_rules: "Automation rules", ai_robot: "AI robot" };

export type AccessState = "trial" | "active" | "past_due" | "expired" | "suspended";
export interface Entitlements {
  state: AccessState; planId: PlanId; features: Feature[];
  /** null = no limit */ maxGroups: number | null;
  /** null = no limit */ maxCampaigns: number | null;
  /** null = no limit (each user is a paid seat) */ maxUsers: number | null;
  /** WhatsApp numbers; null = the platform limit */ maxNumbers: number | null;
  /** false once the trial / paid period is over: no campaigns, replies or AI until they subscribe */ canSend: boolean;
  /** AI robot, automations and voice-note transcripts */ canUseAi: boolean;
  periodEndsAt: string | null; daysLeft: number | null;
  /** Created without a free trial: must pay (PayPal checkout) before using the app */ awaitingPayment: boolean;
}
type SubLike = { plan_id?: string | null; status?: string | null; current_period_end?: string | Date | null; cancel_at_period_end?: boolean | null } | null | undefined;

/** What a workspace may do right now, from its subscription row. Single source of truth for API and UI. */
export function entitlementsFor(sub: SubLike, now: number = Date.now()): Entitlements {
  const planId: PlanId = sub?.plan_id === "pro_40" ? "pro_40" : "core_29";
  const end = sub?.current_period_end ? new Date(sub.current_period_end).getTime() : null;
  const ended = end !== null && end <= now;
  const status = String(sub?.status || "trialing");
  let state: AccessState;
  if (!sub) state = "expired";
  else if (status === "awaiting_payment") state = "expired";                  // created without a trial — pay first
  else if (status === "trialing") state = ended || end === null ? "expired" : "trial";
  else if (status === "past_due") state = "past_due";                       // PayPal is retrying the payment — keep working, show a warning
  else if (status === "canceled" || status === "paused") state = ended || end === null ? "expired" : "active";
  else state = sub.cancel_at_period_end && ended ? "expired" : "active";     // active
  const all = PLANS[planId].features;
  const features = state === "expired" ? [] : state === "trial" ? all.filter(f => !TRIAL_BLOCKED_FEATURES.includes(f)) : all;
  return {
    state, planId, features,
    maxGroups: state === "trial" || state === "expired" ? TRIAL_MAX_GROUPS : null,
    maxCampaigns: state === "trial" ? TRIAL_MAX_CAMPAIGNS : null,
    maxUsers: state === "active" || state === "past_due" ? null : TRIAL_MAX_USERS,
    maxNumbers: state === "active" || state === "past_due" ? null : TRIAL_MAX_NUMBERS,
    canSend: state !== "expired",
    canUseAi: features.includes("ai_robot"),
    periodEndsAt: end ? new Date(end).toISOString() : null,
    daysLeft: end ? Math.max(0, Math.ceil((end - now) / 86_400_000)) : null,
    awaitingPayment: status === "awaiting_payment",
  };
}

export const renderTemplate = (tpl: string, vars: Record<string, string>) =>
  tpl.replace(/{{(\w+)}}/g, (_, k) => vars[k] ?? `{{${k}}}`);
