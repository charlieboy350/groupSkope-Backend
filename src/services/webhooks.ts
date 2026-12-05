import crypto from "crypto";
import dns from "dns/promises";
import net from "net";
import { db, newId } from "../lib/db";
import { encrypt, decrypt } from "./integrations";
import { getEntitlements } from "./access";

/**
 * Outgoing webhooks. emitEvent() writes one delivery row per subscribed webhook; a worker posts them
 * (signed with HMAC-SHA256) and retries failures with backoff. Deliveries only go to public https URLs.
 */
export const WEBHOOK_EVENTS = {
  "message.received": "A new message arrived in a group",
  "message.sent": "A message was sent to a group (from groupSkope, the API or the phone)",
  "ticket.created": "A ticket was created",
  "ticket.updated": "A ticket's status, priority, title, description, assignee or due time changed",
  "ticket.commented": "A teammate added a comment to a ticket",
  "ticket.sla_breached": "An open ticket passed its SLA due time",
  "chat.assigned": "A chat was assigned to a teammate (or unassigned) — by hand, automatically or by replying first",
  "group.created": "A WhatsApp group was created from groupSkope or the API",
  "group.members_changed": "People joined, left, were added/removed or made/removed as admins",
  "campaign.sent": "A campaign finished sending (with how many groups it reached and how many failed)",
  "contact.created": "A new person was added to Contacts (they messaged or joined a group you manage)",
} as const;
export type WebhookEvent = keyof typeof WEBHOOK_EVENTS | "ping";
export const isWebhookEvent = (e: string): e is keyof typeof WEBHOOK_EVENTS => e in WEBHOOK_EVENTS;

/** Retry schedule after a failed attempt (attempt 1 is immediate). */
const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 24 * 3600_000];
const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
/** A webhook that fails this many deliveries in a row is switched off (the owner can turn it back on). */
const DISABLE_AFTER = 50;
const TIMEOUT_MS = 10_000;

export const newWebhookSecret = () => "whsec_" + crypto.randomBytes(24).toString("base64url");
export const sealSecret = (s: string) => encrypt(s);
export const openSecret = (s: string) => decrypt(s);

/** `X-GroupSkope-Signature: t=<unix seconds>,v1=<hex hmac_sha256(secret, "<t>.<raw body>")>` */
export function signPayload(secret: string, body: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

// ── URL safety: never let a webhook reach the server itself or a private network ──
function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateIp(v.slice(7));
  return v === "::" || v === "::1" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb");
}
/** Throws a readable error if the URL isn't a public https endpoint. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("Enter a full URL, e.g. https://example.com/groupskope-webhook"); }
  if (u.protocol !== "https:") throw new Error("Webhook URLs must start with https://");
  if (u.username || u.password) throw new Error("Don't put a username or password in the URL — check the signature header instead.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) throw new Error("Webhook URLs must be on the public internet.");
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map(a => a.address);
  if (!addrs.length) throw new Error(`Couldn't find ${host} — check the address.`);
  if (addrs.some(isPrivateIp)) throw new Error("Webhook URLs must be on the public internet, not a private or internal address.");
  return u;
}

// ── Emitting ──
/** Enabled webhooks per workspace, cached briefly (message.received fires a lot). */
const cache = new Map<string, { at: number; hooks: any[] }>();
export const clearWebhookCache = (orgId: string) => cache.delete(orgId);
async function hooksFor(orgId: string) {
  const c = cache.get(orgId);
  if (c && Date.now() - c.at < 30_000) return c.hooks;
  const hooks = await db("webhooks").where({ organization_id: orgId, enabled: true });
  cache.set(orgId, { at: Date.now(), hooks });
  return hooks;
}

/** Queue an event for every webhook of the workspace subscribed to it. Never throws (callers fire and forget). */
export async function emitEvent(orgId: string, event: keyof typeof WEBHOOK_EVENTS, data: Record<string, unknown>): Promise<void> {
  try {
    const hooks = (await hooksFor(orgId)).filter(h => (Array.isArray(h.events) ? h.events : []).includes(event));
    if (!hooks.length) return;
    if (!(await getEntitlements(orgId)).features.includes("integrations")) return; // Pro only
    await queue(orgId, hooks.map(h => h.id), event, data);
  } catch (e: any) { console.error("[webhooks] emit failed:", e?.message || e); }
}
/** Test delivery to one webhook (Settings → "Send test"). Returns the delivery id. */
export async function sendPing(orgId: string, webhookId: string) {
  const [id] = await queue(orgId, [webhookId], "ping", { message: "Test event from groupSkope — your webhook is set up correctly." });
  return id;
}
async function queue(orgId: string, webhookIds: string[], event: WebhookEvent, data: Record<string, unknown>) {
  const now = new Date();
  const rows = webhookIds.map(webhook_id => { const id = newId();
    return { id, webhook_id, organization_id: orgId, event, next_attempt_at: now,
      payload: JSON.stringify({ id, event, createdAt: now.toISOString(), workspaceId: orgId, data }) }; });
  await db("webhook_deliveries").insert(rows);
  kick();
  return rows.map(r => r.id);
}

