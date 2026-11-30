import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { db } from "../lib/db";
import { hasFeature, Feature } from "../shared";
export interface AuthRequest extends Request { user?: { id: string; organizationId: string; email: string; role: string; isSuperAdmin?: boolean } }
const SECRET = process.env.JWT_SECRET || "change-me-dev-secret";
export const signToken = (u: { id: string; organizationId: string; email: string; role: string; isSuperAdmin?: boolean }) => jwt.sign(u, SECRET, { expiresIn: "7d" });
export function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const h = req.headers.authorization; if (!h?.startsWith("Bearer ")) return res.status(401).json({ error: "unauthorized" });
  try { req.user = jwt.verify(h.slice(7), SECRET) as AuthRequest["user"]; next(); } catch { return res.status(401).json({ error: "invalid token" }); }
}
/** Platform superadmin allowlist: SUPERADMIN_EMAILS in apps/api/.env (comma-separated). No emails are hardcoded. */
export const superAdminEmails = (): string[] =>
  (process.env.SUPERADMIN_EMAILS || "").split(",").map(e => e.trim().toLowerCase()).filter(Boolean);
export const isSuperAdminEmail = (email?: string | null) => !!email && superAdminEmails().includes(email.toLowerCase());
/** A user is a platform superadmin if their stored role is PLATFORM_ADMIN or their email is allowlisted. */
export const isSuperAdmin = (u?: { email?: string | null; role?: string | null }) =>
  !!u && (u.role === "PLATFORM_ADMIN" || isSuperAdminEmail(u.email));
/** Guard for /api/admin/* — runs after requireAuth. Org OWNERs/ADMINs/AGENTs get 403; only the platform owner passes. */
export function requireSuperAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: "unauthorized" });
  if (!isSuperAdmin(req.user)) return res.status(403).json({ error: "forbidden", detail: "platform superadmin only" });
  next();
}
/** Plan gating: ticketing / integrations / automations / ai_robot are Pro features. */
export function requireFeature(feature: Feature) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const sub = await db("subscriptions").where({ organization_id: req.user!.organizationId }).first();
    if (!hasFeature(sub?.plan_id, feature)) return res.status(402).json({ error: "upgrade_required", feature, upgradeTo: "pro_40" });
    next();
  };
}
