import { Router } from "express";
import { db } from "../lib/db";
import { requireAuth, requireSuperAdmin, isSuperAdmin, AuthRequest } from "../middleware/auth";
import { PLANS, PlanId, entitlementsFor, TERMS_VERSION } from "../shared";
import bcrypt from "bcryptjs";
import { newId } from "../lib/db";
import { paddleList, paddleCfg, PaddleEnv, newCompanySandbox } from "../services/paddle";
import { clearSuspensionCache } from "../middleware/auth";
import { getWhatsAppProvider } from "../services/whatsapp";
import { sendOwnerInvite, inviteStatus } from "../services/invites";
import crypto from "crypto";
import { numberHistory } from "../services/trialGuard";
/** Platform superadmin — ONLY for the product owner (SUPERADMIN_EMAILS allowlist / PLATFORM_ADMIN role).
 *  Cross-tenant views: companies with their users and WhatsApp numbers, plan mix, estimated MRR;
 *  plus support actions (wallet credit, Paddle sandbox switch).
 *  Every route is guarded by requireAuth + requireSuperAdmin (403 for org OWNERs too). */
export const adminRouter = Router();
adminRouter.use(requireAuth, requireSuperAdmin);
const count = async (q: any) => Number((await q.count("* as c").first())?.c || 0);
const countByOrg = async (table: string, extra: Record<string, any> = {}) => {
  const rows = await db(table).where(extra).select("organization_id").count("* as c").groupBy("organization_id");
  return new Map<string, number>(rows.map((r: any) => [r.organization_id, Number(r.c)]));
};

adminRouter.get("/stats", async (_req, res) => {
  // Paying = a Paddle subscription that is active (or retrying a failed renewal). Trials and offline plans aren't revenue.
  const planRows = await db("subscriptions").where(q => q.whereNotNull("paddle_subscription_id").orWhereNotNull("paypal_subscription_id")).whereIn("status", ["active", "past_due"])
    .select("plan_id").count("* as c").groupBy("plan_id");
  const subscriptionsByPlan: Record<string, number> = { core_29: 0, pro_40: 0 };
  for (const r of planRows) subscriptionsByPlan[r.plan_id] = Number(r.c);
  const estimatedMrrUsd = subscriptionsByPlan.core_29 * PLANS.core_29.priceUsd + subscriptionsByPlan.pro_40 * PLANS.pro_40.priceUsd;
  const since30d = new Date(Date.now() - 30 * 24 * 3600_000);
  res.json({
    totalOrgs: await count(db("organizations")),
    totalUsers: await count(db("users")),
    totalWhatsappConnections: await count(db("whatsapp_connections")),
    connectedNumbers: await count(db("whatsapp_connections").where({ status: "CONNECTED" })),
    totalSelectedGroups: await count(db("wa_groups").where({ selected: true, kind: "group" })),
    totalCampaigns: await count(db("campaigns")),
    totalTickets: await count(db("tickets")),
    subscriptionsByPlan,
    estimatedMrrUsd,
    signupsLast30Days: await count(db("organizations").where("created_at", ">=", since30d)),
  });
});

