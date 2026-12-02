import { Router, Response } from "express";
import { db, newId } from "../lib/db";
import { requireAuth, AuthRequest, requireCanSend } from "../middleware/auth";
import { getWhatsAppProvider } from "../services/whatsapp";
import { sendGroupMessage, SendError } from "../services/sendMessage";
import { upsertContact } from "../services/contacts";
import { getAssignmentSettings, saveAssignmentSettings, candidates, assignChat } from "../services/assignment";
import { getHours, saveHours, isOpen, closesAt, nextOpening, describeOpening, HoursSettings } from "../services/businessHours";
import { toWaJid, phoneDigits } from "../services/whatsapp/groupUtils";

/** Inbox tools: private notes, flagged ("needs reply") messages, quick replies, and the waiting-for-reply summary. */
export const inboxRouter = Router(); inboxRouter.use(requireAuth);
const isAdmin = (req: AuthRequest) => ["OWNER", "ADMIN", "PLATFORM_ADMIN"].includes(req.user!.role);
const ownGroup = (orgId: string, id: unknown) => db("wa_groups").where({ id: String(id || ""), organization_id: orgId }).first();

// ── Private notes: visible to the team only, never sent to WhatsApp ──
const noteDTO = (n: any) => ({ id: n.id, groupId: n.group_id, messageId: n.message_id, body: n.body, createdAt: n.created_at,
  author: n.author_id ? { id: n.author_id, name: n.author_name || null } : null });
inboxRouter.get("/notes", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  if (!(await ownGroup(orgId, req.query.groupId))) return res.status(404).json({ error: "Group not found." });
  const rows = await db("chat_notes").leftJoin("users", function () { this.on("chat_notes.author_id", "users.id").andOn("users.organization_id", "chat_notes.organization_id"); })
    .where({ "chat_notes.organization_id": orgId, "chat_notes.group_id": String(req.query.groupId) }).orderBy("chat_notes.created_at").limit(500)
    .select("chat_notes.*", "users.name as author_name");
  res.json(rows.map(noteDTO));
});
inboxRouter.post("/notes", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const body = String(req.body?.body || "").trim();
  if (!body) return res.status(400).json({ error: "Write something in the note." });
  const g = await ownGroup(orgId, req.body?.groupId); if (!g) return res.status(404).json({ error: "Group not found." });
  let messageId: string | null = null;
  if (req.body?.messageId) { const m = await db("messages").where({ id: String(req.body.messageId), organization_id: orgId, group_id: g.id }).first(); if (!m) return res.status(404).json({ error: "Message not found." }); messageId = m.id; }
  const n = { id: newId(), organization_id: orgId, group_id: g.id, message_id: messageId, author_id: req.user!.id, body: body.slice(0, 5000) };
  await db("chat_notes").insert(n);
  const me = await db("users").where({ id: req.user!.id }).first();
  res.status(201).json(noteDTO({ ...n, created_at: new Date(), author_name: me?.name }));
});
inboxRouter.delete("/notes/:id", async (req: AuthRequest, res) => {
  const n = await db("chat_notes").where({ id: req.params.id, organization_id: req.user!.organizationId }).first();
  if (!n) return res.status(404).json({ error: "Note not found." });
  if (n.author_id !== req.user!.id && !isAdmin(req)) return res.status(403).json({ error: "Only the note's author or an admin can delete it." });
  await db("chat_notes").where({ id: n.id }).del(); res.status(204).end();
});

// ── Flags: "needs a reply". Cleared by flagging off, or automatically when someone replies in the group. ──
inboxRouter.post("/messages/:id/flag", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const on = req.body?.flagged !== false;
  const n = await db("messages").where({ id: req.params.id, organization_id: orgId })
    .update(on ? { flagged_at: new Date(), flagged_by_id: req.user!.id } : { flagged_at: null, flagged_by_id: null });
  if (!n) return res.status(404).json({ error: "Message not found." });
  res.json({ id: req.params.id, flaggedAt: on ? new Date() : null });
});

