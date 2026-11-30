import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireFeature } from "../middleware/auth";
import { autoSyncTicket } from "../services/integrations"; import { hasFeature } from "../shared";
export const ticketsRouter = Router(); ticketsRouter.use(requireAuth, requireFeature("ticketing")); // Pro tier
ticketsRouter.get("/", async (req: AuthRequest, res) => {
  const rows = await db("tickets").where({ "tickets.organization_id": req.user!.organizationId }).orderBy("tickets.created_at", "desc")
    .leftJoin("users", "tickets.assignee_id", "users.id").leftJoin("messages", "tickets.message_id", "messages.id")
    .select("tickets.*", "users.name as assignee_name", "messages.body as message_body");
  res.json(rows.map((t: any) => ({ ...t, assigneeId: t.assignee_id, slaDueAt: t.sla_due_at, externalProvider: t.external_provider, externalId: t.external_id, externalUrl: t.external_url, externalLinks: Array.isArray(t.external_links) ? t.external_links : [],
    assignee: t.assignee_id ? { id: t.assignee_id, name: t.assignee_name } : null, message: t.message_id ? { id: t.message_id, body: t.message_body } : null })));
});
ticketsRouter.post("/", async (req: AuthRequest, res) => {
  const t = { id: newId(), organization_id: req.user!.organizationId, created_by_id: req.user!.id, message_id: req.body.messageId || null,
    title: req.body.title, description: req.body.description || null, priority: req.body.priority || "MEDIUM",
    assignee_id: req.body.assigneeId || null, sla_due_at: new Date(Date.now() + Number(req.body?.slaHours || 24) * 3600_000) };
  await db("tickets").insert(t);
  // New tickets go to every integration with auto-sync on (Slack alert, ClickUp task, Jira issue).
  const sub = await db("subscriptions").where({ organization_id: req.user!.organizationId }).first();
  if (hasFeature(sub?.plan_id, "integrations")) autoSyncTicket(req.user!.organizationId, t.id).catch(() => {});
  res.status(201).json(t);
});
ticketsRouter.patch("/:id", async (req: AuthRequest, res) => {
  const patch: any = { updated_at: new Date() };
  if (req.body.status) patch.status = req.body.status; if (req.body.priority) patch.priority = req.body.priority;
  if ("assigneeId" in req.body) patch.assignee_id = req.body.assigneeId || null; if (req.body.title) patch.title = req.body.title;
  await db("tickets").where({ id: req.params.id, organization_id: req.user!.organizationId }).update(patch); res.json(await db("tickets").where({ id: req.params.id, organization_id: req.user!.organizationId }).first());
});
ticketsRouter.delete("/:id", async (req: AuthRequest, res) => { await db("tickets").where({ id: req.params.id, organization_id: req.user!.organizationId }).del(); res.status(204).end(); });
