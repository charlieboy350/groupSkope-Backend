import { db, newId } from "../lib/db";
import { getWhatsAppProvider } from "./whatsapp";
import { emitEvent } from "./webhooks";
import { publicMessage } from "./publicDTO";
export { publicMessage };

/** Error with an HTTP status and a stable code, for routes to pass straight through. */
export class SendError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }

/** Send a text message to one of the workspace's chats (a selected group, or a 1:1 chat) and record it. Used by the inbox and the public API. */
export async function sendGroupMessage(orgId: string, groupId: string, rawBody: string, opts: { source?: "app" | "api"; userId?: string | null } = {}) {
  const body = String(rawBody || "").trim();
  if (!body) throw new SendError(400, "empty_message", "The message is empty.");
  if (body.length > 4096) throw new SendError(400, "message_too_long", "Messages can be up to 4096 characters.");
  const group = await db("wa_groups").where({ id: groupId, organization_id: orgId }).whereNull("left_at").first();
  if (!group) throw new SendError(404, "group_not_found", "Group not found.");
  if (!group.selected) throw new SendError(400, "group_not_selected", group.kind === "direct"
    ? "1:1 chats are switched off for this WhatsApp number. Turn them on in WhatsApp numbers to reply."
    : "Select this group first (Groups or WhatsApp numbers page) before messaging it.");
  let waMessageId = "";
  try { ({ waMessageId } = await getWhatsAppProvider().sendToGroup(orgId, group.connection_id, group.wa_group_id, body)); }
  catch (e: any) { const msg = String(e?.message || e);
    throw msg.startsWith("not_connected_yet") ? new SendError(409, "not_connected_yet", "This group's WhatsApp number isn't connected right now.") : new SendError(502, "send_failed", msg); }
  const already = waMessageId ? await db("messages").where({ organization_id: orgId, wa_message_id: waMessageId }).first() : null;
  if (already) return { message: already, group, created: false };
  // Outbound messages speak for the business: label them with the company name from registration.
  const org = await db("organizations").where({ id: orgId }).first();
  const m = { id: newId(), organization_id: orgId, group_id: group.id, body, direction: "OUTBOUND", is_group: group.kind !== "direct",
    sender_name: org?.name || "Business", wa_message_id: waMessageId || null, sent_by_id: opts.userId || null };
  await db("messages").insert(m);
  // Replying answers the group's flagged messages ("needs reply").
  await db("messages").where({ organization_id: orgId, group_id: group.id }).whereNotNull("flagged_at").update({ flagged_at: null, flagged_by_id: null });
  const row = await db("messages").where({ id: m.id }).first();
  emitEvent(orgId, "message.sent", { message: publicMessage(row, group), source: opts.source || "app" });
  return { message: row, group, created: true };
}

