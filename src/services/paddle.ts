import crypto from "crypto";
import { db, newId } from "../lib/db";
import { PLANS, PlanId } from "../shared";
import { post as walletPost, topupCreditMicros, usd } from "./wallet";

/**
 * Paddle Billing (merchant of record) — monthly subscriptions for the Core / Pro plans + AI-wallet top-ups.
 *
 * Two Paddle environments side by side, chosen PER COMPANY (organizations.paddle_sandbox):
 *   sandbox    → test companies: created / switched to Test mode by the superadmin (optionally: sign-ups from PADDLE_SANDBOX_EMAIL_DOMAINS)
 *   production → everyone else
 * Each environment is inert until its keys are set — that company's billing then runs in offline mode.
 *
 * Env (per environment: PADDLE_SANDBOX_<KEY> and PADDLE_LIVE_<KEY>):
 *   API_KEY, CLIENT_TOKEN, WEBHOOK_SECRET, PRICE_CORE, PRICE_PRO, TOPUP_PRICES (pri_a:10,pri_b:25)
 * Older single-set config still works: PADDLE_<KEY> applies to the environment named by PADDLE_ENV (sandbox|production).
 *   PADDLE_SANDBOX_EMAIL_DOMAINS=   optional; empty (default) = no sign-up is ever put on sandbox automatically
 */
export type PaddleEnv = "sandbox" | "production";
export const PADDLE_ENVS: PaddleEnv[] = ["sandbox", "production"];
const legacyEnv = (): PaddleEnv => (process.env.PADDLE_ENV === "production" ? "production" : "sandbox");
const envVar = (env: PaddleEnv, key: string) =>
  process.env[`PADDLE_${env === "sandbox" ? "SANDBOX" : "LIVE"}_${key}`] || (legacyEnv() === env ? process.env[`PADDLE_${key}`] || "" : "");

export const paddleCfg = (env: PaddleEnv) => ({
  env, apiKey: envVar(env, "API_KEY"), clientToken: envVar(env, "CLIENT_TOKEN"), webhookSecret: envVar(env, "WEBHOOK_SECRET"),
  prices: { core_29: envVar(env, "PRICE_CORE"), pro_40: envVar(env, "PRICE_PRO") } as Record<PlanId, string>,
});
/** AI-wallet top-up packs: one-time Paddle prices -> USD amount. */
export const topupPacks = (env: PaddleEnv): { priceId: string; amountUsd: number }[] =>
  String(envVar(env, "TOPUP_PRICES")).split(",").map(x => x.trim()).filter(Boolean)
    .map(x => { const [priceId, amt] = x.split(":"); return { priceId: (priceId || "").trim(), amountUsd: Number(amt) }; })
    .filter(p => p.priceId && Number.isFinite(p.amountUsd) && p.amountUsd > 0);
export const paddleEnabled = (env: PaddleEnv) => { const c = paddleCfg(env); return !!(c.apiKey && c.clientToken && c.prices.core_29 && c.prices.pro_40); };
const apiBase = (env: PaddleEnv) => (env === "production" ? "https://api.paddle.com" : "https://sandbox-api.paddle.com");

