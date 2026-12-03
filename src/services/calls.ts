import { db, newId } from "../lib/db";
import { activity } from "./activity";

/**
 * Calls log. WhatsApp tells linked devices about calls (offer → accept / reject / timeout / terminate) but doesn't
 * let them take part, so GroupSkope only records them: missed, answered on the phone, or declined on the phone.
 */
export type CallEvent = { id: string; from: string; chatId?: string; isGroup?: boolean; groupJid?: string; isVideo?: boolean;
  status: "offer" | "ringing" | "timeout" | "reject" | "accept" | "terminate"; date?: Date; offline?: boolean };

const user = (jid: string) => String(jid || "").split("@")[0].split(":")[0];
const bareJid = (jid: string) => { const [u, server] = String(jid || "").split("@"); return u ? `${u.split(":")[0]}@${server || "s.whatsapp.net"}` : ""; };
const phoneOf = (jid: string) => (jid.endsWith("@s.whatsapp.net") ? "+" + user(jid) : null);
/** Calls still "ringing" after this long without a final event are treated as missed (e.g. the socket restarted). */
export const STALE_RINGING_MS = 3 * 60_000;

export async function recordCall(orgId: string, connectionId: string, ev: CallEvent, myIds: string[] = []) {
  const from = bareJid(ev.from); if (!from || !ev.id) return;
  if (myIds.map(user).includes(user(from))) return; // a call placed from the linked phone itself
  const existing = await db("wa_calls").where({ connection_id: connectionId, call_id: ev.id }).first();
  if (ev.status === "offer" || ev.status === "ringing") {
    if (existing) return;
    const contact = await db("contacts").where({ organization_id: orgId }).whereIn("wa_id", [from]).first("id", "name", "phone");
    const chatJid = ev.isGroup && ev.groupJid ? ev.groupJid : from;
    const chat = await db("wa_groups").where({ organization_id: orgId, connection_id: connectionId, wa_group_id: chatJid }).whereNull("left_at").first("id", "name");
    const name = contact?.name || (!ev.isGroup && chat?.name && !/^\+?[\d\s-]+$/.test(chat.name) ? chat.name : null);
    await db("wa_calls").insert({ id: newId(), organization_id: orgId, connection_id: connectionId, call_id: String(ev.id).slice(0, 128),
      from_jid: from.slice(0, 128), phone: contact?.phone || phoneOf(from), caller_name: name ? String(name).slice(0, 255) : null, contact_id: contact?.id || null,
      chat_id: chat?.id || null, is_group: !!ev.isGroup, is_video: !!ev.isVideo,
      // A call delivered while the phone was offline is already over.
      status: ev.offline ? "missed" : "ringing", started_at: ev.date ? new Date(ev.date) : new Date(), ended_at: ev.offline ? new Date() : null })
      .onConflict(["connection_id", "call_id"]).ignore();
    if (ev.offline) logMissed(orgId, connectionId, ev.id).catch(() => {});
    return;
  }
  if (!existing || existing.status !== "ringing") {
    // "accept" can follow nothing we stored (e.g. we restarted mid-call): nothing to update.
    return;
  }
  const status = ev.status === "accept" ? "answered" : ev.status === "reject" ? "declined" : "missed";
  await db("wa_calls").where({ id: existing.id, status: "ringing" }).update({ status, ended_at: new Date(), updated_at: new Date() });
  if (status === "missed") await logMissed(orgId, connectionId, ev.id);
}

async function logMissed(orgId: string, connectionId: string, callId: string) {
  const c = await db("wa_calls as w").leftJoin("wa_groups as g", "w.chat_id", "g.id").where({ "w.connection_id": connectionId, "w.call_id": callId })
    .first("w.*", "g.name as chat_name");
  if (!c) return;
  const who = c.caller_name || c.phone || "an unknown number";
  activity(orgId, "call.missed", `Missed ${c.is_video ? "video" : "voice"} call from ${who}${c.is_group && c.chat_name ? ` in ${c.chat_name}` : ""}`,
    { refType: "call", refId: c.id, data: { phone: c.phone, video: c.is_video } });
}

/** Calls left "ringing" (the final event never came — e.g. the server restarted) are missed. */
export async function closeStaleCalls(orgId: string) {
  await db("wa_calls").where({ organization_id: orgId, status: "ringing" }).where("started_at", "<", new Date(Date.now() - STALE_RINGING_MS))
    .update({ status: "missed", updated_at: new Date() });
}
