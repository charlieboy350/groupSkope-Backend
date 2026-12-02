import { Router } from "express";
import { db } from "../lib/db";
import { requireAuth, AuthRequest } from "../middleware/auth";

/**
 * Reports: response times, message volume, busiest hours, per-teammate and per-group stats.
 *
 * A "conversation" starts with a customer message that follows a business message (or nothing):
 * a burst of customer messages counts once, from its first message. Its first response time is the
 * gap to the next business message in that group. Only groups selected in groupSkope are counted.
 * Replies sent from groupSkope are credited to the teammate; replies from the phone, the API or
 * automations show as "Phone, API & automations".
 */
export const reportsRouter = Router(); reportsRouter.use(requireAuth);

async function validTz(tz: unknown): Promise<string> {
  const t = String(tz || "UTC");
  if (!/^[A-Za-z0-9_+\-]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(t)) return "UTC";
  return (await db.raw("SELECT 1 FROM pg_timezone_names WHERE name = ? LIMIT 1", [t])).rows.length ? t : "UTC";
}
const num = (v: any) => (v === null || v === undefined ? null : Number(v));

reportsRouter.get("/", async (req: AuthRequest, res) => {
  const o = req.user!.organizationId;
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  const tz = await validTz(req.query.tz);
  const since = new Date(Date.now() - days * 86400_000);
  const c = req.query.connectionId ? String(req.query.connectionId) : null;
  const b = { o, since, tz, c };

  // Shared CTEs: the groups counted, and every conversation start in the period with its first reply.
  const CTE = `
    WITH grp AS (SELECT id, name FROM wa_groups WHERE organization_id = :o AND selected AND left_at IS NULL AND (CAST(:c AS text) IS NULL OR connection_id = :c)),
    m AS (SELECT msg.id, msg.group_id, msg.direction, msg.created_at,
            lag(msg.direction) OVER (PARTITION BY msg.group_id ORDER BY msg.created_at) AS prev_dir
          FROM messages msg JOIN grp ON grp.id = msg.group_id
          WHERE msg.organization_id = :o AND msg.created_at >= CAST(:since AS timestamptz) - interval '3 days' AND NOT ('away' = ANY(msg.labels))), -- away messages aren't replies
    conv AS (SELECT s.id, s.group_id, s.created_at, r.created_at AS replied_at, r.sent_by_id,
               EXTRACT(EPOCH FROM r.created_at - s.created_at) AS secs
             FROM m s
             LEFT JOIN LATERAL (SELECT o2.created_at, o2.sent_by_id FROM messages o2
               WHERE o2.organization_id = :o AND o2.group_id = s.group_id AND o2.direction = 'OUTBOUND' AND NOT ('away' = ANY(o2.labels)) AND o2.created_at > s.created_at
               ORDER BY o2.created_at LIMIT 1) r ON true
             WHERE s.direction = 'INBOUND' AND (s.prev_dir IS NULL OR s.prev_dir = 'OUTBOUND') AND s.created_at >= :since)`;
  const PCT = (p: number) => `percentile_cont(${p}) WITHIN GROUP (ORDER BY secs)`;

  const [summary, volume, daily, hours, agents, groups, tickets] = await Promise.all([
    db.raw(`${CTE} SELECT count(*) AS conversations, count(replied_at) AS replied, avg(secs) AS avg_secs, ${PCT(0.5)} AS median_secs, ${PCT(0.9)} AS p90_secs,
      count(*) FILTER (WHERE secs <= 900) AS within_15m, count(*) FILTER (WHERE secs <= 3600) AS within_1h FROM conv`, b),
    db.raw(`WITH grp AS (SELECT id FROM wa_groups WHERE organization_id = :o AND selected AND left_at IS NULL AND (CAST(:c AS text) IS NULL OR connection_id = :c))
      SELECT count(*) FILTER (WHERE direction = 'INBOUND') AS inbound, count(*) FILTER (WHERE direction = 'OUTBOUND') AS outbound,
        count(DISTINCT group_id) AS active_groups, count(DISTINCT contact_id) AS active_contacts
      FROM messages WHERE organization_id = :o AND created_at >= :since AND group_id IN (SELECT id FROM grp)`, b),
    db.raw(`${CTE}, days AS (SELECT generate_series(date_trunc('day', CAST(:since AS timestamptz) AT TIME ZONE :tz), date_trunc('day', now() AT TIME ZONE :tz), interval '1 day') AS d),
      vol AS (SELECT date_trunc('day', created_at AT TIME ZONE :tz) AS d, count(*) FILTER (WHERE direction = 'INBOUND') AS inbound, count(*) FILTER (WHERE direction = 'OUTBOUND') AS outbound
              FROM messages WHERE organization_id = :o AND created_at >= :since AND group_id IN (SELECT id FROM grp) GROUP BY 1),
      rt AS (SELECT date_trunc('day', created_at AT TIME ZONE :tz) AS d, ${PCT(0.5)} AS median_secs, count(*) AS conversations FROM conv GROUP BY 1)
      SELECT to_char(days.d, 'YYYY-MM-DD') AS day, COALESCE(vol.inbound, 0) AS inbound, COALESCE(vol.outbound, 0) AS outbound, rt.median_secs, COALESCE(rt.conversations, 0) AS conversations
      FROM days LEFT JOIN vol ON vol.d = days.d LEFT JOIN rt ON rt.d = days.d ORDER BY days.d`, b),
    db.raw(`WITH grp AS (SELECT id FROM wa_groups WHERE organization_id = :o AND selected AND left_at IS NULL AND (CAST(:c AS text) IS NULL OR connection_id = :c))
      SELECT CAST(EXTRACT(HOUR FROM created_at AT TIME ZONE :tz) AS int) AS hour, CAST(EXTRACT(ISODOW FROM created_at AT TIME ZONE :tz) AS int) AS dow, count(*) AS inbound
      FROM messages WHERE organization_id = :o AND direction = 'INBOUND' AND created_at >= :since AND group_id IN (SELECT id FROM grp) GROUP BY 1, 2`, b),
    db.raw(`${CTE},
      sent AS (SELECT sent_by_id, count(*) AS replies FROM messages WHERE organization_id = :o AND direction = 'OUTBOUND' AND created_at >= :since AND group_id IN (SELECT id FROM grp) GROUP BY 1),
      first AS (SELECT sent_by_id, count(*) AS first_responses, avg(secs) AS avg_secs, ${PCT(0.5)} AS median_secs FROM conv WHERE replied_at IS NOT NULL GROUP BY 1),
      tk AS (SELECT assignee_id, count(*) FILTER (WHERE resolved_at >= :since) AS resolved,
               avg(EXTRACT(EPOCH FROM resolved_at - created_at)) FILTER (WHERE resolved_at >= :since) AS avg_resolve_secs,
               count(*) FILTER (WHERE status IN ('OPEN', 'IN_PROGRESS')) AS open_now
             FROM tickets WHERE organization_id = :o AND assignee_id IS NOT NULL GROUP BY 1),
      who AS (SELECT id, name, role FROM users WHERE organization_id = :o AND role <> 'PLATFORM_ADMIN' UNION ALL SELECT NULL, NULL, NULL)
      SELECT who.id, who.name, who.role, COALESCE(sent.replies, 0) AS replies, COALESCE(first.first_responses, 0) AS first_responses,
        first.avg_secs, first.median_secs, COALESCE(tk.resolved, 0) AS tickets_resolved, tk.avg_resolve_secs, COALESCE(tk.open_now, 0) AS tickets_open
      FROM who LEFT JOIN sent ON sent.sent_by_id IS NOT DISTINCT FROM who.id LEFT JOIN first ON first.sent_by_id IS NOT DISTINCT FROM who.id
        LEFT JOIN tk ON tk.assignee_id = who.id
      ORDER BY COALESCE(sent.replies, 0) DESC, who.name`, b),
    db.raw(`${CTE},
      vol AS (SELECT group_id, count(*) FILTER (WHERE direction = 'INBOUND') AS inbound, count(*) FILTER (WHERE direction = 'OUTBOUND') AS outbound
              FROM messages WHERE organization_id = :o AND created_at >= :since AND group_id IN (SELECT id FROM grp) GROUP BY 1),
      rt AS (SELECT group_id, count(*) AS conversations, ${PCT(0.5)} AS median_secs, count(*) FILTER (WHERE replied_at IS NULL) AS unanswered FROM conv GROUP BY 1)
      SELECT grp.id, grp.name, vol.inbound, vol.outbound, COALESCE(rt.conversations, 0) AS conversations, rt.median_secs, COALESCE(rt.unanswered, 0) AS unanswered
      FROM grp JOIN vol ON vol.group_id = grp.id LEFT JOIN rt ON rt.group_id = grp.id ORDER BY vol.inbound DESC NULLS LAST LIMIT 15`, b),
    db.raw(`SELECT count(*) FILTER (WHERE created_at >= :since) AS created, count(*) FILTER (WHERE resolved_at >= :since) AS resolved,
        avg(EXTRACT(EPOCH FROM resolved_at - created_at)) FILTER (WHERE resolved_at >= :since) AS avg_resolve_secs,
        count(*) FILTER (WHERE status IN ('OPEN', 'IN_PROGRESS')) AS open_now,
        count(*) FILTER (WHERE status IN ('OPEN', 'IN_PROGRESS') AND sla_due_at < now()) AS overdue_now
      FROM tickets WHERE organization_id = :o`, b),
  ]);

  const s = summary.rows[0], v = volume.rows[0], t = tickets.rows[0];
  const newContacts = Number((await db("contacts").where({ organization_id: o }).where("created_at", ">=", since).count<{ c: string }[]>("id as c"))[0].c);
  res.json({
    range: { days, since: since.toISOString(), tz, connectionId: c },
    responses: { conversations: Number(s.conversations), replied: Number(s.replied), unanswered: Number(s.conversations) - Number(s.replied),
      avgSecs: num(s.avg_secs), medianSecs: num(s.median_secs), p90Secs: num(s.p90_secs), within15m: Number(s.within_15m), within1h: Number(s.within_1h) },
    volume: { inbound: Number(v.inbound), outbound: Number(v.outbound), activeGroups: Number(v.active_groups), activeContacts: Number(v.active_contacts), newContacts },
    tickets: { created: Number(t.created), resolved: Number(t.resolved), avgResolveSecs: num(t.avg_resolve_secs), openNow: Number(t.open_now), overdueNow: Number(t.overdue_now) },
    daily: daily.rows.map((r: any) => ({ day: r.day, inbound: Number(r.inbound), outbound: Number(r.outbound), conversations: Number(r.conversations), medianSecs: num(r.median_secs) })),
    hours: hours.rows.map((r: any) => ({ hour: r.hour, dow: r.dow, inbound: Number(r.inbound) })),
    agents: agents.rows.filter((r: any) => r.id || Number(r.replies) || Number(r.first_responses))
      .map((r: any) => ({ id: r.id, name: r.id ? r.name : "Phone, API & automations", role: r.role, replies: Number(r.replies), firstResponses: Number(r.first_responses),
        avgFirstResponseSecs: num(r.avg_secs), medianFirstResponseSecs: num(r.median_secs), ticketsResolved: Number(r.tickets_resolved),
        avgResolveSecs: num(r.avg_resolve_secs), ticketsOpen: Number(r.tickets_open) })),
    groups: groups.rows.map((r: any) => ({ id: r.id, name: r.name, inbound: Number(r.inbound || 0), outbound: Number(r.outbound || 0), conversations: Number(r.conversations),
      medianSecs: num(r.median_secs), unanswered: Number(r.unanswered) })),
  });
});
