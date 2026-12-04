import { Router } from "express";
import { activity } from "../services/activity";
import crypto from "crypto";
import { newCompanySandbox } from "../services/paypal";
import { TERMS_VERSION } from "../shared";
import { sendEmail, sendSafe, welcomeEmail, resetPasswordEmail, appUrl } from "../services/mailer";
import { isDisposableEmail, DISPOSABLE_MSG, domainAcceptsMail, NO_MAIL_MSG } from "../lib/disposableEmails";
import { sendVerification, sendVerificationSafe, confirmVerification, markVerified, RESEND_GAP_MS } from "../services/emailVerification"; import bcrypt from "bcryptjs";
import { db, newId } from "../lib/db"; import { getEntitlements } from "../services/access"; import { signToken, requireAuth, isSuperAdmin, isSuperAdminEmail, AuthRequest, orgSuspended, SUSPENDED_MSG } from "../middleware/auth";
export const authRouter = Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** An email is unique per workspace, so one address can have an account in several workspaces. */
const accountsFor = (email: unknown) => db("users").whereRaw("lower(email) = lower(?)", [String(email || "").trim()]).orderBy("created_at", "asc");
/** The accounts whose password matches; `organizationId` narrows to the workspace picked at login. */
async function matchingAccounts(email: unknown, password: unknown, organizationId?: unknown) {
  const out: any[] = [];
  for (const u of await accountsFor(email)) {
    if (organizationId && u.organization_id !== organizationId) continue;
    if (await bcrypt.compare(String(password || ""), u.password_hash)) out.push(u);
  }
  return out;
}
/** Workspace choices shown at login when one email + password opens more than one. */
const workspaceChoices = async (users: any[]) => {
  const orgs = await db("organizations").whereIn("id", users.map(u => u.organization_id)).select("id", "name");
  const name = new Map(orgs.map((o: any) => [o.id, o.name]));
  return users.map(u => ({ organizationId: u.organization_id, name: name.get(u.organization_id) || "Workspace", role: u.role }));
};
/** Public user payload — never includes password_hash. Allowlisted emails are promoted to PLATFORM_ADMIN. */
const pub = (u: any) => { const sa = isSuperAdmin(u); return { id: u.id, email: u.email, name: u.name, role: sa ? "PLATFORM_ADMIN" : u.role, organizationId: u.organization_id, isSuperAdmin: sa }; };
/** Profile fields for /me (kept out of the JWT — the avatar can be a few KB). */
const profile = (u: any) => ({ avatarUrl: u.avatar_url || null, phone: u.phone || null, jobTitle: u.job_title || null,
  /** Which Terms version this user accepted; the app asks again whenever TERMS_VERSION moves on. */
  termsVersion: u.terms_version || null, needsTermsAcceptance: u.terms_version !== TERMS_VERSION,
  /** Must be true before a WhatsApp number can be linked (superadmins are never blocked). */
  emailVerified: !!u.email_verified_at || isSuperAdmin(u) });
/** Why this workspace's free trial was ended early (number already trialled elsewhere), if it was. */
const trialBlock = async (orgId: string) => { const o = await db("organizations").where({ id: orgId }).first("trial_blocked_at", "trial_blocked_reason", "trial_exempt");
  return o?.trial_blocked_at && !o.trial_exempt ? { at: o.trial_blocked_at, reason: o.trial_blocked_reason } : null; };
/** Onboarding = org has a CONNECTED WhatsApp connection AND at least 1 selected group. Drives wizard vs dashboard routing. */
export const onboardingState = async (organizationId: string) => {
  const conn = await db("whatsapp_connections").where({ organization_id: organizationId, status: "CONNECTED" }).first();
  const sel = await db("wa_groups").where({ organization_id: organizationId, selected: true, kind: "group" }).count<{ count: string }>("id as count").first();
  const selectedGroups = Number(sel?.count || 0);
  const whatsappConnected = !!conn;
  return { whatsappConnected, selectedGroups, onboardingCompleted: whatsappConnected && selectedGroups >= 1 };
};
/** User payload enriched with onboarding state (fields live both on `user` and at response top level). */
const pubWithOnboarding = async (u: any) => ({ ...pub(u), ...profile(u), ...(await onboardingState(u.organization_id)), entitlements: await getEntitlements(u.organization_id), trialBlocked: await trialBlock(u.organization_id),
  ...(await orgBrand(u.organization_id)),
  workspaces: await workspacesOf(u) });