adminRouter.get("/orgs", async (_req, res) => {
  const [orgs, subs, users, groupCounts, campaignCounts, ticketCounts, conns] = await Promise.all([
    db("organizations").select("id", "name", "created_at", "paddle_sandbox", "suspended_at").orderBy("created_at", "desc"),
    db("subscriptions").select("organization_id", "plan_id", "status", "current_period_end", "paddle_subscription_id", "paypal_subscription_id", "cancel_at_period_end"),
    db("users").select("organization_id", "name", "email", "role", "created_at").orderBy("created_at", "asc"),
    countByOrg("wa_groups", { selected: true, kind: "group" }),
    countByOrg("campaigns"),
    countByOrg("tickets"),
    db("whatsapp_connections").select("organization_id", "status", "created_at").orderBy("created_at", "desc"),
  ]);
  const planByOrg = new Map(subs.map((s: any) => [s.organization_id, s.plan_id]));
  const subByOrg = new Map(subs.map((s: any) => [s.organization_id, s]));
  const numbersByOrg = new Map<string, { total: number; connected: number }>();
  for (const c of conns) { if (c.status === "DISCONNECTED") continue; const n = numbersByOrg.get(c.organization_id) || { total: 0, connected: 0 };
    n.total++; if (c.status === "CONNECTED") n.connected++; numbersByOrg.set(c.organization_id, n); }
  const usersByOrg = new Map<string, any[]>();
  for (const u of users) { const a = usersByOrg.get(u.organization_id) || []; a.push(u); usersByOrg.set(u.organization_id, a); }
  const connByOrg = new Map<string, string>();
  for (const c of conns) if (!connByOrg.has(c.organization_id)) connByOrg.set(c.organization_id, c.status); // newest first
  for (const c of conns) if (c.status === "CONNECTED") connByOrg.set(c.organization_id, "CONNECTED");
  const hidden = await adminOrgIds();
  res.json(orgs.filter((o: any) => !hidden.has(o.id)).map((o: any) => {
    const orgUsers = usersByOrg.get(o.id) || [];
    const owner = orgUsers.find((u: any) => u.role === "OWNER") || orgUsers.find((u: any) => u.role === "PLATFORM_ADMIN") || orgUsers[0];
    return {
      id: o.id, name: o.name, created_at: o.created_at, paddle_sandbox: !!o.paddle_sandbox,
      suspended: !!o.suspended_at, state: orgState(o, subByOrg.get(o.id)),
      plan_id: planByOrg.get(o.id) || "core_29",
      subscription_status: ((subByOrg.get(o.id) as any)?.paddle_subscription_id || (subByOrg.get(o.id) as any)?.paypal_subscription_id) ? (subByOrg.get(o.id) as any).status : "trial",
      period_end: (subByOrg.get(o.id) as any)?.current_period_end || null,
      numbers: numbersByOrg.get(o.id) || { total: 0, connected: 0 },
      owner_email: owner?.email || null, owner_name: owner?.name || null,
      user_count: orgUsers.length,
      selected_group_count: groupCounts.get(o.id) || 0,
      whatsapp_status: connByOrg.get(o.id) || "NONE",
      campaign_count: campaignCounts.get(o.id) || 0,
      ticket_count: ticketCounts.get(o.id) || 0,
    };
  }));
});

adminRouter.get("/users", async (_req, res) => {
  // Explicit column list — password_hash is never selected or returned.
  const rows = await db("users")
    .join("organizations", "users.organization_id", "organizations.id")
    .select("users.id", "users.name", "users.email", "users.role", "users.created_at", "organizations.name as organization_name")
    .orderBy("users.created_at", "desc");
  res.json(rows.map((u: any) => ({ ...u, role: isSuperAdmin(u) ? "PLATFORM_ADMIN" : u.role })));
});

/** Superadmin: add (or with a negative amount, remove) AI wallet credit for a workspace — support credits, goodwill, corrections. */
adminRouter.post("/orgs/:id/wallet", async (req: AuthRequest, res) => {
  const amount = Number(req.body?.amountUsd); const reason = String(req.body?.reason || "").trim();
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000) return res.status(400).json({ error: "amountUsd must be a non-zero number up to 1000" });
  if (!reason) return res.status(400).json({ error: "give a reason (shown in the customer's wallet history)" });
  if (!await db("organizations").where({ id: req.params.id }).first()) return res.status(404).json({ error: "not_found" });
  const { post: walletPost, MICROS, usd } = await import("../services/wallet");
  const after = await walletPost(req.params.id, { type: amount > 0 ? "grant" : "adjustment", amountMicros: Math.round(amount * MICROS), description: reason, userId: req.user!.id });
  res.json({ balanceUsd: usd(after || 0) });
});

