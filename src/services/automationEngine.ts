import { db, newId } from "../lib/db";
import { renderTemplate } from "../shared";
import { getEntitlements } from "./access";
import { getAiAgent, aiLive } from "./ai/AiAgent";
import { canSpend, chargeAi } from "./wallet";
import { getWhatsAppProvider } from "./whatsapp";
import { createTicket as newTicket, PRIORITIES } from "./tickets"; import { autoAssignChat } from "./assignment"; import { getHours, isOpen, nextOpening, describeOpening } from "./businessHours"; import type { TicketPriority } from "../shared";

/**
 * Runs for every new INBOUND group message (live WhatsApp or the manual/simulated inbound route):
 *   1. keyword rules  → CREATE_TICKET / FLAG / AUTO_REPLY (sends to the group) / ASSIGN
 *   2. AI robot       → Claude reply from the knowledge base, or hand-off to a human (ticket + flag)
 * Guard rails: Pro plan only, selected groups only, never reacts to our own messages, per-rule cooldown,
 * one bot reply per message, and the robot stays quiet while a human is actively replying in that group.
 */
const AUTO_REPLY_COOLDOWN_MS = 10 * 60_000; // same rule won't reply twice in one group within 10 min
const HUMAN_ACTIVE_MS = 3 * 60_000;         // a teammate replied in the last 3 min → robot doesn't talk over them

type Msg = { id: string; organization_id: string; group_id: string | null; body: string; direction: string; sender_name: string | null; labels: string[] | null };

const matches = (body: string, triggerValue: string) => {
  const text = body.toLowerCase();
  return String(triggerValue || "").split(",").map(k => k.trim().toLowerCase()).filter(Boolean).some(k => text.includes(k));
};
const cfgOf = (raw: any) => (typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {});

async function addLabels(msgId: string, add: string[]) {
  const m = await db("messages").where({ id: msgId }).first(); const cur: string[] = m?.labels || [];
  const next = Array.from(new Set([...cur, ...add])); if (next.length !== cur.length) await db("messages").where({ id: msgId }).update({ labels: next });
}

/** Send a reply into the message's WhatsApp group and record it as OUTBOUND from the company. */
async function replyInGroup(orgId: string, group: any, businessName: string, text: string, labels: string[]) {
  const { waMessageId } = await getWhatsAppProvider().sendToGroup(orgId, group.connection_id, group.wa_group_id, text);
  await db("messages").insert({ id: newId(), organization_id: orgId, group_id: group.id, direction: "OUTBOUND", is_group: group.kind !== "direct",
    body: text, sender_name: businessName, wa_message_id: waMessageId || null, labels });
}

async function createTicket(orgId: string, msg: Msg, priority: string, title?: string, source: "automation" | "ai" = "automation") {
  const existing = await db("tickets").where({ organization_id: orgId, message_id: msg.id }).first();
  if (existing) return existing.id as string;
  const p = (PRIORITIES as string[]).includes(priority) ? priority as TicketPriority : "MEDIUM";
  const t = await newTicket(orgId, { title: (title || msg.body || "WhatsApp message").slice(0, 120), messageId: msg.id, priority: p, source });
  return t.id as string;
}

