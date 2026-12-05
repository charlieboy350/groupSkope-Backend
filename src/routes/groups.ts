import { Router, Response } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireCanSend } from "../middleware/auth";
import { getEntitlements, groupLimitBlock } from "../services/access";
import { getWhatsAppProvider } from "../services/whatsapp";
import { parsePhones } from "../services/whatsapp/groupUtils";
import { emitEvent } from "../services/webhooks";
import { syncGroupMembers } from "../services/contacts";
import { activity } from "../services/activity";
import type { GroupInfo, GroupSetting, ParticipantAction } from "../services/whatsapp/types";
export const groupsRouter = Router(); groupsRouter.use(requireAuth);
// Normalise snake_case rows to the DTO the web app uses.
export const groupDTO = (g: any) => ({ ...g, waGroupId: g.wa_group_id, participantCount: g.participant_count, connectionId: g.connection_id, myRole: g.my_role || null,
  number: g.number_id ? { id: g.number_id, label: g.number_label || null, phoneNumber: g.number_phone || null } : undefined });
/** Groups of every linked number (or one: ?connectionId=…), each tagged with its number. Removed numbers' groups and groups we left are hidden. */
groupsRouter.get("/", async (req: AuthRequest, res) => {
  let q = db("wa_groups").join("whatsapp_connections as c", "wa_groups.connection_id", "c.id")
    .where({ "wa_groups.organization_id": req.user!.organizationId }).whereNot("c.status", "DISCONNECTED").whereNull("wa_groups.left_at")
    .select("wa_groups.*", "c.id as number_id", "c.label as number_label", "c.phone_number as number_phone").orderBy("wa_groups.name");
  if (req.query.connectionId) q = q.where("wa_groups.connection_id", String(req.query.connectionId));
  if (req.query.include !== "direct") q = q.where("wa_groups.kind", "group"); // the inbox also lists 1:1 chats
  if (req.query.selected === "true" || req.query.selected === "1") q = q.where("wa_groups.selected", true); // public API: only the managed ones
  res.json((await q).map(groupDTO));
});
/** Trial workspaces may only have TRIAL_MAX_GROUPS selected groups. */
async function canSelectAnother(orgId: string) {
  const ent = await getEntitlements(orgId);
  if (ent.maxGroups === null) return { ok: true, ent };
  const n = Number((await db("wa_groups").where({ organization_id: orgId, selected: true, kind: "group" }).whereNull("left_at").count<{ c: string }[]>("id as c"))[0].c);
  return { ok: n < ent.maxGroups, ent };
}
groupsRouter.patch("/:id/select", canManage, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  if (req.body?.selected) {
    const g = await db("wa_groups").where({ id: req.params.id, organization_id: orgId, kind: "group" }).first();
    const { ok, ent } = await canSelectAnother(orgId);
    if (g && !g.selected && !ok) return res.status(402).json(groupLimitBlock(ent));
  }
  const n = await db("wa_groups").where({ id: req.params.id, organization_id: orgId, kind: "group" }).update({ selected: !!req.body?.selected, updated_at: new Date() });
  if (!n) return res.status(404).json({ error: "group_not_found" });
  const saved = await db("wa_groups").where({ id: req.params.id, organization_id: orgId }).first();
  activity(orgId, saved.selected ? "group.selected" : "group.unselected", `Group “${saved.name}” ${saved.selected ? "added to" : "removed from"} the inbox`, { actorId: req.user!.id, refType: "group", refId: saved.id });
  res.json(groupDTO(saved)); // only selected groups feed inbox/campaigns
});

// ── Group management (create, members, admins, invite links, settings) ─────
// Changes go to WhatsApp through the number that's in the group; that number must be a group admin.
// Owners and admins of the workspace can manage groups; agents can view them.

const CLIENT_ERRORS: Record<string, number> = { not_connected_yet: 409, invalid_phone: 400, not_admin: 403, group_not_found: 404, not_ready: 409 };
const providerError = (res: Response, e: any) => {
  const msg = String(e?.message || e); const prefix = msg.split(":")[0];
  const code = prefix in CLIENT_ERRORS ? prefix : "whatsapp_provider_error";
  res.status(CLIENT_ERRORS[code] || 502).json({ code, error: code === "whatsapp_provider_error" ? `WhatsApp: ${msg}` : msg.slice(prefix.length + 1).trim() || msg });
};
/** Groups are managed only by the workspace owner (who created the account) — never by invited teammates. */
function canManage(req: AuthRequest, res: Response, next: () => void) {
  return ["OWNER", "PLATFORM_ADMIN"].includes(req.user!.role) ? next() : res.status(403).json({ code: "owner_only", error: "Only the workspace owner can manage groups." });
}
const MAX_PHONES = 256; // WhatsApp's own group size limit is 1024; keep one request sane.
const DISAPPEARING = [0, 86400, 604800, 7776000]; // off, 24 h, 7 days, 90 days

