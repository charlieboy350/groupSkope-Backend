import fs from "fs";
import path from "path";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  normalizeMessageContent,
  downloadMediaMessage,
  BufferJSON,
  type WASocket,
  type WAMessage,
} from "@whiskeysockets/baileys";
import type { Agent } from "https"; // Baileys' socket config types its proxy agent as https.Agent
import { WhatsAppProvider, DiscoveredGroup } from "./types";
import { db, newId } from "../../lib/db";

/** Baileys' WebSocket ignores env proxies — build an agent when a proxy is configured (dev sandboxes, corporate egress).
 *  Typed require: https-proxy-agent v9 ships ESM-style types that this project's legacy moduleResolution can't resolve. */
const { HttpsProxyAgent } = require("https-proxy-agent") as { HttpsProxyAgent: new (url: string) => Agent };
const proxyAgent: Agent | undefined = (() => {
  const url = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  try { return url ? new HttpsProxyAgent(url) : undefined; } catch { return undefined; }
})();

/**
 * Real WhatsApp provider (Baileys = WhatsApp Web linked-device protocol).
 *
 * Per-organization sessions: auth state is persisted with useMultiFileAuthState
 * under WA_AUTH_DIR (default <api cwd>/.wa-auth/<orgId>/, gitignored), sockets are
 * kept in a module-level in-memory map keyed by orgId (getWhatsAppProvider()
 * returns a fresh instance per call, so session state must NOT live on `this`).
 *
 * NOTE: unofficial WhatsApp Web automation can violate WhatsApp ToS / risk number
 * bans; mitigate with selected-groups-only, throttled sending and daily limits.
 * For production, prefer the official WhatsApp Business Cloud API where possible.
 */

type SessionStatus = "connecting" | "qr" | "qr_expired" | "connected" | "closed" | "logged_out";
interface WASession {
  orgId: string;
  authDir: string;
  socket: WASocket | null;
  status: SessionStatus;
  qrDataUrl: string | null;
  /** epoch ms when the current QR was issued — WhatsApp rotates it (~60s first, then ~20s). */
  qrIssuedAt: number | null;
  phoneNumber: string | null;
  launching: boolean;
  /** Group messages from the initial history sync that arrived before the org's groups were synced (flushed after confirm-scan). */
  pendingHistory: WAMessage[];
}

const sessions = new Map<string, WASession>();
/** De-dupes concurrent downloads of the same media (module-level: a new provider instance is made per request). */
const inflight = new Map<string, Promise<{ path: string; mime: string; name: string | null }>>();

/** WA_DEBUG=1 in apps/api/.env logs why each WhatsApp message was stored or skipped. */
const debug = (orgId: string, line: string) => { if (process.env.WA_DEBUG) console.log(`[wa ${orgId.slice(0, 8)}] ${line}`); };

const orgNames = new Map<string, { name: string; at: number }>();
export async function orgName(orgId: string): Promise<string> {
  const c = orgNames.get(orgId); if (c && Date.now() - c.at < 60_000) return c.name;
  const o = await db("organizations").where({ id: orgId }).first().catch(() => null);
  const name = o?.name || "Business"; orgNames.set(orgId, { name, at: Date.now() }); return name;
}

/** Text for the inbox from a normalized WhatsApp message; media without a caption gets a short label. */
function extractBody(c: any): string {
  const text = c.conversation || c.extendedTextMessage?.text || c.imageMessage?.caption || c.videoMessage?.caption || c.documentMessage?.caption;
  if (text) return String(text);
  if (c.imageMessage) return "[Image]";
  if (c.videoMessage) return c.videoMessage.gifPlayback ? "[GIF]" : "[Video]";
  if (c.audioMessage) return c.audioMessage.ptt ? "[Voice message]" : "[Audio]";
  if (c.stickerMessage) return "[Sticker]";
  if (c.documentMessage) return `[Document${c.documentMessage.fileName ? `: ${c.documentMessage.fileName}` : ""}]`;
  if (c.locationMessage || c.liveLocationMessage) return "[Location]";
  if (c.contactMessage || c.contactsArrayMessage) return "[Contact]";
  const poll = c.pollCreationMessage || c.pollCreationMessageV2 || c.pollCreationMessageV3;
  if (poll) return `[Poll: ${poll.name || ""}]`;
  return ""; // reactions, protocol messages (deletes/edits), key distribution, etc.
}

