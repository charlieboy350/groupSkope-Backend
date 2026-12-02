import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireFeature } from "../middleware/auth";
import { autoSyncTicket } from "../services/integrations"; import { getEntitlements } from "../services/access";
import type { TicketStatus, TicketPriority } from "../shared";
import { emitEvent } from "../services/webhooks"; import { publicTicket } from "../services/publicDTO";
export const ticketsRouter = Router(); ticketsRouter.use(requireAuth, requireFeature("ticketing")); // Pro tier
const STATUSES: TicketStatus[] = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"];
const PRIORITIES: TicketPriority[] = ["LOW", "MEDIUM", "HIGH", "URGENT"];
const bad = (res: any, error: string) => res.status(400).json({ error });
/** A teammate in this workspace (null/"" = unassigned). undefined = not one of ours. */
async function ownAssignee(orgId: string, id: unknown): Promise<string | null | undefined> {
  if (id === null || id === undefined || id === "") return null;
  return (await db("users").where({ id: String(id), organization_id: orgId }).first()) ? String(id) : undefined;
}

ticketsRouter.get("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  // Joins are scoped to this workspace too, so a ticket can never show another workspace's message or teammate.
  const rows = await db("tickets").where({ "tickets.organization_id": orgId }).orderBy("tickets.created_at", "desc")
    .leftJoin("users", function () { this.on("tickets.assignee_id", "users.id").andOn("users.organization_id", "tickets.organization_id"); })
    .leftJoin("messages", function () { this.on("tickets.message_id", "messages.id").andOn("messages.organization_id", "tickets.organization_id"); })
    .select("tickets.*", "users.id as assignee_user_id", "users.name as assignee_name", "messages.id as message_row_id", "messages.body as message_body");
  res.json(rows.map((t: any) => ({ ...t, assigneeId: t.assignee_user_id || null, slaDueAt: t.sla_due_at, externalProvider: t.external_provider, externalId: t.external_id, externalUrl: t.external_url, externalLinks: Array.isArray(t.external_links) ? t.external_links : [],
    assignee: t.assignee_user_id ? { id: t.assignee_user_id, name: t.assignee_name } : null, message: t.message_row_id ? { id: t.message_row_id, body: t.message_body } : null })));
});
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
  const slaHours = b.slaHours === undefined ? 24 : Number(b.slaHours);
  if (!Number.isFinite(slaHours) || slaHours <= 0 || slaHours > 24 * 90) return bad(res, "SLA must be between 1 hour and 90 days.");
  const assigneeId = await ownAssignee(orgId, b.assigneeId);
  if (assigneeId === undefined) return bad(res, "Assign the ticket to someone on your team.");
  const t = { id: newId(), organization_id: orgId, created_by_id: req.user!.id, message_id: messageId,
    title: title.slice(0, 255), description: b.description ? String(b.description).slice(0, 10000) : null, priority,
    assignee_id: assigneeId, sla_due_at: new Date(Date.now() + slaHours * 3600_000) };
  await db("tickets").insert(t);
  // New tickets go to every integration with auto-sync on (Slack alert, ClickUp task, Jira issue).
  if ((await getEntitlements(orgId)).features.includes("integrations")) autoSyncTicket(orgId, t.id).catch(() => {});
  const saved = await db("tickets").where({ id: t.id }).first();
  emitEvent(orgId, "ticket.created", { ticket: publicTicket(saved), source: (req as any).apiKey ? "api" : "app" });
  res.status(201).json(saved);
});
ticketsRouter.patch("/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const b = req.body ?? {};
  const own = await db("tickets").where({ id: req.params.id, organization_id: orgId }).first();
  if (!own) return res.status(404).json({ error: "Ticket not found." });
  const patch: any = { updated_at: new Date() };
  if (b.status !== undefined) { if (!STATUSES.includes(b.status)) return bad(res, "Status must be OPEN, IN_PROGRESS, RESOLVED or CLOSED."); patch.status = b.status;
    const done = (st: string) => st === "RESOLVED" || st === "CLOSED"; // reports: time to resolve
    if (done(b.status) && !own.resolved_at) patch.resolved_at = new Date(); else if (!done(b.status)) patch.resolved_at = null; }
  if (b.priority !== undefined) { if (!PRIORITIES.includes(b.priority)) return bad(res, "Priority must be LOW, MEDIUM, HIGH or URGENT."); patch.priority = b.priority; }
  if (b.title !== undefined) { const t = String(b.title).trim(); if (!t) return bad(res, "The title can't be empty."); patch.title = t.slice(0, 255); }
  if ("assigneeId" in b) { const a = await ownAssignee(orgId, b.assigneeId); if (a === undefined) return bad(res, "Assign the ticket to someone on your team."); patch.assignee_id = a; }
  await db("tickets").where({ id: own.id, organization_id: orgId }).update(patch);
  const saved = await db("tickets").where({ id: own.id, organization_id: orgId }).first();
  const changed = (["status", "priority", "title", "assignee_id"] as const).filter(k => k in patch && patch[k] !== own[k]);
  if (changed.length) emitEvent(orgId, "ticket.updated", { ticket: publicTicket(saved), changed: changed.map(k => k === "assignee_id" ? "assigneeId" : k),
    previous: Object.fromEntries(changed.map(k => [k === "assignee_id" ? "assigneeId" : k, own[k] ?? null])), source: (req as any).apiKey ? "api" : "app" });
  res.json(saved);
});
ticketsRouter.delete("/:id", async (req: AuthRequest, res) => {
  const n = await db("tickets").where({ id: req.params.id, organization_id: req.user!.organizationId }).del();
  if (!n) return res.status(404).json({ error: "Ticket not found." });
  res.status(204).end();
});