/** Per group: how long the oldest unanswered message has waited, and how many messages are flagged. Drives the
 *  "Needs reply" filter. A group waits when its latest message came from a customer, not from the business. */
inboxRouter.get("/summary", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const rows = (await db.raw(`
    WITH last_out AS (
      SELECT group_id, max(created_at) AS at FROM messages WHERE organization_id = ? AND direction = 'OUTBOUND' AND group_id IS NOT NULL AND NOT ('away' = ANY(labels)) GROUP BY group_id) -- an away message doesn't answer anyone
    SELECT g.id AS group_id,
      (SELECT min(m.created_at) FROM messages m WHERE m.organization_id = g.organization_id AND m.group_id = g.id AND m.direction = 'INBOUND'
         AND m.created_at > COALESCE(lo.at, 'epoch'::timestamptz) AND m.created_at > now() - interval '14 days') AS waiting_since,
      (SELECT count(*) FROM messages m WHERE m.organization_id = g.organization_id AND m.group_id = g.id AND m.flagged_at IS NOT NULL)::int AS flagged
    FROM wa_groups g LEFT JOIN last_out lo ON lo.group_id = g.id
    WHERE g.organization_id = ? AND g.selected AND g.left_at IS NULL`, [orgId, orgId])).rows;
  res.json(rows.filter((r: any) => r.waiting_since || r.flagged).map((r: any) => ({ groupId: r.group_id, waitingSince: r.waiting_since, flagged: r.flagged })));
});

// ── Quick replies ("/shortcut" in the composer). Anyone can use them and add their own; authors and admins edit. ──
const tplDTO = (t: any) => ({ id: t.id, title: t.title, shortcut: t.shortcut, body: t.body, createdById: t.created_by_id, updatedAt: t.updated_at });
const cleanTpl = (b: any, res: Response) => {
  const title = String(b?.title ?? "").trim(); const body = String(b?.body ?? "").trim();
  const shortcut = String(b?.shortcut ?? "").trim().replace(/^\//, "").toLowerCase();
  if (!title || title.length > 80) { res.status(400).json({ error: "Give the quick reply a title (up to 80 characters)." }); return null; }
  if (!body || body.length > 4096) { res.status(400).json({ error: "The message can't be empty (up to 4096 characters)." }); return null; }
  if (shortcut && !/^[a-z0-9_-]{1,32}$/.test(shortcut)) { res.status(400).json({ error: "Shortcuts use letters, numbers, - or _ (up to 32), e.g. hours." }); return null; }
  return { title, body, shortcut: shortcut || null };
};
inboxRouter.get("/templates", async (req: AuthRequest, res) => {
  res.json((await db("reply_templates").where({ organization_id: req.user!.organizationId }).orderBy("title")).map(tplDTO));
});
inboxRouter.post("/templates", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const v = cleanTpl(req.body, res); if (!v) return;
  if (v.shortcut && await db("reply_templates").where({ organization_id: orgId, shortcut: v.shortcut }).first()) return res.status(409).json({ error: `/${v.shortcut} is already used by another quick reply.` });
  if (Number((await db("reply_templates").where({ organization_id: orgId }).count<{ c: string }[]>("id as c"))[0].c) >= 500) return res.status(400).json({ error: "You can have up to 500 quick replies." });
  const t = { id: newId(), organization_id: orgId, created_by_id: req.user!.id, ...v };
  await db("reply_templates").insert(t);
  res.status(201).json(tplDTO(await db("reply_templates").where({ id: t.id }).first()));
});
inboxRouter.patch("/templates/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const t = await db("reply_templates").where({ id: req.params.id, organization_id: orgId }).first(); if (!t) return res.status(404).json({ error: "Quick reply not found." });
  if (t.created_by_id !== req.user!.id && !isAdmin(req)) return res.status(403).json({ error: "Only its author or an admin can edit this quick reply." });
  const v = cleanTpl({ ...tplDTO(t), ...req.body }, res); if (!v) return;
  if (v.shortcut && await db("reply_templates").where({ organization_id: orgId, shortcut: v.shortcut }).whereNot({ id: t.id }).first()) return res.status(409).json({ error: `/${v.shortcut} is already used by another quick reply.` });
  await db("reply_templates").where({ id: t.id }).update({ ...v, updated_at: new Date() });
  res.json(tplDTO(await db("reply_templates").where({ id: t.id }).first()));
});
inboxRouter.delete("/templates/:id", async (req: AuthRequest, res) => {
  const t = await db("reply_templates").where({ id: req.params.id, organization_id: req.user!.organizationId }).first(); if (!t) return res.status(404).json({ error: "Quick reply not found." });
  if (t.created_by_id !== req.user!.id && !isAdmin(req)) return res.status(403).json({ error: "Only its author or an admin can delete this quick reply." });
  await db("reply_templates").where({ id: t.id }).del(); res.status(204).end();
});