/** One company: profile, subscription, users, WhatsApp numbers (with group counts), wallet. */
adminRouter.get("/orgs/:id", async (req, res) => {
  const org = await db("organizations").where({ id: req.params.id }).first();
  if (!org) return res.status(404).json({ error: "not_found" });
  const [sub, users, numbers, groupRows, counts] = await Promise.all([
    db("subscriptions").where({ organization_id: org.id }).first(),
    // Explicit columns — password_hash is never selected.
    db("users").where({ organization_id: org.id }).select("id", "name", "email", "role", "phone", "job_title", "created_at").orderBy("created_at", "asc"),
    db("whatsapp_connections").where({ organization_id: org.id }).select("id", "label", "phone_number", "status", "provider", "last_synced_at", "created_at").orderBy("created_at", "asc"),
    db("wa_groups").where({ organization_id: org.id }).select("connection_id").count("* as total")
      .select(db.raw("sum(case when selected then 1 else 0 end)::int as selected")).groupBy("connection_id"),
    Promise.all([count(db("messages").where({ organization_id: org.id })), count(db("campaigns").where({ organization_id: org.id })), count(db("tickets").where({ organization_id: org.id }))]),
  ]);
  const groupsByConn = new Map(groupRows.map((g: any) => [g.connection_id, { total: Number(g.total), selected: Number(g.selected || 0) }]));
  const { balanceMicros, usd } = await import("../services/wallet");
  res.json({
    id: org.id, name: org.name, website: org.website, phone: org.phone, supportEmail: org.support_email, createdAt: org.created_at, paddleSandbox: !!org.paddle_sandbox,
    suspended: !!org.suspended_at, suspendedAt: org.suspended_at, suspendedReason: org.suspended_reason, state: orgState(org, sub),
    trial: (() => { const e = entitlementsFor(sub); return { endsAt: e.periodEndsAt, daysLeft: e.daysLeft }; })(),
    subscription: sub && { planId: sub.plan_id, status: sub.paddle_subscription_id || sub.paypal_subscription_id ? sub.status : "trial", currentPeriodEnd: sub.current_period_end,
      cancelAtPeriodEnd: !!sub.cancel_at_period_end, paddleCustomerId: sub.paddle_customer_id, paddleSubscriptionId: sub.paddle_subscription_id,
      provider: sub.billing_provider || null, paypalSubscriptionId: sub.paypal_subscription_id || null, paypalPayerEmail: sub.paypal_payer_email || null },
    users: await Promise.all(users.map(async (u: any) => ({ ...u, role: isSuperAdmin(u) ? "PLATFORM_ADMIN" : u.role, invite: await inviteStatus(u.id) }))),
    numbers: numbers.map((n: any) => ({ ...n, groups: groupsByConn.get(n.id) || { total: 0, selected: 0 } })),
    usage: { messages: counts[0], campaigns: counts[1], tickets: counts[2] },
    walletUsd: usd(await balanceMicros(org.id)),
    // One trial per WhatsApp number: whether this company's trial was ended early, and where its numbers were used before.
    trialGuard: { exempt: !!org.trial_exempt, blockedAt: org.trial_blocked_at || null, blockedReason: org.trial_blocked_reason || null,
      numbers: await numberHistory(org.id).catch(() => []) },
  });
});

/**
 * An organisation's customers (its WhatsApp contacts): name, phone and how many of its groups they're in.
 * Never any message content — the admin portal doesn't show chats. ?q= searches name / phone, ?offset= pages (100 at a time).
 */
adminRouter.get("/orgs/:id/customers", async (req, res) => {
  const org = await db("organizations").where({ id: req.params.id }).first("id");
  if (!org) return res.status(404).json({ error: "not_found" });
  const q = String(req.query.q || "").trim().slice(0, 80); const offset = Math.max(0, Number(req.query.offset) || 0);
  const base = () => { const b = db("contacts").where({ "contacts.organization_id": org.id });
    if (q) b.where(w => w.whereILike("contacts.name", `%${q}%`).orWhereILike("contacts.phone", `%${q}%`).orWhereILike("contacts.wa_id", `%${q}%`)); return b; };
  const [total, rows] = await Promise.all([
    count(base()),
    base().select("contacts.id", "contacts.name", "contacts.phone", "contacts.wa_id", "contacts.opted_out", "contacts.created_at")
      .orderBy("contacts.created_at", "desc").limit(100).offset(offset),
  ]);
  res.json({ total, offset, customers: rows.map((c: any) => ({ id: c.id, name: c.name || null, phone: c.phone || String(c.wa_id || "").split("@")[0] || null,
    optedOut: !!c.opted_out, createdAt: c.created_at })) });
});