function mediaColumns(msg: WAMessage, content: any) {
  const info = mediaInfo(content);
  if (!info) return {};
  // Keep only what downloadMediaMessage needs (key + message), serialized with Buffer support.
  const meta = JSON.stringify({ key: msg.key, message: msg.message, messageTimestamp: msg.messageTimestamp }, BufferJSON.replacer);
  return { media_type: info.type, media_mime: info.mime, media_name: info.name || null, media_seconds: info.seconds || null, media_meta: meta };
}

/** Media descriptor for a normalized message (null for plain text). */
function mediaInfo(c: any): { type: string; mime: string; name?: string; seconds?: number } | null {
  if (c.imageMessage) return { type: "image", mime: c.imageMessage.mimetype || "image/jpeg" };
  if (c.stickerMessage) return { type: "sticker", mime: c.stickerMessage.mimetype || "image/webp" };
  if (c.audioMessage) return { type: c.audioMessage.ptt ? "voice" : "audio", mime: c.audioMessage.mimetype || "audio/ogg", seconds: c.audioMessage.seconds || undefined };
  if (c.videoMessage) return { type: "video", mime: c.videoMessage.mimetype || "video/mp4", seconds: c.videoMessage.seconds || undefined };
  if (c.documentMessage) return { type: "document", mime: c.documentMessage.mimetype || "application/octet-stream", name: c.documentMessage.fileName || undefined };
  return null;
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "video/mp4": "mp4", "video/3gpp": "3gp", "application/pdf": "pdf" };
const extFor = (mime: string) => EXT[mime.split(";")[0].trim()] || "bin";
const mediaBaseDir = () => process.env.WA_MEDIA_DIR || path.join(process.cwd(), ".wa-media");

/** WhatsApp rejects links from clients advertising a stale Web version ("Can't link new devices at this time").
 *  The Baileys repo's version file lags behind, so ask web.whatsapp.com for the live version first,
 *  fall back to the Baileys repo, then to the library default. Cached for an hour. */
let cachedVersion: { v: [number, number, number]; at: number } | null = null;
async function resolveWaVersion(): Promise<[number, number, number] | undefined> {
  if (cachedVersion && Date.now() - cachedVersion.at < 3600_000) return cachedVersion.v;
  const sources = [
    () => fetchLatestWaWebVersion({ ...(proxyAgent ? { httpsAgent: proxyAgent } : {}) } as any),
    () => fetchLatestBaileysVersion(),
  ];
  for (const src of sources) {
    try { const r = await src(); if (r?.version?.length === 3) { cachedVersion = { v: r.version as [number, number, number], at: Date.now() }; return cachedVersion.v; } } catch { /* try next */ }
  }
  return undefined;
}
const logger = pino({ level: "silent" });
const authBaseDir = () => process.env.WA_AUTH_DIR || path.join(process.cwd(), ".wa-auth");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** "923001234567:5@s.whatsapp.net" -> "+923001234567" */
const formatPhone = (id?: string | null): string | null => {
  if (!id) return null;
  const num = id.split("@")[0].split(":")[0].replace(/\D/g, "");
  return num ? `+${num}` : null;
};

export class BaileysWhatsAppProvider implements WhatsAppProvider {
  name = "baileys";

  // ---------- session lifecycle ----------

  private getOrCreateSession(orgId: string): WASession {
    let s = sessions.get(orgId);
    if (!s) {
      s = { orgId, authDir: path.join(authBaseDir(), orgId), socket: null, status: "closed", qrDataUrl: null, qrIssuedAt: null, phoneNumber: null, launching: false, pendingHistory: [] };
      sessions.set(orgId, s);
    }
    return s;
  }

