import { db, newId } from "../lib/db";
import { activity } from "./activity";
import { getEntitlements } from "./access";
import { autoSyncTicket } from "./integrations";
import { emitEvent } from "./webhooks";
import { publicTicket } from "./publicDTO";
import { sendGroupMessage } from "./sendMessage";
import { sendSafe, slaBreachEmail, appUrl } from "./mailer";
import { ticketAssigneeFor } from "./assignment";
import { getHours, addBusinessHours } from "./businessHours";
import type { TicketStatus, TicketPriority } from "../shared";

/**
 * Tickets: one place for creating and changing them, so every path (app, API, automations, emoji reactions)
 * numbers them, records history, notifies integrations/webhooks and follows the workspace's ticket settings.
 */
export const STATUSES: TicketStatus[] = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"];
export const PRIORITIES: TicketPriority[] = ["LOW", "MEDIUM", "HIGH", "URGENT"];
export const isDone = (s: string) => s === "RESOLVED" || s === "CLOSED";
export type Source = "app" | "api" | "automation" | "emoji" | "ai";

// ── Settings (organizations.ticket_settings) ──
export type TicketSettings = {
  /** React to a message with this emoji from the linked phone → ticket. */ createEmoji: string;
  /** React with this → resolve that message's ticket. */ resolveEmoji: string;
  emojiEnabled: boolean;
  /** Message the group when a ticket is resolved. */ notifyOnResolve: boolean; resolveMessage: string;
  slaHours: Record<TicketPriority, number>;
  /** Email the assignee (or owners/admins) when a ticket passes its SLA. */ slaAlerts: boolean;
};
export const DEFAULT_SETTINGS: TicketSettings = {
  createEmoji: "🎫", resolveEmoji: "✅", emojiEnabled: true,
  notifyOnResolve: false, resolveMessage: "✅ Hi {{name}}, your request #{{number}} “{{title}}” has been resolved. Reply here if you need anything else.",
  slaHours: { URGENT: 2, HIGH: 8, MEDIUM: 24, LOW: 72 }, slaAlerts: true,
};
export async function getSettings(orgId: string): Promise<TicketSettings> {
  const o = await db("organizations").where({ id: orgId }).first();
  const s = (typeof o?.ticket_settings === "string" ? JSON.parse(o.ticket_settings) : o?.ticket_settings) || {};
  return { ...DEFAULT_SETTINGS, ...s, slaHours: { ...DEFAULT_SETTINGS.slaHours, ...(s.slaHours || {}) } };
}
/** Validate a partial update; throws a readable error. */
export function cleanSettings(cur: TicketSettings, b: any): TicketSettings {
  const next = { ...cur };
  const emoji = (v: unknown, label: string) => { const e = String(v || "").trim(); if (!e || e.length > 16 || /[\w\s]/.test(e)) throw new Error(`${label} must be a single emoji.`); return e; };
  if (b.createEmoji !== undefined) next.createEmoji = emoji(b.createEmoji, "The ticket emoji");
  if (b.resolveEmoji !== undefined) next.resolveEmoji = emoji(b.resolveEmoji, "The resolve emoji");
  if (next.createEmoji === next.resolveEmoji) throw new Error("Use different emojis for creating and resolving.");
  for (const k of ["emojiEnabled", "notifyOnResolve", "slaAlerts"] as const) if (b[k] !== undefined) next[k] = !!b[k];
  if (b.resolveMessage !== undefined) { const m = String(b.resolveMessage).trim(); if (!m || m.length > 1000) throw new Error("The resolve message must be 1–1000 characters."); next.resolveMessage = m; }
  if (b.slaHours !== undefined) for (const p of PRIORITIES) if (b.slaHours?.[p] !== undefined) {
    const h = Number(b.slaHours[p]); if (!Number.isFinite(h) || h <= 0 || h > 24 * 90) throw new Error(`SLA for ${p.toLowerCase()} must be between 1 hour and 90 days.`); next.slaHours = { ...next.slaHours, [p]: h }; }
  return next;
}

// ── History ──
export async function logEvent(orgId: string, ticketId: string, type: string, actorId: string | null, extra: { body?: string; data?: unknown } = {}) {
  const row = { id: newId(), organization_id: orgId, ticket_id: ticketId, actor_id: actorId, type, body: extra.body ?? null, data: extra.data === undefined ? null : JSON.stringify(extra.data) };
  await db("ticket_events").insert(row);
  return row;
}

async function nextNumber(orgId: string, trx = db) {
  const r = await trx("tickets").where({ organization_id: orgId }).max<{ m: number | null }[]>("number as m");
  return Number(r[0]?.m || 0) + 1;
}

