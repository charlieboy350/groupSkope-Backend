import { Router } from "express"; import { db } from "../lib/db"; import { requireAuth, AuthRequest, requireFeature } from "../middleware/auth";
import type { TicketStatus, TicketPriority } from "../shared";
import { emitEvent } from "../services/webhooks"; import { publicTicket } from "../services/publicDTO";
import { STATUSES, PRIORITIES, createTicket, updateTicket, logEvent, getSettings, cleanSettings, TicketPatch } from "../services/tickets";

export const ticketsRouter = Router(); ticketsRouter.use(requireAuth, requireFeature("ticketing")); // Pro tier
const bad = (res: any, error: string) => res.status(400).json({ error });
const isAdmin = (req: AuthRequest) => ["OWNER", "ADMIN", "PLATFORM_ADMIN"].includes(req.user!.role);
const sourceOf = (req: AuthRequest) => ((req as any).apiKey ? "api" : "app") as "api" | "app";
/** A teammate in this workspace (null/"" = unassigned). undefined = not one of ours. */
async function ownAssignee(orgId: string, id: unknown): Promise<string | null | undefined> {
  if (id === null || id === undefined || id === "") return null;
  return (await db("users").where({ id: String(id), organization_id: orgId }).first()) ? String(id) : undefined;
}

/** Tickets with their assignee, message and group. Every join is scoped to the workspace. */
function base(orgId: string) {
  return db("tickets").where({ "tickets.organization_id": orgId })
    .leftJoin("users", function () { this.on("tickets.assignee_id", "users.id").andOn("users.organization_id", "tickets.organization_id"); })
    .leftJoin("messages", function () { this.on("tickets.message_id", "messages.id").andOn("messages.organization_id", "tickets.organization_id"); })
    .leftJoin("wa_groups", function () { this.on("messages.group_id", "wa_groups.id").andOn("wa_groups.organization_id", "tickets.organization_id"); })
    .select("tickets.*", "users.id as assignee_user_id", "users.name as assignee_name", "messages.id as message_row_id", "messages.body as message_body",
      "messages.sender_name as message_sender", "messages.created_at as message_at", "messages.contact_id as message_contact_id",
      "wa_groups.id as group_row_id", "wa_groups.name as group_name");
}
const dto = (t: any) => ({ ...t, number: t.number ?? null, assigneeId: t.assignee_user_id || null, slaDueAt: t.sla_due_at, slaBreachedAt: t.sla_breached_at || null,
  resolvedAt: t.resolved_at || null, source: t.source || "app", createdAt: t.created_at, updatedAt: t.updated_at,
  overdue: !["RESOLVED", "CLOSED"].includes(t.status) && !!t.sla_due_at && new Date(t.sla_due_at) < new Date(),
  externalProvider: t.external_provider, externalId: t.external_id, externalUrl: t.external_url, externalLinks: Array.isArray(t.external_links) ? t.external_links : [],
  assignee: t.assignee_user_id ? { id: t.assignee_user_id, name: t.assignee_name } : null,
  message: t.message_row_id ? { id: t.message_row_id, body: t.message_body, senderName: t.message_sender, createdAt: t.message_at, contactId: t.message_contact_id || null } : null,
  group: t.group_row_id ? { id: t.group_row_id, name: t.group_name } : null });

// ── List with filters: ?status=OPEN,IN_PROGRESS | open | done  &priority=  &assigneeId=me|none|<id>  &q=  &overdue=1  &groupId=  &source=  &limit=&offset= ──
ticketsRouter.get("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const q = req.query;
  const query = base(orgId);
  if (q.status) { const s = String(q.status);
    const list = s === "open" ? ["OPEN", "IN_PROGRESS"] : s === "done" ? ["RESOLVED", "CLOSED"] : s.split(",").filter(x => (STATUSES as string[]).includes(x));
    if (list.length) query.whereIn("tickets.status", list); }
  if (q.priority) { const list = String(q.priority).split(",").filter(x => (PRIORITIES as string[]).includes(x)); if (list.length) query.whereIn("tickets.priority", list); }
  if (q.assigneeId) { const a = String(q.assigneeId);
    if (a === "none") query.whereNull("tickets.assignee_id"); else query.where("tickets.assignee_id", a === "me" ? req.user!.id : a); }
  if (q.groupId) query.where("wa_groups.id", String(q.groupId));
  if (q.source) query.where("tickets.source", String(q.source));
  if (q.overdue === "1" || q.overdue === "true") query.whereIn("tickets.status", ["OPEN", "IN_PROGRESS"]).where("tickets.sla_due_at", "<", new Date());
  if (q.q) { const term = String(q.q).trim().slice(0, 100);
    const num = term.replace(/^#/, "");
    query.where(w => { w.whereILike("tickets.title", `%${term}%`).orWhereILike("tickets.description", `%${term}%`).orWhereILike("messages.body", `%${term}%`)
      .orWhereILike("wa_groups.name", `%${term}%`).orWhereILike("messages.sender_name", `%${term}%`);
      if (/^\d{1,9}$/.test(num)) w.orWhere("tickets.number", Number(num)); }); }
  const sort = String(q.sort || "newest");
  if (sort === "due") query.orderByRaw("tickets.sla_due_at ASC NULLS LAST"); else if (sort === "updated") query.orderBy("tickets.updated_at", "desc");
  else if (sort === "priority") query.orderByRaw("CASE tickets.priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END").orderBy("tickets.created_at", "desc");
  else query.orderBy("tickets.created_at", sort === "oldest" ? "asc" : "desc");
  const limit = Math.min(500, Math.max(1, Number(q.limit) || 200)); const offset = Math.max(0, Number(q.offset) || 0);
  res.json((await query.limit(limit).offset(offset)).map(dto));
});