/** Switch a company between test mode (PayPal / Paddle sandbox) and live billing. */
adminRouter.patch("/orgs/:id", async (req, res) => {
  if (typeof req.body?.paddleSandbox !== "boolean") return res.status(400).json({ error: "paddleSandbox (true/false) required" });
  // A running subscription lives in one PayPal environment — switching would orphan it.
  const running = await db("subscriptions").where({ organization_id: req.params.id }).whereNot({ status: "canceled" })
    .where(q => q.whereNotNull("paypal_subscription_id").orWhereNotNull("paddle_subscription_id")).first("id");
  const org0 = await db("organizations").where({ id: req.params.id }).first("paddle_sandbox");
  if (running && org0 && !!org0.paddle_sandbox !== req.body.paddleSandbox)
    return res.status(409).json({ error: `This company has an active ${org0.paddle_sandbox ? "sandbox" : "live"} subscription. Cancel it before switching.` });
  const n = await db("organizations").where({ id: req.params.id }).update({ paddle_sandbox: req.body.paddleSandbox, updated_at: new Date() });
  if (!n) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true, paddleSandbox: req.body.paddleSandbox });
});

/** Every WhatsApp number on the platform, with its company and group counts. */
adminRouter.get("/numbers", async (_req, res) => {
  const [rows, groupRows] = await Promise.all([
    db("whatsapp_connections").join("organizations", "whatsapp_connections.organization_id", "organizations.id")
      .select("whatsapp_connections.id", "whatsapp_connections.label", "whatsapp_connections.phone_number", "whatsapp_connections.status",
        "whatsapp_connections.last_synced_at", "whatsapp_connections.created_at", "organizations.id as organization_id", "organizations.name as organization_name")
      .orderBy("whatsapp_connections.created_at", "desc"),
    db("wa_groups").select("connection_id").count("* as total").select(db.raw("sum(case when selected then 1 else 0 end)::int as selected")).groupBy("connection_id"),
  ]);
  const g = new Map(groupRows.map((r: any) => [r.connection_id, { total: Number(r.total), selected: Number(r.selected || 0) }]));
  res.json(rows.map((r: any) => ({ ...r, groups: g.get(r.id) || { total: 0, selected: 0 } })));
});

/** Workspaces that belong to platform admins (e.g. "GroupSkope HQ") — not customers, so left out of lists and stats. */
async function adminOrgIds(): Promise<Set<string>> {
  const rows = await db("users").where({ role: "PLATFORM_ADMIN" }).distinct("organization_id");
  return new Set(rows.map((r: any) => r.organization_id));
}

// ── Customer state, suspension, trials, test customers ──────────────────────
/** trial | trial_expired | active | past_due | canceled | suspended — one label per company for the admin views. */
function orgState(org: any, sub: any): string {
  if (org?.suspended_at) return "suspended";
  if (sub?.status === "awaiting_payment") return "awaiting_payment";
  const ent = entitlementsFor(sub);
  if (ent.state === "trial") return "trial";
  if (ent.state === "past_due") return "past_due";
  const paid = !!(sub?.paddle_subscription_id || sub?.paypal_subscription_id);
  if (ent.state === "active") return paid ? "active" : "active_offline";
  return paid ? "canceled" : "trial_expired";
}

adminRouter.post("/orgs/:id/suspend", async (req: AuthRequest, res) => {
  const reason = String(req.body?.reason || "").trim().slice(0, 300) || null;
  const n = await db("organizations").where({ id: req.params.id }).update({ suspended_at: new Date(), suspended_reason: reason, updated_at: new Date() });
  if (!n) return res.status(404).json({ error: "not_found" });
  clearSuspensionCache(req.params.id);
  const provider: any = getWhatsAppProvider();
  const stopped = typeof provider.stopOrg === "function" ? await provider.stopOrg(req.params.id).catch(() => 0) : 0;
  res.json({ ok: true, whatsappStopped: stopped });
});

