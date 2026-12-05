import crypto from "crypto";
import { Response, NextFunction } from "express";
import { db, newId } from "../lib/db";
import { AuthRequest, orgSuspended, SUSPENDED_MSG } from "../middleware/auth";
import { getEntitlements } from "./access";

/** Public API keys: "gsk_live_" + 32 random chars. Only a sha256 hash is stored; the full key is shown once. */
const PREFIX = "gsk_live_";
export const hashKey = (key: string) => crypto.createHash("sha256").update(key).digest("hex");
export async function createApiKey(orgId: string, userId: string, name: string) {
  const key = PREFIX + crypto.randomBytes(24).toString("base64url");
  const row = { id: newId(), organization_id: orgId, name: name.slice(0, 80), prefix: key.slice(0, PREFIX.length + 4), key_hash: hashKey(key), created_by_id: userId };
  await db("api_keys").insert(row);
  return { key, row };
}
export const keyDTO = (k: any) => ({ id: k.id, name: k.name, prefix: k.prefix, createdAt: k.created_at, lastUsedAt: k.last_used_at, revokedAt: k.revoked_at });

// ── Rate limits (per key, in memory: one API process on the server) ──
const WINDOW_MS = 60_000;
export const LIMITS = { requests: Number(process.env.API_RATE_PER_MIN || 120), sends: Number(process.env.API_SENDS_PER_MIN || 20) };
const hits = new Map<string, number[]>();
/** true = allowed. `bucket` separates general calls from WhatsApp sends. */
export function rateLimit(keyId: string, bucket: "requests" | "sends"): { ok: boolean; retryAfter: number } {
  const id = `${bucket}:${keyId}`; const now = Date.now();
  const list = (hits.get(id) || []).filter(t => now - t < WINDOW_MS);
  if (list.length >= LIMITS[bucket]) { hits.set(id, list); return { ok: false, retryAfter: Math.ceil((WINDOW_MS - (now - list[0])) / 1000) }; }
  list.push(now); hits.set(id, list);
  return { ok: true, retryAfter: 0 };
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some(t => now - t < WINDOW_MS)) hits.delete(k); }, 5 * 60_000).unref();

const fail = (res: Response, status: number, code: string, error: string, extra: object = {}) => res.status(status).json({ error, code, ...extra });

/** Authenticates `Authorization: Bearer gsk_live_…`. Sets req.user as the workspace (role ADMIN) and req.apiKey. */
export async function requireApiKey(req: AuthRequest & { apiKey?: any }, res: Response, next: NextFunction) {
  const h = String(req.headers.authorization || "");
  const key = h.startsWith("Bearer ") ? h.slice(7).trim() : String(req.headers["x-api-key"] || "").trim();
  if (!key.startsWith(PREFIX)) return fail(res, 401, "unauthorized", "Missing or malformed API key. Send it as: Authorization: Bearer gsk_live_…");
  const k = await db("api_keys").where({ key_hash: hashKey(key) }).first();
  if (!k || k.revoked_at) return fail(res, 401, "invalid_api_key", "This API key is invalid or has been revoked.");
  if (await orgSuspended(k.organization_id).catch(() => false)) return fail(res, 403, "account_suspended", SUSPENDED_MSG);
  const ent = await getEntitlements(k.organization_id);
  if (!ent.features.includes("integrations")) return fail(res, 402, "plan_required", "The API is part of the Pro plan. Upgrade in Settings → Billing.");
  const rl = rateLimit(k.id, "requests");
  if (!rl.ok) { res.setHeader("Retry-After", String(rl.retryAfter)); return fail(res, 429, "rate_limited", `Too many requests — limit is ${LIMITS.requests} per minute.`, { retryAfter: rl.retryAfter }); }
  req.apiKey = k;
  // A key acts like an admin of the workspace. Keys made by the workspace owner also get the owner-only group
  // powers (select groups, create groups, change members/settings), the same as in the app.
  const creator = k.created_by_id ? await db("users").where({ id: k.created_by_id, organization_id: k.organization_id }).first("role") : null;
  const role = creator && ["OWNER", "PLATFORM_ADMIN"].includes(creator.role) ? "OWNER" : "ADMIN";
  req.user = { id: k.created_by_id, organizationId: k.organization_id, email: `api-key:${k.prefix}`, role };
  if (!k.last_used_at || Date.now() - new Date(k.last_used_at).getTime() > 60_000)
    db("api_keys").where({ id: k.id }).update({ last_used_at: new Date() }).catch(() => {});
  next();
}
