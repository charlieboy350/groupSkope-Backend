import { clearDirectChatsCache } from "../services/whatsapp/BaileysProvider";
import { activity } from "../services/activity";
import { checkLinkedNumber } from "../services/trialGuard";
import { isVerified, EMAIL_NOT_VERIFIED } from "../services/emailVerification";
import { isSuperAdmin } from "../middleware/auth";
import { getEntitlements } from "../services/access";
/** Linking a number needs a confirmed email (stops throwaway sign-ups from reaching a trial). Sends the 403 itself. */
async function needsVerifiedEmail(req: AuthRequest, res: any): Promise<boolean> {
  if (isSuperAdmin(req.user) || await isVerified(req.user!.id)) return false;
  res.status(403).json({ error: EMAIL_NOT_VERIFIED, code: "email_not_verified" }); return true;
}
import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
import { getWhatsAppProvider } from "../services/whatsapp";

/**
 * WhatsApp numbers. A workspace can link several numbers (one linked-device session each); every group belongs
 * to the number it was synced from, and replies / campaigns / AI always go out from the group's own number.
 *
 *   GET    /numbers                      all numbers with live status + group counts
 *   POST   /numbers                      add a number (returns a pending row; then /connect shows its QR)
 *   PATCH  /numbers/:id                  rename (label)
 *   DELETE /numbers/:id                  log out + remove (its groups are unselected; history is kept)
 *   POST   /numbers/:id/connect          start / restart the QR session
 *   GET    /numbers/:id/status           live status + current QR (polled while linking)
 *   POST   /numbers/:id/confirm-scan     after the phone links: save the number, sync its groups
 *   POST   /numbers/:id/pairing-code     "link with phone number instead"
 *   POST   /numbers/:id/sync-groups      pick up groups joined later
 *   GET    /status, /connections         workspace summary (any number connected?) for older screens
 */
export const whatsappRouter = Router(); whatsappRouter.use(requireAuth);

/** Express 4 does not forward async rejections, so provider calls are wrapped: client errors → 4xx, others → 502. */
const CLIENT_ERRORS: Record<string, number> = { not_connected_yet: 409, not_ready: 409, already_connected: 409, invalid_phone: 400 };
const providerError = (res: any, e: any) => { const msg = String(e?.message || e);
  const prefix = msg.split(":")[0];
  const code = prefix in CLIENT_ERRORS ? prefix : "whatsapp_provider_error";
  res.status(CLIENT_ERRORS[code] || 502).json({ error: code, detail: msg }); };

const MAX_NUMBERS = () => Math.max(1, Number(process.env.MAX_WHATSAPP_NUMBERS || 10));
const ACTIVE = ["CONNECTED", "PENDING_QR"];
const conns = () => db("whatsapp_connections");
const findNumber = (orgId: string, id: string) => conns().where({ id, organization_id: orgId }).first();

async function liveStatus(orgId: string, row: any) {
  const provider: any = getWhatsAppProvider();
  let live: any = null;
  if (typeof provider.getSessionStatus === "function") { try { live = await provider.getSessionStatus(orgId, row.id); } catch { /* DB fallback */ } }
  const linked = live ? !!live.connected : row.status === "CONNECTED";
  // "status" for the UI: connected | linking (QR showing) | qr_expired | offline (linked before, socket not up) | pending | disconnected
  const status = row.status === "DISCONNECTED" ? "disconnected" : linked ? "connected"
    : live?.status === "qr" ? "linking" : live?.status === "qr_expired" ? "qr_expired"
    : row.status === "CONNECTED" ? "offline" : "pending";
  return { status, live, linked,
    qr: live ? (live.qr || null) : (row.status === "PENDING_QR" ? row.qr_payload || null : null), qrIssuedAt: live?.qrIssuedAt || null };
}

