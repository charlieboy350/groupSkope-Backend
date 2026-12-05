import { Router, Response, NextFunction } from "express";
import { db } from "../lib/db";
import { AuthRequest, requireCanSend } from "../middleware/auth";
import { requireApiKey, rateLimit, LIMITS } from "../services/apiKeys";
import { getEntitlements } from "../services/access";
import { sendGroupMessage, publicMessage, SendError, readUpload, uploadedMedia } from "../services/sendMessage";
import { groupsRouter } from "./groups";
import { ticketsRouter } from "./tickets";
import { campaignsRouter } from "./campaigns";
import { contactsRouter } from "./contacts";
import { developerRouter } from "./developer";
import { publicCampaign, publicContact } from "../services/publicDTO";
import { openApiSpec } from "../services/openapi";

/**
 * Public API, v1 — https://<api>/api/v1/…, authenticated with `Authorization: Bearer gsk_live_…`.
 * Groups and tickets reuse the app's own routes (same rules, same results); messages and numbers have API-shaped endpoints.
 * Documented on the web app at /developers/docs. Keep that page in step with changes here.
 */
export const v1Router = Router();
/** Machine-readable API description (OpenAPI 3.1) — public, no key needed. Import it into Postman, Insomnia or a Zapier app. */
v1Router.get("/openapi.json", (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.json(openApiSpec(`${req.protocol}://${req.get("host")}/api/v1`));
});
v1Router.use(requireApiKey);

/** Anything that makes WhatsApp do something (send, create group, change members) also counts against the sends limit. */
const sendsLimit = (req: AuthRequest & { apiKey?: any }, res: Response, next: NextFunction) => {
  const rl = rateLimit(req.apiKey.id, "sends");
  if (rl.ok) return next();
  res.setHeader("Retry-After", String(rl.retryAfter));
  res.status(429).json({ error: `Too many WhatsApp actions — limit is ${LIMITS.sends} per minute per key, to protect your number from being banned.`, code: "rate_limited", retryAfter: rl.retryAfter });
};

/** Which workspace this key belongs to, its plan, and the rate limits. Handy for checking a key works. */
v1Router.get("/", async (req: AuthRequest & { apiKey?: any }, res) => {
  const o = req.user!.organizationId;
  const [org, ent] = await Promise.all([db("organizations").where({ id: o }).first(), getEntitlements(o)]);
  res.json({ workspace: { id: o, name: org?.name || null }, plan: ent.planId, state: ent.state, key: { id: req.apiKey.id, name: req.apiKey.name, prefix: req.apiKey.prefix },
    limits: { requestsPerMinute: LIMITS.requests, whatsappActionsPerMinute: LIMITS.sends } });
});

/** The workspace's WhatsApp numbers. */
v1Router.get("/numbers", async (req: AuthRequest, res) => {
  const rows = await db("whatsapp_connections").where({ organization_id: req.user!.organizationId }).whereNot({ status: "DISCONNECTED" }).orderBy("created_at");
  res.json(rows.map((n: any) => ({ id: n.id, label: n.label || null, phoneNumber: n.phone_number || null, connected: n.status === "CONNECTED", lastSyncedAt: n.last_synced_at || null })));
});

/** Messages, newest first. ?groupId= &direction=INBOUND|OUTBOUND &before=<ISO time> &since=<ISO time> &limit=1..100 (default 50). */
v1Router.get("/messages", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId;
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  let q = db("messages").leftJoin("wa_groups", function () { this.on("messages.group_id", "wa_groups.id").andOn("wa_groups.organization_id", "messages.organization_id"); })
    .where({ "messages.organization_id": o }).orderBy("messages.created_at", "desc").limit(limit)
    .select("messages.*", "wa_groups.name as group_name");
  if (req.query.groupId) q = q.where("messages.group_id", String(req.query.groupId));
  if (req.query.direction) { const d = String(req.query.direction).toUpperCase(); if (!["INBOUND", "OUTBOUND"].includes(d)) return res.status(400).json({ error: "direction must be INBOUND or OUTBOUND", code: "invalid_direction" }); q = q.where("messages.direction", d); }
  for (const [k, op] of [["before", "<"], ["since", ">"]] as const) if (req.query[k]) {
    const t = new Date(String(req.query[k])); if (isNaN(+t)) return res.status(400).json({ error: `${k} must be an ISO date-time`, code: "invalid_date" });
    q = q.where("messages.created_at", op, t);
  }
  const rows = await q;
  res.json({ data: rows.map((m: any) => publicMessage(m)), nextBefore: rows.length === limit ? rows[rows.length - 1].created_at : null });
});

/** Send a text message to a group. Body: { groupId, text }. The group must be selected in groupSkope. */
v1Router.post("/messages", requireCanSend, sendsLimit, async (req: AuthRequest, res) => {
  try {
    const { message, group, created } = await sendGroupMessage(req.user!.organizationId, String(req.body?.groupId || ""), req.body?.text ?? req.body?.body, { source: "api", userId: null, quotedId: req.body?.quotedMessageId || null });
    res.status(created ? 201 : 200).json(publicMessage(message, group));
  } catch (e: any) {
    if (e instanceof SendError) return res.status(e.status).json({ error: e.message, code: e.code });
    throw e;
  }
});

