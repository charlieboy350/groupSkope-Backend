import { openFile } from "../lib/storage";
import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireCanSend } from "../middleware/auth";
import { evaluateMessage } from "../services/automationEngine"; import { getWhatsAppProvider } from "../services/whatsapp"; import { transcribeMessage, transcriptionConfigured } from "../services/transcription"; import { canSpend } from "../services/wallet"; import { getEntitlements, featureBlock } from "../services/access";
export const messagesRouter = Router(); messagesRouter.use(requireAuth);
messagesRouter.get("/", async (req: AuthRequest, res) => {
  let q = db("messages").where({ "messages.organization_id": req.user!.organizationId }).orderBy("messages.created_at", "desc").limit(200);
  if (req.query.groupId) q = q.where({ "messages.group_id": String(req.query.groupId) });
  if (req.query.connectionId) q = q.where({ "wa_groups.connection_id": String(req.query.connectionId) }); // one number's chats
  const rows = await q.leftJoin("wa_groups", "messages.group_id", "wa_groups.id")
    .select("messages.*", "wa_groups.name as group_name", "wa_groups.id as g_id", "wa_groups.connection_id as g_conn");
  res.json(rows.map(({ media_meta, media_path, ...m }: any) => ({ ...m, groupId: m.group_id, createdAt: m.created_at, senderName: m.sender_name,
    media: m.media_type ? { type: m.media_type, mime: m.media_mime, name: m.media_name, seconds: m.media_seconds, available: !!media_meta || !!media_path } : null,
    transcript: m.transcript_status ? { status: m.transcript_status, text: m.transcript, error: m.transcript_error } : null,
    aiSuggestion: m.ai_suggestion || null,
    group: m.g_id ? { id: m.g_id, name: m.group_name, connectionId: m.g_conn } : null })));
});
messagesRouter.post("/", async (req: AuthRequest, res) => { // simulate inbound webhook / manual note
  const m = { id: newId(), organization_id: req.user!.organizationId, group_id: req.body.groupId || null, body: req.body.body,
    sender_name: req.body.senderName || null, sender_wa_id: req.body.senderWaId || null, direction: req.body.direction || "INBOUND", is_group: !!req.body.groupId };
  await db("messages").insert(m); evaluateMessage(req.user!.organizationId, m.id).catch(() => {});
  res.status(201).json(m);
});
messagesRouter.patch("/:id/assign", async (req: AuthRequest, res) => { await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).update({ assigned_to_id: req.body.assigneeId || null }); res.json(await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).first()); });
messagesRouter.patch("/:id/labels", async (req: AuthRequest, res) => { await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).update({ labels: req.body.labels || [] }); res.json(await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).first()); });
/** Reply into a selected group from the inbox: sends through the WhatsApp provider, then records the OUTBOUND message. */
messagesRouter.post("/send", requireCanSend, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const body = String(req.body?.body || "").trim();
  if (!body) return res.status(400).json({ error: "empty_message" });
  const group = await db("wa_groups").where({ id: req.body?.groupId, organization_id: orgId }).first();
  if (!group) return res.status(404).json({ error: "group_not_found" });
  if (!group.selected) return res.status(400).json({ error: "group_not_selected", detail: "Select this group in Onboarding before messaging it." });
  let waMessageId = "";
  try { ({ waMessageId } = await getWhatsAppProvider().sendToGroup(orgId, group.connection_id, group.wa_group_id, body)); }
  catch (e: any) { const msg = String(e?.message || e); return res.status(msg.startsWith("not_connected_yet") ? 409 : 502).json({ error: msg.startsWith("not_connected_yet") ? "not_connected_yet" : "send_failed", detail: msg }); }
  // Outbound messages speak for the business: label them with the company name from registration.
  const org = await db("organizations").where({ id: orgId }).first();
  const m = { id: newId(), organization_id: orgId, group_id: group.id, body, direction: "OUTBOUND", is_group: true,
    sender_name: org?.name || "Business", wa_message_id: waMessageId || null };
  const already = waMessageId ? await db("messages").where({ organization_id: orgId, wa_message_id: waMessageId }).first() : null;
  if (already) return res.status(201).json({ ...already, groupId: already.group_id, senderName: already.sender_name, createdAt: already.created_at, group: { id: group.id, name: group.name } });
  await db("messages").insert(m);
  // Sent from an AI suggestion → clear it so the inbox stops showing the draft.
  if (req.body?.suggestionFor) await db("messages").where({ id: String(req.body.suggestionFor), organization_id: orgId }).update({ ai_suggestion: null });
  res.status(201).json({ ...m, groupId: m.group_id, senderName: m.sender_name, createdAt: new Date(), group: { id: group.id, name: group.name } });
});
/** Media for a message (image / voice note / video / document) — downloaded from WhatsApp on first request, then cached. */
messagesRouter.get("/:id/media", async (req: AuthRequest, res) => {
  const provider: any = getWhatsAppProvider();
  if (typeof provider.getMediaFile !== "function") return res.status(404).json({ error: "no_media" });
  try {
    const f = await provider.getMediaFile(req.user!.organizationId, req.params.id);
    res.setHeader("Content-Type", f.mime || "application/octet-stream");
    res.setHeader("Cache-Control", "private, max-age=86400");
    if (f.name) res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(f.name)}"`);
    const stream = await openFile(f.ref);
    stream.on("error", () => { if (!res.headersSent) res.status(502).end(); else res.destroy(); });
    stream.pipe(res);
  } catch (e: any) {
    const msg = String(e?.message || e);
    const code = msg.startsWith("no_media") ? 404 : msg.startsWith("not_connected_yet") ? 409 : 502;
    res.status(code).json({ error: msg.split(":")[0] || "media_failed", detail: msg });
  }
});
/** Voice-to-text: whether a speech-to-text provider is configured (UI hides the Transcribe button otherwise). */
messagesRouter.get("/transcription/config", async (req: AuthRequest, res) => res.json({ configured: transcriptionConfigured() && (await getEntitlements(req.user!.organizationId)).canUseAi }));
/** Transcribe a voice note on demand. Returns 202 immediately; the inbox picks up the result on its next refresh. */
messagesRouter.post("/:id/transcribe", async (req: AuthRequest, res) => {
  if (!transcriptionConfigured()) return res.status(400).json({ error: "not_configured", detail: "Set STT_API_KEY in the backend .env" });
  { const ent = await getEntitlements(req.user!.organizationId); if (!ent.canUseAi) return res.status(402).json(featureBlock(ent, "ai_robot")); }
  if (!(await canSpend(req.user!.organizationId))) return res.status(402).json({ error: "wallet_empty", detail: "Top up your AI wallet in Settings → Billing." });
  const row = await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).first();
  if (!row) return res.status(404).json({ error: "not_found" });
  if (!["voice", "audio"].includes(row.media_type)) return res.status(400).json({ error: "not_audio" });
  transcribeMessage(req.user!.organizationId, row.id).catch(() => {}); // status/error are stored on the row
  res.status(202).json({ status: "pending" });
});
/** Discard an AI-drafted reply without sending it. */
messagesRouter.post("/:id/dismiss-suggestion", async (req: AuthRequest, res) => {
  await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).update({ ai_suggestion: null }); res.json({ ok: true });
});
