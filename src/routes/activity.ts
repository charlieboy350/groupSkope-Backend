import { Router } from "express"; import { db } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
export const activityRouter = Router(); activityRouter.use(requireAuth);
const KINDS = ["campaign", "ticket", "member", "number", "group", "list", "call"];
/** Workspace activity, newest first. ?kind=campaign|ticket|member|number|group|list, ?before=<ISO> for the next page. */
activityRouter.get("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const q = db("activity_log as a").leftJoin("users as u", "a.actor_id", "u.id").where("a.organization_id", orgId)
    .select("a.id", "a.type", "a.summary", "a.ref_type", "a.ref_id", "a.data", "a.created_at", "u.name as actor_name").orderBy("a.created_at", "desc").limit(limit + 1);
  const kind = String(req.query.kind || "");
  if (KINDS.includes(kind)) q.where("a.type", "like", `${kind}.%`);
  if (req.query.before) { const d = new Date(String(req.query.before)); if (!isNaN(+d)) q.where("a.created_at", "<", d); }
  let rows: any[];
  try { rows = await q; } catch (e: any) {
    if (/activity_log/.test(String(e?.message))) return res.json({ data: [], hasMore: false, pendingMigration: true });
    throw e;
  }
  const more = rows.length > limit; rows = rows.slice(0, limit);
  res.json({ hasMore: more, data: rows.map(r => ({ id: r.id, type: r.type, summary: r.summary, refType: r.ref_type, refId: r.ref_id, data: r.data,
    actorName: r.actor_name || null, createdAt: r.created_at })) });
});
