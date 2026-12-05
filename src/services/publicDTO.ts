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

/** A campaign as the API and webhooks describe it. `deliveries` (one per group) when loaded. */
export const publicCampaign = (c: any, deliveries?: any[]) => ({
  id: c.id, title: c.title, body: c.body || "", status: c.status, scheduledAt: c.scheduled_at || null, throttlePerMinute: c.throttle_per_minute ?? null,
  repeat: c.repeat || "none", repeatUntil: c.repeat_until || null, seriesId: c.series_id || null,
  media: c.media_type ? { type: c.media_type, mime: c.media_mime || null, name: c.media_name || null } : null,
  createdAt: c.created_at || null, updatedAt: c.updated_at || null,
  ...(deliveries ? { deliveries: deliveries.map((d: any) => ({ groupId: d.group_id, groupName: d.group_name ?? null, status: d.status, sentAt: d.sent_at || null, error: d.error || null })) } : {}) });

/** A contact as the API and webhooks describe it. */
export const publicContact = (c: any) => ({
  id: c.id, name: c.name || null, phone: c.phone || null, waId: c.wa_id, notes: c.notes || null, tags: Array.isArray(c.tags) ? c.tags : [],
  lastMessageAt: c.last_message_at || null, createdAt: c.created_at || null });
