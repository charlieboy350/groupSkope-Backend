import { Router, Request, Response } from "express";
import { PLANS, PLAN_LIST, PlanId } from "../shared";
import { db, newId } from "../lib/db";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { balanceMicros, canSpend, usd, walletCfg, post as walletPost, MICROS } from "../services/wallet";
import { aiLive, aiProviderLabel } from "../services/ai/AiAgent";
import { seatCount } from "../services/seats";
import { getEntitlements } from "../services/access";
import { syncPaypalPayments, providerFor, paypal, paypalCfg, paypalAutopayUrl, linkOf, applyPaypalSubscription, creditTopupCapture, verifyPaypalWebhook,
  handlePaypalEvent, topupAmounts, topupPackId, paypalTopupCreditMicros, pendingOf, paypalEnvFor, PaypalEnv } from "../services/paypal";
import { appUrl } from "../services/mailer";

/**
 * Billing: Core / Pro per user per month and AI-wallet top-ups, paid through PayPal (Nerdstech.Co LLC is the seller).
 * Without PayPal keys for a company's environment, billing runs offline (local development only: plan changes are
 * recorded, nobody is charged; refused on the production server).
 */
export const billingRouter = Router();
billingRouter.get("/plans", (_req, res) => res.json(PLAN_LIST));
billingRouter.use(requireAuth);

const canManage = (req: AuthRequest) => ["OWNER", "PLATFORM_ADMIN"].includes(req.user!.role);
const sub = (orgId: string) => db("subscriptions").where({ organization_id: orgId }).first();
const event = (req: AuthRequest, type: string, extra: Record<string, unknown> = {}) =>
  db("billing_events").insert({ id: newId(), organization_id: req.user!.organizationId, user_id: req.user!.id, type, ...extra });
// error carries PayPal's own message (the frontend shows `error`).
const paypalError = (res: Response, e: any) => res.status(502).json({ error: "PayPal: " + String(e?.message || e).replace(/^paypal_\d+:\s*/, ""), code: "paypal_error" });
/** A running PayPal subscription (not ended) for this workspace? */
const hasPaypalSub = (s: any) => !!s?.paypal_subscription_id && s.status !== "canceled";
const hasAnySub = (s: any) => !!s?.paypal_subscription_id;
const offlineRefused = (res: Response) => res.status(503).json({ error: "Online payments aren't available yet — try again soon.", code: "payments_unavailable" });

billingRouter.get("/subscription", async (req: AuthRequest, res) => {
  const s = await sub(req.user!.organizationId); res.json(s && { ...s, planId: s.plan_id }); });

