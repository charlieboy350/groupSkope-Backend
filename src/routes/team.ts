import { isDisposableEmail, DISPOSABLE_MSG, domainAcceptsMail, NO_MAIL_MSG } from "../lib/disposableEmails";
import { activity } from "../services/activity";
import { Router } from "express";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { db, newId } from "../lib/db";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { getEntitlements } from "../services/access";
import { seatCount, syncSeats } from "../services/seats";
import { sendMemberInvite, inviteStatus } from "../services/invites";
import { PLANS, PlanId, TRIAL_MAX_USERS } from "../shared";
import { providerFor, paypalEnvFor } from "../services/paypal";

/** Team = the workspace's users. Each user is a paid seat (plans are per user per month); the free trial is owner-only. */
export const teamRouter = Router();
teamRouter.use(requireAuth);
const isOwner = (req: AuthRequest) => ["OWNER", "PLATFORM_ADMIN"].includes(req.user!.role);
const ROLES = ["ADMIN", "AGENT"];

teamRouter.get("/", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId;
  const [users, ent, sub] = await Promise.all([
    db("users").where({ organization_id: o }).whereNot({ role: "PLATFORM_ADMIN" }).select("id", "name", "email", "role", "created_at").orderBy("created_at", "asc"),
    getEntitlements(o), db("subscriptions").where({ organization_id: o }).first(),
  ]);
  const plan = PLANS[(ent.planId as PlanId)] || PLANS.core_29;
  res.json({
    users: await Promise.all(users.map(async (u: any) => ({ ...u, invite: u.role === "OWNER" ? null : await inviteStatus(u.id) }))),
    seats: users.length, seatPriceUsd: plan.priceUsd, planName: plan.name, monthlyUsd: users.length * plan.priceUsd,
    state: ent.state, maxUsers: ent.maxUsers, canManage: isOwner(req),
    paying: !!sub?.paypal_subscription_id && sub.status !== "canceled", renewsAt: sub?.current_period_end || null,
    // Free trial (no plan chosen yet): the Team tab shows the plans instead of a price.
    trialDaysLeft: ent.state === "trial" ? ent.daysLeft : null, trialEndsAt: ent.state === "trial" ? ent.periodEndsAt : null,
    plans: Object.values(PLANS).map(p => ({ id: p.id, name: p.name, seatPriceUsd: p.priceUsd })),
    checkoutEnabled: !!providerFor(await paypalEnvFor(o)),
  });
});

/** Add a teammate: a new seat. Paying workspaces are charged the prorated amount right away. */
teamRouter.post("/", async (req: AuthRequest, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Only the account owner can add users (each user is billed)." });
  const o = req.user!.organizationId;
  const name = String(req.body?.name || "").trim(); const email = String(req.body?.email || "").trim().toLowerCase();
  const role = ROLES.includes(req.body?.role) ? req.body.role : "AGENT";
  if (!name || !/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: "Name and a valid email are required." });
  if (isDisposableEmail(email)) return res.status(400).json({ error: DISPOSABLE_MSG, code: "disposable_email" });
  if (!(await domainAcceptsMail(email))) return res.status(400).json({ error: NO_MAIL_MSG, code: "email_domain_no_mail" });
  const ent = await getEntitlements(o);
  if (ent.state === "past_due") return res.status(409).json({ error: "Your last payment failed — update your card before adding users." });
  if (ent.maxUsers !== null && await seatCount(o) >= ent.maxUsers)
    return res.status(402).json({ error: "team_requires_plan", limit: ent.maxUsers ?? TRIAL_MAX_USERS, detail: "The free trial is for one user. Choose a plan to add your team — billed per user per month." });
  // Unique per workspace: the same person can also be on another company's team.
  if (await db("users").whereRaw("lower(email) = ?", [email]).where({ organization_id: o }).first()) return res.status(409).json({ error: "That person is already on your team." });
  const id = newId();
  await db("users").insert({ id, organization_id: o, name, email, role, password_hash: await bcrypt.hash(crypto.randomBytes(24).toString("hex"), 10) });
  // Add the seat to the PayPal subscription; if PayPal refuses, undo so nobody gets a free seat.
  let billing: string;
  try { billing = await syncSeats(o); }
  catch (e: any) { await db("users").where({ id }).del(); return res.status(502).json({ error: "Couldn't add the seat to your subscription: " + String(e?.message || e).replace(/^paypal_\d+:\s*/, "") }); }
  const inviter = (await db("users").where({ id: req.user!.id }).first())?.name || "Your team";
  let invite: { sent: boolean; error?: string } = { sent: true };
  try { await sendMemberInvite(id, inviter); } catch (e: any) { invite = { sent: false, error: String(e?.message || e) }; }
  activity(o, "member.added", `${name} added to the team as ${role.toLowerCase()}`, { actorId: req.user!.id, refType: "user", refId: id });
  res.status(201).json({ ok: true, id, billing, invite, seats: await seatCount(o) });
});

teamRouter.post("/:id/invite", async (req: AuthRequest, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Only the account owner can resend invites." });
  const u = await db("users").where({ id: req.params.id, organization_id: req.user!.organizationId }).first();
  if (!u || u.role === "OWNER") return res.status(404).json({ error: "not_found" });
  const inviter = (await db("users").where({ id: req.user!.id }).first())?.name || "Your team";
  try { const r = await sendMemberInvite(u.id, inviter); res.json({ ok: true, to: r.to }); }
  catch (e: any) { res.status(502).json({ error: "Couldn't send the invite: " + String(e?.message || e) }); }
});

/** Remove a teammate: frees the seat (credited on the next invoice). Their past campaigns/tickets stay, without an author. */
teamRouter.delete("/:id", async (req: AuthRequest, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: "Only the account owner can remove users." });
  const o = req.user!.organizationId;
  const u = await db("users").where({ id: req.params.id, organization_id: o }).first();
  if (!u) return res.status(404).json({ error: "not_found" });
  if (u.role === "OWNER" || u.id === req.user!.id) return res.status(400).json({ error: "The account owner can't be removed." });
  await db("users").where({ id: u.id }).del();
  let billing = "no_subscription"; let warning: string | undefined;
  try { billing = await syncSeats(o); }
  catch (e: any) { warning = "User removed, but the subscription quantity couldn't be updated yet: " + String(e?.message || e); console.error("[seats]", warning); }
  res.json({ ok: true, billing, warning, seats: await seatCount(o) });
});
