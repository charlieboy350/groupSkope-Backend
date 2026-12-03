import { db, newId } from "../lib/db";

/** Workspace activity log (Logs page): one short line per action. Never throws — logging must not break the action. */
export async function logActivity(orgId: string, type: string, summary: string,
  extra: { actorId?: string | null; refType?: string; refId?: string; data?: unknown } = {}) {
  try {
    await db("activity_log").insert({ id: newId(), organization_id: orgId, actor_id: extra.actorId || null, type: type.slice(0, 48),
      summary: summary.slice(0, 500), ref_type: extra.refType || null, ref_id: extra.refId || null,
      data: extra.data === undefined ? null : JSON.stringify(extra.data) });
  } catch (e: any) {
    // e.g. before `npm run db:migrate:prod` has created the table
    if (!/activity_log/.test(String(e?.message))) console.error("[activity]", e?.message || e);
  }
}
/** Fire-and-forget form for request handlers. */
export const activity = (...a: Parameters<typeof logActivity>) => { logActivity(...a).catch(() => {}); };