/** Company name and logo for the sidebar. Reads the row whole so it works before the logo migration has run. */
async function orgBrand(orgId: string) {
  const o = await db("organizations").where({ id: orgId }).first();
  return { organizationName: o?.name || null, organizationLogo: o?.logo_url || null };
}
/** Every workspace this email is on (one account per workspace) — the top-right menu switches between them. */
async function workspacesOf(u: any) {
  const accounts = await db("users as u").join("organizations as o", "o.id", "u.organization_id")
    .whereRaw("lower(u.email) = lower(?)", [u.email]).orderBy("o.name", "asc").select("u.organization_id", "u.role", "o.name", db.raw("to_jsonb(o) ->> 'logo_url' as logo_url"));
  return accounts.map((a: any) => ({ organizationId: a.organization_id, name: a.name, logoUrl: a.logo_url || null, role: a.role, current: a.organization_id === u.organization_id }));
}
/** Persist the PLATFORM_ADMIN promotion so the role is visible in the DB / admin user list. */
const promoteIfAllowlisted = async (u: any) => {
  if (u && u.role !== "PLATFORM_ADMIN" && isSuperAdminEmail(u.email)) { await db("users").where({ id: u.id }).update({ role: "PLATFORM_ADMIN" }); u.role = "PLATFORM_ADMIN"; }
  return u;
};
authRouter.post("/register", async (req, res) => {
  const { name, email, password, orgName, planId, acceptTerms } = req.body ?? {};
  if (!email || !password || !name) return res.status(400).json({ error: "name, email, password required" });
  if (acceptTerms !== true) return res.status(400).json({ error: "Please accept the Terms of Service and Privacy Policy to create an account." });
  if (!EMAIL_RE.test(String(email).trim())) return res.status(400).json({ error: "enter a valid email" });
  if (isDisposableEmail(email)) return res.status(400).json({ error: DISPOSABLE_MSG, code: "disposable_email" });
  if (!(await domainAcceptsMail(email))) return res.status(400).json({ error: NO_MAIL_MSG, code: "email_domain_no_mail" });
  const existing = await accountsFor(email);
  if (existing.length) {
    // An account nobody ever confirmed (e.g. someone typed this address by mistake) doesn't block the real owner:
    // signing up again replaces it — but only a lone, unconfirmed owner with no linked WhatsApp number.
    for (const u of existing) if (!(await replaceableSignup(u))) return res.status(409).json({ error: "This email already has a GroupSkope account — log in instead.", code: "email_registered" });
    for (const u of existing) await db("organizations").where({ id: u.organization_id }).del(); // cascades to the empty workspace
  }
  const userId = newId();
  const orgId = newId();
  await db.transaction(async trx => {
    // Live payments by default; sign-ups from PAYPAL_SANDBOX_EMAIL_DOMAINS (if set) start in the PayPal sandbox.
    await trx("organizations").insert({ id: orgId, name: orgName || `${name}'s Business`, paddle_sandbox: newCompanySandbox(email) });
    await trx("subscriptions").insert({ id: newId(), organization_id: orgId, plan_id: planId === "pro_40" ? "pro_40" : "core_29",
      current_period_end: new Date(Date.now() + 14 * 86400_000) }); // 14-day trial
    await trx("ai_configs").insert({ id: newId(), organization_id: orgId });
    await trx("users").insert({ id: userId, organization_id: orgId, name, email, role: isSuperAdminEmail(email) ? "PLATFORM_ADMIN" : "OWNER", password_hash: await bcrypt.hash(password, 10),
      terms_accepted_at: new Date(), terms_version: TERMS_VERSION });
  });
  const user = await db("users").where({ id: userId }).first();
  // No session until the email is confirmed: a mistyped address can never be logged into.
  if (!isSuperAdminEmail(user.email)) {
    try { await sendVerification(user.id); }
    catch (e) { console.error("[email] verification failed:", (e as Error).message); }
    return res.status(201).json({ verificationRequired: true, email: user.email });
  }
  await markVerified(user.id);
  sendSafe({ to: user.email, ...welcomeEmail(user.name) });
  const payload = await pubWithOnboarding(user);
  res.status(201).json({ token: signToken(pub(user)), user: payload, onboardingCompleted: payload.onboardingCompleted, whatsappConnected: payload.whatsappConnected, selectedGroups: payload.selectedGroups });
});
authRouter.post("/login", async (req, res) => {
  const matches = await matchingAccounts(req.body?.email, req.body?.password, req.body?.organizationId);
  if (!matches.length) return res.status(401).json({ error: "Email or password is incorrect." });
  // Same person on several teams: ask which workspace, then the app logs in again with organizationId.
  if (matches.length > 1) return res.json({ chooseWorkspace: true, workspaces: await workspaceChoices(matches) });
  const user = matches[0];
  await promoteIfAllowlisted(user);
  if (!isSuperAdmin(user) && await orgSuspended(user.organization_id)) return res.status(403).json({ error: SUSPENDED_MSG, code: "account_suspended" });
  if (!user.email_verified_at && !isSuperAdmin(user))
    return res.status(403).json({ error: "Confirm your email to log in — open the link we sent you.", code: "email_not_verified", email: user.email });
  const payload = await pubWithOnboarding(user);
  res.json({ token: signToken(pub(user)), user: payload, onboardingCompleted: payload.onboardingCompleted, whatsappConnected: payload.whatsappConnected, selectedGroups: payload.selectedGroups });
});

