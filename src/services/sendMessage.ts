import { db, newId } from "../lib/db";
import { getWhatsAppProvider } from "./whatsapp";
import type { OutMedia, QuoteRef } from "./whatsapp/types";
import { emitEvent } from "./webhooks";
import { publicMessage } from "./publicDTO";
import { putFile } from "../lib/storage";
import { claimOnReply } from "./assignment";
import express from "express";
import { toVoiceNote, VOICE_MIME } from "../lib/voice";
export { publicMessage };

/** Error with an HTTP status and a stable code, for routes to pass straight through. */
export class SendError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }

// ── Files: what WhatsApp accepts and how it's shown ──
/** 16 MB: WhatsApp's limit for photos, videos and audio; documents are capped the same here to keep uploads quick. */
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const IMAGE = ["image/jpeg", "image/png", "image/webp"];
const VIDEO = ["video/mp4", "video/3gpp"];
/** How a file is sent: photos and videos inline; audio as audio; anything else (PDF, Office, zip, GIF…) as a document. */
export function mediaKind(mime: string): OutMedia["kind"] {
  const m = mime.toLowerCase().split(";")[0].trim();
  if (IMAGE.includes(m)) return "image";
  if (VIDEO.includes(m)) return "video";
  if (m.startsWith("audio/")) return "audio";
  return "document";
}
const LABEL: Record<OutMedia["kind"], string> = { image: "[Image]", video: "[Video]", audio: "[Audio]", document: "[Document]" };
const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "video/3gpp": "3gp", "audio/mpeg": "mp3",
  "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac", "application/pdf": "pdf" };