/** Send a file: raw bytes as the body, Content-Type = the file's type, ?groupId=…&caption=…&name=…&quotedMessageId=… */
v1Router.post("/messages/media", requireCanSend, sendsLimit, readUpload, async (req: AuthRequest, res) => {
  try {
    const { message, group, created } = await sendGroupMessage(req.user!.organizationId, String(req.query.groupId || ""), String(req.query.caption || ""),
      { source: "api", userId: null, quotedId: req.query.quotedMessageId ? String(req.query.quotedMessageId) : null, media: uploadedMedia(req) });
    res.status(created ? 201 : 200).json(publicMessage(message, group));
  } catch (e: any) {
    if (e instanceof SendError) return res.status(e.status).json({ error: e.message, code: e.code });
    throw e;
  }
});

// ── Chats (groups and 1:1 chats the workspace manages) ──
/** Selected groups and turned-on 1:1 chats — what Chats shows. ?type=group|direct */
v1Router.get("/chats", async (req: AuthRequest, res) => {
  let q = db("wa_groups").join("whatsapp_connections as c", "wa_groups.connection_id", "c.id")
    .where({ "wa_groups.organization_id": req.user!.organizationId, "wa_groups.selected": true }).whereNot("c.status", "DISCONNECTED").whereNull("wa_groups.left_at")
    .select("wa_groups.*", "c.id as number_id",
      db.raw("(SELECT max(m.created_at) FROM messages m WHERE m.organization_id = wa_groups.organization_id AND m.group_id = wa_groups.id) AS last_message_at"))
    .orderByRaw("last_message_at DESC NULLS LAST");
  const t = String(req.query.type || "");
  if (t === "group" || t === "direct") q = q.where("wa_groups.kind", t);
  res.json((await q).map((g: any) => ({ id: g.id, type: g.kind === "direct" ? "direct" : "group", name: g.name, waId: g.wa_group_id,
    numberId: g.number_id, contactId: g.kind === "direct" ? g.contact_id || null : null, participantCount: g.kind === "direct" ? 2 : g.participant_count, lastMessageAt: g.last_message_at || null })));
});

// ── Campaigns ──
/** Campaigns, newest first. ?status=DRAFT|SCHEDULED|SENDING|SENT|FAILED|MISSED|PAUSED|CANCELLED &limit=1..100 &offset= */
v1Router.get("/campaigns", async (req: AuthRequest, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50)); const offset = Math.max(0, Number(req.query.offset) || 0);
  let q = db("campaigns").where({ organization_id: req.user!.organizationId }).orderBy("created_at", "desc").limit(limit).offset(offset);
  if (req.query.status) q = q.where({ status: String(req.query.status).toUpperCase() });
  res.json({ data: (await q).map((c: any) => publicCampaign(c)) });
});
/** One campaign with its per-group delivery results. */
v1Router.get("/campaigns/:id", async (req: AuthRequest, res, next) => {
  if (req.params.id === "media") return next();
  const c = await db("campaigns").where({ id: req.params.id, organization_id: req.user!.organizationId }).first();
  if (!c) return res.status(404).json({ error: "Campaign not found.", code: "not_found" });
  const deliveries = await db("campaign_deliveries").where({ campaign_id: c.id }).leftJoin("wa_groups", "campaign_deliveries.group_id", "wa_groups.id")
    .select("campaign_deliveries.*", "wa_groups.name as group_name");
  res.json(publicCampaign(c, deliveries));
});
/** The app's campaign routes answer with database rows; the API answers with the public campaign shape. */
const campaignShape = (_req: AuthRequest, res: Response, next: NextFunction) => {
  const json = res.json.bind(res);
  res.json = (b: any) => json(b && typeof b === "object" && "organization_id" in b && "title" in b ? publicCampaign(b) : b);
  next();
};
v1Router.post("/campaigns", sendsLimit, campaignShape);
v1Router.post("/campaigns/:id/send", sendsLimit);
v1Router.use("/campaigns", campaignsRouter); // create (send now or schedule, repeat), attach media, send now, pause, resume, cancel

// ── Contacts ──
/** Contacts, most recent first. ?q= (name or phone) &groupId= &tag= &sort=recent|name &limit=1..200 &offset= */
v1Router.get("/contacts", (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (b: any) => json(b && Array.isArray(b.data) ? { data: b.data.map((c: any) => ({ ...publicContact({ ...c, wa_id: c.waId, last_message_at: c.lastMessageAt, created_at: c.createdAt }),
    groups: c.groups, messageCount: c.messageCount })), total: b.total, tags: b.tags } : b);
  next();
});
v1Router.get("/contacts/export", (_req, res) => res.status(404).json({ error: "Use GET /contacts with limit and offset.", code: "not_found" }));
v1Router.post("/contacts/sync", (_req, res) => res.status(404).json({ error: "Not available through the API.", code: "not_found" }));
v1Router.use("/contacts", contactsRouter); // list, one contact (groups + recent messages), update notes/tags

// ── Webhooks (subscribe/unsubscribe from code: Zapier REST hooks, n8n, Make) ──
v1Router.use((req, res, next) => (req.path === "/webhooks" || req.path.startsWith("/webhooks/") ? developerRouter(req, res, next) : next()));

// Groups: list, details, create, members, settings, invite links, leave — the same routes the Groups page uses.
v1Router.post("/groups", sendsLimit);
v1Router.post("/groups/:id/participants", sendsLimit);
v1Router.use("/groups", groupsRouter);
// Tickets: list, create, update, delete (Pro).
v1Router.use("/tickets", ticketsRouter);

v1Router.use((_req, res) => res.status(404).json({ error: "No such endpoint. See the API docs in groupSkope → Settings → Developers.", code: "not_found" }));