/** Counts for the board's filter chips. */
ticketsRouter.get("/summary", async (req: AuthRequest, res) => {
  const r = (await db.raw(`SELECT count(*) FILTER (WHERE status IN ('OPEN','IN_PROGRESS')) AS open, count(*) FILTER (WHERE status = 'OPEN') AS new,
      count(*) FILTER (WHERE status = 'IN_PROGRESS') AS in_progress, count(*) FILTER (WHERE status IN ('RESOLVED','CLOSED')) AS done,
      count(*) FILTER (WHERE status IN ('OPEN','IN_PROGRESS') AND sla_due_at < now()) AS overdue,
      count(*) FILTER (WHERE status IN ('OPEN','IN_PROGRESS') AND assignee_id = :me) AS mine,
      count(*) FILTER (WHERE status IN ('OPEN','IN_PROGRESS') AND assignee_id IS NULL) AS unassigned, count(*) AS total
    FROM tickets WHERE organization_id = :o`, { o: req.user!.organizationId, me: req.user!.id })).rows[0];
  res.json(Object.fromEntries(Object.entries(r).map(([k, v]) => [k === "in_progress" ? "inProgress" : k, Number(v)])));
});

// ── Workspace ticket settings (emoji tickets, resolve notice, SLA hours, alerts) ──
ticketsRouter.get("/settings", async (req: AuthRequest, res) => res.json(await getSettings(req.user!.organizationId)));
ticketsRouter.put("/settings", async (req: AuthRequest, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "Only workspace owners and admins can change ticket settings." });
  const orgId = req.user!.organizationId;
  let next; try { next = cleanSettings(await getSettings(orgId), req.body ?? {}); } catch (e: any) { return bad(res, e.message); }
  await db("organizations").where({ id: orgId }).update({ ticket_settings: JSON.stringify(next) });
  res.json(next);
});

// ── Create ──
ticketsRouter.post("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const b = req.body ?? {};
  let messageId: string | null = null;
  if (b.messageId) {
    const m = await db("messages").where({ id: String(b.messageId), organization_id: orgId }).first();
    if (!m) return res.status(404).json({ error: "That message wasn't found in your workspace." });
    messageId = m.id;
  }
  // From Chats the title is the message text; photos / voice notes have none, so fall back to a readable one.
  const title = String(b.title ?? "").trim() || (messageId ? "WhatsApp message (media)" : "");
  if (!title) return bad(res, "Give the ticket a title.");
  const priority = b.priority ?? "MEDIUM";
  if (!PRIORITIES.includes(priority)) return bad(res, "Priority must be LOW, MEDIUM, HIGH or URGENT.");
  let slaHours: number | null = null; // default: the workspace's SLA for this priority
  if (b.slaHours !== undefined && b.slaHours !== null && b.slaHours !== "") { slaHours = Number(b.slaHours);
    if (!Number.isFinite(slaHours) || slaHours <= 0 || slaHours > 24 * 90) return bad(res, "SLA must be between 1 hour and 90 days."); }
  const assigneeId = await ownAssignee(orgId, b.assigneeId);
  if (assigneeId === undefined) return bad(res, "Assign the ticket to someone on your team.");
  const saved = await createTicket(orgId, { title, description: b.description ? String(b.description) : null, priority, messageId, assigneeId, slaHours,
    createdById: req.user!.id, source: sourceOf(req) });
  res.status(201).json(saved);
});