adminRouter.post("/orgs/:id/reactivate", async (req: AuthRequest, res) => {
  const n = await db("organizations").where({ id: req.params.id }).update({ suspended_at: null, suspended_reason: null, updated_at: new Date() });
  if (!n) return res.status(404).json({ error: "not_found" });
  clearSuspensionCache(req.params.id);
  const provider: any = getWhatsAppProvider();
  const restored = typeof provider.restoreOrg === "function" ? await provider.restoreOrg(req.params.id).catch(() => 0) : 0;
  res.json({ ok: true, whatsappReconnecting: restored });
});

/** Give a company more free trial days (from today, or from the current trial end if that's later). Not for paying customers. */
adminRouter.post("/orgs/:id/trial", async (req: AuthRequest, res) => {
  const days = Math.round(Number(req.body?.days));
  if (!Number.isFinite(days) || days < 1 || days > 90) return res.status(400).json({ error: "days must be between 1 and 90" });
  const sub = await db("subscriptions").where({ organization_id: req.params.id }).first();
  if (!sub) return res.status(404).json({ error: "not_found" });
  if ((sub.paddle_subscription_id || sub.paypal_subscription_id) && sub.status !== "canceled") return res.status(409).json({ error: "This customer already pays online — a trial extension doesn't apply." });
  const from = Math.max(Date.now(), sub.current_period_end ? new Date(sub.current_period_end).getTime() : 0);
  const until = new Date(from + days * 86_400_000);
  await db("subscriptions").where({ id: sub.id }).update({ status: "trialing", current_period_end: until, cancel_at_period_end: false, updated_at: new Date() });
  // Giving a trial back to a company whose trial was ended for reusing a number = let it keep its trial.
  await db("organizations").where({ id: req.params.id }).whereNotNull("trial_blocked_at")
    .update({ trial_exempt: true, trial_blocked_at: null, trial_blocked_reason: null, updated_at: new Date() });
  res.json({ ok: true, trialEndsAt: until.toISOString() });
});

/**
 * Trial override: exempt = true lets this company keep a free trial even if its WhatsApp number already had one
 * (e.g. a genuine new business on an old number). Pass restoreDays to also restart a trial that was ended early.
 */
adminRouter.post("/orgs/:id/trial-exempt", async (req: AuthRequest, res) => {
  if (typeof req.body?.exempt !== "boolean") return res.status(400).json({ error: "exempt (true/false) required" });
  const org = await db("organizations").where({ id: req.params.id }).first();
  if (!org) return res.status(404).json({ error: "not_found" });
  const patch: any = { trial_exempt: req.body.exempt, updated_at: new Date() };
  let trialEndsAt: string | null = null;
  if (req.body.exempt && org.trial_blocked_at) {
    patch.trial_blocked_at = null; patch.trial_blocked_reason = null;
    const days = Math.round(Number(req.body.restoreDays ?? 14));
    const sub = await db("subscriptions").where({ organization_id: org.id }).first();
    if (days > 0 && days <= 90 && sub && !sub.paddle_subscription_id && !sub.paypal_subscription_id && sub.status === "awaiting_payment") {
      const until = new Date(Date.now() + days * 86_400_000);
      await db("subscriptions").where({ id: sub.id }).update({ status: "trialing", current_period_end: until, updated_at: new Date() });
      trialEndsAt = until.toISOString();
    }
  }
  await db("organizations").where({ id: org.id }).update(patch);
  res.json({ ok: true, exempt: req.body.exempt, trialEndsAt });
});

/** Create a customer by hand (a prospect, or a test company on Paddle sandbox) and email the owner an invite.
 *  trialDays 0 = no trial: after setting their password they go straight to Paddle checkout. */
