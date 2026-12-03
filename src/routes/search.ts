import { Router } from "express"; import { db } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
import { getEntitlements } from "../services/access";
export const searchRouter = Router(); searchRouter.use(requireAuth);
const like = (s: string) => `%${s.replace(/[\\%_]/g, m => "\\" + m)}%`;
const snippet = (body: string, term: string) => {
  const i = body.toLowerCase().indexOf(term.toLowerCase()); if (i < 0) return body.slice(0, 140);
  const start = Math.max(0, i - 50); return (start ? "…" : "") + body.slice(start, start + 140) + (start + 140 < body.length ? "…" : "");
};
/**
 * Global search (top bar): chats (the workspace's selected groups and 1:1 chats), messages in those chats,
 * tickets (Pro), contacts, and — for the owner only, like the Groups page — every group of the linked numbers.
 * Everything is scoped to the signed-in user's workspace.
 */
searchRouter.get("/", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const term = String(req.query.q || "").trim().slice(0, 100);
  if (term.length < 2) return res.json({ chats: [], messages: [], tickets: [], contacts: [], groups: [] });
  const owner = ["OWNER", "PLATFORM_ADMIN"].includes(req.user!.role);
  const pat = like(term);
  const visibleChats = () => db("wa_groups as g").join("whatsapp_connections as c", "g.connection_id", "c.id")
    .where({ "g.organization_id": orgId, "g.selected": true }).whereNull("g.left_at").whereNot("c.status", "DISCONNECTED");
  const ent = await getEntitlements(orgId);
  const num = term.replace(/^#/, "");
  const [chats, messages, tickets, contacts, groups] = await Promise.all([
    visibleChats().whereRaw("g.name ILIKE ?", [pat]).orderBy("g.name").limit(6).select("g.id", "g.name", "g.kind", "g.participant_count"),
    // Bounded: a slow scan on a huge workspace gives up instead of holding the request.
    db.transaction(async (trx): Promise<any[]> => {
      await trx.raw("SET LOCAL statement_timeout = 4000");
      return trx("messages as m").join("wa_groups as g", "m.group_id", "g.id").join("whatsapp_connections as c", "g.connection_id", "c.id")
        .where({ "m.organization_id": orgId, "g.organization_id": orgId, "g.selected": true }).whereNull("g.left_at").whereNot("c.status", "DISCONNECTED")
        .whereRaw("m.body ILIKE ?", [pat]).orderBy("m.created_at", "desc").limit(8)
        .select("m.id", "m.body", "m.sender_name", "m.direction", "m.created_at", "g.id as group_id", "g.name as group_name");
    }).catch(() => [] as any[]),
    ent.features.includes("ticketing")
      ? db("tickets").where({ organization_id: orgId }).where(w => { w.whereRaw("title ILIKE ?", [pat]); if (/^\d{1,9}$/.test(num)) w.orWhere("number", Number(num)); })
        .orderBy("created_at", "desc").limit(5).select("id", "number", "title", "status", "priority")
      : Promise.resolve([] as any[]),
    db("contacts").where({ organization_id: orgId }).where(w => w.whereRaw("name ILIKE ?", [pat]).orWhereRaw("phone ILIKE ?", [pat]).orWhereRaw("wa_id ILIKE ?", [pat]))
      .orderByRaw("last_message_at DESC NULLS LAST").limit(6).select("id", "name", "phone", "wa_id"),
    owner
      ? db("wa_groups as g").join("whatsapp_connections as c", "g.connection_id", "c.id").where({ "g.organization_id": orgId, "g.kind": "group", "g.selected": false })
        .whereNull("g.left_at").whereNot("c.status", "DISCONNECTED").whereRaw("g.name ILIKE ?", [pat]).orderBy("g.name").limit(5).select("g.id", "g.name", "g.participant_count")
      : Promise.resolve([] as any[]),
  ]);
  res.json({
    chats: chats.map((g: any) => ({ id: g.id, name: g.name, kind: g.kind, participants: g.participant_count })),
    messages: messages.map((m: any) => ({ id: m.id, groupId: m.group_id, groupName: m.group_name, sender: m.direction === "OUTBOUND" ? "You" : m.sender_name || null, snippet: snippet(String(m.body || ""), term), at: m.created_at })),
    tickets: tickets.map((t: any) => ({ id: t.id, number: t.number, title: t.title, status: t.status, priority: t.priority })),
    contacts: contacts.map((c: any) => ({ id: c.id, name: c.name, phone: c.phone || c.wa_id })),
    // Owner only: groups not yet picked for the inbox (selected ones already show as chats).
    groups: groups.map((g: any) => ({ id: g.id, name: g.name, participants: g.participant_count })),
  });
});
