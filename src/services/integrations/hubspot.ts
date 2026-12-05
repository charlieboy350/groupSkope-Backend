import { db, newId } from "../../lib/db";

/**
 * HubSpot sync (private-app access token, stored encrypted like the other integrations).
 * - Contacts: GroupSkope contacts with a phone number who are in a managed chat → HubSpot contacts (matched by phone, never overwritten).
 * - Tickets: created and kept up to date (subject, description, priority, pipeline stage), linked to the customer's contact.
 * - Messages: each WhatsApp message from (or, in a 1:1 chat, to) a synced contact is logged as a note on that contact.
 * Runs in the background worker every few minutes (not when DISABLE_BACKGROUND_JOBS=1), and on "Sync now".
 * Which local record is which HubSpot object lives in integration_links; cursors live in integration_configs.sync_state.
 */
const API = "https://api.hubapi.com";
const PROVIDER = "HUBSPOT";
const BATCH = 100;           // records of each kind per run
const GAP_MS = 120;          // between HubSpot calls (private apps allow ~10/s)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export type HubspotSettings = { accessToken: string; pipelineId?: string; openStage?: string; inProgressStage?: string; doneStage?: string;
  autoSync?: boolean; syncContacts?: boolean; logMessages?: boolean };
type State = { contactsAt?: string; ticketsAt?: string; messagesAt?: string; messagesId?: string };

export class HubspotError extends Error { constructor(public status: number, msg: string) { super(msg); } }

async function hs(token: string, method: string, path: string, body?: unknown) {
  const r = await fetch(API + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const text = await r.text(); let j: any = null; try { j = text ? JSON.parse(text) : null; } catch { j = text; }
  if (!r.ok) {
    const msg = r.status === 401 ? "HubSpot rejected the access token — create a new one and paste it again."
      : r.status === 403 ? `HubSpot says the app is missing a scope (${j?.message || "check the scopes listed in the help text"}).`
      : r.status === 429 ? "HubSpot rate limit reached — the rest syncs on the next run."
      : `hubspot_${r.status}: ${(j?.message || String(text)).slice(0, 200)}`;
    throw new HubspotError(r.status, msg);
  }
  await sleep(GAP_MS);
  return j;
}

/** Checks the token (and the tickets scope when ticket sync is on). */
export async function testHubspot(s: HubspotSettings) {
  await hs(s.accessToken, "GET", "/crm/v3/objects/contacts?limit=1");
  let account = "";
  try { const a = await hs(s.accessToken, "GET", "/account-info/v3/details"); account = a?.portalId ? ` (account ${a.portalId})` : ""; } catch { /* optional */ }
  if (s.autoSync) {
    const p = await hs(s.accessToken, "GET", `/crm/v3/pipelines/tickets/${encodeURIComponent(s.pipelineId || "0")}`);
    return `Connected to HubSpot${account}. Tickets go to the “${p?.label || "Support"}” pipeline.`;
  }
  return `Connected to HubSpot${account}.`;
}

// ── links ──
async function linkOf(orgId: string, type: "contact" | "ticket", localId: string): Promise<string | null> {
  const l = await db("integration_links").where({ organization_id: orgId, provider: PROVIDER, local_type: type, local_id: localId }).first();
  return l?.external_id || null;
}
async function setLink(orgId: string, type: "contact" | "ticket", localId: string, externalId: string) {
  await db("integration_links").insert({ id: newId(), organization_id: orgId, provider: PROVIDER, local_type: type, local_id: localId, external_id: String(externalId) })
    .onConflict(["organization_id", "provider", "local_type", "local_id"]).merge({ external_id: String(externalId), synced_at: new Date() });
}

// ── contacts ──
const splitName = (name: string | null) => { const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  return parts.length ? { firstname: parts[0], lastname: parts.slice(1).join(" ") } : {}; };

/** The HubSpot id for a GroupSkope contact: linked before, found by phone, or created. Null if it has no phone. */
export async function ensureContact(orgId: string, s: HubspotSettings, c: any): Promise<string | null> {
  const known = await linkOf(orgId, "contact", c.id); if (known) return known;
  if (!c.phone) return null;
  const found = await hs(s.accessToken, "POST", "/crm/v3/objects/contacts/search", { limit: 1, properties: ["phone"],
    filterGroups: [{ filters: [{ propertyName: "phone", operator: "EQ", value: c.phone }] }, { filters: [{ propertyName: "mobilephone", operator: "EQ", value: c.phone }] }] });
  let id: string | undefined = found?.results?.[0]?.id;
  if (!id) {
    const made = await hs(s.accessToken, "POST", "/crm/v3/objects/contacts", { properties: { phone: c.phone, ...splitName(c.name) } });
    id = made.id;
  }
  await setLink(orgId, "contact", c.id, id!);
  return id!;
}

// ── tickets ──
const PRIORITY: Record<string, string> = { LOW: "LOW", MEDIUM: "MEDIUM", HIGH: "HIGH", URGENT: "HIGH" };
const stageFor = (s: HubspotSettings, status: string) =>
  status === "IN_PROGRESS" ? s.inProgressStage || "3" : status === "RESOLVED" || status === "CLOSED" ? s.doneStage || "4" : s.openStage || "1";

/** Create or update the HubSpot ticket for one GroupSkope ticket. Returns its id and URL. */
export async function upsertTicket(orgId: string, s: HubspotSettings, ticketId: string, describe: (t: any) => string) {
  const t = await db("tickets").where({ "tickets.id": ticketId, "tickets.organization_id": orgId })
    .leftJoin("messages", function () { this.on("tickets.message_id", "messages.id").andOn("messages.organization_id", "tickets.organization_id"); })
    .leftJoin("wa_groups", function () { this.on("messages.group_id", "wa_groups.id").andOn("wa_groups.organization_id", "tickets.organization_id"); })
    .select("tickets.*", "messages.body as message_body", "messages.sender_name", "messages.contact_id", "wa_groups.name as group_name").first();
  if (!t) throw new Error("ticket not found");
  const properties = { subject: `${t.number ? `#${t.number} ` : ""}${t.title}`.slice(0, 250),
    content: describe({ id: t.id, title: t.title, description: t.description, priority: t.priority, messageBody: t.message_body, senderName: t.sender_name, groupName: t.group_name }),
    hs_ticket_priority: PRIORITY[t.priority] || "MEDIUM", hs_pipeline_stage: stageFor(s, t.status) };
  let id = await linkOf(orgId, "ticket", t.id);
  if (id) {
    try { await hs(s.accessToken, "PATCH", `/crm/v3/objects/tickets/${id}`, { properties }); }
    catch (e: any) { if (e instanceof HubspotError && e.status === 404) id = null; else throw e; } // deleted in HubSpot: make it again
  }
  if (!id) {
    const contact = t.contact_id ? await db("contacts").where({ id: t.contact_id, organization_id: orgId }).first() : null;
    const hsContact = contact ? await ensureContact(orgId, s, contact).catch(() => null) : null;
    const made = await hs(s.accessToken, "POST", "/crm/v3/objects/tickets", { properties: { ...properties, hs_pipeline: s.pipelineId || "0" },
      ...(hsContact ? { associations: [{ to: { id: hsContact }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 16 }] }] } : {}) });
    id = String(made.id);
    await setLink(orgId, "ticket", t.id, id);
  }
  return { externalId: id, url: await ticketUrl(s, id) };
}
const portals = new Map<string, string>();
async function ticketUrl(s: HubspotSettings, id: string) {
  let portal = portals.get(s.accessToken);
  if (!portal) { try { const a = await hs(s.accessToken, "GET", "/account-info/v3/details"); portal = String(a?.portalId || ""); if (portal) portals.set(s.accessToken, portal); } catch { /* optional */ } }
  return portal ? `https://app.hubspot.com/contacts/${portal}/record/0-5/${id}` : null;
}