/** Everything the Billing tab needs: subscription, plan, usage, history and the checkout config. */
billingRouter.get("/overview", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paypalEnvFor(o); const s = await sub(o);
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const count = async (q: any) => Number((await q.count("* as c").first())?.c || 0);
  const [selectedGroups, messagesThisMonth, campaignsThisMonth, seats, events] = await Promise.all([
    count(db("wa_groups").where({ organization_id: o, selected: true, kind: "group" })),
    count(db("messages").where({ organization_id: o }).where("created_at", ">=", monthStart)),
    count(db("campaigns").where({ organization_id: o }).where("created_at", ">=", monthStart)),
    count(db("users").where({ organization_id: o })),
    db("billing_events").where({ "billing_events.organization_id": o }).leftJoin("users", "billing_events.user_id", "users.id")
      .select("billing_events.*", "users.name as user_name").orderBy("billing_events.created_at", "desc").limit(50),
  ]);
  // Self-heal billing history: an active PayPal subscription with no payment saved in the last 35 days → pull them from PayPal.
  if (s?.paypal_subscription_id && s.status !== "canceled" && !events.some((e: any) => e.type === "invoice_paid" && new Date(e.created_at).getTime() > Date.now() - 35 * 86400_000)) {
    const added = await syncPaypalPayments(env, o, s.paypal_subscription_id).catch(e => { console.warn("[paypal] payment sync:", e.message); return 0; });
    if (added) events.splice(0, events.length, ...await db("billing_events").where({ "billing_events.organization_id": o }).leftJoin("users", "billing_events.user_id", "users.id")
      .select("billing_events.*", "users.name as user_name").orderBy("billing_events.created_at", "desc").limit(50));
  }
  const provider = providerFor(env); const pending = pendingOf(s);
  res.json({ provider,
    organizationId: o, entitlements: await getEntitlements(o),
    subscription: s && { planId: s.plan_id, status: s.status, currentPeriodEnd: s.current_period_end, cancelAtPeriodEnd: !!s.cancel_at_period_end,
      provider: s.billing_provider || null, hasSubscription: hasAnySub(s),
      paypalPayerEmail: s.paypal_payer_email || null, pendingApprovalUrl: pending?.url || null, pendingChange: pending ? { planId: pending.planId, quantity: pending.quantity } : null },
    plan: PLANS[(s?.plan_id || "core_29") as PlanId], seats: await seatCount(o),
    usage: { selectedGroups, messagesThisMonth, campaignsThisMonth, seats },
    events, canManage: canManage(req),
    // clientId is public (it loads PayPal's buttons in the browser); the secret never leaves the server.
    paypal: provider ? { enabled: true, environment: env, autopayUrl: paypalAutopayUrl(env), clientId: paypalCfg(env).clientId } : { enabled: false },
    wallet: await walletSummary(o, env),
  });
});

/** AI wallet block for the Billing tab. Credit estimates use the configured PayPal fee; the real credit uses PayPal's reported fee. */
async function walletSummary(o: string, env: PaypalEnv) {
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const [bal, spent, txs] = await Promise.all([
    balanceMicros(o),
    db("wallet_transactions").where({ organization_id: o, type: "usage" }).where("created_at", ">=", monthStart).sum<{ s: string }[]>("amount_micros as s"),
    db("wallet_transactions").where({ organization_id: o }).orderBy("created_at", "desc").limit(25),
  ]);
  const c = walletCfg(); const online = !!providerFor(env);
  return {
    balanceUsd: usd(bal), canSpend: await canSpend(o), spentThisMonthUsd: usd(-Number((spent as any)[0]?.s || 0)),
    markupPercent: c.markupPercent, aiLive: aiLive(), aiProvider: aiProviderLabel(),
    packs: online ? topupAmounts().map(a => ({ priceId: topupPackId(a), amountUsd: a, estCreditUsd: Math.floor(usd(paypalTopupCreditMicros(a * 100)) * 100) / 100 })) : [],
    devCredit: !online && process.env.NODE_ENV !== "production",
    transactions: txs.map((t: any) => ({ id: t.id, type: t.type, feature: t.feature, description: t.description, model: t.model,
      amountUsd: usd(Number(t.amount_micros)), balanceAfterUsd: usd(Number(t.balance_after_micros)), createdAt: t.created_at,
      tokens: t.input_tokens != null ? { input: t.input_tokens, output: t.output_tokens, cacheRead: t.cache_read_tokens, cacheWrite: t.cache_write_tokens } : null,
      audioSeconds: t.audio_seconds != null ? Number(t.audio_seconds) : null })),
  };
}

/** Development only (no PayPal keys, not production): add test credit so the AI robot can be tried. */
billingRouter.post("/wallet/dev-credit", async (req: AuthRequest, res) => {
  const env = await paypalEnvFor(req.user!.organizationId);
  if (providerFor(env) || process.env.NODE_ENV === "production") return res.status(403).json({ error: "not_available" });
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can add credit" });
  const after = await walletPost(req.user!.organizationId, { type: "grant", amountMicros: 5 * MICROS, description: "Test credit (development)", userId: req.user!.id });
  res.json({ balanceUsd: usd(after || 0) });
});

