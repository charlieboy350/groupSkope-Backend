import { Router } from "express"; import { db, newId } from "../lib/db"; import { requireAuth, AuthRequest, requireCanSend } from "../middleware/auth";
import { processCampaign, sendNow } from "../services/campaignProcessor";
import { getEntitlements, campaignLimitBlock } from "../services/access";
import { readUpload, uploadedMedia, extOf, MAX_MEDIA_BYTES } from "../services/sendMessage";
import { putFile } from "../lib/storage";
import { REPEATS, Repeat, validTz, pendingRun, resumeRun } from "../services/campaignRepeat";
import { activity } from "../services/activity";
const groupsWord = (n: number) => `${n} group${n === 1 ? "" : "s"}`;
export const campaignsRouter = Router(); campaignsRouter.use(requireAuth);
campaignsRouter.get("/", async (req: AuthRequest, res) => {
  const rows = await db("campaigns").where({ organization_id: req.user!.organizationId }).orderBy("created_at", "desc");
  for (const c of rows) c.deliveries = await db("campaign_deliveries").where({ campaign_id: c.id })
    .leftJoin("wa_groups", "campaign_deliveries.group_id", "wa_groups.id").select("campaign_deliveries.*", "wa_groups.name as group_name");
  res.json(rows);
});
/** Attach a photo, video or document to a campaign before creating it: raw file body, ?name=… (same as sending a file in Chats). */
campaignsRouter.post("/media", requireCanSend, readUpload, async (req: AuthRequest, res) => {
  const m = uploadedMedia(req); const orgId = req.user!.organizationId;
  if (!m.data.length) return res.status(400).json({ error: "That file is empty." });
  if (m.data.length > MAX_MEDIA_BYTES) return res.status(413).json({ error: "Files can be up to 16 MB." });
  if (m.kind === "audio") return res.status(400).json({ error: "Audio can't carry a caption — attach a photo, video or document." });
  try {
    const ref = await putFile(`campaigns/${orgId}/${newId()}.${extOf(m.mime, m.fileName)}`, m.data, m.mime);
    res.status(201).json({ ref, type: m.kind, mime: m.mime, name: m.fileName || null, size: m.data.length });
  } catch (e: any) { res.status(502).json({ error: "Couldn't save the file — try again.", detail: String(e?.message || e).slice(0, 200) }); }
});
campaignsRouter.post("/", requireCanSend, async (req: AuthRequest, res) => {
  const { title, groupIds, scheduledAt, throttlePerMinute } = req.body ?? {};
  const body = String(req.body?.body || "").trim(); const media = req.body?.media || null;
  // A file uploaded by this workspace (see POST /media); the message becomes its caption.
  if (media && !(typeof media.ref === "string" && media.ref.includes(`/campaigns/${req.user!.organizationId}/`) && ["image", "video", "document"].includes(media.type)))
    return res.status(400).json({ error: "Attach the file again." });
  if (!title || (!body && !media) || !Array.isArray(groupIds) || !groupIds.length) return res.status(400).json({ error: "title, a message or a file, and groupIds[] required" });
  if (media && body.length > 1024) return res.status(400).json({ error: "With a file attached, the message is its caption — up to 1024 characters." });
  const ids = [...new Set(groupIds.map(String))];
  const own = await db("wa_groups").where({ organization_id: req.user!.organizationId, kind: "group", selected: true }).whereNull("left_at").whereIn("id", ids).pluck("id");
  if (own.length !== ids.length) return res.status(400).json({ error: "invalid_groups", detail: "Pick only selected groups of this workspace." });
  // Repeat: daily / weekly / monthly from the scheduled time, optionally until an end date.
  const repeat: Repeat = REPEATS.includes(req.body?.repeat) ? req.body.repeat : "none";
  if (repeat !== "none" && !scheduledAt) return res.status(400).json({ error: "Pick a date and time for the first send of a repeating campaign." });
  const until = repeat !== "none" && req.body?.repeatUntil ? new Date(req.body.repeatUntil) : null;
  if (until && isNaN(+until)) return res.status(400).json({ error: "invalid repeatUntil" });
  if (until && scheduledAt && +until < +new Date(scheduledAt)) return res.status(400).json({ error: "The end date is before the first send." });
  // Free trial: a few campaigns only (a repeating series counts once).
  const ent = await getEntitlements(req.user!.organizationId);
  if (ent.maxCampaigns !== null) {
    const used = Number((await db("campaigns").where({ organization_id: req.user!.organizationId })
      .where(q => q.whereNull("series_id").orWhereRaw("series_id = id")).count("* as c").first())?.c || 0);
    if (used >= ent.maxCampaigns) return res.status(402).json(campaignLimitBlock(ent));
  }
  const when = scheduledAt ? new Date(scheduledAt) : null;
  if (when && isNaN(+when)) return res.status(400).json({ error: "invalid scheduledAt" });
  if (when && +when < Date.now() - 60_000) return res.status(400).json({ error: "scheduled time is in the past" });
  const id = newId();
  const c = { id, organization_id: req.user!.organizationId, created_by_id: req.user!.id, title, body,
    scheduled_at: when, status: when ? "SCHEDULED" : "DRAFT", throttle_per_minute: throttlePerMinute || 20,
    repeat, repeat_until: until, repeat_tz: repeat !== "none" ? (validTz(req.body?.timeZone) ? req.body.timeZone : "UTC") : null,
    series_id: repeat !== "none" ? id : null,
    ...(media ? { media_path: media.ref, media_type: media.type, media_mime: String(media.mime || "application/octet-stream").slice(0, 120), media_name: media.name ? String(media.name).slice(0, 120) : null } : {}) };
  await db.transaction(async trx => { await trx("campaigns").insert(c);
    await trx("campaign_deliveries").insert(ids.map((groupId: string) => ({ id: newId(), campaign_id: c.id, group_id: groupId }))); });
  if (!scheduledAt && process.env.WHATSAPP_PROVIDER !== "disabled") processCampaign(c.id).catch(() => {}); // send-now: in-process queue (server only)
  activity(req.user!.organizationId, when ? (repeat !== "none" ? "campaign.repeating" : "campaign.scheduled") : "campaign.sending",
    when ? `“${title}” ${repeat !== "none" ? `set to repeat ${repeat}` : "scheduled"} for ${groupsWord(ids.length)}` : `“${title}” sending to ${groupsWord(ids.length)}`,
    { actorId: req.user!.id, refType: "campaign", refId: id, data: { scheduledAt: when, repeat } });
  res.status(201).json(c);
});
campaignsRouter.post("/:id/send", requireCanSend, async (req: AuthRequest, res) => {
  const c = await db("campaigns").where({ id: req.params.id, organization_id: req.user!.organizationId }).first();
  if (!c) return res.status(404).json({ error: "not_found" });
  if (c.status === "CANCELLED") return res.status(409).json({ error: "This campaign was cancelled — create a new one to send it." });
  if (process.env.WHATSAPP_PROVIDER === "disabled") return res.status(409).json({ error: "not_connected_yet", detail: "Campaigns are sent by the server — not from local live mode." });
  sendNow(c.id).catch(() => {}); activity(c.organization_id, "campaign.resent", `“${c.title}” sent now`, { actorId: req.user!.id, refType: "campaign", refId: c.id });
  res.status(202).json({ queued: true });
});

