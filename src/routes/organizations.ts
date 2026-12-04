import { Router } from "express"; import { db } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
export const orgRouter = Router(); orgRouter.use(requireAuth);
orgRouter.get("/me", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId;
  const [organization, subscription, aiConfig, users] = await Promise.all([
    db("organizations").where({ id: o }).first(), db("subscriptions").where({ organization_id: o }).first(),
    db("ai_configs").where({ organization_id: o }).first(),
    db("users").where({ organization_id: o }).select("id", "name", "email", "role")]);
  res.json({ ...organization, subscription, aiConfig, users });
});
orgRouter.get("/stats", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const count = async (q: any) => Number((await q.count("* as c").first())?.c || 0);
  res.json({ selectedGroups: await count(db("wa_groups").where({ organization_id: o, selected: true, kind: "group" })),
    messages: await count(db("messages").where({ organization_id: o })),
    openTickets: await count(db("tickets").where({ organization_id: o, status: "OPEN" })),
    campaigns: await count(db("campaigns").where({ organization_id: o })) });
});
/** Company details (owner/admin). `name` is the business name shown as the sender on outbound messages. */
orgRouter.patch("/me", async (req: AuthRequest, res) => {
  if (!["OWNER", "ADMIN", "PLATFORM_ADMIN"].includes(req.user!.role)) return res.status(403).json({ error: "only owners and admins can edit company details" });
  const { name, website, phone, supportEmail, logoUrl } = req.body ?? {};
  const patch: any = { updated_at: new Date() };
  if (name !== undefined) { if (!String(name).trim()) return res.status(400).json({ error: "business name is required" }); patch.name = String(name).trim().slice(0, 120); }
  if (website !== undefined) patch.website = String(website).trim().slice(0, 200) || null;
  if (phone !== undefined) patch.phone = String(phone).trim().slice(0, 40) || null;
  if (supportEmail !== undefined) patch.support_email = String(supportEmail).trim().slice(0, 200) || null;
  if (logoUrl !== undefined) {
    if (logoUrl && !/^data:image\/(png|jpeg|webp);base64,/.test(String(logoUrl))) return res.status(400).json({ error: "logo must be a PNG, JPEG or WebP image" });
    if (logoUrl && String(logoUrl).length > 300_000) return res.status(400).json({ error: "logo is too large" });
    patch.logo_url = logoUrl || null;
  }
  await db("organizations").where({ id: req.user!.organizationId }).update(patch);
  res.json(await db("organizations").where({ id: req.user!.organizationId }).first());
});