// ── Detail: ticket + history/comments + the customer and their recent messages ──
ticketsRouter.get("/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const t = await base(orgId).where("tickets.id", req.params.id).first();
  if (!t) return res.status(404).json({ error: "Ticket not found." });
  const events = await db("ticket_events as e").leftJoin("users as u", function () { this.on("u.id", "e.actor_id").andOn("u.organization_id", "e.organization_id"); })
    .where({ "e.ticket_id": t.id, "e.organization_id": orgId }).orderBy("e.created_at", "asc").select("e.*", "u.name as actor_name");
  // Names for assignee changes in the history.
  const ids = new Set<string>(); for (const e of events) if (e.type === "assignee") for (const v of [e.data?.from, e.data?.to]) if (v) ids.add(v);
  const names = ids.size ? Object.fromEntries((await db("users").where({ organization_id: orgId }).whereIn("id", [...ids]).select("id", "name")).map((u: any) => [u.id, u.name])) : {};
  const context = t.message_row_id && t.group_row_id ? await db("messages").where({ organization_id: orgId, group_id: t.group_row_id })
    .where("created_at", "<=", new Date(new Date(t.message_at).getTime() + 3600_000)).orderBy("created_at", "desc").limit(12)
    .select("id", "body", "direction", "sender_name", "created_at") : [];
  const contact = t.message_contact_id ? await db("contacts").where({ id: t.message_contact_id, organization_id: orgId }).first() : null;
  const createdBy = t.created_by_id ? await db("users").where({ id: t.created_by_id, organization_id: orgId }).first() : null;
  res.json({ ...dto(t), description: t.description, createdBy: createdBy ? { id: createdBy.id, name: createdBy.name } : null,
    contact: contact ? { id: contact.id, name: contact.name, phone: contact.phone } : null,
    context: context.reverse().map((m: any) => ({ id: m.id, body: m.body, direction: m.direction, senderName: m.sender_name, createdAt: m.created_at })),
    events: events.map((e: any) => ({ id: e.id, type: e.type, body: e.body, data: e.data, createdAt: e.created_at,
      actor: e.actor_id ? { id: e.actor_id, name: e.actor_name || "Former teammate" } : null,
      ...(e.type === "assignee" ? { names: { from: names[e.data?.from] || null, to: names[e.data?.to] || null } } : {}) })) });
});

// ── Update: status, priority, title, description, assignee, due time; optionally notify the customer when resolving ──
ticketsRouter.patch("/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const b = req.body ?? {};
  const own = await db("tickets").where({ id: req.params.id, organization_id: orgId }).first();
  if (!own) return res.status(404).json({ error: "Ticket not found." });
  const p: TicketPatch = {};
  if (b.status !== undefined) { if (!STATUSES.includes(b.status)) return bad(res, "Status must be OPEN, IN_PROGRESS, RESOLVED or CLOSED."); p.status = b.status as TicketStatus; }
  if (b.priority !== undefined) { if (!PRIORITIES.includes(b.priority)) return bad(res, "Priority must be LOW, MEDIUM, HIGH or URGENT."); p.priority = b.priority as TicketPriority; }
  if (b.title !== undefined) { const t = String(b.title).trim(); if (!t) return bad(res, "The title can't be empty."); p.title = t; }
  if (b.description !== undefined) p.description = b.description === null ? null : String(b.description).trim() || null;
  if ("assigneeId" in b) { const a = await ownAssignee(orgId, b.assigneeId); if (a === undefined) return bad(res, "Assign the ticket to someone on your team."); p.assigneeId = a; }
  if (b.slaDueAt !== undefined) { if (b.slaDueAt === null || b.slaDueAt === "") p.slaDueAt = null; else { const d = new Date(b.slaDueAt);
    if (isNaN(+d)) return bad(res, "That due time isn't a valid date."); p.slaDueAt = d; } }
  if (b.notifyCustomer !== undefined) p.notifyCustomer = !!b.notifyCustomer;
  const { ticket, notice } = await updateTicket(orgId, own, p, req.user!.id, sourceOf(req));
  res.json({ ...ticket, notice });
});

// ── Comments (internal; never sent to WhatsApp) ──
ticketsRouter.post("/:id/comments", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const t = await db("tickets").where({ id: req.params.id, organization_id: orgId }).first();
  if (!t) return res.status(404).json({ error: "Ticket not found." });
  const body = String(req.body?.body ?? "").trim();
  if (!body) return bad(res, "Write a comment first."); if (body.length > 5000) return bad(res, "Comments can be up to 5000 characters.");
  const e = await logEvent(orgId, t.id, "comment", req.user!.id, { body });
  await db("tickets").where({ id: t.id }).update({ updated_at: new Date() });
  emitEvent(orgId, "ticket.commented", { ticket: publicTicket(t), comment: { id: e.id, body, authorId: req.user!.id } });
  const me = await db("users").where({ id: req.user!.id }).first();
  res.status(201).json({ id: e.id, type: "comment", body, data: null, createdAt: new Date(), actor: { id: req.user!.id, name: me?.name || "You" } });
});
ticketsRouter.delete("/:id/comments/:eventId", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const e = await db("ticket_events").where({ id: req.params.eventId, ticket_id: req.params.id, organization_id: orgId, type: "comment" }).first();
  if (!e) return res.status(404).json({ error: "Comment not found." });
  if (e.actor_id !== req.user!.id && !isAdmin(req)) return res.status(403).json({ error: "You can only delete your own comments." });
  await db("ticket_events").where({ id: e.id }).del();
  res.status(204).end();
});

ticketsRouter.delete("/:id", async (req: AuthRequest, res) => {
  const n = await db("tickets").where({ id: req.params.id, organization_id: req.user!.organizationId }).del();
  if (!n) return res.status(404).json({ error: "Ticket not found." });
  res.status(204).end();
});