// ── messages → notes ──
const esc = (v: string) => v.replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));

async function logMessages(orgId: string, s: HubspotSettings, st: State) {
  if (!st.messagesAt) { st.messagesAt = new Date().toISOString(); st.messagesId = ""; return 0; } // start from now: no history backfill
  const rows: any[] = await db("messages as m")
    .join("wa_groups as g", function () { this.on("g.id", "m.group_id").andOn("g.organization_id", "m.organization_id"); })
    .where("m.organization_id", orgId).where("g.selected", true)
    .whereRaw("(m.created_at, m.id) > (?::timestamptz, ?)", [st.messagesAt, st.messagesId || ""])
    .orderBy([{ column: "m.created_at" }, { column: "m.id" }]).limit(BATCH)
    .select("m.id", "m.body", "m.created_at", "m.direction", "m.sender_name", "m.media_type", "g.name as chat_name", "g.kind",
      db.raw("COALESCE(m.contact_id, CASE WHEN g.kind = 'direct' THEN g.contact_id END) AS cid"));
  const inputs: any[] = [];
  for (const m of rows) {
    if (!m.cid || (m.direction === "OUTBOUND" && m.kind !== "direct")) continue; // a group broadcast belongs to nobody in particular
    const c = await db("contacts").where({ id: m.cid, organization_id: orgId }).first();
    const hsId = c ? await ensureContact(orgId, s, c).catch(() => null) : null;
    if (!hsId) continue;
    const where = m.kind === "direct" ? "WhatsApp chat" : `WhatsApp group “${esc(m.chat_name || "")}”`;
    const who = m.direction === "OUTBOUND" ? "Your team" : esc(m.sender_name || c.name || c.phone || "Customer");
    const text = m.body ? esc(String(m.body)).replace(/\n/g, "<br>") : `[${m.media_type || "attachment"}]`;
    inputs.push({ properties: { hs_timestamp: new Date(m.created_at).toISOString(), hs_note_body: `<p><b>${where}</b> — ${who}:</p><p>${text}</p>` },
      associations: [{ to: { id: hsId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 202 }] }] });
  }
  if (inputs.length) await hs(s.accessToken, "POST", "/crm/v3/objects/notes/batch/create", { inputs });
  if (rows.length) { const last = rows[rows.length - 1]; st.messagesAt = new Date(last.created_at).toISOString(); st.messagesId = last.id; }
  return inputs.length;
}

