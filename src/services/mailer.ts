import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

/**
 * Transactional email through Amazon SES (v2 API).
 *   EMAIL_FROM   sender, e.g. "GroupSkope <no-reply@groupskope.com>" — its domain must be verified in SES
 *   SES_REGION   defaults to AWS_REGION (ap-southeast-2)
 *   APP_URL      frontend address used in links, e.g. https://app.groupskope.com
 * Credentials: the same AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (or EC2 role), with ses:SendEmail permission.
 * Without EMAIL_FROM nothing is sent: the email is logged instead (local development).
 */
let client: SESv2Client | null = null;
const ses = () => (client ??= new SESv2Client({ region: process.env.SES_REGION || process.env.AWS_REGION || "ap-southeast-2" }));
export const emailEnabled = () => !!process.env.EMAIL_FROM;
export const appUrl = () => (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");

export type Email = { to: string; subject: string; html: string; text: string };

/** Support contact shown at the bottom of every email. */
export const SUPPORT = { email: "support@nerdstech.co", phone: "+1 559-315-3648", phoneHref: "tel:+15593153648" };
const textFooter = `\n—\nNeed help? ${SUPPORT.email} · ${SUPPORT.phone}\nGroupSkope by Nerdstech.Co LLC\n`;

/** Send one email. Throws on SES errors so callers can decide (most call it fire-and-forget via sendSafe). */
export async function sendEmail(m: Email): Promise<void> {
  if (!emailEnabled()) { console.log(`[email] (not sent — EMAIL_FROM unset) to=${m.to} subject="${m.subject}"\n${m.text}${textFooter}`); return; }
  await ses().send(new SendEmailCommand({
    FromEmailAddress: process.env.EMAIL_FROM,
    Destination: { ToAddresses: [m.to] },
    Content: { Simple: { Subject: { Data: m.subject, Charset: "UTF-8" },
      Body: { Html: { Data: m.html, Charset: "UTF-8" }, Text: { Data: m.text + textFooter, Charset: "UTF-8" } } } },
  }));
}

/** Never throws — for emails that must not break the request that triggered them (welcome, notifications). */
export const sendSafe = (m: Email) => sendEmail(m).catch(e => console.error(`[email] failed to=${m.to} subject="${m.subject}":`, (e as Error).message));

// ── templates ────────────────────────────────────────────────────────────────
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** Branded HTML shell (inline styles: email clients ignore <style>). */
function layout(title: string, bodyHtml: string, cta?: { label: string; url: string }) {
  const button = cta ? `<tr><td style="padding:8px 0 4px"><a href="${esc(cta.url)}" style="display:inline-block;background:#008069;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px;font-size:15px">${esc(cta.label)}</a></td></tr>` : "";
  return `<!doctype html><html><body style="margin:0;background:#f4f6f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#334155">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f5;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:14px;padding:28px 28px 24px;border:1px solid #e2e8f0">
<tr><td style="padding-bottom:18px;font-size:20px;font-weight:800;letter-spacing:-0.02em"><span style="color:#0f172a">group</span><span style="color:#00a884">Skope</span></td></tr>
<tr><td style="font-size:20px;font-weight:700;color:#0f172a;padding-bottom:10px">${esc(title)}</td></tr>
<tr><td style="font-size:15px;line-height:1.6">${bodyHtml}</td></tr>
${button}
<tr><td style="padding-top:22px;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;margin-top:18px">Need help? <a href="mailto:${SUPPORT.email}" style="color:#008069;text-decoration:none">${SUPPORT.email}</a> · <a href="${SUPPORT.phoneHref}" style="color:#008069;text-decoration:none">${SUPPORT.phone}</a><br>GroupSkope by Nerdstech.Co LLC · Your support team’s best friend in WhatsApp groups</td></tr>
</table></td></tr></table></body></html>`;
}

/** To support: a report sent from the app's "Report an issue". */
export function feedbackEmail(o: { ref: string; kind: string; message: string; wantsCall: boolean; phone: string | null; area: string | null; page: string | null;
  user: string; email: string; company: string }): Pick<Email, "subject" | "html" | "text"> {
  const label = o.kind === "payment" ? "Payment issue" : o.kind === "feedback" ? "Feedback" : "Issue";
  const call = o.wantsCall ? `Wants a call back: ${o.phone}` : "No call requested";
  const lines = [`From: ${o.user} <${o.email}>`, `Company: ${o.company}`, `Area: ${o.area || "—"} (${o.page || "—"})`, call];
  return {
    subject: `${o.wantsCall ? "📞 " : ""}[${label} #${o.ref}] ${o.company || o.email}: ${o.message.slice(0, 60)}`,
    html: layout(`${label} #${o.ref}`, `<p>${lines.map(esc).join("<br>")}</p><p style="white-space:pre-wrap;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px">${esc(o.message)}</p>`,
      { label: "Open in the admin portal", url: `${appUrl()}/admin/feedback` }),
    text: `${label} #${o.ref}\n${lines.join("\n")}\n\n${o.message}\n\n${appUrl()}/admin/feedback`,
  };
}

export function welcomeEmail(name: string): Pick<Email, "subject" | "html" | "text"> {
  const url = `${appUrl()}/onboarding`;
  return {
    subject: "Welcome to GroupSkope",
    html: layout(`Welcome, ${name || "there"} 👋`,
      `<p style="margin:0 0 12px">Your 14-day free trial has started. Link your WhatsApp number, pick the groups you want to manage, and send your first campaign.</p>`,
      { label: "Connect WhatsApp", url }),
    text: `Welcome to GroupSkope, ${name || "there"}!\n\nYour 14-day free trial has started. Link your WhatsApp number and pick your groups:\n${url}\n`,
  };
}

export function resetPasswordEmail(name: string, url: string): Pick<Email, "subject" | "html" | "text"> {
  return {
    subject: "Reset your GroupSkope password",
    html: layout("Reset your password",
      `<p style="margin:0 0 12px">Hi ${esc(name || "there")}, we got a request to reset your password. The link works for 1 hour and only once.</p>
       <p style="margin:0 0 12px;color:#64748b;font-size:13px">Didn't ask for this? Ignore this email — your password stays the same.</p>`,
      { label: "Choose a new password", url }),
    text: `Hi ${name || "there"},\n\nReset your GroupSkope password (link valid for 1 hour, one use):\n${url}\n\nDidn't ask for this? Ignore this email.\n`,
  };
}

export function inviteEmail(o: { name: string; company: string; url: string; trialDays: number; planName: string }): Pick<Email, "subject" | "html" | "text"> {
  const offer = o.trialDays > 0
    ? `Your ${o.trialDays}-day free trial of the ${o.planName} plan is ready — no card needed.`
    : `Your ${o.planName} plan is ready — you'll choose how to pay right after setting your password.`;
  return {
    subject: `You're invited to GroupSkope — ${o.company}`,
    html: layout(`Welcome to GroupSkope, ${o.name || "there"} 👋`,
      `<p style="margin:0 0 12px">We've set up <b>${esc(o.company)}</b> on GroupSkope — your support team’s best friend in WhatsApp groups: campaigns, tickets and AI replies in one place.</p>
       <p style="margin:0 0 12px">${esc(offer)}</p>
       <p style="margin:0 0 12px;color:#64748b;font-size:13px">The link works for 7 days.</p>`,
      { label: "Set your password", url: o.url }),
    text: `Welcome to GroupSkope, ${o.name || "there"}!\n\nWe've set up ${o.company} on GroupSkope. ${offer}\n\nSet your password (link valid for 7 days):\n${o.url}\n`,
  };
}

export function memberInviteEmail(o: { name: string; company: string; inviter: string; url: string }): Pick<Email, "subject" | "html" | "text"> {
  return {
    subject: `${o.inviter} invited you to ${o.company} on groupSkope`,
    html: layout(`Join ${o.company} on groupSkope`,
      `<p style="margin:0 0 12px">Hi ${esc(o.name || "there")}, <b>${esc(o.inviter)}</b> added you to <b>${esc(o.company)}</b> — chats, campaigns and tickets for your WhatsApp groups in one place.</p>
       <p style="margin:0 0 12px;color:#64748b;font-size:13px">The link works for 7 days.</p>`,
      { label: "Set your password", url: o.url }),
    text: `Hi ${o.name || "there"},\n\n${o.inviter} added you to ${o.company} on groupSkope. Set your password (link valid for 7 days):\n${o.url}\n`,
  };
}

export function slaBreachEmail(o: { name: string; number: number; title: string; priority: string; group: string | null; dueAt: Date; url: string }): Pick<Email, "subject" | "html" | "text"> {
  const subject = `Ticket #${o.number} is past its SLA: ${o.title.slice(0, 80)}`;
  const due = o.dueAt.toUTCString();
  return { subject,
    html: layout(`Ticket #${o.number} is overdue`, `<p>Hi ${esc(o.name)},</p><p><b>${esc(o.title)}</b> (${esc(o.priority.toLowerCase())} priority${o.group ? `, from ${esc(o.group)}` : ""}) was due <b>${esc(due)}</b> and is still open.</p>`, { label: "Open the ticket", url: o.url }),
    text: `Hi ${o.name},\n\nTicket #${o.number} "${o.title}" (${o.priority.toLowerCase()} priority${o.group ? `, from ${o.group}` : ""}) was due ${due} and is still open.\n\nOpen it: ${o.url}\n` };
}

export function verifyEmailEmail(name: string, url: string): Pick<Email, "subject" | "html" | "text"> {
  return {
    subject: "Confirm your email for GroupSkope",
    html: layout("Confirm your email",
      `<p style="margin:0 0 12px">Hi ${esc(name || "there")}, please confirm this is your email address to open your GroupSkope account and start your free trial.</p>
       <p style="margin:0 0 12px;color:#64748b;font-size:13px">The link works for 3 days. Didn't sign up? Ignore this email.</p>`,
      { label: "Confirm my email", url }),
    text: `Hi ${name || "there"},\n\nConfirm your email for GroupSkope (link valid for 3 days):\n${url}\n\nDidn't sign up? Ignore this email.\n`,
  };
}
