import crypto from "crypto";
import { db } from "../../lib/db";
import { testHubspot, upsertTicket, recordTicketLink, runHubspotSync, withHubspotLock, HubspotSettings } from "./hubspot";

/**
 * Real ticket sync to Slack / ClickUp / Jira. Per-workspace credentials live in integration_configs.config;
 * secret fields are encrypted at rest (AES-256-GCM, key from INTEGRATIONS_SECRET or JWT_SECRET) and never
 * returned to the browser.
 */
export type Provider = "SLACK" | "CLICKUP" | "JIRA" | "HUBSPOT";
export const PROVIDERS: Provider[] = ["SLACK", "CLICKUP", "JIRA", "HUBSPOT"];

/** Fields each provider accepts; `secret` fields are encrypted and masked. */
export const FIELDS: Record<Provider, { key: string; label: string; secret?: boolean; required?: boolean; placeholder?: string }[]> = {
  SLACK: [
    { key: "webhookUrl", label: "Incoming webhook URL", secret: true, placeholder: "https://hooks.slack.com/services/…" },
    { key: "botToken", label: "…or Bot token (xoxb-…)", secret: true, placeholder: "xoxb-…" },
    { key: "channel", label: "Channel (with bot token)", placeholder: "#support or C0123ABCD" },
  ],
  CLICKUP: [
    { key: "apiToken", label: "Personal API token", secret: true, required: true, placeholder: "pk_…" },
    { key: "listId", label: "List ID", required: true, placeholder: "901234567" },
  ],
  JIRA: [
    { key: "baseUrl", label: "Site URL", required: true, placeholder: "https://yourteam.atlassian.net" },
    { key: "email", label: "Account email", required: true },
    { key: "apiToken", label: "API token", secret: true, required: true },
    { key: "projectKey", label: "Project key", required: true, placeholder: "SUP" },
    { key: "issueType", label: "Issue type", placeholder: "Task" },
  ],
  HUBSPOT: [
    { key: "accessToken", label: "Private app access token", secret: true, required: true, placeholder: "pat-na1-…" },
    { key: "pipelineId", label: "Ticket pipeline ID", placeholder: "0 (Support pipeline)" },
    { key: "openStage", label: "Stage for open tickets", placeholder: "1 (New)" },
    { key: "inProgressStage", label: "Stage for in-progress tickets", placeholder: "3 (Waiting on us)" },
    { key: "doneStage", label: "Stage for resolved/closed tickets", placeholder: "4 (Closed)" },
  ],
};
/** On/off options besides autoSync ("Send every new ticket automatically"). Off unless set, except where noted. */
export const TOGGLES: Record<Provider, { key: string; label: string }[]> = {
  SLACK: [], CLICKUP: [], JIRA: [],
  HUBSPOT: [
    { key: "syncContacts", label: "Add contacts from managed groups and chats to HubSpot" },
    { key: "logMessages", label: "Log WhatsApp messages as notes on the HubSpot contact" },
  ],
};

// ---------- secret encryption ----------
const encKey = () => crypto.createHash("sha256").update(process.env.INTEGRATIONS_SECRET || process.env.JWT_SECRET || "change-me-dev-secret").digest();
export const encrypt = (plain: string) => {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `enc:v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${data.toString("base64")}`;
};
export const decrypt = (v: string) => {
  if (typeof v !== "string" || !v.startsWith("enc:v1:")) return v;
  const [, , iv, tag, data] = v.split(":");
  const d = crypto.createDecipheriv("aes-256-gcm", encKey(), Buffer.from(iv, "base64")); d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
};
const parseCfg = (raw: any) => (typeof raw === "string" ? JSON.parse(raw || "{}") : raw || {});

