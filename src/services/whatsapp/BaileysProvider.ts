import fs from "fs";
import { putFile, fileExists } from "../../lib/storage";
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
import { WhatsAppProvider, SendExtra, DiscoveredGroup, GroupInfo, GroupMember, GroupSetting, ParticipantAction, ParticipantResult } from "./types";
import { toWaJid, phoneDigits, participantReason, sleep as gsleep } from "./groupUtils";
import { db, newId } from "../../lib/db";
import { emitEvent } from "../webhooks";
import { publicMessage } from "../publicDTO";
import { recordSender, syncGroupMembers } from "../contacts";
import { recordCall } from "../calls";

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
 * One session per WhatsApp NUMBER (a row in whatsapp_connections — a workspace can link several).
 * Auth state is persisted with useMultiFileAuthState under WA_AUTH_DIR/<orgId>/<connectionId>/ (gitignored);
 * sockets live in a module-level map keyed by connectionId (getWhatsAppProvider() returns a fresh
 * instance per call, so session state must NOT live on `this`). Pre-multi-number sessions stored at
 * WA_AUTH_DIR/<orgId>/ are moved into the new layout on boot (no re-scan).
 *
 * NOTE: unofficial WhatsApp Web automation can violate WhatsApp ToS / risk number
 * bans; mitigate with selected-groups-only, throttled sending and daily limits.
 * For production, prefer the official WhatsApp Business Cloud API where possible.
 */

