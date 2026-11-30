import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireFeature } from "../middleware/auth";
import { getAiAgent, aiLive, aiProviderLabel } from "../services/ai/AiAgent";
import { canSpend, chargeAi, balanceMicros, usd } from "../services/wallet";
export const automationsRouter = Router(); automationsRouter.use(requireAuth);

const ACTIONS = ["CREATE_TICKET", "AUTO_REPLY", "ASSIGN", "FLAG"];
const ruleDTO = (r: any) => ({ ...r, triggerValue: r.trigger_value, actionType: r.action_type, actionConfig: typeof r.action_config === "string" ? JSON.parse(r.action_config) : r.action_config });
const aiDTO = (c: any) => c && ({ enabled: c.enabled, knowledgeBase: c.knowledge_base, replyInGroups: c.reply_in_groups, createTicketOnHandoff: c.create_ticket_on_handoff, live: aiLive(), provider: aiProviderLabel() });

/** Validate + normalise a rule's action config. Returns an error string or the config. */
async function actionConfig(orgId: string, actionType: string, raw: any): Promise<string | Record<string, unknown>> {
  const c = raw || {};
  if (actionType === "AUTO_REPLY") { const t = String(c.replyText || "").trim(); if (!t) return "Auto-reply needs the reply text."; return { replyText: t.slice(0, 1000) }; }
  if (actionType === "ASSIGN") { const u = await db("users").where({ id: c.assigneeId || "", organization_id: orgId }).first(); if (!u) return "Pick a team member to assign to."; return { assigneeId: u.id }; }
  if (actionType === "CREATE_TICKET") return { priority: ["LOW", "MEDIUM", "HIGH", "URGENT"].includes(c.priority) ? c.priority : "MEDIUM" };
  return {};
}

automationsRouter.get("/rules", async (req: AuthRequest, res) =>
  res.json((await db("automation_rules").where({ organization_id: req.user!.organizationId }).orderBy("created_at")).map(ruleDTO)));

automationsRouter.post("/rules", requireFeature("automation_rules"), async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const { name, triggerValue, actionType } = req.body ?? {};
  if (!String(name || "").trim() || !String(triggerValue || "").trim()) return res.status(400).json({ error: "Give the rule a name and at least one keyword." });
  if (!ACTIONS.includes(actionType)) return res.status(400).json({ error: "Unknown action." });
  const cfg = await actionConfig(o, actionType, req.body.actionConfig); if (typeof cfg === "string") return res.status(400).json({ error: cfg });
  const r = { id: newId(), organization_id: o, name: String(name).trim().slice(0, 80), trigger_type: "KEYWORD", trigger_value: String(triggerValue).trim().slice(0, 300), action_type: actionType, action_config: JSON.stringify(cfg) };
  await db("automation_rules").insert(r); res.status(201).json(ruleDTO(await db("automation_rules").where({ id: r.id }).first()));
});

automationsRouter.patch("/rules/:id", requireFeature("automation_rules"), async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const rule = await db("automation_rules").where({ id: req.params.id, organization_id: o }).first();
  if (!rule) return res.status(404).json({ error: "not_found" });
  const patch: any = { updated_at: new Date() };
  if ("enabled" in (req.body || {})) patch.enabled = !!req.body.enabled;
  if (req.body?.name) patch.name = String(req.body.name).slice(0, 80);
  if (req.body?.triggerValue) patch.trigger_value = String(req.body.triggerValue).slice(0, 300);
  if (req.body?.actionType || req.body?.actionConfig) {
    const at = req.body.actionType || rule.action_type; if (!ACTIONS.includes(at)) return res.status(400).json({ error: "Unknown action." });
    const cfg = await actionConfig(o, at, req.body.actionConfig ?? (typeof rule.action_config === "string" ? JSON.parse(rule.action_config) : rule.action_config));
    if (typeof cfg === "string") return res.status(400).json({ error: cfg });
    patch.action_type = at; patch.action_config = JSON.stringify(cfg);
  }
  await db("automation_rules").where({ id: rule.id }).update(patch); res.json(ruleDTO(await db("automation_rules").where({ id: rule.id }).first()));
});

automationsRouter.delete("/rules/:id", async (req: AuthRequest, res) => {
  await db("automation_rules").where({ id: req.params.id, organization_id: req.user!.organizationId }).del(); res.status(204).end();
});

automationsRouter.get("/ai-config", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const c = await db("ai_configs").where({ organization_id: o }).first();
  const wallet = { balanceUsd: usd(await balanceMicros(o)), canSpend: await canSpend(o) };
  res.json({ ...(aiDTO(c) || { enabled: false, knowledgeBase: "", replyInGroups: false, createTicketOnHandoff: true, live: aiLive(), provider: aiProviderLabel() }), wallet });
});

automationsRouter.put("/ai-config", requireFeature("ai_robot"), async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const b = req.body || {};
  const vals = { enabled: !!b.enabled, knowledge_base: String(b.knowledgeBase || "").slice(0, 50_000), reply_in_groups: !!b.replyInGroups,
    create_ticket_on_handoff: b.createTicketOnHandoff !== false, provider: aiLive() ? "claude" : "mock", updated_at: new Date() };
  await db("ai_configs").insert({ id: newId(), organization_id: o, ...vals }).onConflict("organization_id").merge(vals);
  res.json(aiDTO(await db("ai_configs").where({ organization_id: o }).first()));
});

/** Try the robot without sending anything to WhatsApp. */
automationsRouter.post("/ai/ask", requireFeature("ai_robot"), async (req: AuthRequest, res) => {
  const o = req.user!.organizationId; const q = String(req.body?.question || "").trim();
  if (!q) return res.status(400).json({ error: "Type a test message." });
  const [cfg, org] = await Promise.all([db("ai_configs").where({ organization_id: o }).first(), db("organizations").where({ id: o }).first()]);
  const kb = typeof req.body?.knowledgeBase === "string" ? req.body.knowledgeBase : cfg?.knowledge_base || ""; // test unsaved edits too
  if (aiLive() && !(await canSpend(o))) return res.status(402).json({ error: "wallet_empty", detail: "Your AI wallet is empty — top up in Settings → Billing." });
  try {
    const a = await getAiAgent().answer(q, kb, { businessName: org?.name, senderName: "Test customer" });
    if (a.usage) await chargeAi(o, "ai_test", a.usage, a.model, undefined, req.user!.id); // tests use real tokens too
    res.json({ ...a, live: aiLive() });
  }
  catch (e: any) { res.status(502).json({ error: "ai_error", detail: String(e?.message || e) }); }
});