/** Email domains whose sign-ups are test companies (Paddle sandbox). */
export const sandboxEmailDomains = () =>
  String(process.env.PADDLE_SANDBOX_EMAIL_DOMAINS ?? "").split(",").map(d => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
export const isSandboxEmail = (email?: string | null) => { const d = String(email || "").toLowerCase().split("@")[1]; return !!d && sandboxEmailDomains().includes(d); };
/** Should a NEW company pay through sandbox (test mode)? Only for sandbox email domains — every other company starts on
 *  live billing. The superadmin switches single companies to test mode (Superadmin → company → Test mode). */
export const newCompanySandbox = (email?: string | null) => isSandboxEmail(email);
/** Which environment (sandbox = test mode, production = live) a company pays through — used for PayPal and Paddle. */
export async function paddleEnvFor(orgId: string): Promise<PaddleEnv> {
  const o = await db("organizations").where({ id: orgId }).first("paddle_sandbox");
  return o?.paddle_sandbox ? "sandbox" : "production";
}

/** Plan for a Paddle price id (either environment). */
export const planForPrice = (priceId?: string | null): PlanId | null => {
  if (!priceId) return null;
  for (const env of PADDLE_ENVS) { const p = paddleCfg(env).prices; const hit = (Object.keys(p) as PlanId[]).find(k => p[k] === priceId); if (hit) return hit; }
  return null;
};
const anyTopupPack = (priceId?: string | null) => PADDLE_ENVS.flatMap(topupPacks).find(p => p.priceId === priceId);

/** Minimal Paddle API client. Throws `paddle_<status>: <detail>` on errors. */
export async function paddle<T = any>(env: PaddleEnv, method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(apiBase(env) + path, {
    method, headers: { Authorization: `Bearer ${paddleCfg(env).apiKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`paddle_${r.status}: ${j?.error?.detail || j?.error?.code || r.statusText}`);
  return j.data as T;
}

/** GET a Paddle list endpoint and follow its pagination (meta.pagination.next), up to maxPages pages. */
export async function paddleList<T = any>(env: PaddleEnv, path: string, maxPages = 10): Promise<T[]> {
  const out: T[] = []; let url: string | null = apiBase(env) + path;
  for (let page = 0; url && page < maxPages; page++) {
    const r: Response = await fetch(url, { headers: { Authorization: `Bearer ${paddleCfg(env).apiKey}` }, signal: AbortSignal.timeout(20_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`paddle_${r.status}: ${j?.error?.detail || j?.error?.code || r.statusText}`);
    out.push(...(j.data || []));
    url = j.meta?.pagination?.has_more ? j.meta.pagination.next : null;
  }
  return out;
}

/** Verify `Paddle-Signature: ts=…;h1=…` — HMAC-SHA256 over `${ts}:${rawBody}` with the webhook secret. */
export function verifyPaddleSignature(rawBody: Buffer, header: string | undefined, secret: string, toleranceSec = 300): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(";").map(kv => { const i = kv.indexOf("="); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]; }));
  const ts = parts.ts; const sigs = header.split(";").filter(kv => kv.trim().startsWith("h1=")).map(kv => kv.trim().slice(3));
  if (!ts || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSec) return false; // replay protection
  const expected = crypto.createHmac("sha256", secret).update(`${ts}:`).update(rawBody).digest("hex");
  return sigs.some(s => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

const STATUS: Record<string, string> = { active: "active", trialing: "trialing", past_due: "past_due", paused: "paused", canceled: "canceled" };

/** Find the org a Paddle object belongs to: custom_data from checkout first, then known subscription / customer ids. */
async function orgFor(data: any): Promise<string | null> {
  const fromCustom = data?.custom_data?.organization_id;
  if (fromCustom && await db("organizations").where({ id: fromCustom }).first()) return fromCustom;
  const subId = data?.subscription_id || (String(data?.id || "").startsWith("sub_") ? data.id : null);
  if (subId) { const s = await db("subscriptions").where({ paddle_subscription_id: subId }).first(); if (s) return s.organization_id; }
  if (data?.customer_id) { const s = await db("subscriptions").where({ paddle_customer_id: data.customer_id }).first(); if (s) return s.organization_id; }
  return null;
}

const isTopup = (data: any) => data?.custom_data?.kind === "wallet_topup" || !!anyTopupPack(data?.items?.[0]?.price?.id);

/** Apply one Paddle webhook event. Idempotent on event_id. Returns what happened (for logs/tests). */
export async function handlePaddleEvent(evt: any): Promise<string> {
  const id = evt?.event_id; const type = evt?.event_type; const data = evt?.data || {};
  if (!id || !type) return "ignored: malformed";
  if (await db("webhook_events").where({ id }).first()) return "duplicate";
  const orgId = await orgFor(data);
  await db("webhook_events").insert({ id, provider: "paddle", type, organization_id: orgId });
  if (!orgId) return `ignored: no organization for ${type}`;

  if (type.startsWith("subscription.")) {
    const priceId = data.items?.[0]?.price?.id || null;
    const plan = planForPrice(priceId);
    const before = await db("subscriptions").where({ organization_id: orgId }).first();
    const patch: any = {
      billing_provider: "paddle", paddle_subscription_id: data.id, paddle_customer_id: data.customer_id || before?.paddle_customer_id,
      paddle_price_id: priceId, status: STATUS[data.status] || data.status || before?.status,
      current_period_end: data.current_billing_period?.ends_at ? new Date(data.current_billing_period.ends_at) : (data.canceled_at ? new Date(data.canceled_at) : before?.current_period_end),
      cancel_at_period_end: data.scheduled_change?.action === "cancel", updated_at: new Date(),
    };
    if (plan) patch.plan_id = plan;
    await db("subscriptions").where({ organization_id: orgId }).update(patch);
    // Paying: this workspace's numbers no longer count as unpaid trials, and any early trial end is moot.
    if (patch.paddle_subscription_id) {
      await import("./trialGuard").then(m => m.markOrgPaid(orgId));
      await db("organizations").where({ id: orgId }).update({ trial_blocked_at: null, trial_blocked_reason: null }).catch(() => {});
    }
    const ev = (t: string, extra: Record<string, unknown> = {}) => db("billing_events").insert({ id: newId(), organization_id: orgId, type: t, external_id: id, ...extra });
    if (type === "subscription.created" || type === "subscription.activated") await ev("subscribed", { to_plan: plan, status: data.status });
    else if (type === "subscription.canceled") await ev("canceled", { from_plan: before?.plan_id });
    else if (type === "subscription.past_due") await ev("payment_failed", { to_plan: plan, status: "past_due" });
    else if (type === "subscription.updated") {
      // One update can carry several changes (e.g. resume + switch plan) — record each.
      if (plan && before?.plan_id && plan !== before.plan_id) await ev("plan_changed", { from_plan: before.plan_id, to_plan: plan, amount_cents: PLANS[plan].priceUsd * 100 });
      if (!before?.cancel_at_period_end && patch.cancel_at_period_end) await ev("cancel_scheduled", { from_plan: plan || before?.plan_id });
      if (before?.cancel_at_period_end && !patch.cancel_at_period_end) await ev("resumed", { to_plan: plan || before?.plan_id });
    }
    return `subscription ${data.status} (${plan || priceId})`;
  }

  if (type === "transaction.completed" && isTopup(data)) {
    // AI wallet top-up: credit what we actually received after Paddle's fee, minus the markup (default 1%).
    const t = data.details?.totals || {}; const payout = data.details?.payout_totals || {};
    const cur = String(payout.currency_code || t.currency_code || data.currency_code || "USD").toUpperCase();
    const payoutUsd = String(payout.currency_code || "USD").toUpperCase() === "USD";
    const earnings = payout.earnings != null && payoutUsd ? Number(payout.earnings) : (t.earnings != null && cur === "USD" ? Number(t.earnings) : null);
    const paidCents = Number(t.grand_total ?? t.total ?? 0);
    const preTaxCents = paidCents - Number(t.tax || 0);
    const pack = anyTopupPack(data.items?.[0]?.price?.id);
    // No USD earnings figure (e.g. paid in another currency) -> estimate from the pack's USD price.
    const basisCents = cur === "USD" ? preTaxCents : Math.round((pack?.amountUsd || 0) * 100);
    const credit = topupCreditMicros(basisCents, earnings);
    const label = pack ? "Top-up $" + pack.amountUsd : "Top-up";
    const after = await walletPost(orgId, { type: "topup", amountMicros: credit, refType: "paddle_txn", refId: data.id, paidCents,
      feeCents: t.fee != null ? Number(t.fee) : undefined, description: label });
    if (after === null) return "duplicate top-up";
    await db("billing_events").insert({ id: newId(), organization_id: orgId, type: "wallet_topup", external_id: data.id,
      invoice_number: data.invoice_number || null, status: "paid", amount_cents: paidCents, currency: cur.toLowerCase() });
    return "wallet +$" + usd(credit).toFixed(4) + " (balance $" + usd(after).toFixed(4) + ")";
  }

  if (type === "transaction.completed") {
    const totals = data.details?.totals || {};
    await db("subscriptions").where({ organization_id: orgId }).update({ billing_provider: "paddle", paddle_customer_id: data.customer_id, updated_at: new Date() });
    await db("billing_events").insert({
      id: newId(), organization_id: orgId, type: "invoice_paid", external_id: data.id, invoice_number: data.invoice_number || null, status: "paid",
      to_plan: planForPrice(data.items?.[0]?.price?.id), amount_cents: totals.grand_total != null ? Number(totals.grand_total) : null,
      currency: String(data.currency_code || "USD").toLowerCase(),
    });
    return `invoice ${data.invoice_number || data.id} paid`;
  }
  if (type === "transaction.payment_failed") {
    await db("billing_events").insert({ id: newId(), organization_id: orgId, type: "payment_failed", external_id: data.id, status: "failed" });
    return "payment failed";
  }
  return `ignored: ${type}`;
}