type SessionStatus = "connecting" | "qr" | "qr_expired" | "connected" | "closed" | "logged_out";
interface WASession {
  orgId: string;
  connectionId: string;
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
/** Per-number chain of group admin actions, spaced GROUP_OP_GAP_MS apart. */
const groupQueue = new Map<string, Promise<void>>();
const GROUP_OP_GAP_MS = Math.max(0, Number(process.env.WA_GROUP_OP_GAP_MS || 1500));
/** De-dupes concurrent downloads of the same media (module-level: a new provider instance is made per request). */
const inflight = new Map<string, Promise<{ ref: string; mime: string; name: string | null }>>();

/** WA_DEBUG=1 in apps/api/.env logs why each WhatsApp message was stored or skipped. */
const debug = (orgId: string, line: string) => { if (process.env.WA_DEBUG) console.log(`[wa ${orgId.slice(0, 8)}] ${line}`); };

/** Is 1:1 chat capture on for this number? Cached briefly; the toggle clears it (clearDirectChatsCache). */
const directOn = new Map<string, { on: boolean; at: number }>();
export const clearDirectChatsCache = (connectionId: string) => directOn.delete(connectionId);
async function directChatsEnabled(connectionId: string): Promise<boolean> {
  const c = directOn.get(connectionId); if (c && Date.now() - c.at < 30_000) return c.on;
  const row = await db("whatsapp_connections").where({ id: connectionId }).first("direct_chats").catch(() => null);
  const on = !!row?.direct_chats; directOn.set(connectionId, { on, at: Date.now() }); return on;
}
/** A person's chat (not a group, broadcast, channel or status). */
export const isDirectJid = (jid: string) => jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
const looksLikePhone = (name: string) => /^\+?[\d\s-]+$/.test(name || "");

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

/** A reply sent from a phone quotes an earlier message: link it when we have that message. */
async function quoteColumns(orgId: string, c: any): Promise<{ quoted_wa_id?: string; quoted_message_id?: string | null }> {
  const inner: any = Object.values(c || {}).find((v: any) => v && typeof v === "object" && v.contextInfo?.stanzaId);
  const waId = inner?.contextInfo?.stanzaId; if (!waId) return {};
  const q = await db("messages").where({ organization_id: orgId, wa_message_id: waId }).first("id").catch(() => null);
  return { quoted_wa_id: String(waId), quoted_message_id: q?.id || null };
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

/** Move a pre-multi-number session (WA_AUTH_DIR/<org>/*.json) into WA_AUTH_DIR/<org>/<connectionId>/. */
async function migrateLegacySession(orgId: string, orgDir: string) {
  const conn = await db("whatsapp_connections").where({ organization_id: orgId }).whereNot({ status: "DISCONNECTED" })
    .orderByRaw("CASE WHEN status = 'CONNECTED' THEN 0 ELSE 1 END").orderBy("updated_at", "desc").first();
  if (!conn) return;
  const target = path.join(orgDir, conn.id);
  fs.mkdirSync(target, { recursive: true });
  for (const f of fs.readdirSync(orgDir)) {
    const from = path.join(orgDir, f);
    if (fs.statSync(from).isFile()) fs.renameSync(from, path.join(target, f));
  }
  console.log(`[wa] moved saved WhatsApp session of org ${orgId.slice(0, 8)} under number ${conn.id.slice(0, 8)} (no re-scan needed)`);
}

export class BaileysWhatsAppProvider implements WhatsAppProvider {
  name = "baileys";

  // ---------- session lifecycle ----------

  private getOrCreateSession(orgId: string, connectionId: string): WASession {
    let s = sessions.get(connectionId);
    if (!s) {
      s = { orgId, connectionId, authDir: path.join(authBaseDir(), orgId, connectionId), socket: null, status: "closed", qrDataUrl: null, qrIssuedAt: null, phoneNumber: null, launching: false, pendingHistory: [] };
      sessions.set(connectionId, s);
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
          if (s.phoneNumber) import("../trialGuard").then(m => m.checkLinkedNumber(s.orgId, s.phoneNumber!)).catch(() => {}); // one trial per number
        }
        if (connection === "close") {
          s.socket = null;
          const code = (lastDisconnect?.error as any)?.output?.statusCode;
          if (code === DisconnectReason.loggedOut) {
            s.status = "logged_out";
            s.qrDataUrl = null; s.phoneNumber = null;
            sessions.delete(s.connectionId);
            db("whatsapp_connections").where({ id: s.connectionId }).update({ status: "DISCONNECTED", updated_at: new Date() }).catch(() => {});
            fs.promises.rm(s.authDir, { recursive: true, force: true }).catch(() => {});
          } else if (code === DisconnectReason.timedOut && !sock.authState?.creds?.me) {
            // Nobody scanned before WhatsApp ran out of QR refs: stop here instead of looping new QRs forever.
            // The UI shows "QR expired — reload"; POST /connect relaunches the socket.
            s.status = "qr_expired"; s.qrDataUrl = null; s.qrIssuedAt = null;
          } else if (sessions.get(s.connectionId) === s) {
            s.status = "connecting";
            setTimeout(() => { if (sessions.get(s.connectionId) === s && s.status !== "connected") this.launch(s).catch(() => {}); }, 3000);
          }
        }
      });

      // Live messages. "notify" = new messages (incl. ones you send from your phone); "append" = this socket's own
      // sends, which the /send route records itself.
      sock.ev.on("messages.upsert", async evt => {
        if (evt.type !== "notify") { debug(s.orgId, `skip upsert type=${evt.type} n=${evt.messages.length}`); return; }
        for (const msg of evt.messages) this.storeMessage(s, msg, true).catch(e => debug(s.orgId, `store error ${e?.message || e}`));
      });

      // Calls: a linked device can't answer them, so log each one (missed / answered or declined on the phone).
      sock.ev.on("call", calls => {
        const mine = [sock.user?.id, (sock.user as any)?.lid].filter(Boolean).map(String);
        for (const c of calls || []) recordCall(s.orgId, s.connectionId, c as any, mine).catch(e => debug(s.orgId, `call log error ${e?.message || e}`));
      });

      // Group changes made on the phone or by other admins: keep our name / member count current.
      const refreshGroup = async (jid: string) => {
        const row = await db("wa_groups").where({ organization_id: s.orgId, connection_id: s.connectionId, wa_group_id: jid }).first();
        if (!row) return;
        try {
          const m: any = await sock.groupMetadata(jid);
          await db("wa_groups").where({ id: row.id }).update({ name: m.subject || row.name, description: m.desc || null,
            participant_count: (m.participants || []).length, left_at: null, updated_at: new Date() });
          await syncGroupMembers(s.orgId, row.id, this.toInfo(sock, m).members).catch(() => {});
        } catch { // no longer a member (removed from the group): hide it, keep its history
          await db("wa_groups").where({ id: row.id }).update({ left_at: new Date(), selected: false, updated_at: new Date() });
        }
      };
      sock.ev.on("groups.update", updates => { for (const u of updates) if (u.id) refreshGroup(u.id).catch(() => {}); });
      sock.ev.on("group-participants.update", ev => {
        refreshGroup(ev.id).catch(() => {});
        // Webhook: who joined / left / was promoted — fires for changes from groupSkope, the API and the phone alike.
        (async () => {
          const row = await db("wa_groups").where({ organization_id: s.orgId, connection_id: s.connectionId, wa_group_id: ev.id }).first();
          if (!row) return;
          const who = (p: any) => { const j = typeof p === "string" ? p : (p?.phoneNumber || p?.jid || p?.id || "");
            return j.endsWith("@s.whatsapp.net") ? "+" + j.split("@")[0].split(":")[0] : j; };
          const author = (ev as any).author ? who((ev as any).author) : null;
          await emitEvent(s.orgId, "group.members_changed", { group: { id: row.id, name: row.name, waGroupId: row.wa_group_id },
            action: ev.action, members: ((ev as any).participants || []).map(who), by: author });
        })().catch(() => {});
      });

      // Recent history WhatsApp pushes right after linking — keep the group messages so the inbox isn't empty.
      sock.ev.on("messaging-history.set", async ({ messages }) => {
        const chatMsgs = (messages || []).filter(m => { const j = m.key?.remoteJid || ""; return j.endsWith("@g.us") || isDirectJid(j); });
        debug(s.orgId, `history batch: ${chatMsgs.length} chat messages of ${messages?.length || 0}`);
        for (const msg of chatMsgs) {
          const r = await this.storeMessage(s, msg, false).catch(() => "error");
          if (r === "no_group" && msg.key?.remoteJid?.endsWith("@g.us") && s.pendingHistory.length < 5000) s.pendingHistory.push(msg);
        }
      });
    } finally {
      s.launching = false;
    }
  }

  /** Ensure a session exists and its socket is launching/live; optionally wait until connected. */
  private async ensureSession(orgId: string, connectionId: string, waitConnectedMs = 0): Promise<WASession> {
    const s = this.getOrCreateSession(orgId, connectionId);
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
  private async storeMessage(s: WASession, msg: WAMessage, live: boolean): Promise<string> {
    const orgId = s.orgId;
    const jid = msg.key?.remoteJid;
    if (!jid) return "no_jid";
    const direct = isDirectJid(jid);
    if (!direct && !jid.endsWith("@g.us")) return "not_chat"; // status@broadcast, newsletters, broadcast lists
    if (direct && !(await directChatsEnabled(s.connectionId))) return "direct_off"; // 1:1 chats only when switched on for this number
    const content: any = normalizeMessageContent(msg.message); // unwraps ephemeral / view-once / edited / doc-with-caption
    if (!content) { debug(orgId, `skip ${jid}: no content (stub=${msg.messageStubType ?? "-"} ${JSON.stringify(msg.messageStubParameters || [])})`); return "no_content"; }
    // The team reacted from the phone (🎫 → ticket, ✅ → resolve). Only live reactions, so a history sync never replays them.
    if (content.reactionMessage) {
      const r = content.reactionMessage;
      if (live && msg.key.fromMe && r.key?.id && r.text)
        import("../tickets").then(m => m.handleReaction(orgId, r.key.id, r.text)).catch(e => debug(orgId, `reaction ticket failed: ${e?.message || e}`));
      return "reaction";
    }
    const body = extractBody(content);
    if (!body) { debug(orgId, `skip ${jid}: unsupported type ${Object.keys(content).join(",")}`); return "no_body"; }
    const group = direct ? await this.directChat(s, msg, jid)
      : await db("wa_groups").where({ organization_id: orgId, connection_id: s.connectionId, wa_group_id: jid }).first();
    if (!group) { debug(orgId, `skip ${jid}: ${direct ? "own chat" : "group not synced"}`); return "no_group"; }
    const waMessageId = msg.key.id || null;
    if (waMessageId && await db("messages").where({ organization_id: orgId, wa_message_id: waMessageId }).first()) return "duplicate";
    const fromMe = !!msg.key.fromMe;
    const ts = Number(msg.messageTimestamp || 0);
    const createdAt = ts > 0 ? new Date(ts * 1000) : new Date();
    const row = {
      id: newId(), organization_id: orgId, group_id: group.id, direction: fromMe ? "OUTBOUND" : "INBOUND", body,
      // Outbound = the business speaking: label it with the company name entered at registration.
      sender_name: fromMe ? await orgName(orgId) : (msg.pushName || null),
      sender_wa_id: direct ? (group.peer_jid || jid) : ((msg.key as any).participant || (msg as any).participant || jid),
      wa_message_id: waMessageId, is_group: !direct, created_at: createdAt, updated_at: createdAt,
      ...mediaColumns(msg, content),
      ...(await quoteColumns(orgId, content)),
    };
    // Directory: the sender becomes a contact (and a member of this group).
    if (!fromMe) (row as any).contact_id = await recordSender(orgId, group.id, row.sender_wa_id, row.sender_name, createdAt).catch(() => null);
    if (direct && (row as any).contact_id && !group.contact_id) await db("wa_groups").where({ id: group.id }).update({ contact_id: (row as any).contact_id });
    await db("messages").insert(row);
    // A reply sent from the phone answers flagged messages in this group, like a reply from groupSkope does.
    if (fromMe && live) await db("messages").where({ organization_id: orgId, group_id: group.id }).whereNotNull("flagged_at").where("created_at", "<=", createdAt).update({ flagged_at: null, flagged_by_id: null });
    // Webhooks: live messages in groups the workspace manages (not the history backfill after linking).
    if (live && group.selected) emitEvent(orgId, fromMe ? "message.sent" : "message.received",
      { message: publicMessage(row, group), ...(fromMe ? { source: "phone" } : {}) });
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
    if (direct && live) await db("wa_groups").where({ id: group.id }).update({ updated_at: new Date() });
    debug(orgId, `stored ${row.direction} ${live ? "live" : "history"} in "${group.name}"${direct ? " (1:1)" : ""}${group.selected ? "" : " (not selected)"}`);
    // Automations / AI robot only react to fresh inbound messages, never to history or our own messages.
    if (live && !fromMe) { try { const { evaluateMessage } = await import("../automationEngine"); evaluateMessage(orgId, row.id).catch(() => {}); } catch { /* best-effort */ } }
    return "stored";
  }

  /**
   * The chat row for a 1:1 conversation, created on its first message. Named after the person (their WhatsApp name once
   * they write, else their number). Returns null for the number's own "message yourself" chat.
   */
  private async directChat(s: WASession, msg: WAMessage, jid: string): Promise<any | null> {
    const orgId = s.orgId; const fromMe = !!msg.key.fromMe;
    const user = jid.split("@")[0].split(":")[0];
    const me = s.socket?.user; const mine = [me?.id, (me as any)?.lid].filter(Boolean).map((j: any) => String(j).split("@")[0].split(":")[0]);
    if (mine.includes(user)) return null;
    // WhatsApp may address a person by a private @lid id; their phone-number id rides along on newer messages.
    const alt = [(msg.key as any).senderPn, (msg.key as any).remoteJidAlt, (msg.key as any).participantPn].find((j: any) => typeof j === "string" && j.endsWith("@s.whatsapp.net"));
    const peer = jid.endsWith("@s.whatsapp.net") ? jid : (alt || jid);
    const phone = peer.endsWith("@s.whatsapp.net") ? "+" + peer.split("@")[0].split(":")[0] : null;
    const pushName = !fromMe ? (msg.pushName || "").trim() : "";
    let row = await db("wa_groups").where({ organization_id: orgId, connection_id: s.connectionId, wa_group_id: jid }).first();
    if (!row && phone && jid.endsWith("@lid")) // started from groupSkope by number, now replying from their @lid id
      row = await db("wa_groups").where({ organization_id: orgId, connection_id: s.connectionId, wa_group_id: peer, kind: "direct" }).first();
    if (!row) {
      const id = newId();
      await db("wa_groups").insert({ id, organization_id: orgId, connection_id: s.connectionId, wa_group_id: jid, kind: "direct",
        name: (pushName || phone || user).slice(0, 255), participant_count: 1, selected: true })
        .onConflict(["connection_id", "wa_group_id"]).ignore();
      row = await db("wa_groups").where({ connection_id: s.connectionId, wa_group_id: jid }).first();
    } else {
      const patch: any = {};
      if (pushName && looksLikePhone(row.name) ) patch.name = pushName.slice(0, 255); // learn their name once they write
      if (!row.selected && !row.left_at) patch.selected = true; // e.g. after the number was re-linked
      if (Object.keys(patch).length) { await db("wa_groups").where({ id: row.id }).update({ ...patch, updated_at: new Date() }); row = { ...row, ...patch }; }
    }
    return row ? { ...row, peer_jid: peer } : null;
  }

  /** WhatsApp id for a phone number, or null if it isn't on WhatsApp. */
  async checkNumber(orgId: string, connectionId: string, phone: string): Promise<string | null> {
    const sock = await this.sock(orgId, connectionId);
    const jid = toWaJid(phone);
    const r: any[] = (await (sock as any).onWhatsApp(jid)) || [];
    const hit = r.find(x => x?.exists);
    return hit ? String(hit.jid || jid) : null;
  }

  /** Stored file for a message's media (S3 or local disk): served from storage, else downloaded + decrypted from WhatsApp and stored. */
  async getMediaFile(orgId: string, messageId: string): Promise<{ ref: string; mime: string; name: string | null }> {
    const key = `${orgId}:${messageId}`;
    const running = inflight.get(key);
    if (running) return running;
    const p = (async () => {
      const row = await db("messages").where({ id: messageId, organization_id: orgId }).first();
      // Already stored (files we sent are saved to S3 when sent; received ones after their first download).
      if (row?.media_type && fileExists(row.media_path)) return { ref: row.media_path, mime: row.media_mime, name: row.media_name };
      if (!row?.media_type || !row.media_meta) throw new Error("no_media: this message has no downloadable media");
      const g = row.group_id ? await db("wa_groups").where({ id: row.group_id }).first() : null;
      if (!g) throw new Error("no_media: message has no group");
      const s = await this.ensureSession(orgId, g.connection_id, 8000);
      if (s.status !== "connected" || !s.socket) throw new Error("not_connected_yet: this WhatsApp number is not connected — can't fetch media.");
      const msg = JSON.parse(row.media_meta, BufferJSON.reviver) as WAMessage;
      const sock = s.socket;
      // reuploadRequest asks the phone to re-upload media whose WhatsApp CDN link has expired.
      const buf = await downloadMediaMessage(msg, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });
      const ref = await putFile(`media/${orgId}/${messageId}.${extFor(row.media_mime || "")}`, buf, row.media_mime || "application/octet-stream");
      await db("messages").where({ id: messageId }).update({ media_path: ref });
      debug(orgId, `media stored ${row.media_type} ${Math.round(buf.length / 1024)}KB → ${ref.startsWith("s3://") ? "S3" : "disk"}`);
      return { ref, mime: row.media_mime, name: row.media_name };
    })();
    inflight.set(key, p);
    try { return await p; } finally { inflight.delete(key); }
  }

  /** On API boot: reconnect every linked number (WA_AUTH_DIR/<org>/<connection>/creds.json). Sessions saved before
   *  multi-number support (WA_AUTH_DIR/<org>/creds.json) are moved under the org's connected number first. */
  async restoreAllSessions(): Promise<number> {
    let orgs: string[] = [];
    try { orgs = fs.readdirSync(authBaseDir()); } catch { return 0; }
    let n = 0;
    for (const orgId of orgs) {
      const orgDir = path.join(authBaseDir(), orgId);
      if (fs.existsSync(path.join(orgDir, "creds.json"))) await migrateLegacySession(orgId, orgDir).catch(e => console.error("[wa] legacy session move failed", e?.message || e));
      // Suspended companies stay offline until the superadmin reactivates them.
      if ((await db("organizations").where({ id: orgId }).first("suspended_at").catch(() => null))?.suspended_at) continue;
      let conns: string[] = []; try { conns = fs.readdirSync(orgDir); } catch { continue; }
      for (const connectionId of conns) {
        if (!fs.existsSync(path.join(orgDir, connectionId, "creds.json"))) continue;
        const row = await db("whatsapp_connections").where({ id: connectionId, organization_id: orgId }).first().catch(() => null);
        if (!row || row.status === "DISCONNECTED") continue;
        this.ensureSession(orgId, connectionId).catch(() => {}); n++; await sleep(500);
      }
    }
    return n;
  }

  /** Superadmin suspend: take every number of a company offline (sessions stay saved, nothing is logged out). */
  async stopOrg(orgId: string): Promise<number> {
    const rows = await db("whatsapp_connections").where({ organization_id: orgId }).whereNot({ status: "DISCONNECTED" }).select("id");
    for (const r of rows) await this.stop(r.id).catch(() => {});
    return rows.length;
  }

  /** Superadmin reactivate: reconnect a company's linked numbers from their saved sessions. */
  async restoreOrg(orgId: string): Promise<number> {
    const rows = await db("whatsapp_connections").where({ organization_id: orgId, status: "CONNECTED" }).select("id");
    let n = 0;
    for (const r of rows) {
      if (!fs.existsSync(path.join(authBaseDir(), orgId, r.id, "creds.json"))) continue;
      this.ensureSession(orgId, r.id).catch(() => {}); n++; await sleep(300);
    }
    return n;
  }

  /** Called after groups are synced (confirm-scan): store history messages that arrived before their group existed. */
  async flushPendingHistory(orgId: string, connectionId: string): Promise<number> {
    const s = sessions.get(connectionId); if (!s || s.orgId !== orgId || !s.pendingHistory.length) return 0;
    const batch = s.pendingHistory.splice(0); let stored = 0;
    for (const msg of batch) if ((await this.storeMessage(s, msg, false).catch(() => "error")) === "stored") stored++;
    debug(orgId, `flushed history: ${stored}/${batch.length} stored`);
    return stored;
  }

  // ---------- WhatsAppProvider interface ----------

  async createSession(orgId: string, connectionId: string): Promise<{ qrPayload: string }> {
    const s = await this.ensureSession(orgId, connectionId);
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

  async confirmScan(orgId: string, connectionId: string): Promise<{ phoneNumber: string }> {
    const s = await this.ensureSession(orgId, connectionId, 6000); // gives a just-restarted socket a chance to come up from saved creds
    if (s.status === "connected" && s.phoneNumber) return { phoneNumber: s.phoneNumber };
    throw new Error("not_connected_yet: WhatsApp session is not connected yet — scan the QR code in WhatsApp > Linked devices, then confirm.");
  }

  async listGroups(orgId: string, connectionId: string): Promise<DiscoveredGroup[]> {
    const s = await this.ensureSession(orgId, connectionId, 8000);
    if (s.status !== "connected" || !s.socket) throw new Error("not_connected_yet: WhatsApp session is not connected — cannot sync groups.");
    const groups = await s.socket.groupFetchAllParticipating();
    const sock = s.socket; const bare = (j?: string | null) => String(j || "").split("@")[0].split(":")[0];
    const mine = new Set([sock.user?.id, (sock.user as any)?.lid].filter(Boolean).map((j: any) => bare(j)));
    return Object.values(groups).map((g: any) => {
      // Creator: the group's owner is this number (by phone jid or by LID). Otherwise our participant entry says admin or not.
      const owner = [g.owner, g.ownerPn, g.owner_pn].filter(Boolean).map(bare);
      const me = (g.participants || []).find((p: any) => [p.id, p.jid, p.lid, p.phoneNumber].filter(Boolean).some((j: string) => mine.has(bare(j))));
      const myRole = owner.some(o => mine.has(o)) ? "creator" : me ? (me.admin ? "admin" : "member") : null;
      return { waGroupId: g.id, name: g.subject || g.id, participantCount: Array.isArray(g.participants) ? g.participants.length : 0, myRole } as const;
    });
  }

  async sendToGroup(orgId: string, connectionId: string, waGroupId: string, body: string, extra: SendExtra = {}): Promise<{ waMessageId: string }> {
    const s = await this.ensureSession(orgId, connectionId, 8000);
    if (s.status !== "connected" || !s.socket) throw new Error("not_connected_yet: this WhatsApp number is not connected — cannot send.");
    // A quoted reply needs the quoted message's key; its text is what WhatsApp previews above the reply.
    const q = extra.quoted;
    const quoted: any = q ? { key: { remoteJid: waGroupId, id: q.waMessageId, fromMe: q.fromMe, ...(waGroupId.endsWith("@g.us") && q.participant ? { participant: q.participant } : {}) },
      message: { conversation: q.body || "" } } : undefined;
    const m = extra.media; const caption = body || undefined;
    const content: any = !m ? { text: body }
      : m.kind === "image" ? { image: m.data, mimetype: m.mime, caption }
      : m.kind === "video" ? { video: m.data, mimetype: m.mime, caption }
      : m.kind === "audio" ? { audio: m.data, mimetype: m.mime, ptt: !!m.voice, ...(m.seconds ? { seconds: m.seconds } : {}) }
      : { document: m.data, mimetype: m.mime, fileName: m.fileName || "file", caption };
    const sent = await s.socket.sendMessage(waGroupId, content, quoted ? { quoted } : undefined);
    return { waMessageId: sent?.key?.id || "" };
  }

  // ---------- group management ----------

  /** Connected socket for a number, or a not_connected_yet error. */
  private async sock(orgId: string, connectionId: string): Promise<WASocket> {
    const s = await this.ensureSession(orgId, connectionId, 8000);
    if (s.status !== "connected" || !s.socket) throw new Error("not_connected_yet: this WhatsApp number is not connected.");
    return s.socket;
  }
  /** Space out group changes per number (bursts of admin actions are a ban signal for WhatsApp). */
  private async paced<T>(connectionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = groupQueue.get(connectionId) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => { try { return await fn(); } finally { await gsleep(GROUP_OP_GAP_MS); } });
    groupQueue.set(connectionId, run.then(() => {}, () => {}));
    return run;
  }
  private toInfo(sock: WASocket, m: any): GroupInfo {
    const mine = new Set([sock.user?.id, (sock.user as any)?.lid].filter(Boolean).map((j: any) => String(j).split("@")[0].split(":")[0]));
    const members: GroupMember[] = (m.participants || []).map((p: any) => {
      const ids = [p.id, p.jid, p.lid].filter(Boolean).map((j: string) => j.split("@")[0].split(":")[0]);
      const pn = [p.jid, p.id].find((j: string | undefined) => j && j.endsWith("@s.whatsapp.net"));
      return { id: p.id, phone: pn ? "+" + pn.split("@")[0].split(":")[0] : null, name: p.notify || p.name || p.verifiedName || null,
        role: p.admin === "superadmin" ? "superadmin" : p.admin === "admin" ? "admin" : "member", isMe: ids.some(i => mine.has(i)) };
    });
    const me = members.find(x => x.isMe);
    return { waGroupId: m.id, name: m.subject || m.id, description: m.desc || null, owner: m.owner || null,
      createdAt: m.creation ? new Date(m.creation * 1000).toISOString() : null,
      announce: !!m.announce, restrict: !!m.restrict, memberAddMode: !!m.memberAddMode, joinApproval: !!m.joinApprovalMode,
      ephemeralSeconds: Number(m.ephemeralDuration || 0), meIsAdmin: !!me && me.role !== "member", members };
  }
  /** Which of these numbers have WhatsApp. Unknown (lookup failed) counts as existing so the add itself reports the reason. */
  private async existing(sock: WASocket, jids: string[]): Promise<Set<string>> {
    try {
      const r: any[] = (await (sock as any).onWhatsApp(...jids)) || [];
      const found = new Set(r.filter(x => x?.exists).map(x => phoneDigits(x.jid)));
      return new Set(jids.filter(j => found.has(phoneDigits(j))));
    } catch { return new Set(jids); }
  }

  async getGroupInfo(orgId: string, connectionId: string, waGroupId: string): Promise<GroupInfo> {
    const sock = await this.sock(orgId, connectionId);
    return this.toInfo(sock, await sock.groupMetadata(waGroupId));
  }

  async createGroup(orgId: string, connectionId: string, name: string, phones: string[]) {
    const sock = await this.sock(orgId, connectionId);
    const jids = phones.map(toWaJid);
    const ok = await this.existing(sock, jids);
    const results: ParticipantResult[] = jids.filter(j => !ok.has(j)).map(j => ({ phone: "+" + phoneDigits(j), ok: false, status: "404", reason: participantReason("404", "add") }));
    // WhatsApp needs at least one other member to create a group.
    if (!ok.size) throw new Error("invalid_phone: none of these numbers are on WhatsApp — a new group needs at least one member.");
    const meta: any = await this.paced(connectionId, () => sock.groupCreate(name, [...ok]));
    const inGroup = new Set((meta.participants || []).map((p: any) => phoneDigits(p.jid || p.id)));
    for (const j of ok) { const d = phoneDigits(j);
      results.push(inGroup.has(d) ? { phone: "+" + d, ok: true, status: "200" } : { phone: "+" + d, ok: false, status: "403", reason: participantReason("403", "add") }); }
    return { info: this.toInfo(sock, await sock.groupMetadata(meta.id).catch(() => meta)), results };
  }

  async updateParticipants(orgId: string, connectionId: string, waGroupId: string, phones: string[], action: ParticipantAction): Promise<ParticipantResult[]> {
    const sock = await this.sock(orgId, connectionId);
    const meta = await sock.groupMetadata(waGroupId);
    if (!this.toInfo(sock, meta).meIsAdmin) throw new Error("not_admin: this WhatsApp number isn't an admin of the group, so it can't change members.");
    const results: ParticipantResult[] = [];
    let jids = phones.map(toWaJid);
    if (action === "add") {
      const ok = await this.existing(sock, jids);
      for (const j of jids) if (!ok.has(j)) results.push({ phone: "+" + phoneDigits(j), ok: false, status: "404", reason: participantReason("404", "add") });
      jids = jids.filter(j => ok.has(j));
    } else {
      // remove / promote / demote: use the id WhatsApp knows them by in this group (may be a @lid id).
      const byPhone = new Map<string, string>();
      for (const p of meta.participants as any[]) for (const j of [p.jid, p.id]) if (j && j.endsWith("@s.whatsapp.net")) byPhone.set(phoneDigits(j), p.id);
      const mapped: string[] = [];
      for (const j of jids) { const id = byPhone.get(phoneDigits(j));
        if (id) mapped.push(id); else results.push({ phone: "+" + phoneDigits(j), ok: false, status: "404", reason: "Not a member of this group" }); }
      jids = mapped;
    }
    for (let i = 0; i < jids.length; i += 20) { // WhatsApp handles small batches more reliably
      const chunk = jids.slice(i, i + 20);
      const r = await this.paced(connectionId, () => sock.groupParticipantsUpdate(waGroupId, chunk, action));
      chunk.forEach((j, k) => {
        const hit = r.find(x => x.jid && phoneDigits(x.jid) === phoneDigits(j)) || r[k];
        const status = String(hit?.status ?? "500");
        const phone = j.endsWith("@s.whatsapp.net") ? "+" + phoneDigits(j)
          : ((meta.participants as any[]).find(p => p.id === j)?.jid ? "+" + phoneDigits((meta.participants as any[]).find(p => p.id === j).jid) : j);
        results.push(status === "200" ? { phone, ok: true, status } : { phone, ok: false, status, reason: participantReason(status, action) });
      });
    }
    return results;
  }

  private async adminOp(orgId: string, connectionId: string, waGroupId: string, fn: (sock: WASocket) => Promise<any>) {
    const sock = await this.sock(orgId, connectionId);
    try { return await this.paced(connectionId, () => fn(sock)); }
    catch (e: any) {
      const code = String(e?.output?.statusCode || e?.data || e?.message || "");
      if (/401|403|not-authorized|forbidden/i.test(code)) throw new Error("not_admin: this WhatsApp number isn't an admin of the group.");
      throw e;
    }
  }
  async updateGroupName(o: string, c: string, g: string, name: string) { await this.adminOp(o, c, g, s => s.groupUpdateSubject(g, name)); }
  async updateGroupDescription(o: string, c: string, g: string, d: string) { await this.adminOp(o, c, g, s => s.groupUpdateDescription(g, d || undefined)); }
  async updateGroupSetting(o: string, c: string, g: string, setting: GroupSetting) {
    await this.adminOp(o, c, g, s =>
      setting === "admin_add" || setting === "all_member_add" ? s.groupMemberAddMode(g, setting)
      : setting === "approval_on" || setting === "approval_off" ? s.groupJoinApprovalMode(g, setting === "approval_on" ? "on" : "off")
      : s.groupSettingUpdate(g, setting));
  }
  async setDisappearing(o: string, c: string, g: string, seconds: number) { await this.adminOp(o, c, g, s => s.groupToggleEphemeral(g, seconds)); }
  async getInviteLink(o: string, c: string, g: string) {
    const code = await this.adminOp(o, c, g, s => s.groupInviteCode(g));
    if (!code) throw new Error("not_admin: WhatsApp didn't return an invite link — the number must be a group admin.");
    return `https://chat.whatsapp.com/${code}`;
  }
  async revokeInviteLink(o: string, c: string, g: string) {
    const code = await this.adminOp(o, c, g, s => s.groupRevokeInvite(g));
    if (!code) throw new Error("not_admin: WhatsApp didn't return a new invite link — the number must be a group admin.");
    return `https://chat.whatsapp.com/${code}`;
  }
  async leaveGroup(o: string, c: string, g: string) { const sock = await this.sock(o, c); await this.paced(c, () => sock.groupLeave(g)); }

  // ---------- extras used by routes ----------

  /** Live session status for GET /api/whatsapp/status (frontend polls this during onboarding). */
  async getSessionStatus(orgId: string, connectionId: string): Promise<{ connected: boolean; phoneNumber: string | null; hasQr: boolean; qr: string | null; qrIssuedAt: number | null; status: string }> {
    let s = sessions.get(connectionId);
    if (s && s.orgId !== orgId) return { connected: false, phoneNumber: null, hasQr: false, qr: null, qrIssuedAt: null, status: "none" };
    if (!s) {
      // After an API restart no socket is loaded yet: if this number has saved creds, reconnect in the background.
      if (!fs.existsSync(path.join(authBaseDir(), orgId, connectionId, "creds.json"))) return { connected: false, phoneNumber: null, hasQr: false, qr: null, qrIssuedAt: null, status: "none" };
      s = await this.ensureSession(orgId, connectionId);
    }
    return { connected: s.status === "connected", phoneNumber: s.phoneNumber, hasQr: !!s.qrDataUrl, qr: s.qrDataUrl, qrIssuedAt: s.qrIssuedAt, status: s.status };
  }

  /** "Link with phone number instead": WhatsApp shows an 8-char code the user types on the phone
   *  (WhatsApp > Linked devices > Link a device > Link with phone number instead). */
  async requestPairingCode(orgId: string, connectionId: string, phoneNumber: string): Promise<{ code: string }> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (digits.length < 8) throw new Error("invalid_phone: enter the full number with country code, e.g. 923001234567");
    const s = await this.ensureSession(orgId, connectionId);
    if (s.status === "connected") throw new Error("already_connected: this number is already linked");
    // The socket must be up and waiting for a link (QR stage) before a pairing code can be requested.
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !(s.socket && s.status === "qr")) await sleep(250);
    if (!s.socket || s.status !== "qr") throw new Error("not_ready: WhatsApp session is not ready yet — try again in a few seconds");
    const raw = await s.socket.requestPairingCode(digits);
    return { code: raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw };
  }

  /** Log one number out of WhatsApp and wipe its saved auth state. */
  async disconnect(orgId: string, connectionId: string): Promise<void> {
    const s = sessions.get(connectionId);
    if (s && s.orgId !== orgId) return;
    sessions.delete(connectionId);
    if (s?.socket) { try { await s.socket.logout(); } catch { /* already closed */ } try { s.socket.end(undefined); } catch { /* noop */ } }
    await fs.promises.rm(path.join(authBaseDir(), orgId, connectionId), { recursive: true, force: true }).catch(() => {});
  }

  /** Stop a number's socket without logging out (used when an unlinked "add number" attempt is abandoned). */
  async stop(connectionId: string): Promise<void> {
    const s = sessions.get(connectionId); sessions.delete(connectionId);
    if (s?.socket) { try { s.socket.end(undefined); } catch { /* noop */ } }
  }
}
