import { db } from "../lib/db";
import { emitEvent } from "./webhooks";

/**
 * Team inbox ownership. Every chat (group or 1:1) can have one owner on the team.
 *  - By hand: anyone on the team can assign a chat (to themselves or a teammate) from the inbox.
 *  - Claim on reply: the first teammate who replies to an unowned chat becomes its owner.
 *  - Auto-assignment (off by default): when a customer writes in an unowned chat, it goes to the next teammate —
 *    round robin (whoever was assigned longest ago) or least busy (fewest chats waiting + open tickets).
 *    Teammates who set themselves "away" are skipped.
 *  - Tickets created from a chat's message go to the chat's owner.
 */
export type AssignMode = "round_robin" | "least_busy";
export type AssignmentSettings = {
  /** Assign new conversations automatically. */ enabled: boolean;
  mode: AssignMode;
  /** Who takes part; null = everyone on the team. */ members: string[] | null;
  /** Which chats: all, only groups, only 1:1. */ scope: "all" | "groups" | "direct";
  /** First teammate to reply to an unowned chat becomes its owner. */ claimOnReply: boolean;
  /** New tickets from a chat go to its owner. */ ticketsFollowChat: boolean;
};
export const DEFAULT_ASSIGNMENT: AssignmentSettings = { enabled: false, mode: "round_robin", members: null, scope: "all", claimOnReply: true, ticketsFollowChat: true };

const parse = (v: any) => (typeof v === "string" ? JSON.parse(v || "{}") : v || {});
export async function getAssignmentSettings(orgId: string): Promise<AssignmentSettings> {
  const o = await db("organizations").where({ id: orgId }).first("inbox_settings");
  return { ...DEFAULT_ASSIGNMENT, ...(parse(o?.inbox_settings).assignment || {}) };
}
/** Validate a partial update; throws a readable error. */
export async function saveAssignmentSettings(orgId: string, b: any): Promise<AssignmentSettings> {
  const cur = await getAssignmentSettings(orgId); const next = { ...cur };
  for (const k of ["enabled", "claimOnReply", "ticketsFollowChat"] as const) if (b[k] !== undefined) next[k] = !!b[k];
  if (b.mode !== undefined) { if (!["round_robin", "least_busy"].includes(b.mode)) throw new Error("Choose round robin or least busy."); next.mode = b.mode; }
  if (b.scope !== undefined) { if (!["all", "groups", "direct"].includes(b.scope)) throw new Error("Choose which chats to assign."); next.scope = b.scope; }
  if (b.members !== undefined) {
    if (b.members === null) next.members = null;
    else { if (!Array.isArray(b.members)) throw new Error("Pick who takes part.");
      const ids = [...new Set(b.members.map(String))] as string[];
      const own = await db("users").where({ organization_id: orgId }).whereNot("role", "PLATFORM_ADMIN").whereIn("id", ids).pluck("id");
      if (own.length !== ids.length) throw new Error("Only people on your team can take part.");
      if (!ids.length) throw new Error("Pick at least one teammate, or turn auto-assignment off.");
      next.members = ids; }
  }
  const o = await db("organizations").where({ id: orgId }).first("inbox_settings");
  await db("organizations").where({ id: orgId }).update({ inbox_settings: JSON.stringify({ ...parse(o?.inbox_settings), assignment: next }) });
  return next;
}