export const extOf = (mime: string, name?: string | null) => EXT[mime.split(";")[0].trim()] || (name && /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase()) || "bin";
/** A file name that's safe to show and to put in a header. */
export const cleanFileName = (n: unknown) => String(n || "").replace(/[\\/\0-\x1f"<>|:*?]/g, "_").trim().slice(0, 120) || null;

export type SendOptions = { source?: "app" | "api"; userId?: string | null; quotedId?: string | null; media?: OutMedia | null };

/**
 * Send to one of the workspace's chats (a selected group, or a 1:1 chat) and record it. Text, a file (with optional caption)
 * and/or a quoted reply. Used by the inbox and the public API.
 */
export async function sendGroupMessage(orgId: string, groupId: string, rawBody: string, opts: SendOptions = {}) {
  const body = String(rawBody || "").trim(); let media = opts.media || null;
  if (!body && !media) throw new SendError(400, "empty_message", "The message is empty.");
  if (body.length > 4096) throw new SendError(400, "message_too_long", "Messages can be up to 4096 characters.");
  if (media && media.data.length > MAX_MEDIA_BYTES) throw new SendError(413, "file_too_large", "Files can be up to 16 MB.");
  if (media && !media.data.length) throw new SendError(400, "empty_file", "That file is empty.");
  if (media && media.kind !== "audio" && body.length > 1024) throw new SendError(400, "caption_too_long", "Captions can be up to 1024 characters.");
  if (media?.kind === "audio" && body) throw new SendError(400, "audio_no_caption", "WhatsApp doesn't show captions on audio — send the text as a separate message.");
  const group = await db("wa_groups").where({ id: groupId, organization_id: orgId }).whereNull("left_at").first();
  if (!group) throw new SendError(404, "group_not_found", "Group not found.");
  if (!group.selected) throw new SendError(400, "group_not_selected", group.kind === "direct"
    ? "1:1 chats are switched off for this WhatsApp number. Turn them on in WhatsApp numbers to reply."
    : "Select this group first (Groups or WhatsApp numbers page) before messaging it.");

  // Quoted reply: only a message from this same chat that WhatsApp knows (has a WhatsApp id).
  let quoted: QuoteRef | null = null; let quotedRow: any = null;
  if (opts.quotedId) {
    quotedRow = await db("messages").where({ id: String(opts.quotedId), organization_id: orgId, group_id: group.id }).first();
    if (!quotedRow) throw new SendError(404, "quoted_not_found", "The message you're replying to isn't in this chat.");
    if (!quotedRow.wa_message_id) throw new SendError(400, "quoted_not_on_whatsapp", "That message wasn't sent through WhatsApp, so it can't be quoted.");
    const fromMe = quotedRow.direction === "OUTBOUND";
    quoted = { waMessageId: quotedRow.wa_message_id, fromMe, participant: fromMe ? null : quotedRow.sender_wa_id, body: quotedRow.body || "" };
  }

  // Voice note recorded in the browser → WhatsApp's voice format (OGG/Opus).
  if (media?.voice) {
    try { media = { ...media, data: await toVoiceNote(media.data), mime: VOICE_MIME, fileName: null }; }
    catch (e: any) { console.error("[send] voice convert failed:", String(e?.message || e).slice(0, 200)); throw new SendError(422, "voice_failed", "Couldn't prepare the voice message — try recording again."); }
  }
  // Keep a copy of the file so the inbox can show it (S3). Sending still works if storage isn't set up.
  const id = newId(); let mediaPath: string | null = null;
  if (media) {
    try { mediaPath = await putFile(`media/${orgId}/${id}.${extOf(media.mime, media.fileName)}`, media.data, media.mime); }
    catch (e: any) { console.warn("[send] media not stored:", String(e?.message || e).slice(0, 120)); }
  }

  let waMessageId = "";
  try { ({ waMessageId } = await getWhatsAppProvider().sendToGroup(orgId, group.connection_id, group.wa_group_id, body, { quoted, media })); }
  catch (e: any) { const msg = String(e?.message || e);
    throw msg.startsWith("not_connected_yet") ? new SendError(409, "not_connected_yet", "This chat's WhatsApp number isn't connected right now.") : new SendError(502, "send_failed", msg); }
  const already = waMessageId ? await db("messages").where({ organization_id: orgId, wa_message_id: waMessageId }).first() : null;
  if (already) return { message: already, group, created: false };
  // Outbound messages speak for the business: label them with the company name from registration.
  const org = await db("organizations").where({ id: orgId }).first();
  const label = media ? (media.voice ? "[Voice message]" : media.kind === "document" && media.fileName ? `[Document: ${media.fileName}]` : LABEL[media.kind]) : "";
  const m: any = { id, organization_id: orgId, group_id: group.id, body: body || label, direction: "OUTBOUND", is_group: group.kind !== "direct",
    sender_name: org?.name || "Business", wa_message_id: waMessageId || null, sent_by_id: opts.userId || null,
    quoted_message_id: quotedRow?.id || null, quoted_wa_id: quotedRow?.wa_message_id || null,
    ...(media ? { media_type: media.voice ? "voice" : media.kind, media_mime: media.mime, media_name: media.fileName || null, media_path: mediaPath,
      ...(media.seconds ? { media_seconds: media.seconds } : {}) } : {}) };
  await db("messages").insert(m);
  // Replying answers the group's flagged messages ("needs reply").
  await db("messages").where({ organization_id: orgId, group_id: group.id }).whereNotNull("flagged_at").update({ flagged_at: null, flagged_by_id: null });
  await claimOnReply(orgId, group, opts.userId).catch(() => {}); // first teammate to reply owns an unowned chat
  const row = await db("messages").where({ id: m.id }).first();
  emitEvent(orgId, "message.sent", { message: publicMessage(row, group), source: opts.source || "app" });
  return { message: row, group, created: true };
}

/**
 * Upload body for sending a file: the raw file bytes, its type in Content-Type, everything else in the query string
 * (?groupId=…&caption=…&quotedId=…&name=report.pdf). No multipart parsing needed, from the browser or the API alike.
 */
const rawBody = express.raw({ type: () => true, limit: MAX_MEDIA_BYTES + 1024 });
export function readUpload(req: any, res: any, next: any) {
  rawBody(req, res, (err?: any) => {
    if (err?.type === "entity.too.large" || err?.status === 413) return res.status(413).json({ error: "Files can be up to 16 MB.", code: "file_too_large" });
    if (err) return next(err);
    next();
  });
}
/** The OutMedia for an upload request (after readUpload). */
export function uploadedMedia(req: any): OutMedia {
  const data: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const mime = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].trim().toLowerCase() || "application/octet-stream";
  const kind = mediaKind(mime);
  const fileName = cleanFileName(req.query.name) || (kind === "document" ? `file.${extOf(mime)}` : null);
  // ?voice=1 marks a recording from the mic button (sent as a voice message); ?seconds= its length.
  const voice = kind === "audio" && String(req.query.voice || "") === "1";
  const seconds = voice ? Math.max(1, Math.min(3600, Math.round(Number(req.query.seconds) || 0))) || null : null;
  return { kind, data, mime, fileName: voice ? null : fileName, voice, seconds };
}