// ── one run ──
async function syncContacts(orgId: string, s: HubspotSettings, st: State) {
  const since = st.contactsAt || "1970-01-01T00:00:00Z";
  // Contacts with a phone who are in a chat the workspace manages, changed since the last run, not yet in HubSpot.
  const rows: any[] = await db("contacts as c").where("c.organization_id", orgId).whereNotNull("c.phone").where("c.updated_at", ">", since)
    .whereExists(db("contact_groups as cg").join("wa_groups as g", "g.id", "cg.group_id").whereRaw("cg.contact_id = c.id").where("g.selected", true).whereNull("g.left_at"))
    .orderBy("c.updated_at").limit(BATCH).select("c.*");
  let n = 0;
  for (const c of rows) { if (!(await linkOf(orgId, "contact", c.id))) { await ensureContact(orgId, s, c); n++; } st.contactsAt = new Date(c.updated_at).toISOString(); }
  return n;
}
async function syncTickets(orgId: string, s: HubspotSettings, st: State, describe: (t: any) => string) {
  if (!st.ticketsAt) { st.ticketsAt = new Date().toISOString(); return 0; } // new tickets from now on (older ones: "Send to HubSpot")
  const rows: any[] = await db("tickets").where({ organization_id: orgId }).where("updated_at", ">", st.ticketsAt).orderBy("updated_at").limit(BATCH).select("id", "updated_at");
  for (const t of rows) {
    const { externalId, url } = await upsertTicket(orgId, s, t.id, describe);
    await recordTicketLink(orgId, t.id, externalId, url);
    st.ticketsAt = new Date(t.updated_at).toISOString();
  }
  return rows.length;
}
/** Keep the "HubSpot" badge on the ticket (same as Slack / ClickUp / Jira) — without bumping updated_at, so it doesn't sync again. */
export async function recordTicketLink(orgId: string, ticketId: string, externalId: string, url: string | null) {
  const t = await db("tickets").where({ id: ticketId, organization_id: orgId }).first("external_links"); if (!t) return;
  const links = (Array.isArray(t.external_links) ? t.external_links : []).filter((l: any) => l.provider !== PROVIDER);
  links.push({ provider: PROVIDER, id: externalId, url, at: new Date().toISOString() });
  await db("tickets").where({ id: ticketId }).update({ external_links: JSON.stringify(links) });
}

/** HubSpot calls for one workspace never overlap (the worker, "Sync now" and auto-send can all start one). */
const locks = new Map<string, Promise<unknown>>();
export function withHubspotLock<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(orgId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(orgId, next.finally(() => { if (locks.get(orgId) === next) locks.delete(orgId); }).catch(() => {}));
  return next;
}

/** One sync run for one workspace. Saves the cursors (even after an error, so progress isn't lost) and the result. */
export async function runHubspotSync(cfgRow: any, s: HubspotSettings, describe: (t: any) => string) {
  const orgId = cfgRow.organization_id;
  return withHubspotLock(orgId, async () => {
    const fresh = await db("integration_configs").where({ id: cfgRow.id }).first("sync_state");
    const st: State = typeof fresh?.sync_state === "string" ? JSON.parse(fresh.sync_state || "{}") : fresh?.sync_state || {};
    const out = { contacts: 0, tickets: 0, notes: 0 }; let error: string | null = null;
    try {
      if (s.syncContacts !== false) out.contacts = await syncContacts(orgId, s, st);
      if (s.autoSync) out.tickets = await syncTickets(orgId, s, st, describe);
      if (s.logMessages) out.notes = await logMessages(orgId, s, st);
    } catch (e: any) { error = String(e?.message || e).slice(0, 500); }
    await db("integration_configs").where({ id: cfgRow.id }).update({ sync_state: JSON.stringify(st), last_sync_at: new Date(), last_sync_error: error });
    if (error) throw new Error(error);
    return out;
  });
}