// ── Delivering ──
let running = false; let again = false;
/** Process due deliveries now (coalesces concurrent calls). Only active where the worker runs. */
function kick() { if (!workerOn) return; if (running) { again = true; return; } run().catch(e => console.error("[webhooks] worker:", e?.message || e)); }
async function run() {
  running = true;
  try {
    do {
      again = false;
      // Claim due rows: pushing next_attempt_at forward means a crash mid-send just retries later.
      const claimed: any[] = (await db.raw(`
        UPDATE webhook_deliveries SET attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes', updated_at = now()
        WHERE id IN (SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now()
                     ORDER BY next_attempt_at LIMIT 25 FOR UPDATE SKIP LOCKED)
        RETURNING *`)).rows;
      await Promise.all(claimed.map(deliver));
      if (claimed.length === 25) again = true;
    } while (again);
  } finally { running = false; }
}

async function deliver(d: any) {
  const hook = await db("webhooks").where({ id: d.webhook_id }).first();
  if (!hook || (!hook.enabled && d.event !== "ping")) {
    await db("webhook_deliveries").where({ id: d.id }).update({ status: "failed", error: "Webhook removed or turned off", updated_at: new Date() }); return;
  }
  const body = typeof d.payload === "string" ? d.payload : JSON.stringify(d.payload);
  let status: number | null = null; let error: string | null = null;
  try {
    await assertPublicUrl(hook.url); // re-checked each time: DNS can change after the webhook was saved
    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(hook.url, { method: "POST", body, redirect: "manual", signal: ctrl.signal, headers: {
        "Content-Type": "application/json", "User-Agent": "groupSkope-Webhooks/1.0",
        "X-GroupSkope-Event": d.event, "X-GroupSkope-Delivery": d.id,
        "X-GroupSkope-Signature": signPayload(openSecret(hook.secret), body) } });
      status = r.status;
      if (r.status < 200 || r.status >= 300) error = r.status >= 300 && r.status < 400 ? `Redirect (${r.status}) — webhooks don't follow redirects; use the final URL` : `Your endpoint answered ${r.status}`;
      r.body?.cancel().catch(() => {});
    } finally { clearTimeout(timer); }
  } catch (e: any) { error = e?.name === "AbortError" ? `No answer within ${TIMEOUT_MS / 1000} seconds` : String(e?.message || e).slice(0, 500); }

  const now = new Date();
  if (!error) {
    await db("webhook_deliveries").where({ id: d.id }).update({ status: "success", response_status: status, error: null, delivered_at: now, updated_at: now });
    await db("webhooks").where({ id: hook.id }).update({ consecutive_failures: 0, last_status: status, last_delivery_at: now });
    return;
  }
  const finalTry = d.attempts >= MAX_ATTEMPTS || d.event === "ping"; // pings are one-shot: the user is watching
  await db("webhook_deliveries").where({ id: d.id }).update({ status: finalTry ? "failed" : "pending", response_status: status, error,
    next_attempt_at: new Date(Date.now() + (BACKOFF_MS[d.attempts - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1])), updated_at: now });
  const fails = (hook.consecutive_failures || 0) + 1;
  await db("webhooks").where({ id: hook.id }).update({ consecutive_failures: fails, last_status: status, last_delivery_at: now,
    ...(fails >= DISABLE_AFTER && d.event !== "ping" ? { enabled: false, disabled_reason: `Turned off after ${fails} failed deliveries in a row. Last error: ${error}` } : {}) });
  if (fails >= DISABLE_AFTER) clearWebhookCache(hook.organization_id);
}

let workerOn = false;
/** Started on the server (not in local live mode): delivers queued events and retries due ones. */
export function startWebhookWorker() {
  if (workerOn) return; workerOn = true;
  setInterval(kick, 15_000).unref(); kick();
  // Keep 30 days of delivery history.
  setInterval(() => { db("webhook_deliveries").where("created_at", "<", new Date(Date.now() - 30 * 86400_000)).del().catch(() => {}); }, 6 * 3600_000).unref();
}