// ── Start a 1:1 chat with a phone number (optionally sending the first message) ──
inboxRouter.post("/direct", requireCanSend, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const b = req.body ?? {};
  const digits = phoneDigits(String(b.phone || ""));
  if (digits.length < 8 || digits.length > 15) return res.status(400).json({ code: "invalid_phone", error: "Enter the number with its country code, e.g. +92 300 1234567." });
  const conn = b.connectionId
    ? await db("whatsapp_connections").where({ id: String(b.connectionId), organization_id: orgId, status: "CONNECTED" }).first()
    : await db("whatsapp_connections").where({ organization_id: orgId, status: "CONNECTED", direct_chats: true }).orderBy("created_at").first();
  if (!conn) return res.status(404).json({ code: "number_not_found", error: "Pick a connected WhatsApp number." });
  if (!conn.direct_chats) return res.status(400).json({ code: "direct_chats_off", error: "1:1 chats are switched off for this number. An owner or admin can turn them on in WhatsApp numbers." });
  // Already chatting with them on this number?
  const phoneJid = toWaJid(digits);
  let chat = await db("wa_groups").where({ organization_id: orgId, connection_id: conn.id, kind: "direct" })
    .where(w => w.where("wa_group_id", phoneJid).orWhereIn("contact_id", db("contacts").where({ organization_id: orgId, wa_id: phoneJid }).select("id"))).first();
  if (!chat) {
    let jid: string | null;
    try { jid = await getWhatsAppProvider().checkNumber(orgId, conn.id, digits); }
    catch (e: any) { const m = String(e?.message || e); return res.status(m.startsWith("not_connected_yet") ? 409 : 502).json({ code: "lookup_failed", error: m.replace(/^\w+:\s*/, "") }); }
    if (!jid) return res.status(404).json({ code: "not_on_whatsapp", error: `+${digits} isn't on WhatsApp.` });
    const name = String(b.name || "").trim().slice(0, 120) || null;
    const contactId = await upsertContact(orgId, phoneJid, { name });
    const id = newId();
    await db("wa_groups").insert({ id, organization_id: orgId, connection_id: conn.id, wa_group_id: jid, kind: "direct", name: name || `+${digits}`,
      participant_count: 1, selected: true, contact_id: contactId }).onConflict(["connection_id", "wa_group_id"]).merge({ selected: true, left_at: null, updated_at: new Date() });
    chat = await db("wa_groups").where({ connection_id: conn.id, wa_group_id: jid }).first();
    if (contactId) await db("contact_groups").insert({ contact_id: contactId, group_id: chat.id, organization_id: orgId }).onConflict(["contact_id", "group_id"]).ignore();
  }
  let message = null;
  if (String(b.body || "").trim()) {
    try { message = (await sendGroupMessage(orgId, chat.id, String(b.body), { source: "app", userId: req.user!.id })).message; }
    catch (e) { if (e instanceof SendError) return res.status(e.status).json({ code: e.code, error: e.message, chatId: chat.id }); throw e; }
  }
  res.status(201).json({ chat: { id: chat.id, name: chat.name, kind: "direct", connectionId: chat.connection_id }, message });
});