export async function evaluateMessage(organizationId: string, messageId: string): Promise<string[]> {
  const msg: Msg | undefined = await db("messages").where({ id: messageId, organization_id: organizationId }).first();
  if (!msg || String(msg.direction).toUpperCase() !== "INBOUND" || !msg.body) return [];
  const [sub, org, group] = await Promise.all([
    db("subscriptions").where({ organization_id: organizationId }).first(),
    db("organizations").where({ id: organizationId }).first(),
    msg.group_id ? db("wa_groups").where({ id: msg.group_id, organization_id: organizationId }).first() : null,
  ]);
  const plan = sub?.plan_id; const businessName = org?.name || "Business";
  const ent = await getEntitlements(organizationId); // trial: no rules / AI; expired: nothing
  const has = (f: string) => (ent.features as string[]).includes(f);
  const can = { rules: has("automation_rules"), ai: has("ai_robot"), tickets: has("ticketing"), integrations: has("integrations") };
  const canSend = !!group?.selected; // only ever talk in groups the workspace manages
  const taken: string[] = []; let replied = false; let ticketId: string | null = null;

  // ---- 0. team inbox: give an unowned chat to the next teammate (when auto-assignment is on) ----
  if (canSend) { const who = await autoAssignChat(organizationId, group).catch(() => null); if (who && who !== group.assignee_id) taken.push(`assigned:${who.slice(0, 8)}`); }

  // ---- 0b. business hours: closed → one away message per chat (per cooldown); nothing else auto-replies to it ----
  if (canSend) {
    const h = await getHours(organizationId).catch(() => null);
    const direct = group.kind === "direct";
    if (h?.enabled && h.away.enabled && !isOpen(h) && !(h.away.scope === "groups" && direct) && !(h.away.scope === "direct" && !direct)) {
      const recent = await db("messages").where({ organization_id: organizationId, group_id: group.id, direction: "OUTBOUND" })
        .whereRaw("'away' = ANY(labels)").where("created_at", ">", new Date(Date.now() - h.away.cooldownHours * 3600_000)).first();
      if (recent) taken.push("away:cooldown");
      else {
        const text = renderTemplate(h.away.message.replace(/\{\{\s*opens\s*\}\}/gi, describeOpening(h, nextOpening(h))),
          { name: msg.sender_name || "there", group: group.name, business: businessName });
        try { await replyInGroup(organizationId, group, businessName, text, ["away"]); replied = true; taken.push("away:sent"); }
        catch (e: any) { taken.push(`away:error:${String(e?.message || e).slice(0, 80)}`); }
      }
    }
  }

  // ---- 1. keyword rules ----
  if (can.rules) {
    const rules = await db("automation_rules").where({ organization_id: organizationId, enabled: true }).orderBy("created_at");
    for (const r of rules) {
      if (r.trigger_type !== "KEYWORD" || !matches(msg.body, r.trigger_value)) continue;
      const cfg = cfgOf(r.action_config);
      try {
        if (r.action_type === "CREATE_TICKET" && can.tickets) { ticketId = await createTicket(organizationId, msg, cfg.priority || "MEDIUM"); taken.push(`ticket:${r.name}`); }
        else if (r.action_type === "FLAG") { await addLabels(msg.id, ["flagged"]); taken.push(`flag:${r.name}`); }
        else if (r.action_type === "ASSIGN" && cfg.assigneeId) {
          const user = await db("users").where({ id: cfg.assigneeId, organization_id: organizationId }).first();
          if (user) { await db("messages").where({ id: msg.id }).update({ assigned_to_id: user.id });
            if (ticketId) await db("tickets").where({ id: ticketId }).update({ assignee_id: user.id }); taken.push(`assign:${user.name}`); }
        }
        else if (r.action_type === "AUTO_REPLY" && cfg.replyText && canSend && !replied) {
          const recent = await db("messages").where({ organization_id: organizationId, group_id: group.id, direction: "OUTBOUND" })
            .whereRaw("? = ANY(labels)", [`rule:${r.id}`]).where("created_at", ">", new Date(Date.now() - AUTO_REPLY_COOLDOWN_MS)).first();
          if (recent) { taken.push(`auto_reply_cooldown:${r.name}`); continue; }
          const text = renderTemplate(String(cfg.replyText), { name: msg.sender_name || "there", group: group.name, business: businessName });
          await replyInGroup(organizationId, group, businessName, text, ["auto-reply", `rule:${r.id}`]);
          replied = true; taken.push(`auto_reply:${r.name}`);
        }
      } catch (e: any) { taken.push(`error:${r.name}:${String(e?.message || e).slice(0, 80)}`); }
    }
  }

  // ---- 2. AI robot ----
  const ai = can.ai ? await db("ai_configs").where({ organization_id: organizationId }).first() : null;
  if (ai?.enabled && group && canSend && !replied) {
    const humanActive = await db("messages").where({ organization_id: organizationId, group_id: group.id, direction: "OUTBOUND" })
      .where("created_at", ">", new Date(Date.now() - HUMAN_ACTIVE_MS))
      .whereRaw("NOT (labels && ARRAY['ai','auto-reply','campaign']::text[])").first();
    if (humanActive) taken.push("ai:human_active");
    else if (aiLive() && !(await canSpend(organizationId))) { taken.push("ai:wallet_empty"); await addLabels(msg.id, ["ai-paused"]); } // top up to resume
    else {
      const history = (await db("messages").where({ organization_id: organizationId, group_id: group.id }).whereNot({ id: msg.id })
        .orderBy("created_at", "desc").limit(12)).reverse()
        .map((m: any) => ({ from: String(m.direction).toUpperCase().startsWith("OUT") ? businessName : (m.sender_name || "member"), text: String(m.body || "") }));
      try {
        const a = await getAiAgent().answer(msg.body, ai.knowledge_base || "", { businessName, groupName: group.name, senderName: msg.sender_name, history });
        if (a.usage) await chargeAi(organizationId, "ai_reply", a.usage, a.model, msg.id); // pay for the call whatever the outcome
        if (a.handoff) {
          await addLabels(msg.id, ["needs-human"]);
          if (ai.create_ticket_on_handoff && can.tickets) ticketId = ticketId || await createTicket(organizationId, msg, "MEDIUM", `Hand-off: ${msg.body}`, "ai");
        }
        if (a.shouldReply && a.answer) {
          if (ai.reply_in_groups) { await replyInGroup(organizationId, group, businessName, a.answer, ["ai"]); taken.push(a.handoff ? "ai:handoff_replied" : "ai:replied"); }
          else { await db("messages").where({ id: msg.id }).update({ ai_suggestion: a.answer }); taken.push("ai:suggested"); }
        } else taken.push(a.handoff ? "ai:handoff_silent" : "ai:skipped");
      } catch (e: any) { taken.push(`ai:error:${String(e?.message || e).slice(0, 80)}`); console.error("[ai robot]", e?.message || e); }
    }
  }
  if (taken.length) console.log(`[automations] ${messageId.slice(0, 8)}: ${taken.join(", ")}`);
  return taken;
}
