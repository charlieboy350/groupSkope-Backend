import { Router, Request, Response } from "express";
import { PLANS, PLAN_LIST, PlanId } from "../shared";
import { db, newId } from "../lib/db";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { paddle, paddleCfg, paddleEnabled, verifyPaddleSignature, handlePaddleEvent, topupPacks, paddleEnvFor, PADDLE_ENVS, PaddleEnv } from "../services/paddle";
import { balanceMicros, canSpend, topupCreditMicros, usd, walletCfg, post as walletPost, MICROS } from "../services/wallet";
import { aiLive, aiProviderLabel } from "../services/ai/AiAgent";
import { seatCount } from "../services/seats";
import { getEntitlements } from "../services/access";
import { providerFor, paypal, paypalCfg, paypalAutopayUrl, linkOf, applyPaypalSubscription, creditTopupCapture, verifyPaypalWebhook,
  handlePaypalEvent, topupAmounts, topupPackId, paypalTopupCreditMicros, pendingOf, PaypalEnv } from "../services/paypal";
import { appUrl } from "../services/mailer";

export const billingRouter = Router();
billingRouter.get("/plans", (_req, res) => res.json(PLAN_LIST));
billingRouter.use(requireAuth);

const canManage = (req: AuthRequest) => ["OWNER", "PLATFORM_ADMIN"].includes(req.user!.role);
const sub = (orgId: string) => db("subscriptions").where({ organization_id: orgId }).first();
const event = (req: AuthRequest, type: string, extra: Record<string, unknown> = {}) =>
  db("billing_events").insert({ id: newId(), organization_id: req.user!.organizationId, user_id: req.user!.id, type, ...extra });
// error carries Paddle's own message (the frontend shows `error`), e.g. "Paddle: paddle_400: …".
const paddleError = (res: Response, e: any) => res.status(502).json({ error: "Paddle: " + String(e?.message || e).replace(/^paddle_\d+:\s*/, ""), code: "paddle_error" });
const paypalError = (res: Response, e: any) => res.status(502).json({ error: "PayPal: " + String(e?.message || e).replace(/^paypal_\d+:\s*/, ""), code: "paypal_error" });
/** A live PayPal subscription (not ended) for this workspace? */
const hasPaypalSub = (s: any) => !!s?.paypal_subscription_id && s.billing_provider === "paypal" && s.status !== "canceled";
const hasAnySub = (s: any) => !!(s?.paddle_subscription_id || s?.paypal_subscription_id);

billingRouter.get("/subscription", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId); const s = await sub(req.user!.organizationId); res.json(s && { ...s, planId: s.plan_id }); });

/** Everything the Billing tab needs: subscription, plan, usage, history, and Paddle checkout config. */
billingRouter.get("/overview", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  const o = req.user!.organizationId; const s = await sub(o);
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
  const cfg = paddleCfg(env); const provider = providerFor(env); const enabled = provider === "paddle";
  const pending = pendingOf(s);
  res.json({ provider,
    organizationId: o, entitlements: await getEntitlements(o),
    subscription: s && { planId: s.plan_id, status: s.status, currentPeriodEnd: s.current_period_end, cancelAtPeriodEnd: !!s.cancel_at_period_end,
      provider: s.billing_provider || null, hasPaddleSubscription: !!s.paddle_subscription_id, hasSubscription: hasAnySub(s),
      paypalPayerEmail: s.paypal_payer_email || null, pendingApprovalUrl: pending?.url || null, pendingChange: pending ? { planId: pending.planId, quantity: pending.quantity } : null },
    plan: PLANS[(s?.plan_id || "core_29") as PlanId], seats: await seatCount(o),
    usage: { selectedGroups, messagesThisMonth, campaignsThisMonth, seats },
    events, canManage: canManage(req),
    // Client token + price ids are public by design (Paddle.js needs them in the browser).
    paddle: enabled ? { enabled: true, environment: cfg.env, clientToken: cfg.clientToken, prices: cfg.prices } : { enabled: false },
    paypal: provider === "paypal" ? { enabled: true, environment: env, autopayUrl: paypalAutopayUrl(env) } : { enabled: false },
    wallet: await walletSummary(o, env),
  });
});