/** Change plan. PayPal: no subscription → 409 so the UI opens checkout; otherwise revise (the payer approves in PayPal). */
billingRouter.post("/change-plan", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paypalEnvFor(o);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can change the plan" });
  const planId = req.body?.planId as PlanId;
  if (!PLANS[planId]) return res.status(400).json({ error: "unknown plan" });
  const s = await sub(o);
  if (providerFor(env)) {
    if (!hasPaypalSub(s)) return res.status(409).json({ error: "checkout_required" });
    if (s.plan_id === planId) return res.json({ ok: true });
    // The new price applies from the next billing date.
    try { return res.json(await revisePaypal(env, o, s, planId)); } catch (e) { return paypalError(res, e); }
  }
  // Offline mode (local development only): record the change, nobody is charged.
  if (process.env.NODE_ENV === "production") return offlineRefused(res);
  if (s?.plan_id === planId && !s.cancel_at_period_end) return res.json(s);
  await db("subscriptions").where({ organization_id: o }).update({
    plan_id: planId, status: "active", cancel_at_period_end: false, updated_at: new Date(),
    current_period_end: s?.status === "active" && s.current_period_end ? s.current_period_end : new Date(Date.now() + 30 * 86400_000),
  });
  await event(req, "plan_changed", { from_plan: s?.plan_id || null, to_plan: planId, amount_cents: PLANS[planId].priceUsd * 100 });
  res.json(await sub(o));
});

/** Cancel: PayPal stops future payments now; the workspace keeps access until the end of the period already paid for. */
billingRouter.post("/cancel", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paypalEnvFor(o);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can cancel" });
  const s = await sub(o);
  if (!s || ["trialing", "awaiting_payment"].includes(s.status) && !hasAnySub(s))
    return res.status(409).json({ error: "You're on the free trial — there's no paid plan to cancel. The trial simply ends; nothing is charged.", code: "no_paid_plan" });
  if (hasPaypalSub(s)) {
    try {
      await paypal(env, "POST", `/v1/billing/subscriptions/${s.paypal_subscription_id}/cancel`, { reason: "Cancelled from GroupSkope billing settings" });
      const fresh = await paypal<any>(env, "GET", `/v1/billing/subscriptions/${s.paypal_subscription_id}`);
      await applyPaypalSubscription(o, fresh); // records "Subscription ended" with the access end date
      return res.json({ ok: true });
    } catch (e) { return paypalError(res, e); }
  }
  if (process.env.NODE_ENV === "production") return offlineRefused(res);
  await db("subscriptions").where({ organization_id: o }).update({ cancel_at_period_end: true, updated_at: new Date() });
  await event(req, "cancel_scheduled", { from_plan: s?.plan_id });
  res.json(await sub(o));
});

/** Undo a cancellation. A cancelled PayPal subscription can't be restarted — the UI sends the owner to checkout instead. */
billingRouter.post("/resume", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId;
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can resume" });
  const s = await sub(o);
  if (!s || ["trialing", "awaiting_payment"].includes(s.status) && !hasAnySub(s)) return res.status(409).json({ error: "There's no paid plan to resume.", code: "no_paid_plan" });
  if (hasAnySub(s)) return res.status(409).json({ error: "checkout_required", detail: "Subscribe again through PayPal to continue." });
  if (process.env.NODE_ENV === "production") return offlineRefused(res);
  await db("subscriptions").where({ organization_id: o }).update({ cancel_at_period_end: false, updated_at: new Date() });
  await event(req, "resumed", { to_plan: s?.plan_id });
  res.json(await sub(o));
});

/** Where the payer changes the card / PayPal balance used for the subscription. */
billingRouter.post("/portal", async (req: AuthRequest, res) => {
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can manage billing" });
  res.json({ url: paypalAutopayUrl(await paypalEnvFor(req.user!.organizationId)) });
});

