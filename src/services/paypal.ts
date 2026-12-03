import { db, newId } from "../lib/db";
import { PLANS, PlanId } from "../shared";
import { post as walletPost, MICROS, usd, walletCfg } from "./wallet";

/**
 * PayPal Subscriptions (Core / Pro, per user per month) + one-time AI-wallet top-ups (Orders v2).
 * Nerdstech.Co LLC is the merchant: PayPal only processes the payments.
 *
 * Environment per company — Superadmin → Organisations → Payments (organizations.paddle_sandbox; the column name is historical):
 *   sandbox    → api-m.sandbox.paypal.com     production → api-m.paypal.com
 * Env (per environment: PAYPAL_SANDBOX_<KEY> and PAYPAL_LIVE_<KEY>):
 *   CLIENT_ID, CLIENT_SECRET   REST app credentials (developer.paypal.com → Apps & Credentials)
 *   PLAN_CORE, PLAN_PRO        billing plan ids (P-…) — created by `npm run paypal:setup`
 *   WEBHOOK_ID                 id of the webhook pointing at /api/billing/paypal/webhook — also created by the setup script
 * Shared:
 *   PAYPAL_TOPUP_AMOUNTS=10,25,50          AI-wallet packs in USD
 *   PAYPAL_FEE_PERCENT=3.49  PAYPAL_FEE_FIXED_USD=0.49   only for the "≈ credit" estimate; real credit uses PayPal's reported fee
 *   PAYPAL_SANDBOX_EMAIL_DOMAINS=          optional: sign-ups from these email domains start in sandbox (default: none)
 */
export type PaypalEnv = "sandbox" | "production";
export const PAYPAL_ENVS: PaypalEnv[] = ["sandbox", "production"];
// Short form also works for ONE environment: PAYPAL_MODE=sandbox|live + PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET / PAYPAL_PLAN_CORE …
const shortMode = (): PaypalEnv | null => (process.env.PAYPAL_MODE === "sandbox" ? "sandbox" : ["live", "production"].includes(String(process.env.PAYPAL_MODE)) ? "production" : null);
const envVar = (env: PaypalEnv, key: string) =>
  process.env[`PAYPAL_${env === "sandbox" ? "SANDBOX" : "LIVE"}_${key}`] || (shortMode() === env ? process.env[`PAYPAL_${key}`] || "" : "");