  /** Start (or restart) the Baileys socket for a session. No-op if one is live or launching. */
  private async launch(s: WASession): Promise<void> {
    if (s.launching || s.socket) return;
    s.launching = true;
    try {
      fs.mkdirSync(s.authDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(s.authDir);
      let version: [number, number, number] | undefined;
      version = await resolveWaVersion();
      const sock = makeWASocket({
        ...(version ? { version } : {}),
        ...(proxyAgent ? { agent: proxyAgent } : {}),
        auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
        logger,
        syncFullHistory: false,
        markOnlineOnConnect: false,
      });
      s.socket = sock;
      if (s.status !== "connected") s.status = "connecting";

      sock.ev.on("creds.update", () => { saveCreds().catch(() => {}); });

      sock.ev.on("connection.update", async update => {
        if (s.socket !== sock) return; // stale socket from a previous launch
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
          try { s.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, scale: 8, errorCorrectionLevel: "M" }); s.qrIssuedAt = Date.now(); } catch { s.qrDataUrl = null; }
          if (s.status !== "connected") s.status = "qr";
        }
        if (connection === "open") {
          s.status = "connected";
          s.qrDataUrl = null; s.qrIssuedAt = null;
          s.phoneNumber = formatPhone(sock.user?.id) || s.phoneNumber;
        }
        if (connection === "close") {
          s.socket = null;
          const code = (lastDisconnect?.error as any)?.output?.statusCode;
          if (code === DisconnectReason.loggedOut) {
            s.status = "logged_out";
            s.qrDataUrl = null; s.phoneNumber = null;
            sessions.delete(s.orgId);
            fs.promises.rm(s.authDir, { recursive: true, force: true }).catch(() => {});
          } else if (code === DisconnectReason.timedOut && !sock.authState?.creds?.me) {
            // Nobody scanned before WhatsApp ran out of QR refs: stop here instead of looping new QRs forever.
            // The UI shows "QR expired — reload"; POST /connect relaunches the socket.
            s.status = "qr_expired"; s.qrDataUrl = null; s.qrIssuedAt = null;
          } else if (sessions.get(s.orgId) === s) {
            s.status = "connecting";
            setTimeout(() => { if (sessions.get(s.orgId) === s && s.status !== "connected") this.launch(s).catch(() => {}); }, 3000);
          }
        }
      });

      // Live messages. "notify" = new messages (incl. ones you send from your phone); "append" = this socket's own
      // sends, which the /send route records itself.
      sock.ev.on("messages.upsert", async evt => {
        if (evt.type !== "notify") { debug(s.orgId, `skip upsert type=${evt.type} n=${evt.messages.length}`); return; }
        for (const msg of evt.messages) this.storeMessage(s.orgId, msg, true).catch(e => debug(s.orgId, `store error ${e?.message || e}`));
      });