async function numberDTO(orgId: string, row: any) {
  const [ls, counts] = await Promise.all([liveStatus(orgId, row),
    db("wa_groups").where({ organization_id: orgId, connection_id: row.id }).whereNull("left_at")
      .select(db.raw("count(*) filter (where kind = 'group')::int as total"), db.raw("count(*) filter (where selected and kind = 'group')::int as selected"),
        db.raw("count(*) filter (where kind = 'direct')::int as direct")).first()]);
  return { id: row.id, label: row.label || null, phoneNumber: ls.live?.phoneNumber || row.phone_number || null, status: ls.status,
    groups: { total: (counts as any)?.total || 0, selected: (counts as any)?.selected || 0 },
    directChats: !!row.direct_chats, directChatCount: (counts as any)?.direct || 0, createdAt: row.created_at, lastSyncedAt: row.last_synced_at };
}

whatsappRouter.get("/numbers", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  // Abandoned "add number" attempts (never linked, >1 day old, no groups) are cleaned up as we go.
  await conns().where({ organization_id: orgId, status: "PENDING_QR" }).where("created_at", "<", new Date(Date.now() - 86_400_000))
    .whereNotExists(db("wa_groups").whereRaw("wa_groups.connection_id = whatsapp_connections.id")).del();
  const rows = await conns().where({ organization_id: orgId }).whereIn("status", ACTIVE).orderBy("created_at");
  const numbers = await Promise.all(rows.map((r: any) => numberDTO(orgId, r)));
  const ent = await getEntitlements(orgId);
  res.json({ numbers, max: Math.min(MAX_NUMBERS(), ent.maxNumbers ?? Infinity), trialLimited: ent.maxNumbers !== null, provider: getWhatsAppProvider().name });
});

/** Add a number: reuses an unlinked pending row if there is one, so repeated "Add number" clicks don't pile up rows. */
whatsappRouter.post("/numbers", async (req: AuthRequest, res) => {
  if (await needsVerifiedEmail(req, res)) return;
  const orgId = req.user!.organizationId; const provider = getWhatsAppProvider();
  const pending = await conns().where({ organization_id: orgId, status: "PENDING_QR" }).whereNull("phone_number").orderBy("created_at", "desc").first();
  if (pending) return res.json({ number: await numberDTO(orgId, pending) });
  const n = Number((await conns().where({ organization_id: orgId }).whereIn("status", ACTIVE).count<{ c: string }[]>("id as c"))[0].c);
  // Free trial: one number. Paying workspaces: the platform limit.
  const ent = await getEntitlements(orgId);
  if (ent.maxNumbers !== null && n >= ent.maxNumbers) return res.status(402).json({ error: "The free trial includes one WhatsApp number. Choose a plan to link more.", code: "numbers_require_plan", limit: ent.maxNumbers });
  if (n >= MAX_NUMBERS()) return res.status(400).json({ error: "number_limit", detail: `You can link up to ${MAX_NUMBERS()} WhatsApp numbers.` });
  const row = { id: newId(), organization_id: orgId, provider: provider.name, status: "PENDING_QR", label: String(req.body?.label || "").trim().slice(0, 40) || null };
  await conns().insert(row);
  res.status(201).json({ number: await numberDTO(orgId, await findNumber(orgId, row.id)) });
});

whatsappRouter.patch("/numbers/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const row = await findNumber(orgId, req.params.id);
  if (!row) return res.status(404).json({ error: "number_not_found" });
  const patch: any = { updated_at: new Date() };
  if (req.body?.label !== undefined) patch.label = String(req.body.label || "").trim().slice(0, 40) || null;
  if (req.body?.directChats !== undefined) {
    // Capturing 1:1 chats can include personal conversations: owners and admins decide.
    if (!["OWNER", "ADMIN", "PLATFORM_ADMIN"].includes(req.user!.role)) return res.status(403).json({ error: "forbidden", detail: "Only workspace owners and admins can turn 1:1 chats on or off." });
    const on = !!req.body.directChats; patch.direct_chats = on;
    // Off: hide existing 1:1 chats from the inbox (history is kept); on: show them again.
    await db("wa_groups").where({ organization_id: orgId, connection_id: row.id, kind: "direct" }).whereNull("left_at").update({ selected: on, updated_at: new Date() });
    clearDirectChatsCache(row.id);
  }
  await conns().where({ id: row.id }).update(patch);
  res.json(await numberDTO(orgId, await findNumber(orgId, row.id)));
});

