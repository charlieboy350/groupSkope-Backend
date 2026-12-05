import { Router, Response, NextFunction } from "express";
import { db, newId } from "../lib/db";
import { requireAuth, requireFeature, AuthRequest } from "../middleware/auth";
import { createApiKey, keyDTO, LIMITS } from "../services/apiKeys";
import { WEBHOOK_EVENTS, isWebhookEvent, assertPublicUrl, newWebhookSecret, sealSecret, openSecret, sendPing, clearWebhookCache } from "../services/webhooks";

/** Settings → Developers: API keys and webhooks. Owners and admins of a Pro workspace. */
export const developerRouter = Router();
developerRouter.use(requireAuth, (req: AuthRequest, res: Response, next: NextFunction) =>
  ["OWNER", "ADMIN", "PLATFORM_ADMIN"].includes(req.user!.role) ? next() : res.status(403).json({ error: "Only workspace owners and admins can manage API keys and webhooks." }),
  requireFeature("integrations"));

const MAX_KEYS = 20, MAX_HOOKS = 10;
const hookDTO = (h: any) => ({ id: h.id, url: h.url, events: Array.isArray(h.events) ? h.events : [], enabled: h.enabled,
  consecutiveFailures: h.consecutive_failures, lastStatus: h.last_status, lastDeliveryAt: h.last_delivery_at, disabledReason: h.disabled_reason, createdAt: h.created_at });
const own = (req: AuthRequest, table: string) => db(table).where({ id: req.params.id, organization_id: req.user!.organizationId }).first();

developerRouter.get("/", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId;
  const [keys, hooks] = await Promise.all([db("api_keys").where({ organization_id: o }).whereNull("revoked_at").orderBy("created_at", "desc"),
    db("webhooks").where({ organization_id: o }).orderBy("created_at", "desc")]);
  res.json({ keys: keys.map(keyDTO), webhooks: hooks.map(hookDTO), events: WEBHOOK_EVENTS, limits: LIMITS });
});

// ── API keys ──
developerRouter.post("/keys", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Give the key a name, e.g. “CRM sync”." });
  const n = Number((await db("api_keys").where({ organization_id: o }).whereNull("revoked_at").count<{ c: string }[]>("id as c"))[0].c);
  if (n >= MAX_KEYS) return res.status(400).json({ error: `You can have up to ${MAX_KEYS} active keys. Revoke one you no longer use.` });
  const { key, row } = await createApiKey(o, req.user!.id, name);
  res.status(201).json({ key, apiKey: keyDTO({ ...row, created_at: new Date() }) }); // the full key is only ever returned here
});
developerRouter.delete("/keys/:id", async (req: AuthRequest, res) => {
  const k = await own(req, "api_keys"); if (!k) return res.status(404).json({ error: "Key not found." });
  await db("api_keys").where({ id: k.id }).update({ revoked_at: new Date(), updated_at: new Date() });
  res.status(204).end();
});

// ── Webhooks ──
const cleanEvents = (raw: unknown) => { const list = Array.isArray(raw) ? raw.map(String) : [];
  const bad = list.filter(e => !isWebhookEvent(e)); if (bad.length) throw new Error(`Unknown event: ${bad.join(", ")}`);
  if (!list.length) throw new Error("Pick at least one event."); return [...new Set(list)]; };

developerRouter.post("/webhooks", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId;
  const n = Number((await db("webhooks").where({ organization_id: o }).count<{ c: string }[]>("id as c"))[0].c);
  if (n >= MAX_HOOKS) return res.status(400).json({ error: `You can have up to ${MAX_HOOKS} webhooks.` });
  let url: URL, events: string[];
  try { url = await assertPublicUrl(String(req.body?.url || "").trim()); events = cleanEvents(req.body?.events); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  const secret = newWebhookSecret();
  const row = { id: newId(), organization_id: o, url: url.toString(), events: JSON.stringify(events), secret: sealSecret(secret), enabled: true };
  await db("webhooks").insert(row); clearWebhookCache(o);
  res.status(201).json({ webhook: hookDTO(await own({ ...req, params: { id: row.id } } as any, "webhooks")), secret });
});
/** Just the webhooks (also GET /api/v1/webhooks). */
developerRouter.get("/webhooks", async (req: AuthRequest, res) => {
  const hooks = await db("webhooks").where({ organization_id: req.user!.organizationId }).orderBy("created_at", "desc");
  res.json({ data: hooks.map(hookDTO), events: WEBHOOK_EVENTS });
});
developerRouter.patch("/webhooks/:id", async (req: AuthRequest, res) => {
  const h = await own(req, "webhooks"); if (!h) return res.status(404).json({ error: "Webhook not found." });
  const patch: any = { updated_at: new Date() };
  try {
    if (req.body?.url !== undefined) patch.url = (await assertPublicUrl(String(req.body.url).trim())).toString();
    if (req.body?.events !== undefined) patch.events = JSON.stringify(cleanEvents(req.body.events));
  } catch (e: any) { return res.status(400).json({ error: e.message }); }
  if (typeof req.body?.enabled === "boolean") { patch.enabled = req.body.enabled; if (req.body.enabled) { patch.consecutive_failures = 0; patch.disabled_reason = null; } }
  await db("webhooks").where({ id: h.id }).update(patch); clearWebhookCache(h.organization_id);
  res.json({ webhook: hookDTO(await own(req, "webhooks")) });
});
/** New signing secret (the old one stops working immediately). */
developerRouter.post("/webhooks/:id/rotate-secret", async (req: AuthRequest, res) => {
  const h = await own(req, "webhooks"); if (!h) return res.status(404).json({ error: "Webhook not found." });
  const secret = newWebhookSecret();
  await db("webhooks").where({ id: h.id }).update({ secret: sealSecret(secret), updated_at: new Date() });
  res.json({ secret });
});
/** Show the signing secret again (owners/admins only, like the rest of this page). */
developerRouter.get("/webhooks/:id/secret", async (req: AuthRequest, res) => {
  const h = await own(req, "webhooks"); if (!h) return res.status(404).json({ error: "Webhook not found." });
  res.json({ secret: openSecret(h.secret) });
});
developerRouter.delete("/webhooks/:id", async (req: AuthRequest, res) => {
  const h = await own(req, "webhooks"); if (!h) return res.status(404).json({ error: "Webhook not found." });
  await db("webhooks").where({ id: h.id }).del(); clearWebhookCache(h.organization_id);
  res.status(204).end();
});
developerRouter.post("/webhooks/:id/test", async (req: AuthRequest, res) => {
  const h = await own(req, "webhooks"); if (!h) return res.status(404).json({ error: "Webhook not found." });
  res.status(202).json({ deliveryId: await sendPing(h.organization_id, h.id) });
});
/** Last 50 deliveries, newest first (for the "Recent deliveries" list). */
developerRouter.get("/webhooks/:id/deliveries", async (req: AuthRequest, res) => {
  const h = await own(req, "webhooks"); if (!h) return res.status(404).json({ error: "Webhook not found." });
  const rows = await db("webhook_deliveries").where({ webhook_id: h.id }).orderBy("created_at", "desc").limit(50);
  res.json(rows.map((d: any) => ({ id: d.id, event: d.event, status: d.status, attempts: d.attempts, responseStatus: d.response_status,
    error: d.error, createdAt: d.created_at, deliveredAt: d.delivered_at, nextAttemptAt: d.status === "pending" ? d.next_attempt_at : null })));
});
