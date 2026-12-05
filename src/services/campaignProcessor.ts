import { db, newId } from "../lib/db";
import { getWhatsAppProvider } from "./whatsapp";
import { renderTemplate } from "../shared";
import { getEntitlements } from "./access";
import { readFile } from "../lib/storage";
import type { OutMedia } from "./whatsapp/types";
import { queueNextRun } from "./campaignRepeat";
import { activity } from "./activity";
import { emitEvent } from "./webhooks";
import { publicCampaign } from "./publicDTO";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** A scheduled campaign more than this late (e.g. the API was down) is marked MISSED instead of posting late. */
const SCHEDULE_GRACE_MS = 10 * 60_000;

/**
 * In-process campaign worker (swap for BullMQ/SQS at scale).
 * - Sends only to SELECTED groups, throttled to campaign.throttle_per_minute (anti-ban).
 * - Renders {{group}} / {{name}} (group name) and {{business}} (company name) per group.
 * - Records every sent message in the inbox as OUTBOUND from the company.
 * - Claims the campaign atomically so a double click / scheduler tick can't send it twice.
 */
export async function processCampaign(campaignId: string) {
  if (getWhatsAppProvider().name === "disabled") throw new Error("not_connected_yet: campaigns are sent by the server, not local live mode");
  { const c0 = await db("campaigns").where({ id: campaignId }).first();
    if (c0 && !(await getEntitlements(c0.organization_id)).canSend) {
      // A repeating series pauses instead of failing, so it can be resumed after choosing a plan.
      if (c0.series_id && c0.repeat !== "none" && c0.status === "SCHEDULED") {
        await db("campaigns").where({ id: campaignId }).update({ status: "PAUSED", updated_at: new Date() }); return;
      }
      await db("campaign_deliveries").where({ campaign_id: campaignId, status: "QUEUED" }).update({ status: "FAILED", error: "Free trial ended — choose a plan to send", updated_at: new Date() });
      await db("campaigns").where({ id: campaignId }).update({ status: "FAILED", updated_at: new Date() });
      return;
    } }
  const claimed = await db("campaigns").where({ id: campaignId }).whereNot({ status: "SENDING" })
    .update({ status: "SENDING", updated_at: new Date() });
  if (!claimed) return; // already being sent
  const campaign = await db("campaigns").where({ id: campaignId }).first(); if (!campaign) return;
  // Repeating series: line up the next run now, so it exists even if this send takes a while or fails.
  await queueNextRun(campaign).catch(e => console.error("[campaigns] couldn't queue next run", e));
  const org = await db("organizations").where({ id: campaign.organization_id }).first();
  const provider = getWhatsAppProvider();
  const perMinute = Math.max(1, campaign.throttle_per_minute || 20);
  const delay = provider.name === "mock" ? 250 : Math.round(60_000 / perMinute); // real numbers: honour the throttle
  const deliveries = await db("campaign_deliveries").where({ campaign_id: campaignId, status: "QUEUED" });
  // Attached file: read once from storage, sent to every group with the message as caption.
  let media: OutMedia | null = null;
  if (campaign.media_path) {
    try { media = { kind: campaign.media_type, data: await readFile(campaign.media_path), mime: campaign.media_mime, fileName: campaign.media_name }; }
    catch (e: any) {
      await db("campaign_deliveries").where({ campaign_id: campaignId, status: "QUEUED" }).update({ status: "FAILED", error: "The attached file couldn't be read — attach it again", updated_at: new Date() });
      await db("campaigns").where({ id: campaignId }).update({ status: "FAILED", updated_at: new Date() }); return;
    }
  }
  const mediaLabel = media ? (media.kind === "document" && media.fileName ? `[Document: ${media.fileName}]` : media.kind === "video" ? "[Video]" : "[Image]") : "";
  let sent = 0, failed = 0;
  for (const [i, d] of deliveries.entries()) {
    try {
      const group = await db("wa_groups").where({ id: d.group_id }).first();
      if (!group?.selected) { await db("campaign_deliveries").where({ id: d.id }).update({ status: "SKIPPED", error: "group not selected", updated_at: new Date() }); continue; }
      await db("campaign_deliveries").where({ id: d.id }).update({ status: "SENDING", updated_at: new Date() });
      const body = renderTemplate(campaign.body, { group: group.name, name: group.name, business: org?.name || "" });
      const { waMessageId } = await provider.sendToGroup(campaign.organization_id, group.connection_id, group.wa_group_id, body, media ? { media } : undefined);
      await db("campaign_deliveries").where({ id: d.id }).update({ status: "SENT", sent_at: new Date(), error: null, updated_at: new Date() });
      await db("messages").insert({ id: newId(), organization_id: campaign.organization_id, group_id: group.id, direction: "OUTBOUND", is_group: true,
        body: body || mediaLabel, sender_name: org?.name || "Business", wa_message_id: waMessageId || null, labels: ["campaign"],
        ...(media ? { media_type: media.kind, media_mime: media.mime, media_name: media.fileName || null, media_path: campaign.media_path } : {}) });
      sent++;
    } catch (e: any) {
      failed++;
      await db("campaign_deliveries").where({ id: d.id }).update({ status: "FAILED", error: String(e?.message || e).slice(0, 500), updated_at: new Date() });
    }
    if (i < deliveries.length - 1) await sleep(delay);
  }
  await db("campaigns").where({ id: campaignId }).update({ status: sent === 0 && failed > 0 ? "FAILED" : "SENT", updated_at: new Date() });
  const done = await db("campaigns").where({ id: campaignId }).first();
  if (done && sent + failed > 0) emitEvent(done.organization_id, "campaign.sent", { campaign: publicCampaign(done), sent, failed });
  if (done && sent + failed > 0) activity(done.organization_id, sent === 0 ? "campaign.failed" : "campaign.sent",
    `“${done.title}” ${sent === 0 ? "failed" : "sent"}: ${sent} delivered${failed ? `, ${failed} failed` : ""}`, { refType: "campaign", refId: campaignId, data: { sent, failed } });
}

/** Re-queue failed deliveries and send again (also used for "Send now" on drafts / missed / scheduled campaigns). */
export async function sendNow(campaignId: string) {
  await db("campaign_deliveries").where({ campaign_id: campaignId, status: "FAILED" }).update({ status: "QUEUED", error: null, updated_at: new Date() });
  await processCampaign(campaignId);
}

/** Polls for due SCHEDULED campaigns. Started once on API boot. */
export function startCampaignScheduler(everyMs = 20_000) {
  const tick = async () => {
    try {
      const due = await db("campaigns").where({ status: "SCHEDULED" }).where("scheduled_at", "<=", new Date());
      for (const c of due) {
        if (Date.now() - new Date(c.scheduled_at).getTime() > SCHEDULE_GRACE_MS) {
          await db("campaigns").where({ id: c.id, status: "SCHEDULED" }).update({ status: "MISSED", updated_at: new Date() });
          await queueNextRun(c).catch(e => console.error("[campaigns] couldn't queue next run", e)); // a repeating series keeps going
          console.log(`[campaigns] "${c.title}" missed its schedule (${new Date(c.scheduled_at).toISOString()}) — not sent; use Send now`);
          continue;
        }
        console.log(`[campaigns] sending scheduled "${c.title}"`);
        processCampaign(c.id).catch(e => console.error("[campaigns] failed", e));
      }
    } catch (e) { console.error("[campaigns] scheduler tick failed", e); }
  };
  tick(); return setInterval(tick, everyMs);
}