/** AI wallet block for the Billing tab. Top-up credit estimates use the configured Paddle fee; the real credit uses Paddle's reported fee. */
async function walletSummary(o: string, env: PaddleEnv) {
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const [bal, spent, txs] = await Promise.all([
    balanceMicros(o),
    db("wallet_transactions").where({ organization_id: o, type: "usage" }).where("created_at", ">=", monthStart).sum<{ s: string }[]>("amount_micros as s"),
    db("wallet_transactions").where({ organization_id: o }).orderBy("created_at", "desc").limit(25),
  ]);
  const c = walletCfg();
  return {
    balanceUsd: usd(bal), canSpend: await canSpend(o), spentThisMonthUsd: usd(-Number((spent as any)[0]?.s || 0)),
    markupPercent: c.markupPercent, aiLive: aiLive(), aiProvider: aiProviderLabel(),
    packs: providerFor(env) === "paypal"
      ? topupAmounts().map(a => ({ priceId: topupPackId(a), amountUsd: a, estCreditUsd: Math.floor(usd(paypalTopupCreditMicros(a * 100)) * 100) / 100 }))
      : topupPacks(env).map(p => ({ ...p, estCreditUsd: Math.floor(usd(topupCreditMicros(p.amountUsd * 100)) * 100) / 100 })),
    devCredit: !providerFor(env) && process.env.NODE_ENV !== "production",
    transactions: txs.map((t: any) => ({ id: t.id, type: t.type, feature: t.feature, description: t.description, model: t.model,
      amountUsd: usd(Number(t.amount_micros)), balanceAfterUsd: usd(Number(t.balance_after_micros)), createdAt: t.created_at,
      tokens: t.input_tokens != null ? { input: t.input_tokens, output: t.output_tokens, cacheRead: t.cache_read_tokens, cacheWrite: t.cache_write_tokens } : null,
      audioSeconds: t.audio_seconds != null ? Number(t.audio_seconds) : null })),
  };
}

/** Development only (no Paddle keys, not production): add test credit so the AI robot can be tried. */
billingRouter.post("/wallet/dev-credit", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (providerFor(env) || process.env.NODE_ENV === "production") return res.status(403).json({ error: "not_available" });
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can add credit" });
  const after = await walletPost(req.user!.organizationId, { type: "grant", amountMicros: 5 * MICROS, description: "Test credit (development)", userId: req.user!.id });
  res.json({ balanceUsd: usd(after || 0) });
});

/** Change plan. Paddle: existing subscription → swap price (prorated now); no subscription → 409 so the UI opens checkout. */
billingRouter.post("/change-plan", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can change the plan" });
  const planId = req.body?.planId as PlanId;
  if (!PLANS[planId]) return res.status(400).json({ error: "unknown plan" });
  const s = await sub(req.user!.organizationId);
  if (providerFor(env) === "paypal") {
    if (!hasPaypalSub(s)) return res.status(409).json({ error: "checkout_required" });
    if (s.plan_id === planId) return res.json({ ok: true });
    // PayPal asks the payer to approve a plan change; the new price applies from the next billing date.
    try { return res.json(await revisePaypal(env, req.user!.organizationId, s, planId)); } catch (e) { return paypalError(res, e); }
  }
  if (paddleEnabled(env)) {
    if (!s?.paddle_subscription_id || s.status === "canceled") return res.status(409).json({ error: "checkout_required", priceId: paddleCfg(env).prices[planId] });
    try {
      await paddle(env, "PATCH", `/subscriptions/${s.paddle_subscription_id}`, { items: [{ price_id: paddleCfg(env).prices[planId], quantity: await seatCount(req.user!.organizationId) }], proration_billing_mode: "prorated_immediately" });
      return res.status(202).json({ pending: true }); // subscription.updated webhook updates our record
    } catch (e) { return paddleError(res, e); }
  }
  // Offline mode (no Paddle keys for this company's environment): record the change locally, nobody is charged.
  // Never on the production server — there it would hand out paid plans for free.
  if (process.env.NODE_ENV === "production") return res.status(503).json({ error: "Online payments aren't available yet — try again soon.", code: "payments_unavailable" });
  if (s?.plan_id === planId && !s.cancel_at_period_end) return res.json(s);
  await db("subscriptions").where({ organization_id: req.user!.organizationId }).update({
    plan_id: planId, status: "active", cancel_at_period_end: false, updated_at: new Date(),
    current_period_end: s?.status === "active" && s.current_period_end ? s.current_period_end : new Date(Date.now() + 30 * 86400_000),
  });
  await event(req, "plan_changed", { from_plan: s?.plan_id || null, to_plan: planId, amount_cents: PLANS[planId].priceUsd * 100 });
  res.json(await sub(req.user!.organizationId));
});

