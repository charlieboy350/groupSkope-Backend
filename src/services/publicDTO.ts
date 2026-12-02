/** Shapes used by the public API (/api/v1) and webhook payloads. Changing a field here changes the public contract. */
/** The message shape used by the public API and webhooks. */
export const publicMessage = (m: any, g?: any) => ({
  id: m.id, groupId: m.group_id, groupName: g?.name ?? m.group_name ?? null, chatType: m.is_group === false ? "direct" : "group", direction: m.direction, body: m.body,
  senderName: m.sender_name, senderWaId: m.sender_wa_id || null, waMessageId: m.wa_message_id || null,
  media: m.media_type ? { type: m.media_type, mime: m.media_mime || null, name: m.media_name || null } : null,
  quotedMessageId: m.quoted_message_id || null, labels: Array.isArray(m.labels) ? m.labels : [], createdAt: m.created_at });

/** A ticket as the API and webhooks describe it. */
export const publicTicket = (t: any) => ({
  id: t.id, number: t.number ?? null, title: t.title, description: t.description || null, status: t.status, priority: t.priority,
  assigneeId: t.assignee_id || null, messageId: t.message_id || null, slaDueAt: t.sla_due_at || null,
  slaBreachedAt: t.sla_breached_at || null, resolvedAt: t.resolved_at || null, source: t.source || null, createdAt: t.created_at || null, updatedAt: t.updated_at || null });
