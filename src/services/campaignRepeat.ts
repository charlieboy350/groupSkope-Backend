import { db, newId } from "../lib/db";

export const REPEATS = ["none", "daily", "weekly", "monthly"] as const;
export type Repeat = typeof REPEATS[number];

/** Is this a usable IANA time zone? */
export const validTz = (tz: unknown): tz is string => {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
};

/** Wall-clock parts of `d` in time zone `tz`. */
function wall(d: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
    .formatToParts(d).map(x => [x.type, Number(x.value)]));
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}
/** UTC offset (ms) of `tz` at instant `t`. */
const offsetAt = (t: number, tz: string) => { const w = wall(new Date(t), tz); return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000; };
/** The instant when the clock in `tz` shows the given wall time. */
function fromWall(y: number, m: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - offsetAt(guess, tz);
  t = guess - offsetAt(t, tz); // second pass settles DST edges
  return new Date(t);
}

/** The k-th run after `anchor` (k = 0 is the anchor), keeping the same local time of day in `tz`.
 *  Monthly runs on the 29th–31st fall on the last day of shorter months. */
export function occurrence(anchor: Date, repeat: Repeat, tz: string, k: number): Date {
  if (repeat === "none" || k === 0) return new Date(anchor);
  const a = wall(anchor, tz);
  if (repeat === "monthly") {
    const idx = a.m - 1 + k, y = a.y + Math.floor(idx / 12), m = (idx % 12) + 1;
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return fromWall(y, m, Math.min(a.d, last), a.h, a.mi, tz);
  }
  const days = repeat === "weekly" ? 7 * k : k;
  const day = new Date(Date.UTC(a.y, a.m - 1, a.d + days));
  return fromWall(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), a.h, a.mi, tz);
}

/** First run of the series strictly after `after`, or null when the series has ended (repeat_until). */
export function nextRunAfter(anchor: Date, repeat: Repeat, tz: string, after: Date, until?: Date | null): Date | null {
  if (repeat === "none") return null;
  const stepMs = repeat === "daily" ? 864e5 : repeat === "weekly" ? 7 * 864e5 : 28 * 864e5;
  // Jump close to `after`, then walk forward.
  let k = Math.max(1, Math.floor((+after - +anchor) / stepMs) - 2);
  let t = occurrence(anchor, repeat, tz, k);
  while (+t <= +after) t = occurrence(anchor, repeat, tz, ++k);
  return until && +t > +until ? null : t;
}

const tzOf = (c: any) => (validTz(c.repeat_tz) ? c.repeat_tz : "UTC");

/** The first run of a series: its scheduled time is the anchor every later run is counted from. */
async function seriesAnchor(c: any): Promise<Date> {
  const first = await db("campaigns").where({ id: c.series_id }).first("scheduled_at");
  return new Date(first?.scheduled_at || c.scheduled_at);
}

/** Is `c` the newest run of its series (the one later runs are created from)? */
async function isHead(c: any) {
  const newer = await db("campaigns").where({ series_id: c.series_id }).where("scheduled_at", ">", c.scheduled_at).first("id");
  return !newer;
}

/**
 * Queue the next run of a repeating series after `c` fires (sent, sent early with "Send now", or missed).
 * Idempotent: only the newest run of a series creates the next one, and only once.
 */
export async function queueNextRun(c: any): Promise<string | null> {
  if (!c?.series_id || !c.repeat || c.repeat === "none" || !c.scheduled_at) return null;
  if (!(await isHead(c))) return null;
  const anchor = await seriesAnchor(c);
  const after = new Date(Math.max(Date.now(), +new Date(c.scheduled_at)));
  const next = nextRunAfter(anchor, c.repeat, tzOf(c), after, c.repeat_until ? new Date(c.repeat_until) : null);
  if (!next) return null;
  const groups: string[] = await db("campaign_deliveries").where({ campaign_id: c.id }).pluck("group_id");
  if (!groups.length) return null;
  const id = newId();
  await db.transaction(async trx => {
    await trx("campaigns").insert({ id, organization_id: c.organization_id, created_by_id: c.created_by_id, title: c.title, body: c.body,
      status: "SCHEDULED", scheduled_at: next, throttle_per_minute: c.throttle_per_minute,
      media_path: c.media_path, media_type: c.media_type, media_mime: c.media_mime, media_name: c.media_name,
      repeat: c.repeat, repeat_until: c.repeat_until, repeat_tz: c.repeat_tz, series_id: c.series_id });
    await trx("campaign_deliveries").insert(groups.map(g => ({ id: newId(), campaign_id: id, group_id: g })));
  });
  return id;
}

/** The upcoming (scheduled or paused) run of a series, if any. */
export const pendingRun = (orgId: string, seriesId: string) =>
  db("campaigns").where({ organization_id: orgId, series_id: seriesId }).whereIn("status", ["SCHEDULED", "PAUSED"]).orderBy("scheduled_at", "desc").first();

/** Resume a paused series: its next run moves to the first slot after now (skipped slots are not sent late). */
export async function resumeRun(c: any): Promise<Date | null> {
  const anchor = await seriesAnchor(c);
  const next = +new Date(c.scheduled_at) > Date.now() ? new Date(c.scheduled_at)
    : nextRunAfter(anchor, c.repeat, tzOf(c), new Date(), c.repeat_until ? new Date(c.repeat_until) : null);
  await db("campaigns").where({ id: c.id }).update(next ? { status: "SCHEDULED", scheduled_at: next, updated_at: new Date() } : { status: "CANCELLED", updated_at: new Date() });
  return next;
}