/** Pause a repeating series (its next run waits until resumed). */
campaignsRouter.post("/:id/pause", requireCanSend, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const c = await db("campaigns").where({ id: req.params.id, organization_id: orgId }).first();
  if (!c?.series_id) return res.status(404).json({ error: "not_found" });
  const run = await pendingRun(orgId, c.series_id);
  if (!run || run.status !== "SCHEDULED") return res.status(409).json({ error: "This series has no upcoming run to pause." });
  await db("campaigns").where({ id: run.id, status: "SCHEDULED" }).update({ status: "PAUSED", updated_at: new Date() });
  activity(orgId, "campaign.paused", `“${c.title}” paused`, { actorId: req.user!.id, refType: "campaign", refId: run.id });
  res.json({ paused: true, id: run.id });
});
/** Resume a paused series: the next run is the first slot after now. */
campaignsRouter.post("/:id/resume", requireCanSend, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const c = await db("campaigns").where({ id: req.params.id, organization_id: orgId }).first();
  if (!c?.series_id) return res.status(404).json({ error: "not_found" });
  const run = await pendingRun(orgId, c.series_id);
  if (!run || run.status !== "PAUSED") return res.status(409).json({ error: "This series isn't paused." });
  const next = await resumeRun(run);
  activity(orgId, "campaign.resumed", `“${c.title}” resumed`, { actorId: req.user!.id, refType: "campaign", refId: run.id });
  res.json({ resumed: !!next, nextRunAt: next, ended: !next });
});
/** Cancel a scheduled campaign, or stop a repeating series (no more runs; past runs are kept). */
campaignsRouter.post("/:id/cancel", requireCanSend, async (req: AuthRequest, res) => {
  const orgId = req.user!.organizationId;
  const c = await db("campaigns").where({ id: req.params.id, organization_id: orgId }).first();
  if (!c) return res.status(404).json({ error: "not_found" });
  const q = db("campaigns").where({ organization_id: orgId }).whereIn("status", ["SCHEDULED", "PAUSED"]);
  const n = await (c.series_id ? q.where({ series_id: c.series_id }) : q.where({ id: c.id })).update({ status: "CANCELLED", updated_at: new Date() });
  if (!n) return res.status(409).json({ error: "Nothing scheduled to cancel." });
  activity(orgId, c.series_id ? "campaign.stopped" : "campaign.cancelled", `“${c.title}” ${c.series_id ? "stopped (no more runs)" : "cancelled"}`, { actorId: req.user!.id, refType: "campaign", refId: c.id });
  res.json({ cancelled: n });
});
