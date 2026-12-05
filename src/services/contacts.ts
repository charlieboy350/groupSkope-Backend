import { db, newId } from "../lib/db";
import type { GroupMember } from "./whatsapp/types";
import { emitEvent } from "./webhooks";
import { publicContact } from "./publicDTO";

/**
 * Contacts directory: everyone in the workspace's groups. Filled from group member lists (when a group's
 * details are loaded or members change) and from people who send messages. A contact is keyed by its
 * WhatsApp id: "923001234567@s.whatsapp.net" when the phone number is known, else WhatsApp's private "…@lid" id.
 */
const bare = (jid: string) => { const [user, server] = String(jid || "").split("@"); return user ? `${user.split(":")[0]}@${server || "s.whatsapp.net"}` : ""; };
export const phoneOf = (jid: string) => (jid.endsWith("@s.whatsapp.net") ? "+" + jid.split("@")[0] : null);

/** Insert or update a contact; a known name/phone is never replaced by an empty one. Returns its id. */
export async function upsertContact(orgId: string, waId: string, info: { name?: string | null; lastMessageAt?: Date } = {}): Promise<string | null> {
  const wa = bare(waId); if (!wa) return null;
  const row = await db("contacts").insert({ id: newId(), organization_id: orgId, wa_id: wa, name: info.name || null, phone: phoneOf(wa),
      last_message_at: info.lastMessageAt || null })
    .onConflict(["organization_id", "wa_id"]).merge({
      name: db.raw("COALESCE(EXCLUDED.name, contacts.name)"), phone: db.raw("COALESCE(EXCLUDED.phone, contacts.phone)"),
      last_message_at: db.raw("GREATEST(EXCLUDED.last_message_at, contacts.last_message_at)"), updated_at: new Date() })
    // xmax = 0 only for a freshly inserted row: tells a new contact from an update.
    .returning(["id", db.raw("(xmax = 0) AS inserted") as any]);
  const r: any = row[0]; const id = r?.id ?? null;
  if (id && r.inserted) emitEvent(orgId, "contact.created", { contact: publicContact({ id, organization_id: orgId, wa_id: wa, name: info.name || null, phone: phoneOf(wa),
    last_message_at: info.lastMessageAt || null, created_at: new Date() }) });
  return id;
}

/** Someone sent a message in a group: make sure they're a contact and a member of that group. */
export async function recordSender(orgId: string, groupId: string, senderWaId: string | null, name: string | null, at: Date): Promise<string | null> {
  if (!senderWaId || senderWaId.endsWith("@g.us")) return null;
  const id = await upsertContact(orgId, senderWaId, { name, lastMessageAt: at });
  if (id) await db("contact_groups").insert({ contact_id: id, group_id: groupId, organization_id: orgId }).onConflict(["contact_id", "group_id"]).ignore();
  return id;
}

/** Replace a group's member list with WhatsApp's current one (roles included). */
export async function syncGroupMembers(orgId: string, groupId: string, members: GroupMember[]) {
  const keep: string[] = [];
  for (const m of members) {
    if (m.isMe) continue; // the workspace's own number isn't a contact
    const wa = m.phone ? `${m.phone.replace(/\D/g, "")}@s.whatsapp.net` : m.id;
    const id = await upsertContact(orgId, wa, { name: m.name });
    if (!id) continue;
    keep.push(id);
    await db("contact_groups").insert({ contact_id: id, group_id: groupId, organization_id: orgId, role: m.role })
      .onConflict(["contact_id", "group_id"]).merge({ role: m.role, updated_at: new Date() });
  }
  await db("contact_groups").where({ group_id: groupId, organization_id: orgId }).modify(q => { if (keep.length) q.whereNotIn("contact_id", keep); }).del();
  return keep.length;
}

// ── "Sync members" for every managed group, in the background (one group at a time, paced by the provider) ──
type SyncState = { running: boolean; done: number; total: number; contacts: number; errors: string[]; finishedAt: string | null };
const syncs = new Map<string, SyncState>();
export const memberSyncStatus = (orgId: string): SyncState => syncs.get(orgId) || { running: false, done: 0, total: 0, contacts: 0, errors: [], finishedAt: null };
export function startMemberSync(orgId: string, getInfo: (g: any) => Promise<{ members: GroupMember[] }>) {
  if (syncs.get(orgId)?.running) return memberSyncStatus(orgId);
  const st: SyncState = { running: true, done: 0, total: 0, contacts: 0, errors: [], finishedAt: null };
  syncs.set(orgId, st);
  (async () => {
    const groups = await db("wa_groups").join("whatsapp_connections as c", "wa_groups.connection_id", "c.id")
      .where({ "wa_groups.organization_id": orgId, "wa_groups.selected": true, "wa_groups.kind": "group", "c.status": "CONNECTED" }).whereNull("wa_groups.left_at").select("wa_groups.*");
    st.total = groups.length;
    for (const g of groups) {
      try { const info = await getInfo(g); st.contacts += await syncGroupMembers(orgId, g.id, info.members);
        await db("wa_groups").where({ id: g.id }).update({ participant_count: info.members.length, updated_at: new Date() }); }
      catch (e: any) { if (st.errors.length < 20) st.errors.push(`${g.name}: ${String(e?.message || e).replace(/^\w+:\s*/, "")}`); }
      st.done++;
    }
  })().catch(e => st.errors.push(String(e?.message || e))).finally(() => { st.running = false; st.finishedAt = new Date().toISOString(); });
  return st;
}
