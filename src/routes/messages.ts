import { openFile } from "../lib/storage";
import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireCanSend } from "../middleware/auth";
import { evaluateMessage } from "../services/automationEngine"; import { getWhatsAppProvider } from "../services/whatsapp"; import { transcribeMessage, transcriptionConfigured } from "../services/transcription"; import { canSpend } from "../services/wallet"; import { getEntitlements, featureBlock } from "../services/access";
import { sendGroupMessage, SendError, readUpload, uploadedMedia } from "../services/sendMessage";
export const messagesRouter = Router(); messagesRouter.use(requireAuth);
messagesRouter.get("/", async (req: AuthRequest, res) => {
  let q = db("messages").where({ "messages.organization_id": req.user!.organizationId }).orderBy("messages.created_at", "desc").limit(200);
  if (req.query.groupId) q = q.where({ "messages.group_id": String(req.query.groupId) });
  if (req.query.connectionId) q = q.where({ "wa_groups.connection_id": String(req.query.connectionId) }); // one number's chats
  const rows = await q.leftJoin("wa_groups", "messages.group_id", "wa_groups.id")
    .leftJoin("users as sb", function () { this.on("messages.sent_by_id", "sb.id").andOn("sb.organization_id", "messages.organization_id"); })
    .leftJoin("messages as qm", function () { this.on("messages.quoted_message_id", "qm.id").andOn("qm.organization_id", "messages.organization_id"); })
    .select("qm.id as q_id", "qm.body as q_body", "qm.sender_name as q_sender", "qm.direction as q_dir", "qm.media_type as q_media", "messages.*", "wa_groups.name as group_name", "wa_groups.id as g_id", "wa_groups.connection_id as g_conn", "sb.name as sent_by_name");
  res.json(rows.map(({ media_meta, media_path, ...m }: any) => ({ ...m, groupId: m.group_id, createdAt: m.created_at, senderName: m.sender_name,
    media: m.media_type ? { type: m.media_type, mime: m.media_mime, name: m.media_name, seconds: m.media_seconds, available: !!media_meta || !!media_path } : null,
    transcript: m.transcript_status ? { status: m.transcript_status, text: m.transcript, error: m.transcript_error } : null,
    aiSuggestion: m.ai_suggestion || null,
    flaggedAt: m.flagged_at || null, sentBy: m.sent_by_id ? { id: m.sent_by_id, name: m.sent_by_name || null } : null, contactId: m.contact_id || null,
    quoted: m.q_id ? { id: m.q_id, body: m.q_body, senderName: m.q_sender, direction: m.q_dir, mediaType: m.q_media || null }
      : m.quoted_wa_id ? { id: null, body: null, senderName: null, direction: null, mediaType: null } : null, // quoted a message we don't have
    group: m.g_id ? { id: m.g_id, name: m.group_name, connectionId: m.g_conn } : null })));
});
messagesRouter.post("/", async (req: AuthRequest, res) => { // record a message by hand (testing / imports) — not sent to WhatsApp
  const orgId = req.user!.organizationId; const body = String(req.body?.body ?? "").trim();
  if (!body) return res.status(400).json({ error: "empty_message" });
  const direction = String(req.body?.direction || "INBOUND").toUpperCase();
  if (!["INBOUND", "OUTBOUND"].includes(direction)) return res.status(400).json({ error: "invalid_direction" });
  let groupId: string | null = null;
  if (req.body?.groupId) { // only one of this workspace's own groups
    const g = await db("wa_groups").where({ id: String(req.body.groupId), organization_id: orgId }).first();
    if (!g) return res.status(404).json({ error: "group_not_found" });
    groupId = g.id;
  }
  const m = { id: newId(), organization_id: orgId, group_id: groupId, body: body.slice(0, 10000),
    sender_name: req.body?.senderName ? String(req.body.senderName).slice(0, 120) : null, sender_wa_id: req.body?.senderWaId ? String(req.body.senderWaId).slice(0, 120) : null,
    direction, is_group: !!groupId };
  await db("messages").insert(m); evaluateMessage(orgId, m.id).catch(() => {});
  res.status(201).json(m);
});
messagesRouter.patch("/:id/assign", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const a = req.body?.assigneeId || null;
  if (a && !(await db("users").where({ id: String(a), organization_id: orgId }).first())) return res.status(400).json({ error: "Assign to someone on your team." });
  await db("messages").where({ id: req.params.id, organization_id: orgId }).update({ assigned_to_id: a });
  res.json(await db("messages").where({ id: req.params.id, organization_id: orgId }).first());
});
messagesRouter.patch("/:id/labels", async (req: AuthRequest, res) => { await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).update({ labels: req.body.labels || [] }); res.json(await db("messages").where({ id: req.params.id, organization_id: req.user!.organizationId }).first()); });
/** Reply into a selected group from the inbox: sends through the WhatsApp provider, then records the OUTBOUND message. */
messagesRouter.post("/send", requireCanSend, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  try {
    const { message: m, group } = await sendGroupMessage(orgId, String(req.body?.groupId || ""), req.body?.body, { source: "app", userId: req.user!.id, quotedId: req.body?.quotedId || null });
    // Sent from an AI suggestion → clear it so the inbox stops showing the draft.
    if (req.body?.suggestionFor) await db("messages").where({ id: String(req.body.suggestionFor), organization_id: orgId }).update({ ai_suggestion: null });
    res.status(201).json({ ...m, groupId: m.group_id, senderName: m.sender_name, createdAt: m.created_at, group: { id: group.id, name: group.name } });
  } catch (e: any) {
    if (e instanceof SendError) return res.status(e.status).json({ error: e.code, detail: e.message });
    throw e;
  }
});
/** Send a file (photo, video, audio, document) with an optional caption / quoted reply. Raw file body; see readUpload. */
messagesRouter.post("/send-media", requireCanSend, readUpload, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  try {
    const { message: m, group } = await sendGroupMessage(orgId, String(req.query.groupId || ""), String(req.query.caption || ""),
      { source: "app", userId: req.user!.id, quotedId: req.query.quotedId ? String(req.query.quotedId) : null, media: uploadedMedia(req) });
    res.status(201).json({ ...m, groupId: m.group_id, senderName: m.sender_name, createdAt: m.created_at, group: { id: group.id, name: group.name },
      media: m.media_type ? { type: m.media_type, mime: m.media_mime, name: m.media_name, seconds: null, available: !!m.media_path } : null });
  } catch (e: any) {
    if (e instanceof SendError) return res.status(e.status).json({ error: e.message, code: e.code });
    throw e;
  }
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
