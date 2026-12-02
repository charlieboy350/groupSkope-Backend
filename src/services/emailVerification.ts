import crypto from "crypto";
import { db } from "../lib/db";
import { tokenHash } from "./invites";
import { sendEmail, verifyEmailEmail, appUrl } from "./mailer";

/**
 * Email verification: a new account (or a changed email) must click an emailed link before it can link a WhatsApp
 * number. Invited users are verified when they accept (the invite reached their inbox), and so is anyone who
 * resets their password by email. Superadmins are never blocked.
 */
const LINK_DAYS = 3;
export const RESEND_GAP_MS = 60_000;
export const EMAIL_NOT_VERIFIED = "Confirm your email first — we sent you a link. Check your inbox (and spam), or resend it from the banner at the top.";

/** Make a fresh link and email it. Throws if the email can't be sent. */
export async function sendVerification(userId: string) {
  const u = await db("users").where({ id: userId }).first();
  if (!u || u.email_verified_at) return;
  const token = crypto.randomBytes(32).toString("hex");
  await db("users").where({ id: userId }).update({ email_verify_token_hash: tokenHash(token), email_verify_sent_at: new Date() });
  await sendEmail({ to: u.email, ...verifyEmailEmail(u.name, `${appUrl()}/verify-email?token=${token}`) });
}
export const sendVerificationSafe = (userId: string) => sendVerification(userId).catch(e => console.error("[email] verification failed:", (e as Error).message));

/** Check a link. Returns the user it verified, or null if the link is wrong or too old. */
export async function confirmVerification(token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const u = await db("users").where({ email_verify_token_hash: tokenHash(token) }).first();
  if (!u) return null;
  if (!u.email_verify_sent_at || Date.now() - +new Date(u.email_verify_sent_at) > LINK_DAYS * 86400_000) return null;
  await db("users").where({ id: u.id }).update({ email_verified_at: new Date(), email_verify_token_hash: null, updated_at: new Date() });
  // A changed email (account older than a day) has had its welcome already.
  return { ...u, email_verified_at: new Date(), welcomed: Date.now() - +new Date(u.created_at) > 86400_000 };
}

/** Mark verified without a link (the user proved they own the inbox some other way). */
export const markVerified = (userId: string) => db("users").where({ id: userId }).whereNull("email_verified_at")
  .update({ email_verified_at: new Date(), email_verify_token_hash: null });

export async function isVerified(userId: string) {
  const u = await db("users").where({ id: userId }).first("email_verified_at");
  return !!u?.email_verified_at;
}