adminRouter.post("/orgs", async (req: AuthRequest, res) => {
  const b = req.body ?? {};
  const companyName = String(b.companyName || "").trim(); const ownerName = String(b.ownerName || "").trim();
  const email = String(b.email || "").trim().toLowerCase(); const password = String(b.password || "");
  const planId: PlanId = b.planId === "pro_40" ? "pro_40" : "core_29";
  const trialDays = Math.round(Number(b.trialDays ?? 14)); const sandbox = b.sandbox === true || (b.sandbox === undefined && newCompanySandbox(null)); /* no live Paddle yet → test mode */ const sendInvite = b.sendInvite !== false;
  if (!companyName || !ownerName || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: "company name, owner name and a valid email are required" });
  if (password && password.length < 8) return res.status(400).json({ error: "password must be at least 8 characters (or leave it empty — the invite lets them choose one)" });
  if (!password && !sendInvite) return res.status(400).json({ error: "set a password or send the invite email — otherwise they can't log in" });
  if (!Number.isFinite(trialDays) || trialDays < 0 || trialDays > 90) return res.status(400).json({ error: "trial days must be between 0 (no trial) and 90" });
  // A new company has no users yet, and emails are unique per workspace, so this email may also own or be on another team.
  const orgId = newId();
  await db.transaction(async trx => {
    await trx("organizations").insert({ id: orgId, name: companyName, paddle_sandbox: sandbox });
    await trx("subscriptions").insert({ id: newId(), organization_id: orgId, plan_id: planId,
      ...(trialDays > 0 ? { status: "trialing", current_period_end: new Date(Date.now() + trialDays * 86_400_000) } : { status: "awaiting_payment", current_period_end: new Date() }) });
    await trx("ai_configs").insert({ id: newId(), organization_id: orgId });
    // No password given → an unusable random one; the invite link sets the real one.
    await trx("users").insert({ id: newId(), organization_id: orgId, name: ownerName, email, role: "OWNER",
      password_hash: await bcrypt.hash(password || crypto.randomBytes(24).toString("hex"), 10),
      // Ticked by default in the admin form: the customer agreed to the Terms (e.g. in their contract); otherwise they accept on the invite page.
      ...(b.termsAccepted !== false ? { terms_accepted_at: new Date(), terms_version: TERMS_VERSION } : {}) });
  });
  let invite: { sent: boolean; to?: string; error?: string } = { sent: false };
  if (sendInvite) {
    try { const r = await sendOwnerInvite(orgId); invite = { sent: true, to: r.to }; }
    catch (e: any) { invite = { sent: false, error: String(e?.message || e) }; console.error("[invite] email failed:", invite.error); }
  }
  res.status(201).json({ ok: true, id: orgId, invite });
});

// ── Dashboard ────────────────────────────────────────────────────────────────
const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
const lastMonths = (n: number) => { const out: string[] = []; const d = new Date(); d.setUTCDate(1);
  for (let i = n - 1; i >= 0; i--) { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)); out.push(monthKey(x)); } return out; };