/** Teammates who can be given chats automatically right now, with their current load. */
export async function candidates(orgId: string, s: AssignmentSettings) {
  const q = db("users as u").where({ "u.organization_id": orgId, "u.accepting_chats": true }).whereNot("u.role", "PLATFORM_ADMIN")
    .select("u.id", "u.name", "u.last_assigned_at",
      db.raw(`(SELECT count(*) FROM wa_groups g WHERE g.organization_id = u.organization_id AND g.assignee_id = u.id AND g.selected AND g.left_at IS NULL
        AND EXISTS (SELECT 1 FROM messages m WHERE m.organization_id = g.organization_id AND m.group_id = g.id AND m.direction = 'INBOUND'
          AND m.created_at > now() - interval '14 days'
          AND m.created_at > COALESCE((SELECT max(o.created_at) FROM messages o WHERE o.organization_id = g.organization_id AND o.group_id = g.id AND o.direction = 'OUTBOUND' AND NOT ('away' = ANY(o.labels))), 'epoch'))
      )::int AS waiting`),
      db.raw(`(SELECT count(*) FROM tickets t WHERE t.organization_id = u.organization_id AND t.assignee_id = u.id AND t.status IN ('OPEN','IN_PROGRESS'))::int AS open_tickets`));
  if (s.members) q.whereIn("u.id", s.members);
  return (await q).map((r: any) => ({ id: r.id as string, name: r.name as string, lastAssignedAt: r.last_assigned_at as Date | null, load: Number(r.waiting) + Number(r.open_tickets) }));
}
/** The next teammate to give work to, or null if nobody is available. */
export async function pickAssignee(orgId: string, s: AssignmentSettings): Promise<string | null> {
  const list = await candidates(orgId, s);
  if (!list.length) return null;
  const oldest = (a: { lastAssignedAt: Date | null }) => (a.lastAssignedAt ? +new Date(a.lastAssignedAt) : 0);
  list.sort((a, b) => (s.mode === "least_busy" ? a.load - b.load : 0) || oldest(a) - oldest(b) || a.id.localeCompare(b.id));
  return list[0].id;
}

/**
 * Set (or clear) a chat's owner. onlyIfUnowned: don't take a chat someone already owns (auto / claim on reply).
 * Returns true if it changed.
 */
export async function assignChat(orgId: string, groupId: string, userId: string | null, o: { actorId?: string | null; source: "app" | "api" | "auto" | "reply"; onlyIfUnowned?: boolean }) {
  const q = db("wa_groups").where({ id: groupId, organization_id: orgId });
  if (o.onlyIfUnowned) q.whereNull("assignee_id"); else q.whereRaw("assignee_id IS DISTINCT FROM ?", [userId]);
  const n = await q.update({ assignee_id: userId, assigned_at: userId ? new Date() : null, updated_at: new Date() });
  if (!n) return false;
  if (userId) await db("users").where({ id: userId, organization_id: orgId }).update({ last_assigned_at: new Date() });
  const [g, u] = await Promise.all([db("wa_groups").where({ id: groupId }).first(), userId ? db("users").where({ id: userId }).first("id", "name") : null]);
  emitEvent(orgId, "chat.assigned", { chat: { id: g.id, name: g.name, type: g.kind === "direct" ? "direct" : "group" },
    assignee: u ? { id: u.id, name: u.name } : null, by: o.actorId || null, source: o.source });
  return true;
}

/** A customer wrote in this chat: if nobody owns it and auto-assignment covers it, give it to the next teammate. */
export async function autoAssignChat(orgId: string, group: any): Promise<string | null> {
  if (!group || group.assignee_id || !group.selected || group.left_at) return group?.assignee_id || null;
  const s = await getAssignmentSettings(orgId);
  if (!s.enabled) return null;
  const isDirect = group.kind === "direct";
  if ((s.scope === "groups" && isDirect) || (s.scope === "direct" && !isDirect)) return null;
  const who = await pickAssignee(orgId, s);
  if (!who) return null;
  return (await assignChat(orgId, group.id, who, { source: "auto", onlyIfUnowned: true })) ? who : null;
}

/** A teammate replied: with claim-on-reply on, an unowned chat becomes theirs. */
export async function claimOnReply(orgId: string, group: any, userId: string | null | undefined) {
  if (!userId || !group || group.assignee_id) return;
  if (!(await getAssignmentSettings(orgId)).claimOnReply) return;
  await assignChat(orgId, group.id, userId, { actorId: userId, source: "reply", onlyIfUnowned: true });
}

/** Owner for a new ticket made from a message: its chat's owner (assigning the chat first if auto-assignment is on). */
export async function ticketAssigneeFor(orgId: string, messageId: string | null | undefined): Promise<string | null> {
  if (!messageId) return null;
  const s = await getAssignmentSettings(orgId);
  if (!s.ticketsFollowChat) return null;
  const m = await db("messages").where({ id: messageId, organization_id: orgId }).first("group_id");
  if (!m?.group_id) return null;
  const g = await db("wa_groups").where({ id: m.group_id, organization_id: orgId }).first();
  return g?.assignee_id || (await autoAssignChat(orgId, g));
}
