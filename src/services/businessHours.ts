import { db } from "../lib/db";

/**
 * Business hours: when the team is open, in the workspace's time zone. Drives the away message (sent once per chat
 * when a customer writes while closed) and, optionally, ticket SLA clocks that only run while open.
 * Stored in organizations.inbox_settings.hours. Off by default (= always open).
 */
export type Interval = { start: string; end: string }; // "09:00"–"18:00"; end may be "24:00"
export type HoursSettings = {
  enabled: boolean;
  timezone: string;
  /** ISO weekday "1" (Mon) … "7" (Sun) → open intervals that day; missing / empty = closed. */
  days: Record<string, Interval[]>;
  /** Closed all day (YYYY-MM-DD, in the workspace's time zone). */
  holidays: string[];
  away: { enabled: boolean; message: string; cooldownHours: number; scope: "all" | "groups" | "direct" };
  /** Ticket due times count only open hours. */
  slaBusinessHours: boolean;
};
const WEEKDAY: Interval[] = [{ start: "09:00", end: "18:00" }];
export const DEFAULT_HOURS: HoursSettings = {
  enabled: false, timezone: "UTC",
  days: { "1": WEEKDAY, "2": WEEKDAY, "3": WEEKDAY, "4": WEEKDAY, "5": WEEKDAY, "6": [], "7": [] },
  holidays: [],
  away: { enabled: true, cooldownHours: 12, scope: "all",
    message: "Hi {{name}}, thanks for your message! We're closed right now and will reply when we're back ({{opens}})." },
  slaBusinessHours: true,
};

const parse = (v: any) => (typeof v === "string" ? JSON.parse(v || "{}") : v || {});
export async function getHours(orgId: string): Promise<HoursSettings> {
  const o = await db("organizations").where({ id: orgId }).first("inbox_settings");
  const h = parse(o?.inbox_settings).hours || {};
  return { ...DEFAULT_HOURS, ...h, days: { ...DEFAULT_HOURS.days, ...(h.days || {}) }, away: { ...DEFAULT_HOURS.away, ...(h.away || {}) } };
}

// ── Validation ──
const toMin = (t: string) => { const m = /^(\d{2}):(\d{2})$/.exec(t); if (!m) return NaN; const v = Number(m[1]) * 60 + Number(m[2]); return Number(m[1]) <= 24 && Number(m[2]) < 60 && v <= 1440 ? v : NaN; };
export const validTimeZone = (tz: string) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } };
export async function saveHours(orgId: string, b: any): Promise<HoursSettings> {
  const cur = await getHours(orgId); const next: HoursSettings = { ...cur, days: { ...cur.days }, away: { ...cur.away } };
  if (b.enabled !== undefined) next.enabled = !!b.enabled;
  if (b.slaBusinessHours !== undefined) next.slaBusinessHours = !!b.slaBusinessHours;
  if (b.timezone !== undefined) { const tz = String(b.timezone); if (!validTimeZone(tz)) throw new Error("Pick a valid time zone."); next.timezone = tz; }
  if (b.days !== undefined) {
    const names = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
    for (const d of ["1", "2", "3", "4", "5", "6", "7"]) {
      const list = Array.isArray(b.days?.[d]) ? b.days[d] : [];
      const clean: Interval[] = list.slice(0, 4).map((i: any) => ({ start: String(i?.start || ""), end: String(i?.end || "") }));
      clean.sort((x, y) => toMin(x.start) - toMin(y.start));
      let prevEnd = -1;
      for (const i of clean) { const s = toMin(i.start), e = toMin(i.end);
        if (isNaN(s) || isNaN(e)) throw new Error(`${names[+d]}: use times like 09:00 and 18:00.`);
        if (e <= s) throw new Error(`${names[+d]}: closing time must be after opening time (for overnight hours, end at 24:00 and start the next day at 00:00).`);
        if (s < prevEnd) throw new Error(`${names[+d]}: the time ranges overlap.`); prevEnd = e; }
      next.days[d] = clean;
    }
  }
  if (b.holidays !== undefined) {
    if (!Array.isArray(b.holidays)) throw new Error("Holidays must be a list of dates.");
    const hs = [...new Set(b.holidays.map(String))].sort() as string[];
    if (hs.some(h => !/^\d{4}-\d{2}-\d{2}$/.test(h))) throw new Error("Holidays must be dates like 2026-12-25.");
    next.holidays = hs.slice(-100);
  }
  if (b.away !== undefined) {
    const a = b.away || {};
    if (a.enabled !== undefined) next.away.enabled = !!a.enabled;
    if (a.message !== undefined) { const m = String(a.message).trim(); if (!m || m.length > 1000) throw new Error("The away message must be 1–1000 characters."); next.away.message = m; }
    if (a.cooldownHours !== undefined) { const c = Number(a.cooldownHours); if (!Number.isFinite(c) || c < 1 || c > 168) throw new Error("Send the away message at most once every 1–168 hours."); next.away.cooldownHours = c; }
    if (a.scope !== undefined) { if (!["all", "groups", "direct"].includes(a.scope)) throw new Error("Choose which chats get the away message."); next.away.scope = a.scope; }
  }
  if (next.enabled && !Object.values(next.days).some(l => l.length)) throw new Error("Add opening hours for at least one day, or turn business hours off.");
  const o = await db("organizations").where({ id: orgId }).first("inbox_settings");
  await db("organizations").where({ id: orgId }).update({ inbox_settings: JSON.stringify({ ...parse(o?.inbox_settings), hours: next }) });
  return next;
}