/** Everything the admin dashboard needs from our own database (live customers and test customers kept apart). */
adminRouter.get("/dashboard", async (_req, res) => {
  const [orgs, subs, userCounts, conns, failed] = await Promise.all([
    db("organizations").select("id", "name", "created_at", "paddle_sandbox", "suspended_at"),
    db("subscriptions").select("*"),
    db("users").select("organization_id").count("* as c").groupBy("organization_id"),
    db("whatsapp_connections").whereNot({ status: "DISCONNECTED" }).select("organization_id", "status"),
    db("billing_events").where({ "billing_events.type": "payment_failed" }).where("billing_events.created_at", ">", new Date(Date.now() - 30 * 86_400_000))
      .join("organizations", "billing_events.organization_id", "organizations.id")
      .select("billing_events.id", "billing_events.created_at", "billing_events.organization_id", "organizations.name").orderBy("billing_events.created_at", "desc").limit(20),
  ]);
  const hidden = await adminOrgIds();
  const subBy = new Map(subs.map((s: any) => [s.organization_id, s]));
  const usersBy = new Map(userCounts.filter((u: any) => !hidden.has(u.organization_id)).map((u: any) => [u.organization_id, Number(u.c)]));
  const months = lastMonths(12);
  const states = ["trial", "awaiting_payment", "trial_expired", "active", "active_offline", "past_due", "canceled", "suspended"];
  const blank = () => Object.fromEntries(states.map(k => [k, 0])) as Record<string, number>;
  const byState = { live: blank(), test: blank() };
  const signups = months.map(m => ({ month: m, live: 0, test: 0 }));
  let mrrUsd = 0; const plans = { core_29: 0, pro_40: 0 };
  const trialsEnding: any[] = []; const pastDue: any[] = [];
  const customers = orgs.filter((o: any) => !hidden.has(o.id));
  for (const o of customers) {
    const sub = subBy.get(o.id); const st = orgState(o, sub); const kind = o.paddle_sandbox ? "test" : "live";
    byState[kind][st] = (byState[kind][st] || 0) + 1;
    const m = signups.find(x => x.month === monthKey(new Date(o.created_at))); if (m) m[kind]++;
    if (kind === "live" && (st === "active" || st === "past_due") && sub) { mrrUsd += (PLANS[(sub.plan_id as PlanId)]?.priceUsd || 0) * Math.max(1, usersBy.get(o.id) || 1); plans[sub.plan_id as PlanId]++; }
    const ent = entitlementsFor(sub);
    if (st === "trial" && (ent.daysLeft ?? 99) <= 3) trialsEnding.push({ id: o.id, name: o.name, test: !!o.paddle_sandbox, endsAt: ent.periodEndsAt, daysLeft: ent.daysLeft });
    if (st === "past_due") pastDue.push({ id: o.id, name: o.name, test: !!o.paddle_sandbox, planId: sub?.plan_id, since: sub?.updated_at });
  }
  res.json({
    totals: { companies: customers.length, live: customers.filter((o: any) => !o.paddle_sandbox).length, test: customers.filter((o: any) => o.paddle_sandbox).length,
      users: [...usersBy.values()].reduce((a, b) => a + b, 0), numbers: conns.filter((c: any) => !hidden.has(c.organization_id)).length,
      numbersConnected: conns.filter((c: any) => c.status === "CONNECTED" && !hidden.has(c.organization_id)).length },
    byState, signups, mrrUsd, payingByPlan: plans,
    trialsEnding: trialsEnding.sort((a, b) => (a.daysLeft ?? 0) - (b.daysLeft ?? 0)), pastDue,
    failedPayments: failed.map((f: any) => ({ id: f.id, at: f.created_at, orgId: f.organization_id, name: f.name })),
  });
});

