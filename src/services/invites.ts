import crypto from "crypto";
import { db, newId } from "../lib/db";
import { PLANS, PlanId } from "../shared";
import { sendEmail, inviteEmail, memberInviteEmail, appUrl } from "./mailer";

/** One-time links stored as SHA-256 hashes in password_resets (purpose 'invite' | 'reset'). */
export const tokenHash = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const INVITE_TTL = 7 * 86_400_000;

async function newInviteLink(userId: string): Promise<string> {
  await db("password_resets").where({ user_id: userId, purpose: "invite" }).whereNull("used_at").update({ used_at: new Date() });
  const token = crypto.randomBytes(32).toString("base64url");
  await db("password_resets").insert({ id: newId(), user_id: userId, token_hash: tokenHash(token), purpose: "invite", expires_at: new Date(Date.now() + INVITE_TTL) });
  return `${appUrl()}/accept-invite?token=${token}`;
}

/** Email a team member (added from Settings → Team) a link to set their password and join. */
export async function sendMemberInvite(userId: string, inviterName: string): Promise<{ to: string }> {
  const user = await db("users").where({ id: userId }).first(); if (!user) throw new Error("user not found");
  const org = await db("organizations").where({ id: user.organization_id }).first();
  await sendEmail({ to: user.email, ...memberInviteEmail({ name: user.name, company: org?.name || "your team", inviter: inviterName || "Your team", url: await newInviteLink(userId) }) });
  return { to: user.email };
}

/** Email the owner of a company an invite link to set their password (old open invites are cancelled). */
export async function sendOwnerInvite(orgId: string): Promise<{ to: string }> {
  const [org, owner, sub] = await Promise.all([
    db("organizations").where({ id: orgId }).first(),
    db("users").where({ organization_id: orgId, role: "OWNER" }).orderBy("created_at", "asc").first(),
    db("subscriptions").where({ organization_id: orgId }).first(),
  ]);
  if (!org || !owner) throw new Error("no owner to invite");
  await db("password_resets").where({ user_id: owner.id, purpose: "invite" }).whereNull("used_at").update({ used_at: new Date() });
  const token = crypto.randomBytes(32).toString("base64url");
  await db("password_resets").insert({ id: newId(), user_id: owner.id, token_hash: tokenHash(token), purpose: "invite", expires_at: new Date(Date.now() + INVITE_TTL) });
  const trialDays = sub?.status === "trialing" && sub.current_period_end ? Math.max(0, Math.ceil((new Date(sub.current_period_end).getTime() - Date.now()) / 86_400_000)) : 0;
  await sendEmail({ to: owner.email, ...inviteEmail({ name: owner.name, company: org.name, url: `${appUrl()}/accept-invite?token=${token}`,
    trialDays, planName: PLANS[(sub?.plan_id as PlanId) || "core_29"]?.name || "Core" }) });
  return { to: owner.email };
}

/** Latest invite for a user: sent / accepted / expired (for the admin view). */
export async function inviteStatus(userId: string) {
  const row = await db("password_resets").where({ user_id: userId, purpose: "invite" }).orderBy("created_at", "desc").first();
  if (!row) return null;
  return { sentAt: row.created_at, acceptedAt: row.used_at && new Date(row.used_at) <= new Date(row.expires_at) ? row.used_at : null,
    expiresAt: row.expires_at, expired: !row.used_at && new Date(row.expires_at).getTime() < Date.now() };
}