/** Can a new sign-up take over this address? Only if nobody ever confirmed it and its workspace is empty. */
async function replaceableSignup(u: any): Promise<boolean> {
  if (u.email_verified_at || isSuperAdmin(u) || u.role !== "OWNER") return false;
  const [users, linked, paid] = await Promise.all([
    db("users").where({ organization_id: u.organization_id }).count<{ c: string }[]>("id as c"),
    db("whatsapp_connections").where({ organization_id: u.organization_id }).whereNotNull("phone_number").first("id"),
    db("subscriptions").where({ organization_id: u.organization_id }).whereNotNull("paypal_subscription_id").first("id"),
  ]);
  return Number(users[0].c) === 1 && !linked && !paid;
}
authRouter.get("/me", requireAuth, async (req: AuthRequest, res) => {
  const user = await db("users").where({ id: req.user!.id }).first();
  if (!user) return res.json({ user: { ...req.user, isSuperAdmin: isSuperAdmin(req.user) } });
  await promoteIfAllowlisted(user);
  const payload = await pubWithOnboarding(user);
  res.json({ user: payload, onboardingCompleted: payload.onboardingCompleted, whatsappConnected: payload.whatsappConnected, selectedGroups: payload.selectedGroups });
});

/** Accept the current Terms of Service & Privacy Policy (existing users, after the terms change). */
authRouter.post("/accept-terms", requireAuth, async (req: AuthRequest, res) => {
  if (req.body?.acceptTerms !== true) return res.status(400).json({ error: "Please accept the Terms of Service and Privacy Policy." });
  if (req.body?.version !== undefined && req.body.version !== TERMS_VERSION) return res.status(409).json({ error: "The terms have changed — reload the page and review the latest version.", termsVersion: TERMS_VERSION });
  await db("users").where({ id: req.user!.id }).update({ terms_accepted_at: new Date(), terms_version: TERMS_VERSION, updated_at: new Date() });
  res.json({ ok: true, termsVersion: TERMS_VERSION });
});

