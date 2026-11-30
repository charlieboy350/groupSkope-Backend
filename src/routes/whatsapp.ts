import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest } from "../middleware/auth";
import { getWhatsAppProvider } from "../services/whatsapp";
export const whatsappRouter = Router(); whatsappRouter.use(requireAuth);
/** Express 4 does not forward async rejections to the error middleware (a provider throw would crash the process),
 *  so provider calls are wrapped: not_connected_yet -> 409, anything else -> 502, both as { error, detail }. */
const CLIENT_ERRORS: Record<string, number> = { not_connected_yet: 409, not_ready: 409, already_connected: 409, invalid_phone: 400 };
const providerError = (res: any, e: any) => { const msg = String(e?.message || e);
  const prefix = msg.split(":")[0];
  const code = prefix in CLIENT_ERRORS ? prefix : "whatsapp_provider_error";
  res.status(CLIENT_ERRORS[code] || 502).json({ error: code, detail: msg }); };
whatsappRouter.post("/connect", async (req: AuthRequest, res) => {
  const provider = getWhatsAppProvider();
  let qrPayload: string;
  try { ({ qrPayload } = await provider.createSession(req.user!.organizationId)); } catch (e) { return providerError(res, e); }
  const conn = { id: newId(), organization_id: req.user!.organizationId, provider: provider.name, qr_payload: qrPayload, phone_number: req.body?.phoneNumber || null, status: "PENDING_QR" };
  await db("whatsapp_connections").insert(conn);
  res.status(201).json({ connection: { ...conn, qrPayload }, qrPayload, instructions: "WhatsApp > Settings > Linked devices > Link a device, then POST confirm-scan (mock auto-confirms in dev)." });
});
whatsappRouter.post("/:id/confirm-scan", async (req: AuthRequest, res) => {
  if (!await db("whatsapp_connections").where({ id: req.params.id, organization_id: req.user!.organizationId }).first()) return res.status(404).json({ error: "connection_not_found" });
  const provider = getWhatsAppProvider();
  let phoneNumber: string;
  try { ({ phoneNumber } = await provider.confirmScan(req.user!.organizationId)); } catch (e) { return providerError(res, e); }
  await db("whatsapp_connections").where({ id: req.params.id, organization_id: req.user!.organizationId }).update({ status: "CONNECTED", phone_number: phoneNumber, last_synced_at: new Date(), updated_at: new Date() });
  let discovered;
  try { discovered = await provider.listGroups(req.user!.organizationId); } catch (e) { return providerError(res, e); } // sync groups; user then SELECTS which to manage
  for (const g of discovered) await db("wa_groups").insert({ id: newId(), organization_id: req.user!.organizationId, connection_id: req.params.id,
      wa_group_id: g.waGroupId, name: g.name, participant_count: g.participantCount })
    .onConflict(["connection_id", "wa_group_id"]).merge({ name: g.name, participant_count: g.participantCount, updated_at: new Date() });
  if (typeof (provider as any).flushPendingHistory === "function") (provider as any).flushPendingHistory(req.user!.organizationId).catch(() => {});
  const connection = await db("whatsapp_connections").where({ id: req.params.id, organization_id: req.user!.organizationId }).first();
  res.json({ connection, groupsSynced: discovered.length });
});
whatsappRouter.get("/connections", async (req: AuthRequest, res) => res.json(await db("whatsapp_connections").where({ organization_id: req.user!.organizationId }).orderBy("created_at", "desc")));
/** Live session status — the onboarding wizard polls this (esp. for Baileys, where the scan happens on the phone). */
whatsappRouter.get("/status", async (req: AuthRequest, res) => {
  const provider: any = getWhatsAppProvider(); const orgId = req.user!.organizationId;
  const latest = await db("whatsapp_connections").where({ organization_id: orgId }).orderBy("created_at", "desc").first();
  let live: any = null;
  if (typeof provider.getSessionStatus === "function") { try { live = await provider.getSessionStatus(orgId); } catch { /* fall back to DB state */ } }
  const dbConnected = latest?.status === "CONNECTED";
  res.json({
    provider: provider.name,
    // A live provider (Baileys) is the source of truth; the DB flag alone can be stale (e.g. seeded demo data).
    connected: live ? !!live.connected : dbConnected,
    phoneNumber: live?.phoneNumber || latest?.phone_number || null,
    hasQr: !!(live?.hasQr || (latest?.qr_payload && latest?.status === "PENDING_QR")),
    // Live QR (Baileys rotates it every ~20s) — the UI re-renders whenever this changes. Mock: the stored demo QR.
    qr: live ? (live.qr || null) : (latest?.status === "PENDING_QR" ? latest?.qr_payload || null : null),
    qrIssuedAt: live?.qrIssuedAt || null,
    status: live?.status || latest?.status || "NONE",
    connectionId: latest?.id || null,
  });
});
/** "Link with phone number instead" — returns an 8-character pairing code to type on the phone (Baileys only). */
whatsappRouter.post("/pairing-code", async (req: AuthRequest, res) => {
  const provider: any = getWhatsAppProvider();
  if (typeof provider.requestPairingCode !== "function") return res.status(400).json({ error: "unsupported", detail: "Pairing codes need WHATSAPP_PROVIDER=baileys." });
  try { res.json(await provider.requestPairingCode(req.user!.organizationId, req.body?.phoneNumber)); } catch (e) { providerError(res, e); }
});
/** Disconnect the org's WhatsApp number (Baileys: logs out + wipes saved auth; mock: just marks rows). */
whatsappRouter.post("/disconnect", async (req: AuthRequest, res) => {
  const provider: any = getWhatsAppProvider();
  if (typeof provider.disconnect === "function") { try { await provider.disconnect(req.user!.organizationId); } catch { /* best-effort */ } }
  await db("whatsapp_connections").where({ organization_id: req.user!.organizationId }).whereNot({ status: "DISCONNECTED" })
    .update({ status: "DISCONNECTED", updated_at: new Date() });
  res.json({ ok: true });
});