/** Merge a config update: blank secret fields keep the stored value; secrets are encrypted. */
export function mergeConfig(provider: Provider, stored: any, incoming: Record<string, unknown>) {
  const prev = parseCfg(stored); const next: Record<string, unknown> = { autoSync: !!incoming.autoSync };
  for (const t of TOGGLES[provider]) next[t.key] = !!incoming[t.key];
  for (const f of FIELDS[provider]) {
    const v = typeof incoming[f.key] === "string" ? String(incoming[f.key]).trim() : "";
    if (f.secret) next[f.key] = v ? encrypt(v) : prev[f.key] || "";
    else next[f.key] = v;
  }
  return next;
}
/** Config safe to send to the browser: secrets replaced by "••••last4". */
export function publicConfig(provider: Provider, stored: any) {
  const c = parseCfg(stored); const out: Record<string, unknown> = { autoSync: !!c.autoSync };
  for (const t of TOGGLES[provider]) out[t.key] = !!c[t.key];
  for (const f of FIELDS[provider]) {
    if (f.secret) { let plain = ""; try { plain = c[f.key] ? decrypt(c[f.key]) : ""; } catch { plain = ""; } out[f.key] = plain ? `••••${plain.slice(-4)}` : ""; }
    else out[f.key] = c[f.key] || "";
  }
  return out;
}
function secrets(provider: Provider, stored: any): Record<string, string> {
  const c = parseCfg(stored); const out: Record<string, string> = {};
  for (const f of FIELDS[provider]) out[f.key] = f.secret ? (c[f.key] ? decrypt(c[f.key]) : "") : (c[f.key] || "");
  return out;
}
const hubspotSettings = (stored: any): HubspotSettings => { const c = parseCfg(stored); const s = secrets("HUBSPOT", stored);
  return { ...s, accessToken: s.accessToken, autoSync: !!c.autoSync, syncContacts: !!c.syncContacts, logMessages: !!c.logMessages }; };
export function missingFields(provider: Provider, stored: any): string[] {
  const s = secrets(provider, stored);
  if (provider === "SLACK") return s.webhookUrl || (s.botToken && s.channel) ? [] : ["webhook URL (or bot token + channel)"];
  return FIELDS[provider].filter(f => f.required && !s[f.key]).map(f => f.label);
}

// ---------- HTTP ----------
async function call(url: string, init: RequestInit & { json?: unknown }, provider: Provider) {
  const r = await fetch(url, { ...init, body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    headers: { "Content-Type": "application/json", Accept: "application/json", ...(init.headers || {}) }, signal: AbortSignal.timeout(15_000) });
  const text = await r.text(); let body: any = text; try { body = JSON.parse(text); } catch { /* slack webhooks return "ok" */ }
  if (!r.ok) {
    const detail = typeof body === "string" ? body.slice(0, 200) : body?.errorMessages?.join("; ") || body?.err || body?.error || JSON.stringify(body?.errors || body).slice(0, 200);
    throw new Error(`${provider.toLowerCase()}_${r.status}: ${detail}`);
  }
  if (provider === "SLACK" && body && typeof body === "object" && body.ok === false) throw new Error(`slack_error: ${body.error}`);
  return body;
}

const PRIORITY_CLICKUP: Record<string, number> = { URGENT: 1, HIGH: 2, MEDIUM: 3, LOW: 4 };
const PRIORITY_JIRA: Record<string, string> = { URGENT: "Highest", HIGH: "High", MEDIUM: "Medium", LOW: "Low" };

type TicketLike = { id: string; title: string; description?: string | null; priority?: string; status?: string; groupName?: string; messageBody?: string; senderName?: string };
const describe = (t: TicketLike) => [t.description, t.messageBody ? `WhatsApp message${t.senderName ? ` from ${t.senderName}` : ""}${t.groupName ? ` in "${t.groupName}"` : ""}:\n"${t.messageBody}"` : "", `Priority: ${t.priority || "MEDIUM"} · GroupSkope ticket ${t.id.slice(0, 8)}`].filter(Boolean).join("\n\n");

