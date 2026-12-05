// express-async-errors: async route errors reach the error middleware (500) instead of hanging the request.
// loadEnv must be first: it reads backend/.env (one file, same on the Mac and the server).
import "./lib/loadEnv"; import "express-async-errors"; import express from "express"; import cors from "cors";
import { authRouter } from "./routes/auth"; import { orgRouter } from "./routes/organizations";
import { whatsappRouter } from "./routes/whatsapp"; import { groupsRouter } from "./routes/groups";
import { messagesRouter } from "./routes/messages"; import { campaignsRouter } from "./routes/campaigns";
import { ticketsRouter } from "./routes/tickets"; import { automationsRouter } from "./routes/automations";
import { integrationsRouter } from "./routes/integrations"; import { billingRouter, paypalWebhook } from "./routes/billing";
import { adminRouter } from "./routes/admin"; import { developerRouter } from "./routes/developer"; import { v1Router } from "./routes/v1"; import { startWebhookWorker } from "./services/webhooks"; import { startHubspotWorker } from "./services/integrations"; import { startSlaWatcher } from "./services/tickets"; import { inboxRouter } from "./routes/inbox"; import { contactsRouter } from "./routes/contacts"; import { reportsRouter } from "./routes/reports"; import { teamRouter } from "./routes/team"; import { activityRouter } from "./routes/activity"; import { broadcastListsRouter } from "./routes/broadcastLists"; import { searchRouter } from "./routes/search"; import { callsRouter } from "./routes/calls"; import { feedbackRouter, feedbackAdminRouter } from "./routes/feedback"; import { getWhatsAppProvider } from "./services/whatsapp"; import { startCampaignScheduler } from "./services/campaignProcessor";
const app = express();
// CORS: in production set CORS_ORIGIN to your Vercel URL(s), comma-separated (e.g. https://app.groupskope.com,https://groupskope.vercel.app).
// Unset = allow any origin (local dev only).
const allowed = (process.env.CORS_ORIGIN || "").split(",").map(s => s.trim().replace(/\/+$/, "")).filter(Boolean);
app.use(cors(allowed.length ? { origin: (origin, cb) => cb(null, !origin || allowed.includes(origin)) } : {}));
app.set("trust proxy", 1); // behind Nginx on EC2
// The PayPal webhook needs the exact raw body for its signature check, so it's registered before the JSON parser.
app.post("/api/billing/paypal/webhook", express.raw({ type: "*/*", limit: "1mb" }), paypalWebhook);
app.use(express.json({ limit: "1mb" })); // profile photos arrive as small data URLs
app.get("/health", (_req, res) => res.json({ ok: true, service: "groupskope-api" }));
app.use("/api/auth", authRouter); app.use("/api/organizations", orgRouter);
app.use("/api/whatsapp", whatsappRouter); app.use("/api/groups", groupsRouter);
app.use("/api/messages", messagesRouter); app.use("/api/campaigns", campaignsRouter);
app.use("/api/tickets", ticketsRouter); app.use("/api/automations", automationsRouter);
app.use("/api/integrations", integrationsRouter); app.use("/api/billing", billingRouter);
app.use("/api/feedback", feedbackRouter); app.use("/api/admin/feedback", feedbackAdminRouter); // before /api/admin
app.use("/api/admin", adminRouter);
app.use("/api/team", teamRouter);
app.use("/api/activity", activityRouter); app.use("/api/broadcast-lists", broadcastListsRouter); app.use("/api/search", searchRouter); app.use("/api/calls", callsRouter);
app.use("/api/inbox", inboxRouter); app.use("/api/contacts", contactsRouter); app.use("/api/reports", reportsRouter);
app.use("/api/developer", developerRouter);
app.use("/api/v1", v1Router); // public API (API keys)
app.use((err: any, _req: any, res: any, _next: any) => { console.error(err); res.status(500).json({ error: "internal", detail: String(err?.message || err) }); });
// Express 4 doesn't catch rejected async handlers, and an unhandled rejection would kill the process —
// taking every linked WhatsApp session down with it. Log and keep serving instead.
process.on("unhandledRejection", (err: any) => console.error("[unhandledRejection]", err?.message || err));
process.on("uncaughtException", (err: any) => console.error("[uncaughtException]", err?.message || err));
const port = Number(process.env.PORT || 4000);
if (require.main === module) app.listen(port, () => {
  console.log(`API on http://localhost:${port}`);
  // DISABLE_BACKGROUND_JOBS=1 (local live mode): only the EC2 server reconnects WhatsApp and sends scheduled campaigns.
  if (process.env.DISABLE_BACKGROUND_JOBS === "1") { console.log("Background jobs disabled (WhatsApp reconnect, campaign scheduler, webhook deliveries, HubSpot sync, SLA alerts)"); return; }
  startCampaignScheduler();
  startWebhookWorker();
  startHubspotWorker();
  startSlaWatcher();
  const provider: any = getWhatsAppProvider();
  if (typeof provider.restoreAllSessions === "function")
    provider.restoreAllSessions().then((n: number) => n && console.log(`WhatsApp: reconnecting ${n} linked number(s)`)).catch(() => {});
});
export default app;
