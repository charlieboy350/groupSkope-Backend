import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireFeature } from "../middleware/auth";
import { PROVIDERS, Provider, FIELDS, TOGGLES, mergeConfig, publicConfig, missingFields, testConnection, syncTicket, syncHubspotNow } from "../services/integrations";
export const integrationsRouter = Router(); integrationsRouter.use(requireAuth, requireFeature("integrations"));

const isProvider = (p: string): p is Provider => (PROVIDERS as string[]).includes(p);
const canEdit = (req: AuthRequest) => ["OWNER", "ADMIN", "PLATFORM_ADMIN"].includes(req.user!.role);
const view = (p: Provider, row: any) => ({ provider: p, enabled: !!row?.enabled, config: publicConfig(p, row?.config), fields: FIELDS[p], toggles: TOGGLES[p],
  ready: !!row && missingFields(p, row.config).length === 0, missing: row ? missingFields(p, row.config) : [],
  lastSyncAt: row?.last_sync_at || null, lastSyncError: row?.last_sync_error || null });

/** All integrations with masked config (tokens never leave the server). */
integrationsRouter.get("/", async (req: AuthRequest, res) => {
  const rows = await db("integration_configs").where({ organization_id: req.user!.organizationId });
  res.json(PROVIDERS.map(p => view(p, rows.find((r: any) => r.provider === p))));
});

/** Save settings. Blank secret fields keep the stored value. */
integrationsRouter.put("/:provider", async (req: AuthRequest, res) => {
  const p = req.params.provider.toUpperCase(); if (!isProvider(p)) return res.status(404).json({ error: "unknown integration" });
  if (!canEdit(req)) return res.status(403).json({ error: "only owners and admins can change integrations" });
  const o = req.user!.organizationId; const existing = await db("integration_configs").where({ organization_id: o, provider: p }).first();
  const config = mergeConfig(p, existing?.config, req.body?.config || {});
  const enabled = !!req.body?.enabled;
  if (enabled && missingFields(p, config).length) return res.status(400).json({ error: `Fill in: ${missingFields(p, config).join(", ")}` });
  await db("integration_configs").insert({ id: newId(), organization_id: o, provider: p, enabled, config: JSON.stringify(config) })
    .onConflict(["organization_id", "provider"]).merge({ enabled, config: JSON.stringify(config), updated_at: new Date() });
  res.json(view(p, await db("integration_configs").where({ organization_id: o, provider: p }).first()));
});

/** Check the saved credentials against the real service. */
integrationsRouter.post("/:provider/test", async (req: AuthRequest, res) => {
  const p = req.params.provider.toUpperCase(); if (!isProvider(p)) return res.status(404).json({ error: "unknown integration" });
  const row = await db("integration_configs").where({ organization_id: req.user!.organizationId, provider: p }).first();
  if (!row) return res.status(400).json({ error: "Save the settings first." });
  try { res.json({ ok: true, message: await testConnection(p, row.config) }); }
  catch (e: any) { res.status(400).json({ error: String(e?.message || e) }); }
});

/** Send one ticket to a provider (manual "Send to Jira" etc.). */
integrationsRouter.post("/:provider/sync-ticket", async (req: AuthRequest, res) => {
  const p = req.params.provider.toUpperCase(); if (!isProvider(p)) return res.status(404).json({ error: "unknown integration" });
  try { res.json(await syncTicket(req.user!.organizationId, p, String(req.body?.ticketId || ""))); }
  catch (e: any) { res.status(400).json({ error: String(e?.message || e) }); }
});

/** HubSpot: sync contacts, tickets and messages now instead of waiting for the next background run. */
integrationsRouter.post("/HUBSPOT/sync", async (req: AuthRequest, res) => {
  if (!canEdit(req)) return res.status(403).json({ error: "only owners and admins can change integrations" });
  try { const r = await syncHubspotNow(req.user!.organizationId);
    res.json({ ok: true, ...r, message: `Synced: ${r.contacts} new contact(s), ${r.tickets} ticket(s), ${r.notes} message note(s).` }); }
  catch (e: any) { res.status(400).json({ error: String(e?.message || e) }); }
});