export const paypalCfg = (env: PaypalEnv) => ({
  env, clientId: envVar(env, "CLIENT_ID"), clientSecret: envVar(env, "CLIENT_SECRET"), webhookId: envVar(env, "WEBHOOK_ID"),
  plans: { core_29: envVar(env, "PLAN_CORE"), pro_40: envVar(env, "PLAN_PRO") } as Record<PlanId, string>,
});
export const paypalHasKeys = (env: PaypalEnv) => { const c = paypalCfg(env); return !!(c.clientId && c.clientSecret); };
export const paypalEnabled = (env: PaypalEnv) => { const c = paypalCfg(env); return paypalHasKeys(env) && !!(c.plans.core_29 && c.plans.pro_40); };
const apiBase = (env: PaypalEnv) => (env === "production" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com");
/** Where the customer manages their automatic payments (card / PayPal balance used for the subscription). */
export const paypalAutopayUrl = (env: PaypalEnv) => (env === "production" ? "https://www.paypal.com/myaccount/autopay/" : "https://www.sandbox.paypal.com/myaccount/autopay/");

export type Provider = "paypal" | null;
/** Online checkout for a company in this environment: PayPal once it's set up, otherwise none (offline / dev billing). */
export const providerFor = (env: PaypalEnv): Provider => (paypalEnabled(env) ? "paypal" : null);

/** Sandbox (test payments) or production (real payments) for one company. Live by default. */
export async function paypalEnvFor(orgId: string): Promise<PaypalEnv> {
  const o = await db("organizations").where({ id: orgId }).first("paddle_sandbox");
  return o?.paddle_sandbox ? "sandbox" : "production";
}
/** Email domains whose sign-ups start in sandbox (optional). */
export const sandboxEmailDomains = () =>
  String(process.env.PAYPAL_SANDBOX_EMAIL_DOMAINS ?? "").split(",").map(d => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
/** Should a NEW company start in sandbox? Only for those email domains — every other company starts live. */
export const newCompanySandbox = (email?: string | null) => { const d = String(email || "").toLowerCase().split("@")[1]; return !!d && sandboxEmailDomains().includes(d); };

export const topupAmounts = (): number[] =>
  String(process.env.PAYPAL_TOPUP_AMOUNTS || "10,25,50").split(",").map(x => Number(x.trim())).filter(n => Number.isFinite(n) && n >= 1 && n <= 1000);
export const topupPackId = (amountUsd: number) => `paypal:${amountUsd}`;
const feeEstimateCents = (cents: number) =>
  Math.round(cents * (Number(process.env.PAYPAL_FEE_PERCENT ?? 3.49) / 100) + Number(process.env.PAYPAL_FEE_FIXED_USD ?? 0.49) * 100);
/** Wallet credit (micros) for a top-up: what we actually received, minus the service markup. */
export function paypalTopupCreditMicros(paidCents: number, netCents?: number | null) {
  const net = netCents != null && Number.isFinite(netCents) ? netCents : Math.max(0, paidCents - feeEstimateCents(paidCents));
  return Math.floor(((net / 100) / (1 + walletCfg().markupPercent / 100)) * MICROS);
}

// ── API client ──────────────────────────────────────────────────────────────
const tokens = new Map<PaypalEnv, { token: string; until: number }>();
async function accessToken(env: PaypalEnv): Promise<string> {
  const hit = tokens.get(env); if (hit && hit.until > Date.now() + 60_000) return hit.token;
  const c = paypalCfg(env);
  const r = await fetch(apiBase(env) + "/v1/oauth2/token", {
    method: "POST", body: "grant_type=client_credentials", signal: AbortSignal.timeout(20_000),
    headers: { Authorization: "Basic " + Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" },
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`paypal_${r.status}: ${j.error_description || j.error || "couldn't sign in to PayPal — check the client id / secret"}`);
  tokens.set(env, { token: j.access_token, until: Date.now() + Number(j.expires_in || 300) * 1000 });
  return j.access_token;
}

/** Minimal PayPal REST client. Throws `paypal_<status>: <message>`. `rawBody` sends a pre-built JSON string. */
export async function paypal<T = any>(env: PaypalEnv, method: string, path: string, body?: unknown, opts: { rawBody?: string; requestId?: string } = {}): Promise<T> {
  const r = await fetch(apiBase(env) + path, {
    method, signal: AbortSignal.timeout(25_000),
    headers: { Authorization: `Bearer ${await accessToken(env)}`, "Content-Type": "application/json", Prefer: "return=representation",
      ...(opts.requestId ? { "PayPal-Request-Id": opts.requestId } : {}) },
    body: opts.rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  if (r.status === 204) return {} as T;
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const d = j?.details?.[0];
    throw new Error(`paypal_${r.status}: ${d?.description || d?.issue || j?.message || j?.error_description || r.statusText}`);
  }
  return j as T;
}
export const linkOf = (o: any, ...rels: string[]) => (o?.links || []).find((l: any) => rels.includes(l.rel))?.href as string | undefined;

/** Plan for a PayPal plan id (either environment). */
export const planForPaypalPlan = (planId?: string | null): PlanId | null => {
  if (!planId) return null;
  for (const env of PAYPAL_ENVS) { const p = paypalCfg(env).plans; const hit = (Object.keys(p) as PlanId[]).find(k => p[k] === planId); if (hit) return hit; }
  return null;
};

// ── Webhook signature ───────────────────────────────────────────────────────
/**
 * Ask PayPal whether this webhook delivery is genuine. The raw body is embedded as-is (re-serialising the JSON can
 * change it and fail verification). Tries every environment that has a webhook id.
 */
export async function verifyPaypalWebhook(raw: Buffer, h: (name: string) => string | undefined): Promise<PaypalEnv | null> {
  const headers = { auth_algo: h("paypal-auth-algo"), cert_url: h("paypal-cert-url"), transmission_id: h("paypal-transmission-id"),
    transmission_sig: h("paypal-transmission-sig"), transmission_time: h("paypal-transmission-time") };
  if (Object.values(headers).some(v => !v)) return null;
  for (const env of PAYPAL_ENVS) {
    const c = paypalCfg(env); if (!c.webhookId || !paypalHasKeys(env)) continue;
    const rawBody = `{${Object.entries(headers).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")},"webhook_id":${JSON.stringify(c.webhookId)},"webhook_event":${raw.toString("utf8")}}`;
    try { const r = await paypal<any>(env, "POST", "/v1/notifications/verify-webhook-signature", undefined, { rawBody }); if (r.verification_status === "SUCCESS") return env; }
    catch (e) { console.warn(`[paypal] verify (${env}):`, (e as Error).message); }
  }
  return null;
}

// ── Applying PayPal state to our records ────────────────────────────────────
export type PendingChange = { url: string; planId: PlanId; quantity: number; at: string };
export const pendingOf = (sub: any): PendingChange | null => { try { return sub?.paypal_pending ? JSON.parse(sub.paypal_pending) : null; } catch { return null; } };
const STATUS: Record<string, string> = { ACTIVE: "active", SUSPENDED: "past_due", CANCELLED: "canceled", EXPIRED: "canceled" };
const event = (orgId: string, type: string, externalId: string | null, extra: Record<string, unknown> = {}) =>
  db("billing_events").insert({ id: newId(), organization_id: orgId, type, external_id: externalId, ...extra });

/**
 * Copy a PayPal subscription onto the workspace's subscription row. Only ACTIVE/SUSPENDED/CANCELLED/EXPIRED matter
 * (APPROVAL_PENDING / APPROVED = checkout not finished). Never lets an old, ended subscription overwrite the current one.
 */
export async function applyPaypalSubscription(orgId: string, s: any, externalId?: string): Promise<string> {
  const status = STATUS[s?.status];
  if (!status) return `ignored: subscription ${s?.status}`;
  const before = await db("subscriptions").where({ organization_id: orgId }).first();
  if (before?.paypal_subscription_id && before.paypal_subscription_id !== s.id && status === "canceled") return "ignored: an older subscription ended";
  const plan = planForPaypalPlan(s.plan_id);
  const next = s.billing_info?.next_billing_time ? new Date(s.billing_info.next_billing_time) : null;
  // Cancelled: no next billing time any more — access continues until the end of the period already paid for.
  const lastPaid = s.billing_info?.last_payment?.time ? new Date(s.billing_info.last_payment.time) : null;
  const paidUntil = lastPaid ? new Date(lastPaid.getFullYear(), lastPaid.getMonth() + 1, lastPaid.getDate(), lastPaid.getHours(), lastPaid.getMinutes()) : null;
  const periodEnd = status === "canceled"
    ? (before?.paypal_subscription_id === s.id && before?.current_period_end ? new Date(before.current_period_end) : paidUntil || new Date())
    : next || before?.current_period_end || null;
  const patch: any = {
    billing_provider: "paypal", paypal_subscription_id: s.id, paypal_plan_id: s.plan_id || before?.paypal_plan_id,
    paypal_payer_email: s.subscriber?.email_address || before?.paypal_payer_email || null,
    status, current_period_end: periodEnd, cancel_at_period_end: status === "canceled", updated_at: new Date(),
  };
  // A pending plan / seat change is settled once PayPal reports it applied (or the subscription stopped).
  const pending = pendingOf(before);
  if (pending && (status !== "active" || (planForPaypalPlan(s.plan_id) === pending.planId && Number(s.quantity || 1) === pending.quantity))) patch.paypal_pending = null;
  if (plan) patch.plan_id = plan;
  await db("subscriptions").where({ organization_id: orgId }).update(patch);
  const ext = externalId || s.id;
  if (status === "active" || status === "past_due") {
    await import("./trialGuard").then(m => m.markOrgPaid(orgId));
    await db("organizations").where({ id: orgId }).update({ trial_blocked_at: null, trial_blocked_reason: null }).catch(() => {});
  }
  if (before?.paypal_subscription_id !== s.id && status === "active") await event(orgId, "subscribed", ext, { to_plan: plan, status: "active" });
  else if (before?.paypal_subscription_id === s.id) {
    if (plan && before.plan_id && plan !== before.plan_id) await event(orgId, "plan_changed", ext, { from_plan: before.plan_id, to_plan: plan, amount_cents: PLANS[plan].priceUsd * 100 });
    if (before.status !== "canceled" && status === "canceled") await event(orgId, "canceled", ext, { from_plan: before.plan_id });
    if (before.status !== "past_due" && status === "past_due") await event(orgId, "payment_failed", ext, { to_plan: plan, status: "past_due" });
  }
  return `subscription ${s.status} (${plan || s.plan_id})`;
}

/** Credit the AI wallet for a completed PayPal capture of a top-up order. Idempotent on the capture id. */
/**
 * Save every completed payment of a PayPal subscription into billing history (idempotent on PayPal's transaction id).
 * Billing history must not depend on webhooks arriving: this runs on confirm, on subscription webhooks and from the
 * Billing page when a payment looks missing.
 */
export async function syncPaypalPayments(env: PaypalEnv, orgId: string, subscriptionId: string): Promise<number> {
  const end = new Date(); const start = new Date(end.getTime() - 400 * 86400_000);
  const r = await paypal<any>(env, "GET", `/v1/billing/subscriptions/${subscriptionId}/transactions?start_time=${start.toISOString()}&end_time=${end.toISOString()}`);
  const sub = await db("subscriptions").where({ organization_id: orgId }).first("plan_id");
  let added = 0;
  for (const t of r.transactions || []) {
    if (t.status !== "COMPLETED" || !t.id) continue;
    if (await db("billing_events").where({ organization_id: orgId, type: "invoice_paid", external_id: t.id }).first()) continue;
    const gross = t.amount_with_breakdown?.gross_amount;
    await db("billing_events").insert({ id: newId(), organization_id: orgId, type: "invoice_paid", external_id: t.id, status: "paid",
      to_plan: sub?.plan_id || null, amount_cents: gross?.value != null ? Math.round(Number(gross.value) * 100) : null,
      currency: String(gross?.currency_code || "USD").toLowerCase(), invoice_number: t.id, ...(t.time ? { created_at: new Date(t.time) } : {}) });
    added++;
  }
  return added;
}

export async function creditTopupCapture(orgId: string, capture: any): Promise<string> {
  if (capture?.status !== "COMPLETED") return `ignored: capture ${capture?.status}`;
  const amt = capture.amount || {}; if (String(amt.currency_code || "USD").toUpperCase() !== "USD") return "ignored: not USD";
  const paidCents = Math.round(Number(amt.value) * 100);
  const br = capture.seller_receivable_breakdown || {};
  const netCents = br.net_amount?.currency_code === "USD" ? Math.round(Number(br.net_amount.value) * 100) : null;
  const feeCents = br.paypal_fee?.currency_code === "USD" ? Math.round(Number(br.paypal_fee.value) * 100) : undefined;
  const credit = paypalTopupCreditMicros(paidCents, netCents);
  const after = await walletPost(orgId, { type: "topup", amountMicros: credit, refType: "paypal_capture", refId: capture.id, paidCents, feeCents,
    description: `Top-up $${(paidCents / 100).toFixed(paidCents % 100 ? 2 : 0)} (PayPal)` });
  if (after === null) return "duplicate top-up";
  await event(orgId, "wallet_topup", capture.id, { status: "paid", amount_cents: paidCents, currency: "usd" });
  return `wallet +$${usd(credit).toFixed(4)} (balance $${usd(after).toFixed(4)})`;
}

/** Whose is this webhook resource? custom_id (set by us at checkout) or a known subscription id. */
async function orgFor(resource: any): Promise<string | null> {
  const custom = String(resource?.custom_id || resource?.custom || "").replace(/^topup:/, "");
  if (custom && await db("organizations").where({ id: custom }).first("id")) return custom;
  const subId = resource?.billing_agreement_id || (String(resource?.id || "").startsWith("I-") ? resource.id : null);
  if (subId) { const s = await db("subscriptions").where({ paypal_subscription_id: subId }).first("organization_id"); if (s) return s.organization_id; }
  return null;
}

/** Apply one verified PayPal webhook event. Idempotent on the event id. */
export async function handlePaypalEvent(env: PaypalEnv, evt: any): Promise<string> {
  const id = evt?.id; const type = String(evt?.event_type || ""); const r = evt?.resource || {};
  if (!id || !type) return "ignored: malformed";
  if (await db("webhook_events").where({ id }).first()) return "duplicate";
  const orgId = await orgFor(r);
  await db("webhook_events").insert({ id, provider: "paypal", type, organization_id: orgId });
  if (!orgId) return `ignored: no organization for ${type}`;

  if (type.startsWith("BILLING.SUBSCRIPTION.")) {
    // Re-read the subscription: the webhook copy can be older than the current state.
    const fresh = await paypal<any>(env, "GET", `/v1/billing/subscriptions/${r.id}`).catch(() => r);
    if (type === "BILLING.SUBSCRIPTION.PAYMENT.FAILED")
      await event(orgId, "payment_failed", id, { status: "failed", to_plan: planForPaypalPlan(fresh.plan_id) });
    const applied = await applyPaypalSubscription(orgId, fresh, id);
    await syncPaypalPayments(env, orgId, r.id).catch(e => console.warn("[paypal] payment sync:", e.message));
    return applied;
  }
  if (type === "PAYMENT.SALE.COMPLETED" && r.billing_agreement_id) {
    // A subscription payment (first month or a renewal).
    const cents = Math.round(Number(r.amount?.total || 0) * 100);
    const s = await paypal<any>(env, "GET", `/v1/billing/subscriptions/${r.billing_agreement_id}`).catch(() => null);
    if (s) await applyPaypalSubscription(orgId, s, id);
    if (!await db("billing_events").where({ organization_id: orgId, type: "invoice_paid", external_id: r.id }).first())
      await event(orgId, "invoice_paid", r.id, { status: "paid", to_plan: planForPaypalPlan(s?.plan_id), amount_cents: cents || null,
        currency: String(r.amount?.currency || "USD").toLowerCase(), invoice_number: r.id });
    return `payment ${r.id} received`;
  }
  if (type === "PAYMENT.SALE.REFUNDED" || type === "PAYMENT.SALE.REVERSED" || type === "PAYMENT.CAPTURE.REFUNDED" || type === "PAYMENT.CAPTURE.REVERSED") {
    const amount = r.amount?.total ?? r.amount?.value;
    await event(orgId, "refunded", r.id, { status: "refunded", amount_cents: amount != null ? Math.round(Number(amount) * 100) : null, currency: "usd" });
    return `refund ${r.id}`;
  }
  if (type === "PAYMENT.CAPTURE.COMPLETED" && String(r.custom_id || "").startsWith("topup:")) return creditTopupCapture(orgId, r);
  return `ignored: ${type}`;
}