// ── PayPal checkout ──────────────────────────────────────────────────────────
// PayPal's own approval page takes the payment (PayPal account, or card where PayPal offers guest checkout); the
// customer comes back to /billing/checkout and we confirm with PayPal directly. Webhooks keep renewals in sync.
const returnUrl = (q: Record<string, string>) => `${appUrl()}/billing/checkout?${new URLSearchParams(q)}`;
const experience = (q: Record<string, string>, cancel: Record<string, string>, action: string) => ({
  brand_name: "GroupSkope", locale: "en-US", shipping_preference: "NO_SHIPPING", user_action: action,
  return_url: returnUrl(q), cancel_url: returnUrl(cancel) });

/** Plan or seat change on an active PayPal subscription. Returns { approveUrl } when PayPal needs the payer's OK. */
export async function revisePaypal(env: PaypalEnv, orgId: string, s: any, planId: PlanId, quantity?: number) {
  const qty = quantity ?? await seatCount(orgId);
  const r = await paypal<any>(env, "POST", `/v1/billing/subscriptions/${s.paypal_subscription_id}/revise`, {
    plan_id: paypalCfg(env).plans[planId], quantity: String(qty),
    application_context: experience({ paypal: "revised", subscription_id: s.paypal_subscription_id }, { paypal: "cancelled" }, "CONTINUE") });
  const url = linkOf(r, "approve");
  await db("subscriptions").where({ organization_id: orgId }).update({ paypal_pending: url ? JSON.stringify({ url, planId, quantity: qty, at: new Date().toISOString() }) : null, updated_at: new Date() });
  return url ? { approveUrl: url, pending: true } : { ok: true };
}

/** Start a subscription: returns PayPal's approval link. */
billingRouter.post("/paypal/subscribe", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paypalEnvFor(o);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can pay" });
  if (providerFor(env) !== "paypal") return res.status(400).json({ error: "PayPal isn't set up for this workspace yet.", code: "paypal_not_configured" });
  const planId = req.body?.planId as PlanId;
  if (!PLANS[planId] || !paypalCfg(env).plans[planId]) return res.status(400).json({ error: "unknown plan" });
  const s = await sub(o);
  if (hasPaypalSub(s)) return res.status(409).json({ error: "already_subscribed" });
  const user = await db("users").where({ id: req.user!.id }).first();
  try {
    const r = await paypal<any>(env, "POST", "/v1/billing/subscriptions", {
      plan_id: paypalCfg(env).plans[planId], quantity: String(await seatCount(o)), custom_id: o,
      ...(user?.email ? { subscriber: { email_address: user.email } } : {}),
      application_context: experience({ paypal: "subscribed", plan: planId }, { plan: planId, paypal: "cancelled" }, "SUBSCRIBE_NOW"),
    }, { requestId: `sub-${o}-${planId}-${Date.now()}` });
    const url = linkOf(r, "approve"); if (!url) throw new Error("paypal_500: PayPal didn't return an approval link");
    res.json({ subscriptionId: r.id, approveUrl: url });
  } catch (e) { paypalError(res, e); }
});

/** Back from PayPal: confirm the subscription belongs to this workspace and record it (the webhook does the same). */
billingRouter.post("/paypal/confirm", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paypalEnvFor(o);
  const id = String(req.body?.subscriptionId || "");
  if (!/^I-[A-Z0-9]+$/i.test(id)) return res.status(400).json({ error: "invalid subscription id" });
  try {
    const s = await paypal<any>(env, "GET", `/v1/billing/subscriptions/${id}`);
    if (s.custom_id !== o) return res.status(403).json({ error: "This PayPal subscription belongs to another workspace." });
    const result = await applyPaypalSubscription(o, s);
    if (s.status === "ACTIVE") await syncPaypalPayments(env, o, id).catch(e => console.warn("[paypal] payment sync:", e.message));
    res.json({ status: s.status, result, active: s.status === "ACTIVE" });
  } catch (e) { paypalError(res, e); }
});