// ── Paddle report (straight from Paddle's API, cached 2 minutes) ────────────
const paddleCache = new Map<string, { at: number; data: any }>();
adminRouter.get("/paddle", async (req, res) => {
  const env: PaddleEnv = req.query.env === "sandbox" ? "sandbox" : "production";
  if (!paddleCfg(env).apiKey) return res.json({ env, connected: false });
  const hit = paddleCache.get(env); if (hit && Date.now() - hit.at < 120_000 && req.query.refresh !== "1") return res.json(hit.data);
  try {
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 11, 1)).toISOString();
    const [subsList, txns] = await Promise.all([
      paddleList<any>(env, "/subscriptions?per_page=200&status=active,past_due,paused,trialing,canceled"),
      paddleList<any>(env, `/transactions?per_page=30&status=completed,paid,past_due&billed_at[GTE]=${encodeURIComponent(since)}&order_by=billed_at[DESC]`, 20),
    ]);
    // Paddle customer → our company name (customers we know about)
    const known = await db("subscriptions").join("organizations", "subscriptions.organization_id", "organizations.id")
      .whereNotNull("paddle_customer_id").select("subscriptions.paddle_customer_id as cid", "organizations.id", "organizations.name");
    const orgByCustomer = new Map(known.map((k: any) => [k.cid, { id: k.id, name: k.name }]));
    const monthlyAmount = (s: any) => (s.items || []).reduce((sum: number, it: any) => {
      const amt = Number(it.price?.unit_price?.amount || 0) * Number(it.quantity || 1) / 100;
      const c = it.price?.billing_cycle || s.billing_cycle; if (!c) return sum;
      const perMonth = c.interval === "year" ? amt / (12 * (c.frequency || 1)) : c.interval === "week" ? amt * 52 / 12 / (c.frequency || 1) : c.interval === "day" ? amt * 30 / (c.frequency || 1) : amt / (c.frequency || 1);
      return sum + perMonth; }, 0);
    const count = (st: string) => subsList.filter(s => s.status === st).length;
    const mrr: Record<string, number> = {};
    for (const s of subsList) if (s.status === "active" || s.status === "past_due") mrr[s.currency_code] = (mrr[s.currency_code] || 0) + monthlyAmount(s);
    const months = lastMonths(12).map(m => ({ month: m, revenue: 0, payments: 0 }));
    let currency = "USD";
    for (const t of txns) {
      if (t.status !== "completed" && t.status !== "paid") continue;
      const m = months.find(x => x.month === monthKey(new Date(t.billed_at || t.created_at))); if (!m) continue;
      m.revenue += Number(t.details?.totals?.grand_total || 0) / 100; m.payments++; currency = t.currency_code || currency;
    }
    const who = (cid: string) => orgByCustomer.get(cid) || null;
    const data = {
      env, connected: true, fetchedAt: new Date().toISOString(), currency,
      subscriptions: { active: count("active"), pastDue: count("past_due"), paused: count("paused"), trialing: count("trialing"), canceled: count("canceled") },
      mrr, revenueByMonth: months,
      failing: [
        ...subsList.filter(s => s.status === "past_due").map(s => ({ kind: "subscription_past_due", id: s.id, customerId: s.customer_id, org: who(s.customer_id),
          amount: monthlyAmount(s), currency: s.currency_code, since: s.updated_at })),
        ...txns.filter(t => t.status === "past_due").map(t => ({ kind: "payment_past_due", id: t.id, customerId: t.customer_id, org: who(t.customer_id),
          amount: Number(t.details?.totals?.grand_total || 0) / 100, currency: t.currency_code, since: t.billed_at })),
      ],
      recentPayments: txns.filter(t => t.status === "completed" || t.status === "paid").slice(0, 10).map(t => ({ id: t.id, at: t.billed_at, org: who(t.customer_id),
        amount: Number(t.details?.totals?.grand_total || 0) / 100, currency: t.currency_code, invoice: t.invoice_number || null })),
    };
    paddleCache.set(env, { at: Date.now(), data });
    res.json(data);
  } catch (e: any) { res.status(502).json({ env, connected: true, error: "Paddle: " + String(e?.message || e).replace(/^paddle_\d+:\s*/, "") }); }
});

/** What's connected (no secrets): Paddle live / sandbox, S3, SES, sandbox email domains. */
adminRouter.get("/platform", async (_req, res) => {
  const { paddleEnabled, sandboxEmailDomains } = await import("../services/paddle");
  const { s3Enabled } = await import("../lib/storage");
  const { emailEnabled } = await import("../services/mailer");
  const { aiLive, aiProviderLabel } = await import("../services/ai/AiAgent");
  res.json({
    paypal: await import("../services/paypal").then(({ paypalEnabled, paypalCfg, providerFor }) => ({
      live: paypalEnabled("production"), sandbox: paypalEnabled("sandbox"), liveWebhook: !!paypalCfg("production").webhookId, sandboxWebhook: !!paypalCfg("sandbox").webhookId,
      providerLive: providerFor("production"), providerSandbox: providerFor("sandbox") })),
    paddle: { live: paddleEnabled("production"), sandbox: paddleEnabled("sandbox"), liveWebhook: !!paddleCfg("production").webhookSecret, sandboxWebhook: !!paddleCfg("sandbox").webhookSecret },
    sandboxEmailDomains: sandboxEmailDomains(),
    storage: { s3: s3Enabled(), bucket: process.env.S3_BUCKET || null },
    email: { enabled: emailEnabled(), from: process.env.EMAIL_FROM || null },
    ai: { live: aiLive(), provider: aiProviderLabel() },
  });
});

/** (Re)send the owner's invite email — cancels any earlier open invite. */
adminRouter.post("/orgs/:id/invite", async (req, res) => {
  try { const r = await sendOwnerInvite(req.params.id); res.json({ ok: true, to: r.to }); }
  catch (e: any) { res.status(502).json({ error: "Couldn't send the invite: " + String(e?.message || e) }); }
});
