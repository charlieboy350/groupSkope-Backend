import { Router } from "express";
import { db } from "../lib/db";
import { requireAuth, requireSuperAdmin, isSuperAdmin, AuthRequest } from "../middleware/auth";
import { PLANS } from "../shared";
/** Platform superadmin — ONLY for the product owner (SUPERADMIN_EMAILS allowlist / PLATFORM_ADMIN role).
 *  Cross-tenant read-only views: how many orgs/users are on GroupSkope, plan mix and estimated MRR.
 *  Every route is guarded by requireAuth + requireSuperAdmin (403 for org OWNERs too). */
export const adminRouter = Router();
adminRouter.use(requireAuth, requireSuperAdmin);
const count = async (q: any) => Number((await q.count("* as c").first())?.c || 0);
const countByOrg = async (table: string, extra: Record<string, any> = {}) => {
  const rows = await db(table).where(extra).select("organization_id").count("* as c").groupBy("organization_id");
  return new Map<string, number>(rows.map((r: any) => [r.organization_id, Number(r.c)]));
};

adminRouter.get("/stats", async (_req, res) => {
  const planRows = await db("subscriptions").select("plan_id").count("* as c").groupBy("plan_id");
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
    db("organizations").select("id", "name", "created_at").orderBy("created_at", "desc"),
    db("subscriptions").select("organization_id", "plan_id"),
    db("users").select("organization_id", "name", "email", "role", "created_at").orderBy("created_at", "asc"),
    countByOrg("wa_groups", { selected: true }),
    countByOrg("campaigns"),
    countByOrg("tickets"),
    db("whatsapp_connections").select("organization_id", "status", "created_at").orderBy("created_at", "desc"),
  ]);
  const planByOrg = new Map(subs.map((s: any) => [s.organization_id, s.plan_id]));
  const usersByOrg = new Map<string, any[]>();
  for (const u of users) { const a = usersByOrg.get(u.organization_id) || []; a.push(u); usersByOrg.set(u.organization_id, a); }
  const connByOrg = new Map<string, string>();
  for (const c of conns) if (!connByOrg.has(c.organization_id)) connByOrg.set(c.organization_id, c.status); // newest first
  for (const c of conns) if (c.status === "CONNECTED") connByOrg.set(c.organization_id, "CONNECTED");
  res.json(orgs.map((o: any) => {
    const orgUsers = usersByOrg.get(o.id) || [];
    const owner = orgUsers.find((u: any) => u.role === "OWNER") || orgUsers.find((u: any) => u.role === "PLATFORM_ADMIN") || orgUsers[0];
    return {
      id: o.id, name: o.name, created_at: o.created_at,
      plan_id: planByOrg.get(o.id) || "core_29",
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