/** Cancel at the end of the current billing period (access continues until then). */
billingRouter.post("/cancel", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can cancel" });
  const s = await sub(req.user!.organizationId);
  if (!s || ["trialing", "awaiting_payment"].includes(s.status) && !hasAnySub(s))
    return res.status(409).json({ error: "You're on the free trial — there's no paid plan to cancel. The trial simply ends; nothing is charged.", code: "no_paid_plan" });
  if (hasPaypalSub(s)) {
    // PayPal stops future payments now; the workspace keeps access until the end of the period already paid for.
    try {
      await paypal(env, "POST", `/v1/billing/subscriptions/${s.paypal_subscription_id}/cancel`, { reason: "Cancelled from GroupSkope billing settings" });
      const fresh = await paypal<any>(env, "GET", `/v1/billing/subscriptions/${s.paypal_subscription_id}`);
      await applyPaypalSubscription(req.user!.organizationId, fresh); // records "Subscription ended" with the access end date
      return res.json({ ok: true });
    } catch (e) { return paypalError(res, e); }
  }
  if (paddleEnabled(env) && s?.paddle_subscription_id) {
    try { await paddle(env, "POST", `/subscriptions/${s.paddle_subscription_id}/cancel`, { effective_from: "next_billing_period" }); return res.status(202).json({ pending: true }); }
    catch (e) { return paddleError(res, e); }
  }
  await db("subscriptions").where({ organization_id: req.user!.organizationId }).update({ cancel_at_period_end: true, updated_at: new Date() });
  await event(req, "cancel_scheduled", { from_plan: s?.plan_id });
  res.json(await sub(req.user!.organizationId));
});

/** Undo a scheduled cancellation. */
billingRouter.post("/resume", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can resume" });
  const s = await sub(req.user!.organizationId);
  if (!s || ["trialing", "awaiting_payment"].includes(s.status) && !hasAnySub(s)) return res.status(409).json({ error: "There's no paid plan to resume.", code: "no_paid_plan" });
  // A cancelled PayPal subscription can't be restarted — subscribe again (no charge is lost: we only bill from today).
  if (s.billing_provider === "paypal") return res.status(409).json({ error: "checkout_required", detail: "Subscribe again through PayPal to continue." });
  if (paddleEnabled(env) && s?.paddle_subscription_id) {
    try { await paddle(env, "PATCH", `/subscriptions/${s.paddle_subscription_id}`, { scheduled_change: null }); return res.status(202).json({ pending: true }); }
    catch (e) { return paddleError(res, e); }
  }
  await db("subscriptions").where({ organization_id: req.user!.organizationId }).update({ cancel_at_period_end: false, updated_at: new Date() });
  await event(req, "resumed", { to_plan: s?.plan_id });
  res.json(await sub(req.user!.organizationId));
});

/** Paddle customer portal: update card, see invoices, change billing details. */
billingRouter.post("/portal", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can manage billing" });
  const s = await sub(req.user!.organizationId);
  if (providerFor(env) === "paypal") return res.json({ url: paypalAutopayUrl(env) });
  if (!paddleEnabled(env) || !s?.paddle_customer_id) return res.status(400).json({ error: "no_paddle_customer", detail: "Subscribe first — the billing portal is available after checkout." });
  try {
    const p = await paddle<any>(env, "POST", `/customers/${s.paddle_customer_id}/portal-sessions`, s.paddle_subscription_id ? { subscription_ids: [s.paddle_subscription_id] } : {});
    res.json({ url: p?.urls?.general?.overview });
  } catch (e) { paddleError(res, e); }
});

// ── Custom checkout (our own billing screens; Paddle's inline frame only for the card fields) ──
// Paddle has no API that accepts card numbers: cards are captured inside Paddle.js' secure frame, saved cards are
// created only by a checkout ("save card" ticked), and listed / removed through the API below.

/** Short-lived (30 min) token that lets Paddle's checkout show this customer's saved cards. Never stored. */
async function customerAuthToken(env: PaddleEnv, customerId?: string | null): Promise<string | null> {
  if (!customerId) return null;
  try { const t = await paddle<any>(env, "POST", `/customers/${customerId}/auth-token`); return t?.customer_auth_token || null; }
  catch (e) { console.warn("[paddle] customer auth token:", (e as Error).message); return null; } // checkout still works without saved cards
}