/** Push one ticket to a provider. Returns { externalId, url }. */
export async function pushTicket(provider: Exclude<Provider, "HUBSPOT">, stored: any, t: TicketLike): Promise<{ externalId: string; url: string | null }> {
  const s = secrets(provider, stored); const miss = missingFields(provider, stored);
  if (miss.length) throw new Error(`not_configured: missing ${miss.join(", ")}`);
  if (provider === "SLACK") {
    const text = `:ticket: *New ticket* (${t.priority || "MEDIUM"}) — ${t.title}\n${describe(t).replace(/\n\n/g, "\n")}`;
    if (s.webhookUrl) { await call(s.webhookUrl, { method: "POST", json: { text } }, "SLACK"); return { externalId: `slack-${t.id.slice(0, 8)}`, url: null }; }
    const r = await call("https://slack.com/api/chat.postMessage", { method: "POST", headers: { Authorization: `Bearer ${s.botToken}` }, json: { channel: s.channel, text } }, "SLACK");
    return { externalId: r.ts || `slack-${t.id.slice(0, 8)}`, url: null };
  }
  if (provider === "CLICKUP") {
    const r = await call(`https://api.clickup.com/api/v2/list/${encodeURIComponent(s.listId)}/task`, { method: "POST", headers: { Authorization: s.apiToken },
      json: { name: t.title, description: describe(t), priority: PRIORITY_CLICKUP[t.priority || "MEDIUM"] ?? 3, tags: ["groupskope"] } }, "CLICKUP");
    return { externalId: r.id, url: r.url || null };
  }
  // JIRA (Cloud REST v3 — description uses Atlassian Document Format)
  const base = s.baseUrl.replace(/\/+$/, "");
  const r = await call(`${base}/rest/api/3/issue`, { method: "POST", headers: { Authorization: "Basic " + Buffer.from(`${s.email}:${s.apiToken}`).toString("base64") },
    json: { fields: { project: { key: s.projectKey }, summary: t.title.slice(0, 250), issuetype: { name: s.issueType || "Task" }, labels: ["groupskope"],
      description: { type: "doc", version: 1, content: describe(t).split("\n\n").map(p => ({ type: "paragraph", content: [{ type: "text", text: p }] })) } } } }, "JIRA");
  return { externalId: r.key, url: `${base}/browse/${r.key}` };
}

/** Verify credentials without creating anything (Slack webhooks can only be verified by posting). */
export async function testConnection(provider: Provider, stored: any): Promise<string> {
  const s = secrets(provider, stored); const miss = missingFields(provider, stored);
  if (miss.length) throw new Error(`not_configured: missing ${miss.join(", ")}`);
  if (provider === "HUBSPOT") return testHubspot(hubspotSettings(stored));
  if (provider === "SLACK") {
    if (s.webhookUrl) { await call(s.webhookUrl, { method: "POST", json: { text: ":white_check_mark: GroupSkope is connected — new tickets will be posted here." } }, "SLACK"); return "Posted a test message to your Slack channel."; }
    const r = await call("https://slack.com/api/auth.test", { method: "POST", headers: { Authorization: `Bearer ${s.botToken}` }, json: {} }, "SLACK");
    return `Connected to Slack workspace “${r.team}” as ${r.user}.`;
  }
  if (provider === "CLICKUP") {
    const r = await call(`https://api.clickup.com/api/v2/list/${encodeURIComponent(s.listId)}`, { method: "GET", headers: { Authorization: s.apiToken } }, "CLICKUP");
    return `Connected — tasks will go to ClickUp list “${r.name}”.`;
  }
  const base = s.baseUrl.replace(/\/+$/, "");
  const me = await call(`${base}/rest/api/3/myself`, { method: "GET", headers: { Authorization: "Basic " + Buffer.from(`${s.email}:${s.apiToken}`).toString("base64") } }, "JIRA");
  await call(`${base}/rest/api/3/project/${encodeURIComponent(s.projectKey)}`, { method: "GET", headers: { Authorization: "Basic " + Buffer.from(`${s.email}:${s.apiToken}`).toString("base64") } }, "JIRA");
  return `Connected to Jira as ${me.displayName}; project ${s.projectKey} found.`;
}