whatsappRouter.delete("/numbers/:id", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const row = await findNumber(orgId, req.params.id);
  if (!row) return res.status(404).json({ error: "number_not_found" });
  const provider: any = getWhatsAppProvider();
  if (typeof provider.disconnect === "function") { try { await provider.disconnect(orgId, row.id); } catch { /* best-effort */ } }
  await conns().where({ id: row.id }).update({ status: "DISCONNECTED", qr_payload: null, updated_at: new Date() });
  await db("wa_groups").where({ organization_id: orgId, connection_id: row.id }).update({ selected: false, updated_at: new Date() });
  activity(orgId, "number.removed", `WhatsApp number ${row.label || (row.phone_number ? `+${String(row.phone_number).replace(/^\+/, "")}` : "")} removed`, { actorId: req.user!.id, refType: "number", refId: row.id });
  res.json({ ok: true });
});

whatsappRouter.post("/numbers/:id/connect", async (req: AuthRequest, res) => {
  if (await needsVerifiedEmail(req, res)) return;
  const orgId = req.user!.organizationId; const row = await findNumber(orgId, req.params.id);
  if (!row || row.status === "DISCONNECTED") return res.status(404).json({ error: "number_not_found" });
  const provider = getWhatsAppProvider();
  let qrPayload: string;
  try { ({ qrPayload } = await provider.createSession(orgId, row.id)); } catch (e) { return providerError(res, e); }
  await conns().where({ id: row.id }).update({ qr_payload: qrPayload || null, updated_at: new Date() });
  res.json({ qrPayload, number: await numberDTO(orgId, await findNumber(orgId, row.id)) });
});

whatsappRouter.get("/numbers/:id/status", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const row = await findNumber(orgId, req.params.id);
  if (!row) return res.status(404).json({ error: "number_not_found" });
  const ls = await liveStatus(orgId, row);
  res.json({ provider: getWhatsAppProvider().name, connected: ls.linked, status: ls.status, rawStatus: ls.live?.status || row.status,
    phoneNumber: ls.live?.phoneNumber || row.phone_number || null, qr: ls.qr, qrIssuedAt: ls.qrIssuedAt, connectionId: row.id });
});

async function syncGroups(orgId: string, connectionId: string) {
  const discovered = await getWhatsAppProvider().listGroups(orgId, connectionId);
  const hasRole = await db.schema.hasColumn("wa_groups", "my_role"); // before `npm run db:migrate:prod`, sync without it
  for (const g of discovered) {
    const role = hasRole && g.myRole ? { my_role: g.myRole } : {};
    await db("wa_groups").insert({ id: newId(), organization_id: orgId, connection_id: connectionId,
      wa_group_id: g.waGroupId, name: g.name, participant_count: g.participantCount, ...role })
    .onConflict(["connection_id", "wa_group_id"]).merge({ name: g.name, participant_count: g.participantCount, left_at: null, updated_at: new Date(), ...role });
  }
  // Groups this number is no longer in (left or removed on the phone): hide them, keep their history.
  await db("wa_groups").where({ organization_id: orgId, connection_id: connectionId, kind: "group" }).whereNull("left_at")
    .whereNotIn("wa_group_id", discovered.map(g => g.waGroupId)).update({ left_at: new Date(), selected: false, updated_at: new Date() });
  await conns().where({ id: connectionId }).update({ last_synced_at: new Date(), updated_at: new Date() });
  return discovered.length;
}

