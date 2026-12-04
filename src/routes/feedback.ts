import { Router } from "express";
import { db, newId } from "../lib/db";
import { requireAuth, requireSuperAdmin, AuthRequest } from "../middleware/auth";
import { sendSafe, feedbackEmail, SUPPORT } from "../services/mailer";

export const KINDS = ["issue", "payment", "feedback"] as const;
const STATUSES = ["new", "in_progress", "resolved"] as const;
const missingTable = (e: any) => /relation "feedback" does not exist/.test(String(e?.message));

/** "Report an issue" from anywhere in the app. Saved for the superadmin portal and emailed to support. */
export const feedbackRouter = Router(); feedbackRouter.use(requireAuth);
feedbackRouter.post("/", async (req: AuthRequest, res) => {
  const u = req.user!; const b = req.body ?? {};
  const message = String(b.message || "").trim().slice(0, 4000);
  if (message.length < 5) return res.status(400).json({ error: "Tell us a little more about what happened." });
  const kind = (KINDS as readonly string[]).includes(b.kind) ? b.kind : "issue";
  const wantsCall = b.wantsCall === true;
  const phone = String(b.phone || "").trim().slice(0, 40) || null;
  if (wantsCall && (!phone || phone.replace(/\D/g, "").length < 7)) return res.status(400).json({ error: "Add a phone number so we can call you back." });
  try {
    // Keep it to a sensible number per person: 10 an hour.
    const recent = Number((await db("feedback").where({ user_id: u.id }).where("created_at", ">", new Date(Date.now() - 3600_000)).count<{ c: string }[]>("id as c"))[0].c);
    if (recent >= 10) return res.status(429).json({ error: `You've sent a lot of reports in the last hour — please call us on ${SUPPORT.phone} instead.` });
    const id = newId();
    await db("feedback").insert({ id, organization_id: u.organizationId, user_id: u.id, kind, wants_call: wantsCall, contact_phone: phone,
      area: String(b.area || "").slice(0, 40) || null, page: String(b.page || "").slice(0, 300) || null, message,
      user_agent: String(req.headers["user-agent"] || "").slice(0, 300) || null });
    const [user, org] = await Promise.all([db("users").where({ id: u.id }).first("name", "email"), db("organizations").where({ id: u.organizationId }).first("name")]);
    const ref = id.slice(0, 8).toUpperCase();
    sendSafe({ to: SUPPORT.email, ...feedbackEmail({ ref, kind, message, wantsCall, phone, area: b.area || null, page: b.page || null,
      user: user?.name || u.email, email: user?.email || u.email, company: org?.name || "" }) });
    res.status(201).json({ id, ref });
  } catch (e: any) {
    if (missingTable(e)) return res.status(503).json({ error: `Reporting isn't switched on yet — please email ${SUPPORT.email} or call ${SUPPORT.phone}.` });
    throw e;
  }
});

/** Superadmin: every report, newest first, filterable by status and kind. */
export const feedbackAdminRouter = Router(); feedbackAdminRouter.use(requireAuth, requireSuperAdmin);
feedbackAdminRouter.get("/", async (req, res) => {
  try {
    let q = db("feedback as f").leftJoin("organizations as o", "o.id", "f.organization_id").leftJoin("users as u", "u.id", "f.user_id")
      .select("f.*", "o.name as org_name", "u.name as user_name", "u.email as user_email", "u.phone as user_phone").orderBy("f.created_at", "desc").limit(300);
    if ((STATUSES as readonly string[]).includes(String(req.query.status))) q = q.where("f.status", String(req.query.status));
    else if (req.query.status === "open") q = q.whereNot("f.status", "resolved");
    if ((KINDS as readonly string[]).includes(String(req.query.kind))) q = q.where("f.kind", String(req.query.kind));
    const counts = await db("feedback").select("status", "kind").count<{ status: string; kind: string; c: string }[]>("id as c").groupBy("status", "kind");
    res.json({ data: (await q).map((f: any) => ({ id: f.id, ref: f.id.slice(0, 8).toUpperCase(), kind: f.kind, area: f.area, page: f.page, message: f.message,
      wantsCall: f.wants_call, phone: f.contact_phone, status: f.status, adminNote: f.admin_note, createdAt: f.created_at, resolvedAt: f.resolved_at,
      org: f.organization_id ? { id: f.organization_id, name: f.org_name } : null, user: { name: f.user_name, email: f.user_email, phone: f.user_phone }, userAgent: f.user_agent })),
      counts: counts.map(c => ({ status: c.status, kind: c.kind, n: Number(c.c) })) });
  } catch (e: any) { if (missingTable(e)) return res.json({ data: [], counts: [], pendingMigration: true }); throw e; }
});
feedbackAdminRouter.patch("/:id", async (req, res) => {
  const b = req.body ?? {}; const patch: any = { updated_at: new Date() };
  if (b.status !== undefined) {
    if (!(STATUSES as readonly string[]).includes(b.status)) return res.status(400).json({ error: "unknown status" });
    patch.status = b.status; patch.resolved_at = b.status === "resolved" ? new Date() : null;
  }
  if (b.adminNote !== undefined) patch.admin_note = String(b.adminNote || "").slice(0, 4000) || null;
  const n = await db("feedback").where({ id: req.params.id }).update(patch);
  if (!n) return res.status(404).json({ error: "not found" });
  res.json({ ok: true });
});