// ── Time zone maths (no library): wall-clock parts in a zone, and back ──
type Parts = { y: number; mo: number; d: number; h: number; mi: number; dow: number };
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function zoned(date: Date, tz: string): Parts {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" }); fmtCache.set(tz, f); }
  const p: any = {}; for (const x of f.formatToParts(date)) p[x.type] = x.value;
  const dow = ({ Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 } as any)[p.weekday];
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, dow };
}
/** The instant when the clock in `tz` shows y-mo-d plus `minutes` after midnight (DST-safe to the minute). */
function fromZoned(y: number, mo: number, d: number, minutes: number, tz: string): Date {
  const want = Date.UTC(y, mo - 1, d) + minutes * 60_000;
  let t = want;
  for (let i = 0; i < 3; i++) { const p = zoned(new Date(t), tz); const shown = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi); t += want - shown; }
  return new Date(t);
}
const ymd = (p: { y: number; mo: number; d: number }) => `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;

/** Open intervals (as instants) of the local day that contains `date`, plus the following `extraDays` days. */
function windows(date: Date, s: HoursSettings, extraDays: number): { from: Date; to: Date }[] {
  const out: { from: Date; to: Date }[] = []; const p0 = zoned(date, s.timezone);
  for (let k = 0; k <= extraDays; k++) {
    const day = new Date(Date.UTC(p0.y, p0.mo - 1, p0.d + k)); // calendar arithmetic only
    const y = day.getUTCFullYear(), mo = day.getUTCMonth() + 1, d = day.getUTCDate();
    const dow = ((day.getUTCDay() + 6) % 7) + 1;
    if (s.holidays.includes(ymd({ y, mo, d }))) continue;
    for (const i of s.days[String(dow)] || []) out.push({ from: fromZoned(y, mo, d, toMin(i.start), s.timezone), to: fromZoned(y, mo, d, toMin(i.end), s.timezone) });
  }
  // Join back-to-back windows (e.g. 18:00–24:00 then 00:00–02:00).
  out.sort((a, b) => +a.from - +b.from);
  const merged: { from: Date; to: Date }[] = [];
  for (const w of out) { const last = merged[merged.length - 1]; if (last && +w.from <= +last.to) { if (+w.to > +last.to) last.to = w.to; } else merged.push({ ...w }); }
  return merged;
}

export function isOpen(s: HoursSettings, at = new Date()): boolean {
  if (!s.enabled) return true;
  return windows(new Date(+at - 86400_000), s, 2).some(w => +w.from <= +at && +at < +w.to);
}
/** When the team next opens (null if open now, or no opening within 3 weeks). */
export function nextOpening(s: HoursSettings, at = new Date()): Date | null {
  if (!s.enabled || isOpen(s, at)) return null;
  return windows(at, s, 21).find(w => +w.from > +at)?.from || null;
}
/** When the current open period ends (null if closed now or hours are off). */
export function closesAt(s: HoursSettings, at = new Date()): Date | null {
  if (!s.enabled) return null;
  return windows(new Date(+at - 86400_000), s, 8).find(w => +w.from <= +at && +at < +w.to)?.to || null;
}
/** `hours` of open time after `start` (plain hours when business hours are off or no opening is found). */
export function addBusinessHours(s: HoursSettings, start: Date, hours: number): Date {
  const plain = new Date(+start + hours * 3600_000);
  if (!s.enabled) return plain;
  let left = hours * 3600_000; let cursor = +start;
  const ws = windows(new Date(+start - 86400_000), s, 120); // ~4 months ahead is plenty for any SLA
  for (const w of ws) {
    if (+w.to <= cursor) continue;
    const from = Math.max(cursor, +w.from); const span = +w.to - from;
    if (span >= left) return new Date(from + left);
    left -= span; cursor = +w.to;
  }
  return plain;
}

/** "today at 09:00", "tomorrow at 09:00", "Monday at 09:00" — in the workspace's time zone. */
export function describeOpening(s: HoursSettings, when: Date | null, now = new Date()): string {
  if (!when) return "soon";
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: s.timezone, hour: "2-digit", minute: "2-digit" }).format(when);
  const a = zoned(now, s.timezone), b = zoned(when, s.timezone);
  const days = Math.round((Date.UTC(b.y, b.mo - 1, b.d) - Date.UTC(a.y, a.mo - 1, a.d)) / 86400_000);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days < 7) return `${new Intl.DateTimeFormat("en-GB", { timeZone: s.timezone, weekday: "long" }).format(when)} at ${time}`;
  return new Intl.DateTimeFormat("en-GB", { timeZone: s.timezone, weekday: "long", day: "numeric", month: "long" }).format(when) + ` at ${time}`;
}
