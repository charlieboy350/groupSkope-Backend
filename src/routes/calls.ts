import { Router } from "express"; import { db } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
import { closeStaleCalls } from "../services/calls";
export const callsRouter = Router(); callsRouter.use(requireAuth);
const STATUSES = ["missed", "answered", "declined", "ringing"];
const missingTable = (e: any) => /wa_calls/.test(String(e?.message));
const dto = (c: any) => ({ id: c.id, phone: c.phone, callerName: c.caller_name, contactId: c.contact_id, isGroup: c.is_group, isVideo: c.is_video,
  status: c.status, startedAt: c.started_at, endedAt: c.ended_at,
  chat: c.chat_id && c.chat_selected && !c.chat_left ? { id: c.chat_id, name: c.chat_name, kind: c.chat_kind } : null,
  number: { id: c.connection_id, label: c.number_label, phoneNumber: c.number_phone } });
/** Calls to the workspace's WhatsApp numbers, newest first. ?status=missed|answered|declined, ?before=<ISO>, ?connectionId=… */
callsRouter.get("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  try {
    await closeStaleCalls(orgId);
    const q = db("wa_calls as w").leftJoin("wa_groups as g", "w.chat_id", "g.id").leftJoin("whatsapp_connections as n", "w.connection_id", "n.id")
      .where("w.organization_id", orgId).orderBy("w.started_at", "desc").limit(limit + 1)
      .select("w.*", "g.name as chat_name", "g.kind as chat_kind", "g.selected as chat_selected", "g.left_at as chat_left", "n.label as number_label", "n.phone_number as number_phone");
    const st = String(req.query.status || ""); if (STATUSES.includes(st)) q.where("w.status", st);
    if (req.query.connectionId) q.where("w.connection_id", String(req.query.connectionId));
    if (req.query.before) { const d = new Date(String(req.query.before)); if (!isNaN(+d)) q.where("w.started_at", "<", d); }
    const rows = await q;
    res.json({ data: rows.slice(0, limit).map(dto), hasMore: rows.length > limit });
  } catch (e) { if (missingTable(e)) return res.json({ data: [], hasMore: false, pendingMigration: true }); throw e; }
});
/** Missed calls since a moment (the sidebar count: since you last opened Calls). */
callsRouter.get("/summary", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const since = req.query.since ? new Date(String(req.query.since)) : new Date(Date.now() - 86_400_000);
  try {
    await closeStaleCalls(orgId);
    const r = await db("wa_calls").where({ organization_id: orgId, status: "missed" }).where("started_at", ">", isNaN(+since) ? new Date(Date.now() - 86_400_000) : since).count<{ c: string }[]>("id as c");
    res.json({ missed: Number(r[0].c) });
  } catch (e) { if (missingTable(e)) return res.json({ missed: 0 }); throw e; }
});
