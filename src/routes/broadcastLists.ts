import { Router, Response } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
import { activity } from "../services/activity";
export const broadcastListsRouter = Router(); broadcastListsRouter.use(requireAuth);
/** Saved broadcast lists: a name and a set of the workspace's selected groups, reused when sending bulk messages. */
const dto = (l: any, live: Set<string>) => {
  const ids: string[] = Array.isArray(l.group_ids) ? l.group_ids : [];
  return { id: l.id, name: l.name, groupIds: ids.filter(id => live.has(id)), missing: ids.filter(id => !live.has(id)).length, createdById: l.created_by_id, updatedAt: l.updated_at };
};
const liveGroups = async (orgId: string) => new Set<string>(await db("wa_groups").where({ organization_id: orgId, kind: "group", selected: true }).whereNull("left_at").pluck("id"));
const missingTable = (e: any, res: Response) => /broadcast_lists/.test(String(e?.message)) ? (res.status(503).json({ error: "Broadcast lists aren't set up on the server yet (database update pending)." }), true) : false;
async function clean(orgId: string, b: any, res: Response) {
  const name = String(b?.name ?? "").trim();
  if (!name || name.length > 80) { res.status(400).json({ error: "Give the list a name (up to 80 characters)." }); return null; }
  if (!Array.isArray(b?.groupIds) || !b.groupIds.length) { res.status(400).json({ error: "Pick at least one group for the list." }); return null; }
  const ids = [...new Set(b.groupIds.map(String))] as string[];
  const live = await liveGroups(orgId);
  if (ids.some(id => !live.has(id))) { res.status(400).json({ error: "Pick only selected groups of this workspace." }); return null; }
  return { name, group_ids: JSON.stringify(ids) };
}
broadcastListsRouter.get("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  try { const [rows, live] = await Promise.all([db("broadcast_lists").where({ organization_id: orgId }).orderBy("name"), liveGroups(orgId)]);
    res.json(rows.map(r => dto(r, live))); }
  catch (e) { if (/broadcast_lists/.test(String((e as any)?.message))) return res.json([]); throw e; }
});
broadcastListsRouter.post("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const v = await clean(orgId, req.body, res); if (!v) return;
  try {
    if (await db("broadcast_lists").where({ organization_id: orgId }).whereRaw("lower(name) = lower(?)", [v.name]).first()) return res.status(409).json({ error: "A list with that name already exists." });
    const row = { id: newId(), organization_id: orgId, created_by_id: req.user!.id, ...v };
    await db("broadcast_lists").insert(row);
    activity(orgId, "list.created", `Broadcast list “${v.name}” created (${JSON.parse(v.group_ids).length} groups)`, { actorId: req.user!.id, refType: "broadcast_list", refId: row.id });
    res.status(201).json(dto(await db("broadcast_lists").where({ id: row.id }).first(), await liveGroups(orgId)));
  } catch (e) { if (!missingTable(e, res)) throw e; }
});
broadcastListsRouter.patch("/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  try {
    const l = await db("broadcast_lists").where({ id: req.params.id, organization_id: orgId }).first(); if (!l) return res.status(404).json({ error: "List not found." });
    const v = await clean(orgId, { name: l.name, groupIds: l.group_ids, ...req.body }, res); if (!v) return;
    if (await db("broadcast_lists").where({ organization_id: orgId }).whereRaw("lower(name) = lower(?)", [v.name]).whereNot({ id: l.id }).first()) return res.status(409).json({ error: "A list with that name already exists." });
    await db("broadcast_lists").where({ id: l.id }).update({ ...v, updated_at: new Date() });
    res.json(dto(await db("broadcast_lists").where({ id: l.id }).first(), await liveGroups(orgId)));
  } catch (e) { if (!missingTable(e, res)) throw e; }
});
broadcastListsRouter.delete("/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  try {
    const l = await db("broadcast_lists").where({ id: req.params.id, organization_id: orgId }).first(); if (!l) return res.status(404).json({ error: "List not found." });
    await db("broadcast_lists").where({ id: l.id }).del();
    activity(orgId, "list.deleted", `Broadcast list “${l.name}” deleted`, { actorId: req.user!.id, refType: "broadcast_list", refId: l.id });
    res.status(204).end();
  } catch (e) { if (!missingTable(e, res)) throw e; }
});