/** Load ticket + context and push it to one provider; records the link on the ticket. */
export async function syncTicket(organizationId: string, provider: Provider, ticketId: string) {
  const cfg = await db("integration_configs").where({ organization_id: organizationId, provider }).first();
  if (!cfg?.enabled) throw new Error(`${provider} integration is not enabled`);
  if (provider === "HUBSPOT") { // create or update (HubSpot keeps one ticket per GroupSkope ticket)
    const miss = missingFields(provider, cfg.config); if (miss.length) throw new Error(`not_configured: missing ${miss.join(", ")}`);
    const { externalId, url } = await withHubspotLock(organizationId, () => upsertTicket(organizationId, hubspotSettings(cfg.config), ticketId, describe));
    await recordTicketLink(organizationId, ticketId, externalId, url);
    return db("tickets").where({ id: ticketId, organization_id: organizationId }).first();
  }
  const t = await db("tickets").where({ "tickets.id": ticketId, "tickets.organization_id": organizationId })
    // Joins scoped to the ticket's workspace: never send another workspace's message to Slack / ClickUp / Jira.
    .leftJoin("messages", function () { this.on("tickets.message_id", "messages.id").andOn("messages.organization_id", "tickets.organization_id"); })
    .leftJoin("wa_groups", function () { this.on("messages.group_id", "wa_groups.id").andOn("wa_groups.organization_id", "tickets.organization_id"); })
    .select("tickets.*", "messages.body as message_body", "messages.sender_name", "wa_groups.name as group_name").first();
  if (!t) throw new Error("ticket not found");
  const { externalId, url } = await pushTicket(provider, cfg.config, { id: t.id, title: t.title, description: t.description, priority: t.priority,
    messageBody: t.message_body, senderName: t.sender_name, groupName: t.group_name });
  // Keep one link per provider (re-sending replaces that provider's entry); external_* holds the latest for older UIs.
  const links = (Array.isArray(t.external_links) ? t.external_links : []).filter((l: any) => l.provider !== provider);
  links.push({ provider, id: externalId, url, at: new Date().toISOString() });
  await db("tickets").where({ id: t.id }).update({ external_provider: provider, external_id: externalId, external_url: url, external_links: JSON.stringify(links), updated_at: new Date() });
  return db("tickets").where({ id: t.id }).first();
}

/** Send a newly created ticket to every enabled integration with auto-sync on. Best-effort; returns per-provider results. */
export async function autoSyncTicket(organizationId: string, ticketId: string) {
  const cfgs = await db("integration_configs").where({ organization_id: organizationId, enabled: true });
  const results: Record<string, string> = {};
  for (const c of cfgs) {
    if (!parseCfg(c.config).autoSync) continue;
    try { await syncTicket(organizationId, c.provider, ticketId); results[c.provider] = "ok"; }
    catch (e: any) { results[c.provider] = String(e?.message || e); console.error(`[integrations] auto-sync ${c.provider} failed:`, e?.message || e); }
  }
  return results;
}

/** Sync one workspace's HubSpot now ("Sync now" button). */
export async function syncHubspotNow(organizationId: string) {
  const cfg = await db("integration_configs").where({ organization_id: organizationId, provider: "HUBSPOT" }).first();
  if (!cfg?.enabled) throw new Error("Turn HubSpot on first.");
  const miss = missingFields("HUBSPOT", cfg.config); if (miss.length) throw new Error(`Fill in: ${miss.join(", ")}`);
  return runHubspotSync(cfg, hubspotSettings(cfg.config), describe);
}

let hubspotWorker = false;
/** Background HubSpot sync for every workspace that turned it on (Pro). Started with the other background jobs. */
export function startHubspotWorker(everyMs = 3 * 60_000) {
  if (hubspotWorker) return; hubspotWorker = true;
  let running = false;
  const tick = async () => {
    if (running) return; running = true;
    try {
      const cfgs = await db("integration_configs").where({ provider: "HUBSPOT", enabled: true });
      const { getEntitlements } = await import("../access");
      for (const c of cfgs) {
        if (missingFields("HUBSPOT", c.config).length) continue;
        if (!(await getEntitlements(c.organization_id)).features.includes("integrations")) continue;
        await runHubspotSync(c, hubspotSettings(c.config), describe).catch(e => console.error(`[hubspot] ${String(c.organization_id).slice(0, 8)}:`, e?.message || e));
      }
    } catch (e: any) { console.error("[hubspot] worker:", e?.message || e); } finally { running = false; }
  };
  setInterval(tick, everyMs).unref(); setTimeout(tick, 30_000).unref();
}