/** Start a checkout: a plan subscription ({ planId }) or an AI-wallet top-up ({ topupPriceId }). */
billingRouter.post("/checkout", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can pay" });
  if (providerFor(env) !== "paddle") return res.status(400).json({ error: "Online payments aren't set up yet.", code: "paddle_not_configured" });
  const o = req.user!.organizationId; const s = await sub(o); const cfg = paddleCfg(env);
  let priceId = ""; let kind: "subscription" | "wallet_topup";
  if (req.body?.planId) {
    const planId = req.body.planId as PlanId;
    if (!PLANS[planId] || !cfg.prices[planId]) return res.status(400).json({ error: "unknown plan" });
    // Already subscribed → switch plan in place (prorated), never a second subscription.
    if (s?.paddle_subscription_id && s.status !== "canceled") return res.status(409).json({ error: "already_subscribed" });
    priceId = cfg.prices[planId]; kind = "subscription";
  } else if (req.body?.topupPriceId) {
    const pack = topupPacks(env).find(p => p.priceId === req.body.topupPriceId);
    if (!pack) return res.status(400).json({ error: "unknown top-up" });
    priceId = pack.priceId; kind = "wallet_topup";
  } else return res.status(400).json({ error: "planId or topupPriceId required" });
  const user = await db("users").where({ id: req.user!.id }).first();
  const quantity = kind === "subscription" ? await seatCount(o) : 1; // plans are per user per month
  res.json({
    kind, priceId, quantity, email: user?.email || null,
    // organization_id travels with the transaction so the webhook knows whose payment it is.
    customData: { organization_id: o, user_id: req.user!.id, ...(kind === "wallet_topup" ? { kind } : {}) },
    customerAuthToken: await customerAuthToken(env, s?.paddle_customer_id),
    plans: kind === "subscription" ? PLAN_LIST.filter(p => cfg.prices[p.id]).map(p => ({ id: p.id, priceId: cfg.prices[p.id] })) : [],
  });
});

/** Replace the card on the active subscription (or pay an overdue renewal): Paddle's payment-method-change transaction. */
billingRouter.post("/update-card", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can manage billing" });
  const s = await sub(req.user!.organizationId);
  if (providerFor(env) === "paypal") return res.status(400).json({ error: "Your card or PayPal balance for this subscription is managed in your PayPal account (Settings → Payments → Automatic payments).", code: "manage_in_paypal", url: paypalAutopayUrl(env) });
  if (!paddleEnabled(env) || !s?.paddle_subscription_id || s.status === "canceled") return res.status(400).json({ error: "Subscribe first — then you can change the card it uses.", code: "no_subscription" });
  try {
    const txn = await paddle<any>(env, "GET", `/subscriptions/${s.paddle_subscription_id}/update-payment-method-transaction`);
    res.json({ transactionId: txn.id, subscriptionStatus: s.status, planId: s.plan_id,
      amountDue: txn.details?.totals?.grand_total != null ? Number(txn.details.totals.grand_total) / 100 : 0, currency: txn.currency_code || "USD",
      customerAuthToken: await customerAuthToken(env, s.paddle_customer_id) });
  } catch (e) { paddleError(res, e); }
});

/** Saved cards / PayPal accounts for this workspace's Paddle customer. */
billingRouter.get("/payment-methods", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  const s = await sub(req.user!.organizationId);
  if (providerFor(env) === "paypal") return res.json({ methods: [], provider: "paypal", payerEmail: s?.paypal_payer_email || null, manageUrl: paypalAutopayUrl(env) });
  if (!paddleEnabled(env) || !s?.paddle_customer_id) return res.json({ methods: [] });
  try {
    const list = await paddle<any[]>(env, "GET", `/customers/${s.paddle_customer_id}/payment-methods?per_page=50`);
    res.json({ methods: (list || []).map(m => ({ id: m.id, type: m.type, origin: m.origin, savedAt: m.saved_at,
      card: m.card ? { brand: m.card.type, last4: m.card.last4, expMonth: m.card.expiry_month, expYear: m.card.expiry_year, holder: m.card.cardholder_name || null } : null,
      paypal: m.paypal ? { email: m.paypal.email || null } : null })) });
  } catch (e) { paddleError(res, e); }
});