      // Recent history WhatsApp pushes right after linking — keep the group messages so the inbox isn't empty.
      sock.ev.on("messaging-history.set", async ({ messages }) => {
        const groupMsgs = (messages || []).filter(m => m.key?.remoteJid?.endsWith("@g.us"));
        debug(s.orgId, `history batch: ${groupMsgs.length} group messages of ${messages?.length || 0}`);
        for (const msg of groupMsgs) {
          const r = await this.storeMessage(s.orgId, msg, false).catch(() => "error");
          if (r === "no_group" && s.pendingHistory.length < 5000) s.pendingHistory.push(msg);
        }
      });
    } finally {
      s.launching = false;
    }
  }

  /** Ensure a session exists and its socket is launching/live; optionally wait until connected. */
  private async ensureSession(orgId: string, waitConnectedMs = 0): Promise<WASession> {
    const s = this.getOrCreateSession(orgId);
    if (!s.socket && !s.launching && s.status !== "logged_out") {
      if (s.status === "qr_expired") s.status = "connecting";
      this.launch(s).catch(() => {});
    }
    const deadline = Date.now() + waitConnectedMs;
    while (waitConnectedMs > 0 && s.status !== "connected" && Date.now() < deadline) await sleep(250);
    return s;
  }

  /**
   * Persist one group message (either direction) for an org. Returns why it was or wasn't stored.
   * Only groups already synced into wa_groups are kept; whether a group is *selected* is applied at read time.
   */
  private async storeMessage(orgId: string, msg: WAMessage, live: boolean): Promise<string> {
    const jid = msg.key?.remoteJid;
    if (!jid || !jid.endsWith("@g.us")) return "not_group"; // DMs, status@broadcast, newsletters
    const content: any = normalizeMessageContent(msg.message); // unwraps ephemeral / view-once / edited / doc-with-caption
    if (!content) { debug(orgId, `skip ${jid}: no content (stub=${msg.messageStubType ?? "-"} ${JSON.stringify(msg.messageStubParameters || [])})`); return "no_content"; }
    const body = extractBody(content);
    if (!body) { debug(orgId, `skip ${jid}: unsupported type ${Object.keys(content).join(",")}`); return "no_body"; }
    const group = await db("wa_groups").where({ organization_id: orgId, wa_group_id: jid }).first();
    if (!group) { debug(orgId, `skip ${jid}: group not synced`); return "no_group"; }
    const waMessageId = msg.key.id || null;
    if (waMessageId && await db("messages").where({ organization_id: orgId, wa_message_id: waMessageId }).first()) return "duplicate";
    const fromMe = !!msg.key.fromMe;
    const ts = Number(msg.messageTimestamp || 0);
    const createdAt = ts > 0 ? new Date(ts * 1000) : new Date();
    const row = {
      id: newId(), organization_id: orgId, group_id: group.id, direction: fromMe ? "OUTBOUND" : "INBOUND", body,
      // Outbound = the business speaking: label it with the company name entered at registration.
      sender_name: fromMe ? await orgName(orgId) : (msg.pushName || null),
      sender_wa_id: (msg.key as any).participant || (msg as any).participant || jid,
      wa_message_id: waMessageId, is_group: true, created_at: createdAt, updated_at: createdAt,
      ...mediaColumns(msg, content),
    };
    await db("messages").insert(row);
    // Pre-fetch media for groups you manage so it opens instantly (and before WhatsApp's media links expire).
    if (row.media_type && group.selected) this.getMediaFile(orgId, row.id)
      .then(async () => {
        // Voice-to-text for voice notes in managed groups (lazy import avoids a module cycle).
        if (live && (row.media_type === "voice" || row.media_type === "audio")) {
          const t = await import("../transcription");
          if (t.autoTranscribeEnabled()) t.transcribeMessage(orgId, row.id).catch(e => debug(orgId, `transcribe failed: ${e?.message || e}`));
        }
      })
      .catch(e => debug(orgId, `media prefetch failed: ${e?.message || e}`));
    debug(orgId, `stored ${row.direction} ${live ? "live" : "history"} in "${group.name}"${group.selected ? "" : " (group not selected)"}`);
    // Automations / AI robot only react to fresh inbound messages, never to history or our own messages.
    if (live && !fromMe) { try { const { evaluateMessage } = await import("../automationEngine"); evaluateMessage(orgId, row.id).catch(() => {}); } catch { /* best-effort */ } }
    return "stored";
  }

  /** Local file for a message's media: served from cache, else downloaded + decrypted from WhatsApp and cached. */
  async getMediaFile(orgId: string, messageId: string): Promise<{ path: string; mime: string; name: string | null }> {
    const key = `${orgId}:${messageId}`;
    const running = inflight.get(key);
    if (running) return running;
    const p = (async () => {
      const row = await db("messages").where({ id: messageId, organization_id: orgId }).first();
      if (!row?.media_type || !row.media_meta) throw new Error("no_media: this message has no downloadable media");
      if (row.media_path && fs.existsSync(row.media_path)) return { path: row.media_path, mime: row.media_mime, name: row.media_name };
      const s = await this.ensureSession(orgId, 8000);
      if (s.status !== "connected" || !s.socket) throw new Error("not_connected_yet: WhatsApp is not connected — can't fetch media.");
      const msg = JSON.parse(row.media_meta, BufferJSON.reviver) as WAMessage;
      const sock = s.socket;
      // reuploadRequest asks the phone to re-upload media whose WhatsApp CDN link has expired.
      const buf = await downloadMediaMessage(msg, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });
      const dir = path.join(mediaBaseDir(), orgId);
      await fs.promises.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${messageId}.${extFor(row.media_mime || "")}`);
      await fs.promises.writeFile(file, buf);
      await db("messages").where({ id: messageId }).update({ media_path: file });
      debug(orgId, `media cached ${row.media_type} ${Math.round(buf.length / 1024)}KB`);
      return { path: file, mime: row.media_mime, name: row.media_name };
    })();
    inflight.set(key, p);
    try { return await p; } finally { inflight.delete(key); }
  }

  /** On API boot: reconnect every org that has saved WhatsApp creds, so messages keep flowing without anyone opening the app. */
  async restoreAllSessions(): Promise<number> {
    let dirs: string[] = [];
    try { dirs = fs.readdirSync(authBaseDir()); } catch { return 0; }
    const linked = dirs.filter(d => fs.existsSync(path.join(authBaseDir(), d, "creds.json")));
    for (const orgId of linked) { this.ensureSession(orgId).catch(() => {}); await sleep(500); }
    return linked.length;
  }

  /** Called after groups are synced (confirm-scan): store history messages that arrived before their group existed. */
  async flushPendingHistory(orgId: string): Promise<number> {
    const s = sessions.get(orgId); if (!s || !s.pendingHistory.length) return 0;
    const batch = s.pendingHistory.splice(0); let stored = 0;
    for (const msg of batch) if ((await this.storeMessage(orgId, msg, false).catch(() => "error")) === "stored") stored++;
    debug(orgId, `flushed history: ${stored}/${batch.length} stored`);
    return stored;
  }

  // ---------- WhatsAppProvider interface ----------

  async createSession(orgId: string): Promise<{ qrPayload: string }> {
    const s = await this.ensureSession(orgId);
    const status = () => s.status as SessionStatus; // read via fn: the socket mutates it asynchronously
    if (status() === "connected") return { qrPayload: s.qrDataUrl || "" }; // already linked from saved creds
    // Wait briefly for the first QR (or an immediate 'open' from saved creds).
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (s.qrDataUrl) return { qrPayload: s.qrDataUrl };
      if (status() === "connected") return { qrPayload: "" };
      await sleep(250);
    }
    return { qrPayload: s.qrDataUrl || "" };
  }

  async confirmScan(orgId: string): Promise<{ phoneNumber: string }> {
    const s = await this.ensureSession(orgId, 6000); // gives a just-restarted socket a chance to come up from saved creds
    if (s.status === "connected" && s.phoneNumber) return { phoneNumber: s.phoneNumber };
    throw new Error("not_connected_yet: WhatsApp session is not connected yet — scan the QR code in WhatsApp > Linked devices, then confirm.");
  }

  async listGroups(orgId: string): Promise<DiscoveredGroup[]> {
    const s = await this.ensureSession(orgId, 8000);
    if (s.status !== "connected" || !s.socket) throw new Error("not_connected_yet: WhatsApp session is not connected — cannot sync groups.");
    const groups = await s.socket.groupFetchAllParticipating();
    return Object.values(groups).map((g: any) => ({
      waGroupId: g.id,
      name: g.subject || g.id,
      participantCount: Array.isArray(g.participants) ? g.participants.length : 0,
    }));
  }

  async sendToGroup(orgId: string, waGroupId: string, body: string): Promise<{ waMessageId: string }> {
    const s = await this.ensureSession(orgId, 8000);
    if (s.status !== "connected" || !s.socket) throw new Error("not_connected_yet: WhatsApp session is not connected — cannot send.");
    const sent = await s.socket.sendMessage(waGroupId, { text: body });
    return { waMessageId: sent?.key?.id || "" };
  }

  // ---------- extras used by routes ----------

  /** Live session status for GET /api/whatsapp/status (frontend polls this during onboarding). */
  async getSessionStatus(orgId: string): Promise<{ connected: boolean; phoneNumber: string | null; hasQr: boolean; qr: string | null; qrIssuedAt: number | null; status: string }> {
    let s = sessions.get(orgId);
    if (!s) {
      // After an API restart no socket is loaded yet: if this org has saved creds, reconnect in the background.
      if (!fs.existsSync(path.join(authBaseDir(), orgId, "creds.json"))) return { connected: false, phoneNumber: null, hasQr: false, qr: null, qrIssuedAt: null, status: "none" };
      s = await this.ensureSession(orgId);
    }
    return { connected: s.status === "connected", phoneNumber: s.phoneNumber, hasQr: !!s.qrDataUrl, qr: s.qrDataUrl, qrIssuedAt: s.qrIssuedAt, status: s.status };
  }

  /** "Link with phone number instead": WhatsApp shows an 8-char code the user types on the phone
   *  (WhatsApp > Linked devices > Link a device > Link with phone number instead). */
  async requestPairingCode(orgId: string, phoneNumber: string): Promise<{ code: string }> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (digits.length < 8) throw new Error("invalid_phone: enter the full number with country code, e.g. 923001234567");
    const s = await this.ensureSession(orgId);
    if (s.status === "connected") throw new Error("already_connected: this number is already linked");
    // The socket must be up and waiting for a link (QR stage) before a pairing code can be requested.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !(s.socket && s.status === "qr")) await sleep(250);
    if (!s.socket || s.status !== "qr") throw new Error("not_ready: WhatsApp session is not ready yet — try again in a few seconds");
    const raw = await s.socket.requestPairingCode(digits);
    return { code: raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw };
  }

  /** Log out and wipe the persisted auth state for an org. */
  async disconnect(orgId: string): Promise<void> {
    const s = sessions.get(orgId);
    sessions.delete(orgId);
    if (s?.socket) { try { await s.socket.logout(); } catch { /* already closed */ } try { s.socket.end(undefined); } catch { /* noop */ } }
    if (s) await fs.promises.rm(s.authDir, { recursive: true, force: true }).catch(() => {});
  }
}