whatsappRouter.post("/numbers/:id/confirm-scan", async (req: AuthRequest, res) => {
  if (await needsVerifiedEmail(req, res)) return;
  const orgId = req.user!.organizationId; const row = await findNumber(orgId, req.params.id);
  if (!row) return res.status(404).json({ error: "number_not_found" });
  const provider: any = getWhatsAppProvider();
  let phoneNumber: string;
  try { ({ phoneNumber } = await provider.confirmScan(orgId, row.id)); } catch (e) { return providerError(res, e); }
  // Same phone linked before under another row (re-link after removing, or linked twice)? Keep ONE number:
  // move the old row's groups (with their messages, tickets and selection) onto this row, then retire the old row.
  const dupes = await conns().where({ organization_id: orgId, phone_number: phoneNumber }).whereNot({ id: row.id });
  for (const d of dupes) {
    const old = await db("wa_groups").where({ organization_id: orgId, connection_id: d.id });
    for (const g of old) {
      const clash = await db("wa_groups").where({ connection_id: row.id, wa_group_id: g.wa_group_id }).first();
      if (!clash) await db("wa_groups").where({ id: g.id }).update({ connection_id: row.id, updated_at: new Date() });
    }
    if (d.status === "CONNECTED" && typeof provider.disconnect === "function") { try { await provider.disconnect(orgId, d.id); } catch { /* noop */ } }
    await conns().where({ id: d.id }).update({ status: "DISCONNECTED", updated_at: new Date() });
    if (!row.label && d.label) await conns().where({ id: row.id }).update({ label: d.label });
  }
  await conns().where({ id: row.id }).update({ status: "CONNECTED", phone_number: phoneNumber, qr_payload: null, updated_at: new Date() });
  activity(orgId, "number.connected", `WhatsApp number ${phoneNumber ? `+${String(phoneNumber).replace(/^\+/, "")}` : ""}${row.label ? ` (${row.label})` : ""} connected`.replace("  ", " "), { actorId: req.user!.id, refType: "number", refId: row.id });
  // One free trial per WhatsApp number: a number that already trialled elsewhere (and never paid) ends this trial.
  const trialEnded = await checkLinkedNumber(orgId, phoneNumber).catch(e => { console.error("[trial] check failed", e?.message || e); return null; });
  let groupsSynced = 0;
  try { groupsSynced = await syncGroups(orgId, row.id); } catch (e) { return providerError(res, e); }
  if (typeof provider.flushPendingHistory === "function") provider.flushPendingHistory(orgId, row.id).catch(() => {});
  res.json({ number: await numberDTO(orgId, await findNumber(orgId, row.id)), connection: await findNumber(orgId, row.id), groupsSynced, mergedFrom: dupes.length, trialEnded });
});

whatsappRouter.post("/numbers/:id/pairing-code", async (req: AuthRequest, res) => {
  if (await needsVerifiedEmail(req, res)) return;
  const orgId = req.user!.organizationId; const row = await findNumber(orgId, req.params.id);
  if (!row) return res.status(404).json({ error: "number_not_found" });
  const provider: any = getWhatsAppProvider();
  if (typeof provider.requestPairingCode !== "function") return res.status(400).json({ error: "unsupported", detail: "Pairing codes need WHATSAPP_PROVIDER=baileys." });
  try { res.json(await provider.requestPairingCode(orgId, row.id, req.body?.phoneNumber)); } catch (e) { providerError(res, e); }
});

whatsappRouter.post("/numbers/:id/sync-groups", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId; const row = await findNumber(orgId, req.params.id);
  if (!row || row.status !== "CONNECTED") return res.status(404).json({ error: "number_not_found" });
  try { res.json({ groupsSynced: await syncGroups(orgId, row.id) }); } catch (e) { providerError(res, e); }
});

/** Workspace summary: connected if ANY number is connected (top bar, onboarding checks). */
whatsappRouter.get("/status", async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const rows = await conns().where({ organization_id: orgId }).whereIn("status", ACTIVE).orderBy("created_at");
  const numbers = await Promise.all(rows.map((r: any) => numberDTO(orgId, r)));
  const first = numbers.find(n => n.status === "connected");
  res.json({ provider: getWhatsAppProvider().name, connected: !!first, phoneNumber: first?.phoneNumber || null, status: first ? "connected" : "none",
    qr: null, qrIssuedAt: null, connectionId: first?.id || null, numbers: numbers.length, connectedNumbers: numbers.filter(n => n.status === "connected").length });
});
whatsappRouter.get("/connections", async (req: AuthRequest, res) =>
  res.json(await conns().where({ organization_id: req.user!.organizationId }).whereIn("status", ACTIVE).orderBy("created_at")));
