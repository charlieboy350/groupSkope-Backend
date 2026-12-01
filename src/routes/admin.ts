import { Router } from "express";
import { db } from "../lib/db";
import { requireAuth, requireSuperAdmin, isSuperAdmin, AuthRequest } from "../middleware/auth";
import { PLANS } from "../shared";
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
  const planRows = await db("subscriptions").whereNotNull("paddle_subscription_id").whereIn("status", ["active", "past_due"])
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
    totalSelectedGroups: await count(db("wa_groups").where({ selected: true })),
    totalCampaigns: await count(db("campaigns")),
    totalTickets: await count(db("tickets")),
    subscriptionsByPlan,
    estimatedMrrUsd,
    signupsLast30Days: await count(db("organizations").where("created_at", ">=", since30d)),
  });
});

adminRouter.get("/orgs", async (_req, res) => {
  const [orgs, subs, users, groupCounts, campaignCounts, ticketCounts, conns] = await Promise.all([
    db("organizations").select("id", "name", "created_at", "paddle_sandbox").orderBy("created_at", "desc"),
    db("subscriptions").select("organization_id", "plan_id", "status", "current_period_end", "paddle_subscription_id"),
    db("users").select("organization_id", "name", "email", "role", "created_at").orderBy("created_at", "asc"),
    countByOrg("wa_groups", { selected: true }),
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
  res.json(orgs.map((o: any) => {
    const orgUsers = usersByOrg.get(o.id) || [];
    const owner = orgUsers.find((u: any) => u.role === "OWNER") || orgUsers.find((u: any) => u.role === "PLATFORM_ADMIN") || orgUsers[0];
    return {
      id: o.id, name: o.name, created_at: o.created_at, paddle_sandbox: !!o.paddle_sandbox,
      plan_id: planByOrg.get(o.id) || "core_29",
      subscription_status: (subByOrg.get(o.id) as any)?.paddle_subscription_id ? (subByOrg.get(o.id) as any).status : "trial",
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
    subscription: sub && { planId: sub.plan_id, status: sub.paddle_subscription_id ? sub.status : "trial", currentPeriodEnd: sub.current_period_end,
      cancelAtPeriodEnd: !!sub.cancel_at_period_end, paddleCustomerId: sub.paddle_customer_id, paddleSubscriptionId: sub.paddle_subscription_id },
    users: users.map((u: any) => ({ ...u, role: isSuperAdmin(u) ? "PLATFORM_ADMIN" : u.role })),
    numbers: numbers.map((n: any) => ({ ...n, groups: groupsByConn.get(n.id) || { total: 0, selected: 0 } })),
    usage: { messages: counts[0], campaigns: counts[1], tickets: counts[2] },
    walletUsd: usd(await balanceMicros(org.id)),
  });
});

/** Switch a company between Paddle sandbox (test) and live billing. */
adminRouter.patch("/orgs/:id", async (req, res) => {
  if (typeof req.body?.paddleSandbox !== "boolean") return res.status(400).json({ error: "paddleSandbox (true/false) required" });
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
