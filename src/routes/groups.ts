import { Router } from "express"; import { db } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
export const groupsRouter = Router(); groupsRouter.use(requireAuth);
// Normalise snake_case rows to the DTO the web app uses.
export const groupDTO = (g: any) => ({ ...g, waGroupId: g.wa_group_id, participantCount: g.participant_count });
groupsRouter.get("/", async (req: AuthRequest, res) => res.json((await db("wa_groups").where({ organization_id: req.user!.organizationId }).orderBy("name")).map(groupDTO)));
groupsRouter.patch("/:id/select", async (req: AuthRequest, res) => {
  await db("wa_groups").where({ id: req.params.id, organization_id: req.user!.organizationId }).update({ selected: !!req.body?.selected, updated_at: new Date() });
  res.json(groupDTO(await db("wa_groups").where({ id: req.params.id, organization_id: req.user!.organizationId }).first())); // only selected groups feed inbox/campaigns
});