/** The group row plus its number, only if that number is still linked. */
async function findGroup(orgId: string, id: string) {
  return db("wa_groups").join("whatsapp_connections as c", "wa_groups.connection_id", "c.id")
    .where({ "wa_groups.id": id, "wa_groups.organization_id": orgId, "wa_groups.kind": "group" }).whereNull("wa_groups.left_at").whereNot("c.status", "DISCONNECTED")
    .select("wa_groups.*", "c.status as number_status").first();
}
/** Keep our copy of the name / member count in step with WhatsApp. */
const syncRow = async (id: string, info: GroupInfo) => {
  const g = await db("wa_groups").where({ id }).update({ name: info.name, description: info.description, participant_count: info.members.length, updated_at: new Date() }).returning("organization_id");
  const orgId = (g[0] as any)?.organization_id; if (orgId) await syncGroupMembers(orgId, id, info.members).catch(() => {}); // keep the contacts directory current
};
/** Express 4 doesn't catch async errors: every handler goes through this. */
const wrap = (fn: (req: AuthRequest, res: Response, g: any) => Promise<any>) => async (req: AuthRequest, res: Response) => {
  const g = await findGroup(req.user!.organizationId, req.params.id).catch(() => null);
  if (!g) return res.status(404).json({ code: "group_not_found", error: "Group not found, or its WhatsApp number was removed." });
  try { await fn(req, res, g); } catch (e) { providerError(res, e); }
};

/** Live details from WhatsApp: description, settings, members and their roles. */
groupsRouter.get("/:id/info", canManage, wrap(async (req, res, g) => {
  const info = await getWhatsAppProvider().getGroupInfo(req.user!.organizationId, g.connection_id, g.wa_group_id);
  await syncRow(g.id, info);
  res.json({ ...info, id: g.id, connectionId: g.connection_id, selected: g.selected });
}));

/** Create a WhatsApp group on one of the workspace's numbers. Body: { connectionId, name, phones, description?, onlyAdminsSend?, onlyAdminsEdit? } */
groupsRouter.post("/", canManage, requireCanSend, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const name = String(req.body?.name || "").trim(); const phones = parsePhones(req.body?.phones);
  if (!name || name.length > 100) return res.status(400).json({ code: "invalid_name", error: "Give the group a name (up to 100 characters)." });
  if (!phones.length) return res.status(400).json({ code: "invalid_phone", error: "Add at least one member's phone number — WhatsApp needs one to create a group." });
  if (phones.length > MAX_PHONES) return res.status(400).json({ code: "too_many", error: `Add up to ${MAX_PHONES} numbers at a time.` });
  const conn = await db("whatsapp_connections").where({ id: req.body?.connectionId, organization_id: orgId, status: "CONNECTED" }).first();
  if (!conn) return res.status(404).json({ code: "number_not_found", error: "Pick a connected WhatsApp number to create the group from." });
  const wa = getWhatsAppProvider();
  try {
    const { info, results } = await wa.createGroup(orgId, conn.id, name, phones);
    const warnings: string[] = [];
    const extra = async (label: string, fn: () => Promise<unknown>) => { try { await fn(); } catch (e: any) { warnings.push(`${label}: ${String(e?.message || e).replace(/^\w+:\s*/, "")}`); } };
    const description = String(req.body?.description || "").trim().slice(0, 2048);
    if (description) await extra("Description", () => wa.updateGroupDescription(orgId, conn.id, info.waGroupId, description));
    if (req.body?.onlyAdminsSend) await extra("Only admins can send", () => wa.updateGroupSetting(orgId, conn.id, info.waGroupId, "announcement"));
    if (req.body?.onlyAdminsEdit) await extra("Only admins can edit info", () => wa.updateGroupSetting(orgId, conn.id, info.waGroupId, "locked"));
    const { ok: selectable } = await canSelectAnother(orgId);
    const id = newId();
    await db("wa_groups").insert({ id, organization_id: orgId, connection_id: conn.id, wa_group_id: info.waGroupId, name: info.name,
      description: description || null, participant_count: info.members.length, selected: selectable })
      .onConflict(["connection_id", "wa_group_id"]).merge({ name: info.name, participant_count: info.members.length, left_at: null, updated_at: new Date() });
    const row = await db("wa_groups").where({ connection_id: conn.id, wa_group_id: info.waGroupId }).first();
    if ("my_role" in row) await db("wa_groups").where({ id: row.id }).update({ my_role: "creator" }); // made here, so this number created it
    await syncGroupMembers(orgId, row.id, info.members).catch(() => {});
    let inviteLink: string | null = null;
    if (results.some(r => !r.ok)) inviteLink = await wa.getInviteLink(orgId, conn.id, info.waGroupId).catch(() => null); // for people who couldn't be added
    emitEvent(orgId, "group.created", { group: { id: row.id, name: row.name, waGroupId: row.wa_group_id, numberId: conn.id, participantCount: row.participant_count },
      members: results, source: (req as any).apiKey ? "api" : "app" });
    res.status(201).json({ group: groupDTO(row), results, inviteLink, warnings, selected: selectable });
  } catch (e) { providerError(res, e); }
});

