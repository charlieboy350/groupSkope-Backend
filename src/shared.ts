// Plans, feature flags, shared types and the template renderer.
// NOTE: an identical copy lives in the other app (backend/src/shared.ts <-> frontend/lib/shared.ts).
// Keep the two in sync when you change plans or prices.

export type PlanTier = "core" | "pro";
export type PlanId = "core_29" | "pro_40";
export type Feature = "inbox" | "campaigns" | "ticketing" | "integrations" | "automation_rules" | "ai_robot";
export interface PlanDef { id: PlanId; tier: PlanTier; name: string; priceUsd: number; features: Feature[]; blurb: string }
export const PRODUCT = { name: 'GroupSkope', tagline: 'Every WhatsApp group in scope — campaigns, tickets and AI automation in one place.' } as const;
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
export type CampaignStatus = "DRAFT" | "SCHEDULED" | "SENDING" | "SENT" | "FAILED" | "MISSED";
export type DeliveryStatus = "QUEUED" | "SENDING" | "SENT" | "FAILED" | "SKIPPED";
export type IntegrationProvider = "SLACK" | "CLICKUP" | "JIRA";
export const INTEGRATION_PROVIDERS: IntegrationProvider[] = ["SLACK", "CLICKUP", "JIRA"];
export const DEFAULT_THROTTLE_PER_MINUTE = 20; // stay well under WhatsApp limits; raise carefully
export const CAMPAIGN_VARIABLES = ["{{name}}", "{{group}}", "{{business}}"] as const;
export interface AuthUser { id: string; organizationId: string; email: string; name: string; role: Role; isSuperAdmin?: boolean }
export interface WaGroupDTO { id: string; waGroupId: string; name: string; participantCount: number; selected: boolean }
export const renderTemplate = (tpl: string, vars: Record<string, string>) =>
  tpl.replace(/{{(\w+)}}/g, (_, k) => vars[k] ?? `{{${k}}}`);
