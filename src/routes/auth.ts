import { Router } from "express"; import bcrypt from "bcryptjs";
import { db, newId } from "../lib/db"; import { getEntitlements } from "../services/access"; import { signToken, requireAuth, isSuperAdmin, isSuperAdminEmail, AuthRequest } from "../middleware/auth";
export const authRouter = Router();
/** Public user payload — never includes password_hash. Allowlisted emails are promoted to PLATFORM_ADMIN. */
const pub = (u: any) => { const sa = isSuperAdmin(u); return { id: u.id, email: u.email, name: u.name, role: sa ? "PLATFORM_ADMIN" : u.role, organizationId: u.organization_id, isSuperAdmin: sa }; };
/** Profile fields for /me (kept out of the JWT — the avatar can be a few KB). */
const profile = (u: any) => ({ avatarUrl: u.avatar_url || null, phone: u.phone || null, jobTitle: u.job_title || null });
/** Onboarding = org has a CONNECTED WhatsApp connection AND at least 1 selected group. Drives wizard vs dashboard routing. */
export const onboardingState = async (organizationId: string) => {
  const conn = await db("whatsapp_connections").where({ organization_id: organizationId, status: "CONNECTED" }).first();
  const sel = await db("wa_groups").where({ organization_id: organizationId, selected: true }).count<{ count: string }>("id as count").first();
  const selectedGroups = Number(sel?.count || 0);
  const whatsappConnected = !!conn;
  return { whatsappConnected, selectedGroups, onboardingCompleted: whatsappConnected && selectedGroups >= 1 };
};
/** User payload enriched with onboarding state (fields live both on `user` and at response top level). */
const pubWithOnboarding = async (u: any) => ({ ...pub(u), ...profile(u), ...(await onboardingState(u.organization_id)), entitlements: await getEntitlements(u.organization_id) });
/** Persist the PLATFORM_ADMIN promotion so the role is visible in the DB / admin user list. */
const promoteIfAllowlisted = async (u: any) => {
  if (u && u.role !== "PLATFORM_ADMIN" && isSuperAdminEmail(u.email)) { await db("users").where({ id: u.id }).update({ role: "PLATFORM_ADMIN" }); u.role = "PLATFORM_ADMIN"; }
  return u;
};
authRouter.post("/register", async (req, res) => {
  const { name, email, password, orgName, planId } = req.body ?? {};
  if (!email || !password || !name) return res.status(400).json({ error: "name, email, password required" });
  if (await db("users").where({ email }).first()) return res.status(409).json({ error: "email already registered" });
  const orgId = newId();
  await db.transaction(async trx => {
    await trx("organizations").insert({ id: orgId, name: orgName || `${name}'s Business` });
    await trx("subscriptions").insert({ id: newId(), organization_id: orgId, plan_id: planId === "pro_40" ? "pro_40" : "core_29",
      current_period_end: new Date(Date.now() + 14 * 86400_000) }); // 14-day trial
    await trx("ai_configs").insert({ id: newId(), organization_id: orgId });
    await trx("users").insert({ id: newId(), organization_id: orgId, name, email, role: isSuperAdminEmail(email) ? "PLATFORM_ADMIN" : "OWNER", password_hash: await bcrypt.hash(password, 10) });
  });
  const user = await db("users").where({ email }).first();
  const payload = await pubWithOnboarding(user);
  res.status(201).json({ token: signToken(pub(user)), user: payload, onboardingCompleted: payload.onboardingCompleted, whatsappConnected: payload.whatsappConnected, selectedGroups: payload.selectedGroups });
});
authRouter.post("/login", async (req, res) => {
  const user = await db("users").where({ email: req.body?.email || "" }).first();
  if (!user || !(await bcrypt.compare(req.body?.password || "", user.password_hash))) return res.status(401).json({ error: "invalid credentials" });
  await promoteIfAllowlisted(user);
  const payload = await pubWithOnboarding(user);
  res.json({ token: signToken(pub(user)), user: payload, onboardingCompleted: payload.onboardingCompleted, whatsappConnected: payload.whatsappConnected, selectedGroups: payload.selectedGroups });
});
authRouter.get("/me", requireAuth, async (req: AuthRequest, res) => {
  const user = await db("users").where({ id: req.user!.id }).first();
  if (!user) return res.json({ user: { ...req.user, isSuperAdmin: isSuperAdmin(req.user) } });
  await promoteIfAllowlisted(user);
  const payload = await pubWithOnboarding(user);
  res.json({ user: payload, onboardingCompleted: payload.onboardingCompleted, whatsappConnected: payload.whatsappConnected, selectedGroups: payload.selectedGroups });
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Update your own profile. Returns a fresh token (email/name live in the JWT). */
authRouter.patch("/me", requireAuth, async (req: AuthRequest, res) => {
  const { name, email, phone, jobTitle, avatarUrl } = req.body ?? {};
  const patch: any = { updated_at: new Date() };
  if (name !== undefined) { if (!String(name).trim()) return res.status(400).json({ error: "name is required" }); patch.name = String(name).trim().slice(0, 120); }
  if (email !== undefined) {
    const e = String(email).trim().toLowerCase();
    if (!EMAIL_RE.test(e)) return res.status(400).json({ error: "enter a valid email" });
    if (await db("users").where({ email: e }).whereNot({ id: req.user!.id }).first()) return res.status(409).json({ error: "that email is already in use" });
    patch.email = e;
  }
  if (phone !== undefined) patch.phone = String(phone).trim().slice(0, 40) || null;
  if (jobTitle !== undefined) patch.job_title = String(jobTitle).trim().slice(0, 80) || null;
  if (avatarUrl !== undefined) {
    if (avatarUrl && !/^data:image\/(png|jpeg|webp);base64,/.test(avatarUrl)) return res.status(400).json({ error: "avatar must be a PNG, JPEG or WebP image" });
    if (avatarUrl && avatarUrl.length > 400_000) return res.status(400).json({ error: "avatar is too large" });
    patch.avatar_url = avatarUrl || null;
  }
  await db("users").where({ id: req.user!.id }).update(patch);
  const user = await db("users").where({ id: req.user!.id }).first();
  res.json({ token: signToken(pub(user)), user: await pubWithOnboarding(user) });
});
authRouter.post("/change-password", requireAuth, async (req: AuthRequest, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  const user = await db("users").where({ id: req.user!.id }).first();
  if (!user || !(await bcrypt.compare(String(currentPassword || ""), user.password_hash))) return res.status(400).json({ error: "current password is incorrect" });
  if (String(newPassword || "").length < 8) return res.status(400).json({ error: "new password must be at least 8 characters" });
  await db("users").where({ id: user.id }).update({ password_hash: await bcrypt.hash(String(newPassword), 10), updated_at: new Date() });
  res.json({ ok: true });
});