/** Add / remove / make admin / remove admin, for a pasted list of numbers. Body: { action, phones } */
groupsRouter.post("/:id/participants", canManage, requireCanSend, wrap(async (req, res, g) => {
  const action = String(req.body?.action) as ParticipantAction;
  if (!["add", "remove", "promote", "demote"].includes(action)) return res.status(400).json({ code: "invalid_action", error: "action must be add, remove, promote or demote." });
  const phones = parsePhones(req.body?.phones);
  if (!phones.length) return res.status(400).json({ code: "invalid_phone", error: "Enter at least one phone number." });
  if (phones.length > MAX_PHONES) return res.status(400).json({ code: "too_many", error: `Up to ${MAX_PHONES} numbers at a time.` });
  const wa = getWhatsAppProvider(); const orgId = req.user!.organizationId;
  const results = await wa.updateParticipants(orgId, g.connection_id, g.wa_group_id, phones, action);
  const info = await wa.getGroupInfo(orgId, g.connection_id, g.wa_group_id).catch(() => null);
  if (info) await syncRow(g.id, info);
  let inviteLink: string | null = null;
  if (action === "add" && results.some(r => !r.ok && ["403", "408"].includes(r.status))) inviteLink = await wa.getInviteLink(orgId, g.connection_id, g.wa_group_id).catch(() => null);
  res.json({ results, inviteLink, participantCount: info?.members.length ?? g.participant_count });
}));

/** Name, description and settings. Body: any of { name, description, onlyAdminsSend, onlyAdminsEdit, membersCanAdd, joinApproval, disappearingSeconds } */
groupsRouter.patch("/:id/settings", canManage, requireCanSend, wrap(async (req, res, g) => {
  const b = req.body ?? {}; const wa = getWhatsAppProvider(); const orgId = req.user!.organizationId; const c = g.connection_id, j = g.wa_group_id;
  if (b.name !== undefined) { const n = String(b.name).trim(); if (!n || n.length > 100) return res.status(400).json({ code: "invalid_name", error: "Name must be 1–100 characters." }); }
  if (b.disappearingSeconds !== undefined && !DISAPPEARING.includes(Number(b.disappearingSeconds)))
    return res.status(400).json({ code: "invalid_setting", error: "Disappearing messages: off, 24 hours, 7 days or 90 days." });
  if (b.name !== undefined) await wa.updateGroupName(orgId, c, j, String(b.name).trim());
  if (b.description !== undefined) await wa.updateGroupDescription(orgId, c, j, String(b.description).trim().slice(0, 2048));
  const flag = async (v: unknown, on: GroupSetting, off: GroupSetting) => { if (typeof v === "boolean") await wa.updateGroupSetting(orgId, c, j, v ? on : off); };
  await flag(b.onlyAdminsSend, "announcement", "not_announcement");
  await flag(b.onlyAdminsEdit, "locked", "unlocked");
  await flag(b.membersCanAdd, "all_member_add", "admin_add");
  await flag(b.joinApproval, "approval_on", "approval_off");
  if (b.disappearingSeconds !== undefined) await wa.setDisappearing(orgId, c, j, Number(b.disappearingSeconds));
  const info = await wa.getGroupInfo(orgId, c, j);
  await syncRow(g.id, info);
  res.json({ ...info, id: g.id, connectionId: c, selected: g.selected });
}));

/** Current invite link (the number must be an admin). */
groupsRouter.get("/:id/invite-link", canManage, wrap(async (req, res, g) => {
  res.json({ inviteLink: await getWhatsAppProvider().getInviteLink(req.user!.organizationId, g.connection_id, g.wa_group_id) });
}));
/** Reset the invite link: the old one stops working. */
groupsRouter.post("/:id/invite-link/revoke", canManage, wrap(async (req, res, g) => {
  res.json({ inviteLink: await getWhatsAppProvider().revokeInviteLink(req.user!.organizationId, g.connection_id, g.wa_group_id) });
}));

/** The number leaves the group. Kept in the database (hidden) so its messages, tickets and campaign history stay. */
groupsRouter.post("/:id/leave", canManage, wrap(async (req, res, g) => {
  await getWhatsAppProvider().leaveGroup(req.user!.organizationId, g.connection_id, g.wa_group_id);
  await db("wa_groups").where({ id: g.id }).update({ left_at: new Date(), selected: false, updated_at: new Date() });
  res.json({ ok: true });
}));
