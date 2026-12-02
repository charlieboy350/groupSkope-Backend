import { Router } from "express";
import { db } from "../lib/db";
import { requireAuth, AuthRequest } from "../middleware/auth";
import { getWhatsAppProvider } from "../services/whatsapp";
import { startMemberSync, memberSyncStatus } from "../services/contacts";

/** Contacts directory: everyone in the workspace's groups, which groups they're in, and their messages. */
export const contactsRouter = Router(); contactsRouter.use(requireAuth);

const dto = (c: any) => ({ id: c.id, name: c.name || null, phone: c.phone || null, waId: c.wa_id, notes: c.notes || null, tags: c.tags || [],
  lastMessageAt: c.last_message_at || null, createdAt: c.created_at, groupCount: Number(c.group_count || 0), messageCount: Number(c.message_count || 0),
  groups: Array.isArray(c.group_names) ? c.group_names.filter(Boolean) : [] });

/** Filtered list. ?q= (name / phone) &groupId= &tag= &sort=recent|name &limit=1..200 &offset= */
function listQuery(orgId: string, q: any) {
  const query = db("contacts as c").where("c.organization_id", orgId)
    .select("c.*",
      db.raw(`(SELECT count(*) FROM contact_groups cg JOIN wa_groups g ON g.id = cg.group_id AND g.left_at IS NULL AND g.kind = 'group' WHERE cg.contact_id = c.id)::int AS group_count`),
      db.raw(`(SELECT count(*) FROM messages m WHERE m.organization_id = c.organization_id AND m.contact_id = c.id)::int AS message_count`),
      db.raw(`(SELECT array_agg(g.name ORDER BY g.name) FROM (SELECT g.name FROM contact_groups cg JOIN wa_groups g ON g.id = cg.group_id AND g.left_at IS NULL AND g.kind = 'group' WHERE cg.contact_id = c.id ORDER BY g.name LIMIT 5) g) AS group_names`));
  const term = String(q.q || "").trim();
  if (term) { const digits = term.replace(/\D/g, "");
    query.where(w => { w.whereILike("c.name", `%${term}%`); if (digits.length >= 3) w.orWhere("c.phone", "like", `%${digits}%`); }); }
  if (q.groupId) query.whereExists(db("contact_groups as cg").whereRaw("cg.contact_id = c.id").where("cg.group_id", String(q.groupId)));
  if (q.tag) query.whereRaw("? = ANY(c.tags)", [String(q.tag)]);
  return query;
}

contactsRouter.get("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50)); const offset = Math.max(0, Number(req.query.offset) || 0);
  const base = listQuery(orgId, req.query);
  const total = Number((await base.clone().clearSelect().clearOrder().count<{ c: string }[]>("c.id as c"))[0].c);
  const rows = await base.orderByRaw(req.query.sort === "name" ? "c.name ASC NULLS LAST, c.phone" : "c.last_message_at DESC NULLS LAST, c.name ASC NULLS LAST").limit(limit).offset(offset);
  const tags = (await db.raw(`SELECT DISTINCT unnest(tags) AS t FROM contacts WHERE organization_id = ? ORDER BY 1 LIMIT 200`, [orgId])).rows.map((r: any) => r.t);
  res.json({ data: rows.map(dto), total, tags });
});

/** CSV of the filtered list (same filters as the list). */
contactsRouter.get("/export", async (req: AuthRequest, res) => {
  const rows = await listQuery(req.user!.organizationId, req.query).orderByRaw("c.name ASC NULLS LAST").limit(50000);
  // Quote when needed; neutralise spreadsheet formulas (but leave phone numbers like +92… alone).
  const formula = /^(=|@|[+\-](?![\d\s]))/;
  const cell = (v: unknown) => { let s = v == null ? "" : String(v); if (formula.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const lines = [["Name", "Phone", "WhatsApp ID", "Groups", "Tags", "Messages", "Last message", "Notes"].join(",")];
  for (const c of rows.map(dto)) lines.push([c.name, c.phone, c.waId, c.groups.join("; ") + (c.groupCount > c.groups.length ? ` (+${c.groupCount - c.groups.length})` : ""),
    c.tags.join("; "), c.messageCount, c.lastMessageAt ? new Date(c.lastMessageAt).toISOString() : "", c.notes].map(cell).join(","));
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="groupskope-contacts-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send("﻿" + lines.join("\r\n"));
});

/** Refresh members of every managed group from WhatsApp (runs in the background). */
contactsRouter.post("/sync", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const wa = getWhatsAppProvider();
  res.status(202).json(startMemberSync(orgId, g => wa.getGroupInfo(orgId, g.connection_id, g.wa_group_id)));
});
contactsRouter.get("/sync", (req: AuthRequest, res) => { res.json(memberSyncStatus(req.user!.organizationId)); });

contactsRouter.get("/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const c = await listQuery(orgId, {}).where("c.id", req.params.id).first();
  if (!c) return res.status(404).json({ error: "Contact not found." });
  const [groups, messages, tickets] = await Promise.all([
    db("contact_groups as cg").join("wa_groups as g", "g.id", "cg.group_id").where({ "cg.contact_id": c.id, "g.organization_id": orgId }).whereNull("g.left_at")
      .select("g.id", "g.name", "g.selected", "g.participant_count", "g.kind", "cg.role").orderBy("g.kind").orderBy("g.name"),
    db("messages as m").leftJoin("wa_groups as g", function () { this.on("g.id", "m.group_id").andOn("g.organization_id", "m.organization_id"); })
      .where({ "m.organization_id": orgId, "m.contact_id": c.id }).orderBy("m.created_at", "desc").limit(30)
      .select("m.id", "m.body", "m.created_at", "m.media_type", "g.id as group_id", "g.name as group_name"),
    db("tickets as t").join("messages as m", function () { this.on("m.id", "t.message_id").andOn("m.organization_id", "t.organization_id"); })
      .where({ "t.organization_id": orgId, "m.contact_id": c.id }).orderBy("t.created_at", "desc").limit(20).select("t.id", "t.title", "t.status", "t.priority", "t.created_at"),
  ]);
  res.json({ ...dto(c), groups: groups.map((g: any) => ({ id: g.id, name: g.name, selected: g.selected, participantCount: g.participant_count, role: g.role })),
    messages: messages.map((m: any) => ({ id: m.id, body: m.body, createdAt: m.created_at, mediaType: m.media_type, group: m.group_id ? { id: m.group_id, name: m.group_name } : null })),
    tickets: tickets.map((t: any) => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, createdAt: t.created_at })) });
});

/** Edit name, notes and tags (WhatsApp's own data is untouched). */
contactsRouter.patch("/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const b = req.body ?? {}; const patch: any = { updated_at: new Date() };
  if (b.name !== undefined) patch.name = String(b.name || "").trim().slice(0, 120) || null;
  if (b.notes !== undefined) patch.notes = String(b.notes || "").slice(0, 5000) || null;
  if (b.tags !== undefined) {
    if (!Array.isArray(b.tags)) return res.status(400).json({ error: "tags must be a list." });
    patch.tags = [...new Set(b.tags.map((t: unknown) => String(t).trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 30);
  }
  const n = await db("contacts").where({ id: req.params.id, organization_id: orgId }).update(patch);
  if (!n) return res.status(404).json({ error: "Contact not found." });
  res.json(dto(await listQuery(orgId, {}).where("c.id", req.params.id).first()));
});