// ── Create ──
export type NewTicket = { title: string; description?: string | null; priority?: TicketPriority; messageId?: string | null; assigneeId?: string | null; slaHours?: number | null; createdById?: string | null; source?: Source };
/** Inputs must already be validated and belong to the workspace. */
export async function createTicket(orgId: string, t: NewTicket) {
  const settings = await getSettings(orgId);
  const priority = t.priority || "MEDIUM";
  const hours = t.slaHours ?? settings.slaHours[priority];
  // Nobody chosen: the owner of the chat it came from (see assignment settings).
  const assigneeId = t.assigneeId || await ticketAssigneeFor(orgId, t.messageId).catch(() => null);
  // SLA clock: with business hours on, only open hours count (a 2h ticket at 17:30 on Friday is due Monday morning).
  const bh = await getHours(orgId).catch(() => null);
  const dueAt = () => bh?.enabled && bh.slaBusinessHours ? addBusinessHours(bh, new Date(), hours) : new Date(Date.now() + hours * 3600_000);
  let row: any;
  for (let attempt = 0; attempt < 5 && !row; attempt++) { // two tickets at once can race for a number: retry
    try {
      row = { id: newId(), organization_id: orgId, number: await nextNumber(orgId), created_by_id: t.createdById || null, message_id: t.messageId || null,
        title: t.title.slice(0, 255), description: t.description ? t.description.slice(0, 10000) : null, priority, assignee_id: assigneeId || null,
        sla_due_at: dueAt(), source: t.source || "app" };
      await db("tickets").insert(row);
    } catch (e: any) { if (e?.code !== "23505" || attempt === 4) throw e; row = null; }
  }
  await logEvent(orgId, row.id, "created", t.createdById || null, { data: { source: row.source } });
  activity(orgId, "ticket.created", `Ticket ${row.number ? `#${row.number} ` : ""}created: ${row.title.slice(0, 120)}`, { actorId: t.createdById || null, refType: "ticket", refId: row.id, data: { source: row.source } });
  const saved = await db("tickets").where({ id: row.id }).first();
  if ((await getEntitlements(orgId)).features.includes("integrations")) autoSyncTicket(orgId, row.id).catch(() => {}); // Slack / ClickUp / Jira
  emitEvent(orgId, "ticket.created", { ticket: publicTicket(saved), source: row.source });
  return saved;
}

// ── Update ──
export type TicketPatch = { status?: TicketStatus; priority?: TicketPriority; title?: string; description?: string | null; assigneeId?: string | null; slaDueAt?: Date | null; notifyCustomer?: boolean };
/** Applies a validated patch, records what changed, and runs the resolve side-effects. Returns the saved ticket and any notice. */
export async function updateTicket(orgId: string, own: any, p: TicketPatch, actorId: string | null, source: Source = "app") {
  const patch: any = {};
  if (p.status !== undefined && p.status !== own.status) { patch.status = p.status;
    if (isDone(p.status) && !own.resolved_at) patch.resolved_at = new Date(); else if (!isDone(p.status)) patch.resolved_at = null; }
  if (p.priority !== undefined && p.priority !== own.priority) patch.priority = p.priority;
  if (p.title !== undefined && p.title !== own.title) patch.title = p.title.slice(0, 255);
  if (p.description !== undefined && (p.description || null) !== (own.description || null)) patch.description = p.description ? p.description.slice(0, 10000) : null;
  if (p.assigneeId !== undefined && (p.assigneeId || null) !== (own.assignee_id || null)) patch.assignee_id = p.assigneeId || null;
  if (p.slaDueAt !== undefined && +new Date(p.slaDueAt || 0) !== +new Date(own.sla_due_at || 0)) { patch.sla_due_at = p.slaDueAt; patch.sla_breached_at = null; }
  if (!Object.keys(patch).length) return { ticket: own, notice: null as string | null };
  patch.updated_at = new Date();
  await db("tickets").where({ id: own.id, organization_id: orgId }).update(patch);

  const changes: [string, string, unknown, unknown][] = [
    ["status", "status", own.status, patch.status], ["priority", "priority", own.priority, patch.priority], ["title", "title", own.title, patch.title],
    ["description", "description", own.description, patch.description], ["assignee", "assignee_id", own.assignee_id, patch.assignee_id], ["sla_due", "sla_due_at", own.sla_due_at, patch.sla_due_at]];
  const changed: string[] = []; const previous: Record<string, unknown> = {};
  for (const [type, col, from, to] of changes) if (col in patch) {
    await logEvent(orgId, own.id, type, actorId, { data: { from: from ?? null, to: to ?? null } });
    const k = col === "assignee_id" ? "assigneeId" : col === "sla_due_at" ? "slaDueAt" : col; changed.push(k); previous[k] = from ?? null; }
  const saved = await db("tickets").where({ id: own.id }).first();
  if (patch.status) activity(orgId, isDone(patch.status) && !isDone(own.status) ? `ticket.${patch.status === "CLOSED" ? "closed" : "resolved"}` : isDone(own.status) && !isDone(patch.status) ? "ticket.reopened" : "ticket.status",
    `Ticket ${own.number ? `#${own.number} ` : ""}${isDone(patch.status) && !isDone(own.status) ? (patch.status === "CLOSED" ? "closed" : "resolved") : isDone(own.status) && !isDone(patch.status) ? "reopened" : `moved to ${String(patch.status).replace("_", " ").toLowerCase()}`}: ${String(saved.title).slice(0, 120)}`,
    { actorId, refType: "ticket", refId: own.id, data: { from: own.status, to: patch.status } });
  emitEvent(orgId, "ticket.updated", { ticket: publicTicket(saved), changed, previous, source });

  // Just resolved: optionally tell the customer in their group.
  let notice: string | null = null;
  if (patch.status && isDone(patch.status) && !isDone(own.status)) {
    const settings = await getSettings(orgId);
    const want = p.notifyCustomer ?? (settings.notifyOnResolve && patch.status === "RESOLVED");
    if (want) notice = await notifyResolved(orgId, saved, settings, actorId);
  }
  return { ticket: saved, notice };
}

/** Send the "resolved" message to the ticket's group. Returns a short result for the UI; never throws. */
async function notifyResolved(orgId: string, t: any, settings: TicketSettings, actorId: string | null): Promise<string> {
  const m = t.message_id ? await db("messages").where({ id: t.message_id, organization_id: orgId }).first() : null;
  if (!m?.group_id) { await logEvent(orgId, t.id, "notify_failed", actorId, { data: { reason: "Not linked to a group message" } }); return "Not sent to the customer: this ticket isn't linked to a WhatsApp message."; }
  const org = await db("organizations").where({ id: orgId }).first();
  const text = settings.resolveMessage.replace(/\{\{\s*(name|number|title|business)\s*\}\}/gi, (_, k: string) =>
    ({ name: m.sender_name || "there", number: String(t.number ?? ""), title: t.title, business: org?.name || "" } as any)[k.toLowerCase()]);
  try {
    await sendGroupMessage(orgId, m.group_id, text, { source: "app", userId: actorId });
    await logEvent(orgId, t.id, "customer_notified", actorId, { body: text });
    return "The customer was told in their group.";
  } catch (e: any) {
    const reason = String(e?.message || e);
    await logEvent(orgId, t.id, "notify_failed", actorId, { data: { reason } });
    return `Couldn't message the customer: ${reason}`;
  }
}

// ── Emoji reactions from the linked phone ──
/** The team reacted to a group message from the phone: 🎫 (or the workspace's emoji) makes a ticket, ✅ resolves it. */
export async function handleReaction(orgId: string, waMessageId: string, emoji: string) {
  if (!emoji) return;
  const settings = await getSettings(orgId);
  if (!settings.emojiEnabled || ![settings.createEmoji, settings.resolveEmoji].includes(emoji)) return;
  if (!(await getEntitlements(orgId)).features.includes("ticketing")) return;
  const m = await db("messages").where({ organization_id: orgId, wa_message_id: waMessageId }).first();
  if (!m) return;
  const existing = await db("tickets").where({ organization_id: orgId, message_id: m.id }).orderBy("created_at", "desc").first();
  if (emoji === settings.createEmoji) {
    if (existing && !isDone(existing.status)) return; // already has an open ticket
    await createTicket(orgId, { title: (m.body || "WhatsApp message").slice(0, 120), messageId: m.id, source: "emoji" });
  } else if (existing && !isDone(existing.status)) {
    await updateTicket(orgId, existing, { status: "RESOLVED" }, null, "emoji");
  }
}

// ── SLA watcher ──
async function checkSla() {
  const due = await db("tickets").whereIn("status", ["OPEN", "IN_PROGRESS"]).whereNull("sla_breached_at").where("sla_due_at", "<", new Date()).limit(100);
  for (const t of due) {
    const n = await db("tickets").where({ id: t.id }).whereNull("sla_breached_at").update({ sla_breached_at: new Date() });
    if (!n) continue; // another process got it
    await logEvent(t.organization_id, t.id, "sla_breached", null, { data: { dueAt: t.sla_due_at } });
    emitEvent(t.organization_id, "ticket.sla_breached", { ticket: publicTicket(t) });
    const settings = await getSettings(t.organization_id);
    if (!settings.slaAlerts) continue;
    const to = t.assignee_id ? await db("users").where({ id: t.assignee_id, organization_id: t.organization_id })
      : await db("users").where({ organization_id: t.organization_id }).whereIn("role", ["OWNER", "ADMIN"]);
    const m = t.message_id ? await db("messages").leftJoin("wa_groups", "wa_groups.id", "messages.group_id").where("messages.id", t.message_id).select("wa_groups.name as group_name").first() : null;
    for (const u of to) sendSafe({ to: u.email, ...slaBreachEmail({ name: u.name, number: t.number, title: t.title, priority: t.priority, group: m?.group_name || null,
      dueAt: new Date(t.sla_due_at), url: `${appUrl()}/tickets?id=${t.id}` }) });
  }
}
let slaOn = false;
export function startSlaWatcher() {
  if (slaOn) return; slaOn = true;
  setInterval(() => { checkSla().catch(e => console.error("[sla]", e?.message || e)); }, 60_000).unref();
}