/** AI-wallet top-up: a one-time PayPal order for one of the configured amounts. */
billingRouter.post("/paypal/topup", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paypalEnvFor(o);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can pay" });
  if (providerFor(env) !== "paypal") return res.status(400).json({ error: "PayPal isn't set up for this workspace yet.", code: "paypal_not_configured" });
  const amount = Number(req.body?.amountUsd);
  if (!topupAmounts().includes(amount)) return res.status(400).json({ error: "unknown top-up" });
  try {
    const r = await paypal<any>(env, "POST", "/v2/checkout/orders", {
      intent: "CAPTURE",
      purchase_units: [{ custom_id: `topup:${o}`, description: "GroupSkope AI wallet top-up", amount: { currency_code: "USD", value: amount.toFixed(2) } }],
      // sdk: PayPal's on-page buttons (PayPal or card) take the payment, so no redirect URLs; otherwise PayPal's own page.
      ...(req.body?.sdk ? {} : { payment_source: { paypal: { experience_context: { ...experience({ paypal: "topup" }, { topup: topupPackId(amount), paypal: "cancelled" }, "PAY_NOW"),
        user_action: "PAY_NOW", payment_method_preference: "IMMEDIATE_PAYMENT_REQUIRED" } } } }),
    }, { requestId: `topup-${o}-${Date.now()}` });
    const url = linkOf(r, "payer-action", "approve"); if (!url && !req.body?.sdk) throw new Error("paypal_500: PayPal didn't return an approval link");
    res.json({ orderId: r.id, approveUrl: url });
  } catch (e) { paypalError(res, e); }
});

/** Back from PayPal for a top-up: capture the order and credit the wallet (once). */
billingRouter.post("/paypal/topup/capture", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paypalEnvFor(o);
  const id = String(req.body?.orderId || "");
  if (!/^[A-Z0-9]{10,30}$/i.test(id)) return res.status(400).json({ error: "invalid order id" });
  try {
    let order = await paypal<any>(env, "GET", `/v2/checkout/orders/${id}`);
    const unit = order.purchase_units?.[0];
    if (unit?.custom_id !== `topup:${o}`) return res.status(403).json({ error: "This payment belongs to another workspace." });
    if (!topupAmounts().includes(Number(unit?.amount?.value))) return res.status(400).json({ error: "unknown top-up amount" });
    if (order.status === "APPROVED") order = await paypal<any>(env, "POST", `/v2/checkout/orders/${id}/capture`, {}, { requestId: `capture-${id}` });
    const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
    if (!capture) return res.status(409).json({ error: order.status === "COMPLETED" ? "Already captured." : "The payment wasn't approved in PayPal.", status: order.status });
    const result = await creditTopupCapture(o, { ...capture, custom_id: `topup:${o}` });
    res.json({ ok: capture.status === "COMPLETED", status: capture.status, result, balanceUsd: usd(await balanceMicros(o)) });
  } catch (e) { paypalError(res, e); }
});

/** PayPal webhook — mounted in index.ts with express.raw() so the exact body can be verified with PayPal. */
export async function paypalWebhook(req: Request, res: Response) {
  const raw = req.body as Buffer;
  if (!Buffer.isBuffer(raw)) return res.status(400).json({ error: "no body" });
  const env = await verifyPaypalWebhook(raw, n => req.header(n));
  if (!env) return res.status(401).json({ error: "invalid signature" });
  let evt: any; try { evt = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "invalid json" }); }
  try { const result = await handlePaypalEvent(env, evt); console.log(`[paypal:${env}] ${evt.event_type} ${evt.id}: ${result}`); res.json({ ok: true }); }
  catch (e: any) { console.error("[paypal] webhook failed", e); res.status(500).json({ error: "processing_failed" }); } // PayPal retries on non-2xx
}