billingRouter.delete("/payment-methods/:id", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can remove cards" });
  if (!/^paymtd_[a-z0-9]+$/i.test(req.params.id)) return res.status(400).json({ error: "invalid payment method id" });
  const s = await sub(req.user!.organizationId);
  if (!paddleEnabled(env) || !s?.paddle_customer_id) return res.status(404).json({ error: "not_found" });
  // Scoped to this workspace's customer, so another customer's card id can't be removed.
  try { await paddle(env, "DELETE", `/customers/${s.paddle_customer_id}/payment-methods/${req.params.id}`); res.json({ ok: true }); }
  catch (e) { paddleError(res, e); }
});

/** Signed, short-lived invoice PDF link for one of this org's Paddle transactions. */
billingRouter.get("/invoices/:txnId", async (req: AuthRequest, res) => {
  const env = await paddleEnvFor(req.user!.organizationId);
  const ev = await db("billing_events").where({ organization_id: req.user!.organizationId, external_id: req.params.txnId, type: "invoice_paid" }).first();
  if (!ev || !paddleEnabled(env)) return res.status(404).json({ error: "not_found" });
  try { const inv = await paddle<any>(env, "GET", `/transactions/${req.params.txnId}/invoice`); res.json({ url: inv?.url }); }
  catch (e) { paddleError(res, e); }
});

/** Paddle webhook — mounted in index.ts with express.raw() BEFORE express.json(), because the signature covers the raw body. */
export async function paddleWebhook(req: Request, res: Response) {
  const raw = req.body as Buffer;
  // Sandbox and live each have their own notification destination + secret; accept either.
  if (!Buffer.isBuffer(raw) || !PADDLE_ENVS.some(env => verifyPaddleSignature(raw, req.header("paddle-signature"), paddleCfg(env).webhookSecret)))
    return res.status(401).json({ error: "invalid signature" });
  let evt: any; try { evt = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "invalid json" }); }
  try { const result = await handlePaddleEvent(evt); console.log(`[paddle] ${evt.event_type} ${evt.event_id}: ${result}`); res.json({ ok: true }); }
  catch (e: any) { console.error("[paddle] webhook failed", e); res.status(500).json({ error: "processing_failed" }); } // Paddle retries on non-2xx
}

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
  const o = req.user!.organizationId; const env = await paddleEnvFor(o);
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
  const o = req.user!.organizationId; const env = await paddleEnvFor(o);
  const id = String(req.body?.subscriptionId || "");
  if (!/^I-[A-Z0-9]+$/i.test(id)) return res.status(400).json({ error: "invalid subscription id" });
  try {
    const s = await paypal<any>(env, "GET", `/v1/billing/subscriptions/${id}`);
    if (s.custom_id !== o) return res.status(403).json({ error: "This PayPal subscription belongs to another workspace." });
    const result = await applyPaypalSubscription(o, s);
    res.json({ status: s.status, result, active: s.status === "ACTIVE" });
  } catch (e) { paypalError(res, e); }
});

/** AI-wallet top-up: a one-time PayPal order for one of the configured amounts. */
billingRouter.post("/paypal/topup", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paddleEnvFor(o);
  if (!canManage(req)) return res.status(403).json({ error: "only the account owner can pay" });
  if (providerFor(env) !== "paypal") return res.status(400).json({ error: "PayPal isn't set up for this workspace yet.", code: "paypal_not_configured" });
  const amount = Number(req.body?.amountUsd);
  if (!topupAmounts().includes(amount)) return res.status(400).json({ error: "unknown top-up" });
  try {
    const r = await paypal<any>(env, "POST", "/v2/checkout/orders", {
      intent: "CAPTURE",
      purchase_units: [{ custom_id: `topup:${o}`, description: "GroupSkope AI wallet top-up", amount: { currency_code: "USD", value: amount.toFixed(2) } }],
      payment_source: { paypal: { experience_context: { ...experience({ paypal: "topup" }, { topup: topupPackId(amount), paypal: "cancelled" }, "PAY_NOW"),
        user_action: "PAY_NOW", payment_method_preference: "IMMEDIATE_PAYMENT_REQUIRED" } } },
    }, { requestId: `topup-${o}-${Date.now()}` });
    const url = linkOf(r, "payer-action", "approve"); if (!url) throw new Error("paypal_500: PayPal didn't return an approval link");
    res.json({ orderId: r.id, approveUrl: url });
  } catch (e) { paypalError(res, e); }
});

/** Back from PayPal for a top-up: capture the order and credit the wallet (once). */
billingRouter.post("/paypal/topup/capture", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const env = await paddleEnvFor(o);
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
