import fs from "fs";
import { readFile as readStored } from "../lib/storage";
import path from "path";
import { db } from "../lib/db";
import { getWhatsAppProvider } from "./whatsapp";
import { canSpend, chargeTranscription } from "./wallet";
import { getEntitlements } from "./access";

/**
 * Speech-to-text for voice notes, via any OpenAI-compatible /audio/transcriptions endpoint:
 *   OpenAI   STT_BASE_URL=https://api.openai.com/v1      STT_MODEL=whisper-1 | gpt-4o-transcribe | gpt-4o-mini-transcribe
 *   Groq     STT_BASE_URL=https://api.groq.com/openai/v1  STT_MODEL=whisper-large-v3
 *   Self-hosted Whisper server exposing the same API (e.g. faster-whisper-server) — STT_API_KEY may be blank.
 * NOTE: voice notes are sent to that service. Only use a provider whose data terms you're happy with.
 */
const cfg = () => ({
  baseUrl: (process.env.STT_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
  apiKey: process.env.STT_API_KEY || "",
  model: process.env.STT_MODEL || "whisper-1",
  language: process.env.STT_LANGUAGE || "", // ISO-639-1 hint, e.g. "ur" or "en"; blank = auto-detect
  auto: process.env.STT_AUTO !== "0",       // auto-transcribe voice notes in selected groups
});
const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u);
export const transcriptionConfigured = () => { const c = cfg(); return !!c.apiKey || isLocal(c.baseUrl); };
export const autoTranscribeEnabled = () => transcriptionConfigured() && cfg().auto;

async function callStt(ref: string, mime: string): Promise<string> {
  const c = cfg();
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(await readStored(ref))], { type: mime.split(";")[0] || "audio/ogg" }), path.basename(ref));
  form.append("model", c.model);
  form.append("response_format", "json");
  if (c.language) form.append("language", c.language);
  const r = await fetch(`${c.baseUrl}/audio/transcriptions`, {
    method: "POST", body: form,
    headers: c.apiKey ? { Authorization: `Bearer ${c.apiKey}` } : {},
    signal: AbortSignal.timeout(120_000),
  });
  const raw = await r.text();
  if (!r.ok) {
    let detail = raw.slice(0, 300); try { detail = JSON.parse(raw)?.error?.message || detail; } catch { /* not JSON */ }
    throw new Error(`stt_http_${r.status}: ${detail}`);
  }
  try { return String(JSON.parse(raw).text ?? "").trim(); } catch { return raw.trim(); }
}

const running = new Map<string, Promise<void>>();

/** Transcribe one audio message (downloads the media first if needed). Safe to call repeatedly. */
export function transcribeMessage(orgId: string, messageId: string): Promise<void> {
  const key = `${orgId}:${messageId}`;
  const existing = running.get(key); if (existing) return existing;
  const p = (async () => {
    const row = await db("messages").where({ id: messageId, organization_id: orgId }).first();
    if (!row || !["voice", "audio"].includes(row.media_type)) throw new Error("not_audio: this message isn't a voice note");
    if (!transcriptionConfigured()) throw new Error("not_configured: set STT_API_KEY in the backend .env to enable voice-to-text");
    if (!(await getEntitlements(orgId)).canUseAi) throw new Error("trial_locked: voice-to-text isn't included in the free trial");
    if (!(await canSpend(orgId))) throw new Error("wallet_empty: your AI wallet is empty — top up in Settings → Billing");
    await db("messages").where({ id: messageId }).update({ transcript_status: "pending", transcript_error: null });
    try {
      const provider: any = getWhatsAppProvider();
      if (typeof provider.getMediaFile !== "function") throw new Error("media download is not supported by this WhatsApp provider");
      const f = await provider.getMediaFile(orgId, messageId);
      const text = await callStt(f.ref, f.mime || row.media_mime || "audio/ogg");
      await db("messages").where({ id: messageId }).update({ transcript: text || "(no speech detected)", transcript_status: "done", transcript_error: null });
      await chargeTranscription(orgId, Number(row.media_seconds) || 30, messageId);
    } catch (e: any) {
      await db("messages").where({ id: messageId }).update({ transcript_status: "failed", transcript_error: String(e?.message || e).slice(0, 500) });
      throw e;
    }
  })();
  running.set(key, p);
  p.finally(() => running.delete(key)).catch(() => {});
  return p;
}