// ── Team inbox: chat owners, availability, auto-assignment settings ──
/** Assign a chat to a teammate (or null to unassign). Anyone on the team can do this. */
inboxRouter.patch("/chats/:id/assign", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const g = await db("wa_groups").where({ id: req.params.id, organization_id: orgId }).whereNull("left_at").first();
  if (!g) return res.status(404).json({ error: "Chat not found." });
  const to = req.body?.assigneeId ? String(req.body.assigneeId) : null;
  if (to && !(await db("users").where({ id: to, organization_id: orgId }).whereNot("role", "PLATFORM_ADMIN").first())) return res.status(400).json({ error: "Assign the chat to someone on your team." });
  await assignChat(orgId, g.id, to, { actorId: req.user!.id, source: (req as any).apiKey ? "api" : "app" });
  const row = await db("wa_groups").where({ id: g.id }).first();
  res.json({ id: row.id, assigneeId: row.assignee_id || null, assignedAt: row.assigned_at || null });
});
/** "Away": stop receiving auto-assigned chats (already-owned chats stay). */
inboxRouter.patch("/me/availability", async (req: AuthRequest, res) => {
  const on = req.body?.acceptingChats !== false;
  await db("users").where({ id: req.user!.id, organization_id: req.user!.organizationId }).update({ accepting_chats: on });
  res.json({ acceptingChats: on });
});
/** Auto-assignment settings plus the team (availability and current load) — for the inbox and the Settings page. */
inboxRouter.get("/assignment", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const s = await getAssignmentSettings(orgId);
  const [team, loads] = await Promise.all([
    db("users").where({ organization_id: orgId }).whereNot("role", "PLATFORM_ADMIN").orderBy("name").select("id", "name", "role", "accepting_chats"),
    candidates(orgId, { ...s, members: null }).catch(() => [] as any[]),
  ]);
  const load = new Map(loads.map((c: any) => [c.id, c.load]));
  const owned = new Map((await db("wa_groups").where({ organization_id: orgId, selected: true }).whereNull("left_at").whereNotNull("assignee_id")
    .groupBy("assignee_id").select("assignee_id").count("* as n")).map((r: any) => [r.assignee_id, Number(r.n)]));
  res.json({ settings: s, me: req.user!.id,
    team: team.map((u: any) => ({ id: u.id, name: u.name, role: u.role, acceptingChats: u.accepting_chats !== false,
      inRotation: !s.members || s.members.includes(u.id), chats: owned.get(u.id) || 0, load: load.get(u.id) ?? 0 })) });
});
inboxRouter.put("/assignment", async (req: AuthRequest, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Only workspace owners and admins can change assignment rules." });
  try { res.json({ settings: await saveAssignmentSettings(req.user!.organizationId, req.body ?? {}) }); }
  catch (e: any) { res.status(400).json({ error: e.message }); }
});

// ── Business hours (away message, SLA clock) ──
const hoursStatus = (h: HoursSettings) => { const open = isOpen(h); const now = new Date();
  return { open, closesAt: open ? closesAt(h, now) : null, opensAt: open ? null : nextOpening(h, now), opensText: open ? null : describeOpening(h, nextOpening(h, now), now) }; };
inboxRouter.get("/hours", async (req: AuthRequest, res) => { const h = await getHours(req.user!.organizationId); res.json({ settings: h, status: hoursStatus(h) }); });
inboxRouter.put("/hours", async (req: AuthRequest, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Only workspace owners and admins can change business hours." });
  try { const h = await saveHours(req.user!.organizationId, req.body ?? {}); res.json({ settings: h, status: hoursStatus(h) }); }
  catch (e: any) { res.status(400).json({ error: e.message }); }
});
