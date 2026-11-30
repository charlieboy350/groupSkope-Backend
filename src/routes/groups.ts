import { Router } from "express"; import { db } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth"; import { getEntitlements, groupLimitBlock } from "../services/access";
export const groupsRouter = Router(); groupsRouter.use(requireAuth);
// Normalise snake_case rows to the DTO the web app uses.
export const groupDTO = (g: any) => ({ ...g, waGroupId: g.wa_group_id, participantCount: g.participant_count, connectionId: g.connection_id,
  number: g.number_id ? { id: g.number_id, label: g.number_label || null, phoneNumber: g.number_phone || null } : undefined });
/** Groups of every linked number (or one: ?connectionId=…), each tagged with its number. Removed numbers' groups are hidden. */
groupsRouter.get("/", async (req: AuthRequest, res) => {
  let q = db("wa_groups").join("whatsapp_connections as c", "wa_groups.connection_id", "c.id")
    .where({ "wa_groups.organization_id": req.user!.organizationId }).whereNot("c.status", "DISCONNECTED")
    .select("wa_groups.*", "c.id as number_id", "c.label as number_label", "c.phone_number as number_phone").orderBy("wa_groups.name");
  if (req.query.connectionId) q = q.where("wa_groups.connection_id", String(req.query.connectionId));
  res.json((await q).map(groupDTO));
});
groupsRouter.patch("/:id/select", async (req: AuthRequest, res) => {
  if (req.body?.selected) { // trial: at most TRIAL_MAX_GROUPS selected groups
    const ent = await getEntitlements(req.user!.organizationId);
    if (ent.maxGroups !== null) {
      const g = await db("wa_groups").where({ id: req.params.id, organization_id: req.user!.organizationId }).first();
      const n = Number((await db("wa_groups").where({ organization_id: req.user!.organizationId, selected: true }).count<{ c: string }[]>("id as c"))[0].c);
      if (g && !g.selected && n >= ent.maxGroups) return res.status(402).json(groupLimitBlock(ent));
    }
  }
  await db("wa_groups").where({ id: req.params.id, organization_id: req.user!.organizationId }).update({ selected: !!req.body?.selected, updated_at: new Date() });
  res.json(groupDTO(await db("wa_groups").where({ id: req.params.id, organization_id: req.user!.organizationId }).first())); // only selected groups feed inbox/campaigns
});