/** Update your own profile. Returns a fresh token (email/name live in the JWT). */
authRouter.patch("/me", requireAuth, async (req: AuthRequest, res) => {
  const { name, email, phone, jobTitle, avatarUrl } = req.body ?? {};
  const patch: any = { updated_at: new Date() };
  if (name !== undefined) { if (!String(name).trim()) return res.status(400).json({ error: "name is required" }); patch.name = String(name).trim().slice(0, 120); }
  if (email !== undefined) {
    const e = String(email).trim().toLowerCase();
    if (!EMAIL_RE.test(e)) return res.status(400).json({ error: "enter a valid email" });
    if (isDisposableEmail(e)) return res.status(400).json({ error: DISPOSABLE_MSG, code: "disposable_email" });
    if (!(await domainAcceptsMail(e))) return res.status(400).json({ error: NO_MAIL_MSG, code: "email_domain_no_mail" });
    if (await db("users").whereRaw("lower(email) = ?", [e]).where({ organization_id: req.user!.organizationId }).whereNot({ id: req.user!.id }).first()) return res.status(409).json({ error: "Someone on your team already uses that email." });
    const cur = await db("users").where({ id: req.user!.id }).first("email");
    if (String(cur?.email || "").toLowerCase() !== e) { patch.email = e; patch.email_verified_at = null; patch.email_verify_token_hash = null; } // new address: confirm it again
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
  if (patch.email) { if (isSuperAdmin(user)) await markVerified(user.id); else sendVerificationSafe(user.id); }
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

/** Open another workspace this email is on, without logging in again. The email must be confirmed (it proves
 *  the inbox is theirs); a teammate invite not yet accepted is accepted by switching into it. */
authRouter.post("/switch-workspace", requireAuth, async (req: AuthRequest, res) => {
  const me = await db("users").where({ id: req.user!.id }).first();
  const orgId = String(req.body?.organizationId || "");
  if (!me) return res.status(401).json({ error: "Please log in again." });
  if (!me.email_verified_at && !isSuperAdmin(me)) return res.status(403).json({ error: "Confirm your email first — then you can switch workspaces.", code: "email_not_verified" });
  const target = await db("users").whereRaw("lower(email) = lower(?)", [me.email]).where({ organization_id: orgId }).first();
  if (!target) return res.status(404).json({ error: "You're not on that workspace's team." });
  if (!isSuperAdmin(target) && await orgSuspended(target.organization_id)) return res.status(403).json({ error: SUSPENDED_MSG, code: "account_suspended" });
  const openInviteRow = await db("password_resets").where({ user_id: target.id, purpose: "invite" }).whereNull("used_at").first();
  if (openInviteRow || !target.email_verified_at) {
    // Same inbox, same person: accept the pending invite and use the password they already have.
    await db.transaction(async trx => {
      if (openInviteRow) {
        await trx("password_resets").where({ user_id: target.id, purpose: "invite" }).whereNull("used_at").update({ used_at: new Date() });
        await trx("users").where({ id: target.id }).update({ password_hash: me.password_hash, updated_at: new Date() });
      }
      await trx("users").where({ id: target.id }).whereNull("email_verified_at").update({ email_verified_at: new Date() });
    });
  }
  const user = await promoteIfAllowlisted(await db("users").where({ id: target.id }).first());
  const payload = await pubWithOnboarding(user);
  res.json({ token: signToken(pub(user)), user: payload, onboardingCompleted: payload.onboardingCompleted });
});

// ── Forgot password: emailed one-time link (1 hour) ─────────────────────────
import { tokenHash } from "../services/invites";

/** Always answers the same way, so it can't be used to find out which emails have accounts. */
authRouter.post("/forgot-password", async (req, res) => {
  const email = String(req.body?.email || "").trim();
  const done = () => res.json({ ok: true, message: "If that email has an account, a reset link is on its way." });
  if (!email) return res.status(400).json({ error: "email required" });
  const user = (await accountsFor(email))[0]; // the reset covers every workspace this email is in
  if (!user) return done();
  // At most 3 links per hour per account.
  const recent = await db("password_resets").where({ user_id: user.id }).where("created_at", ">", new Date(Date.now() - 3600_000)).count<{ c: string }>("id as c").first();
  if (Number(recent?.c || 0) >= 3) return done();
  const token = crypto.randomBytes(32).toString("base64url");
  await db("password_resets").insert({ id: newId(), user_id: user.id, token_hash: tokenHash(token), expires_at: new Date(Date.now() + 3600_000) });
  try { await sendEmail({ to: user.email, ...resetPasswordEmail(user.name, `${appUrl()}/reset-password?token=${token}`) }); }
  catch (e) { console.error("[email] reset link failed:", (e as Error).message); return res.status(502).json({ error: "Couldn't send the email right now — try again in a minute." }); }
  done();
});

authRouter.post("/reset-password", async (req, res) => {
  const token = String(req.body?.token || ""); const password = String(req.body?.password || "");
  if (password.length < 8) return res.status(400).json({ error: "password must be at least 8 characters" });
  const row = token ? await db("password_resets").where({ token_hash: tokenHash(token), purpose: "reset" }).first() : null;
  if (!row || row.used_at || new Date(row.expires_at).getTime() < Date.now()) return res.status(400).json({ error: "This reset link is invalid or has expired — ask for a new one." });
  await db.transaction(async trx => {
    // The link went to this inbox, so it sets the password on every account with this email (one per workspace).
    const owner = await trx("users").where({ id: row.user_id }).first("email");
    const same = trx("users").whereRaw("lower(email) = lower(?)", [owner?.email || ""]);
    await same.clone().update({ password_hash: await bcrypt.hash(password, 10), updated_at: new Date() });
    await same.clone().whereNull("email_verified_at").update({ email_verified_at: new Date() }); // the link reached their inbox
    // Burn this link and any other open ones for the account.
    await trx("password_resets").where({ user_id: row.user_id }).whereNull("used_at").update({ used_at: new Date() });
  });
  res.json({ ok: true });
});

// ── Invites (accounts created by the platform admin) ────────────────────────
const openInvite = async (token: string) => {
  const row = token ? await db("password_resets").where({ token_hash: tokenHash(token), purpose: "invite" }).first() : null;
  return row && !row.used_at && new Date(row.expires_at).getTime() > Date.now() ? row : null;
};
const INVITE_GONE = "This invite link is invalid, already used or expired — ask GroupSkope for a new one, or use “Forgot password”.";

/** Who the invite is for (shown on the accept page). */
authRouter.get("/invite", async (req, res) => {
  const row = await openInvite(String(req.query.token || ""));
  if (!row) return res.status(400).json({ error: INVITE_GONE });
  const user = await db("users").where({ id: row.user_id }).first();
  const org = user && await db("organizations").where({ id: user.organization_id }).first();
  const ent = user ? await getEntitlements(user.organization_id) : null;
  res.json({ email: user?.email, name: user?.name, company: org?.name, trialDays: ent?.state === "trial" ? ent.daysLeft : 0, awaitingPayment: !!ent?.awaitingPayment, planId: ent?.planId });
});

/** Set a password from the invite and log straight in. */
authRouter.post("/accept-invite", async (req, res) => {
  const password = String(req.body?.password || "");
  if (password.length < 8) return res.status(400).json({ error: "password must be at least 8 characters" });
  if (req.body?.acceptTerms !== true) return res.status(400).json({ error: "Please accept the Terms of Service and Privacy Policy." });
  const row = await openInvite(String(req.body?.token || ""));
  if (!row) return res.status(400).json({ error: INVITE_GONE });
  await db.transaction(async trx => {
    await trx("users").where({ id: row.user_id }).update({ password_hash: await bcrypt.hash(password, 10), updated_at: new Date(), terms_accepted_at: new Date(), terms_version: TERMS_VERSION });
    await trx("users").where({ id: row.user_id }).whereNull("email_verified_at").update({ email_verified_at: new Date() }); // the invite reached their inbox
    await trx("password_resets").where({ user_id: row.user_id }).whereNull("used_at").update({ used_at: new Date() });
  });
  const user = await db("users").where({ id: row.user_id }).first();
  if (await orgSuspended(user.organization_id)) return res.status(403).json({ error: SUSPENDED_MSG, code: "account_suspended" });
  activity(user.organization_id, "member.joined", `${user.name} accepted the invite and joined`, { actorId: user.id, refType: "user", refId: user.id });
  const payload = await pubWithOnboarding(user);
  res.json({ token: signToken(pub(user)), user: payload, onboardingCompleted: payload.onboardingCompleted });
});

// ── Email verification ──────────────────────────────────────────────────────
/** The link from the email. Works signed in or out; signed-in tabs pick it up on the next /me. */
authRouter.post("/verify-email", async (req, res) => {
  const u = await confirmVerification(String(req.body?.token || "").trim());
  if (!u) return res.status(400).json({ error: "This link is invalid, already used or expired. Log in with your email and password to get a new one.", code: "verify_link_invalid" });
  // The link reached their inbox: welcome them and open the app (single-use link, like a password reset).
  const user = await db("users").where({ id: u.id }).first();
  if (await orgSuspended(user.organization_id)) return res.json({ ok: true, email: user.email });
  if (!u.welcomed) sendSafe({ to: user.email, ...welcomeEmail(user.name) });
  const payload = await pubWithOnboarding(user);
  res.json({ ok: true, email: user.email, token: signToken(pub(user)), user: payload, onboardingCompleted: payload.onboardingCompleted });
});

/** Not logged in yet (unconfirmed): resend the link — needs the email and password, so strangers can't spam an inbox. */
authRouter.post("/resend-verification-login", async (req, res) => {
  const matches = await matchingAccounts(req.body?.email, req.body?.password, req.body?.organizationId);
  if (!matches.length) return res.status(401).json({ error: "Email or password is incorrect." });
  const user = matches.find(u => !u.email_verified_at);
  if (!user) return res.json({ ok: true, alreadyVerified: true });
  const wait = user.email_verify_sent_at ? RESEND_GAP_MS - (Date.now() - +new Date(user.email_verify_sent_at)) : 0;
  if (wait > 0) return res.status(429).json({ error: `Please wait ${Math.ceil(wait / 1000)} seconds before sending another link.`, retryAfter: Math.ceil(wait / 1000) });
  try { await sendVerification(user.id); }
  catch (e) { console.error("[email] verification failed:", (e as Error).message); return res.status(502).json({ error: "Couldn't send the email right now — try again in a minute." }); }
  res.json({ ok: true, email: user.email });
});
/** Send the link again (at most once a minute). */
authRouter.post("/resend-verification", requireAuth, async (req: AuthRequest, res) => {
  const u = await db("users").where({ id: req.user!.id }).first();
  if (!u) return res.status(404).json({ error: "not_found" });
  if (u.email_verified_at) return res.json({ ok: true, alreadyVerified: true });
  const wait = u.email_verify_sent_at ? RESEND_GAP_MS - (Date.now() - +new Date(u.email_verify_sent_at)) : 0;
  if (wait > 0) return res.status(429).json({ error: `Please wait ${Math.ceil(wait / 1000)} seconds before sending another link.`, retryAfter: Math.ceil(wait / 1000) });
  try { await sendVerification(u.id); }
  catch (e) { console.error("[email] verification failed:", (e as Error).message); return res.status(502).json({ error: "Couldn't send the email right now — try again in a minute." }); }
  res.json({ ok: true, email: u.email });
});
