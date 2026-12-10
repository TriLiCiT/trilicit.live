// Helpers for scheduled texts: time zones and repeats (daylight saving safe), phone numbers, and text length.
// Pure functions with no database, so they can be tested on their own.

const pad = (n) => String(n).padStart(2, '0');

// ---------- time zones ----------
const dtfCache = new Map();
function dtf(tz) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    dtfCache.set(tz, f);
  }
  return f;
}
export function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 60) return false;
  try { dtf(tz); return true; } catch { return false; }
}
function parts(tz, ms) {
  const o = {};
  for (const p of dtf(tz).formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  if (o.hour === 24) o.hour = 0;
  return o;
}
// How far the wall clock in `tz` is ahead of UTC at this moment, in milliseconds.
export function offsetAt(tz, ms) {
  const p = parts(tz, ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
// The calendar date and clock time in `tz` at a moment.
export function utcToLocal(tz, ms) {
  const p = parts(tz, ms);
  return {
    date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}`, minutes: p.hour * 60 + p.minute,
    weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(),
  };
}

// ---------- calendar dates as 'YYYY-MM-DD' ----------
export const dim = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const fmtDate = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
export function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const y = +m[1]; const mo = +m[2]; const d = +m[3];
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1 || d > dim(y, mo)) return null;
  return { y, mo, d };
}
export function addDays(s, n) {
  const { y, mo, d } = parseDate(s);
  const t = new Date(Date.UTC(y, mo - 1, d + n));
  return fmtDate(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
export const weekdayOf = (s) => { const { y, mo, d } = parseDate(s); return new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); };
// '7:05', '07:05' -> '07:05'; anything else -> ''
export function parseTime(s) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(s || '').trim());
  return m ? `${pad(+m[1])}:${m[2]}` : '';
}

// A local date and time to the exact moment it happens in `tz`.
// In the hour that does not exist when clocks spring forward, the text goes out an hour later (the same instant a
// phone alarm would). In the hour that happens twice when clocks fall back, it goes out the first time.
export function localToUtc(tz, date, time) {
  const { y, mo, d } = parseDate(date);
  const [hh, mm] = time.split(':').map(Number);
  const asUtc = Date.UTC(y, mo - 1, d, hh, mm);
  const before = offsetAt(tz, asUtc - 86_400_000);
  const after = offsetAt(tz, asUtc + 86_400_000);
  const valid = [];
  for (const o of new Set([before, after])) { const u = asUtc - o; if (offsetAt(tz, u) === o) valid.push(u); }
  if (valid.length) return Math.min(...valid);
  return asUtc - before;
}

// ---------- repeats ----------
export const REPEATS = ['once', 'daily', 'weekly', 'monthly', 'yearly'];
// The next date after `last`. `anchor` is the date the person picked: monthly and yearly repeats keep its day, so a
// text set for the 31st goes out on the 28th in February and is back on the 31st in March. `mask` has one bit per
// weekday, Sunday = 1.
export function nextDateAfter(repeat, anchor, last, mask = 0) {
  if (repeat === 'daily') return addDays(last, 1);
  if (repeat === 'weekly') {
    for (let i = 1; i <= 7; i++) { const d = addDays(last, i); if (mask & (1 << weekdayOf(d))) return d; }
    return null;
  }
  const a = parseDate(anchor); const l = parseDate(last);
  if (repeat === 'monthly') {
    let y = l.y; let m = l.mo + 1;
    if (m > 12) { m = 1; y += 1; }
    return fmtDate(y, m, Math.min(a.d, dim(y, m)));
  }
  if (repeat === 'yearly') { const y = l.y + 1; return fmtDate(y, a.mo, Math.min(a.d, dim(y, a.mo))); }
  return null;
}
// The first date on or after `from` that the schedule can run on.
function firstDate(repeat, anchor, from, mask) {
  if (repeat === 'once') return anchor;
  if (repeat === 'daily') return anchor > from ? anchor : from;
  if (repeat === 'weekly') {
    let d = anchor > from ? anchor : from;
    for (let i = 0; i < 7; i++) { if (mask & (1 << weekdayOf(d))) return d; d = addDays(d, 1); }
    return null;
  }
  // monthly and yearly: the date picked is the first one; a birthday can be entered with its real, old date
  let d = anchor;
  for (let i = 0; d < from && i < 3000; i++) d = nextDateAfter(repeat, anchor, d);
  return d;
}
// s: { repeat, tz, local_date, local_time, weekdays, ends_on }
// The first moment after `nowMs` this schedule goes out, as { date, at }, or null when it has nothing left to do.
export function firstRun(s, nowMs) {
  let d = firstDate(s.repeat, s.local_date, utcToLocal(s.tz, nowMs).date, s.weekdays);
  for (let i = 0; d && i < 5; i++) {
    if (s.ends_on && d > s.ends_on) return null;
    const at = localToUtc(s.tz, d, s.local_time);
    if (at > nowMs) return { date: d, at };
    if (s.repeat === 'once') return null;
    d = nextDateAfter(s.repeat, s.local_date, d, s.weekdays);
  }
  return null;
}
// The run after the one on date `last`, or null for a one-time text or when the end date has passed.
export function nextRun(s, last) {
  if (s.repeat === 'once') return null;
  const d = nextDateAfter(s.repeat, s.local_date, last, s.weekdays);
  if (!d || (s.ends_on && d > s.ends_on)) return null;
  return { date: d, at: localToUtc(s.tz, d, s.local_time) };
}

// "Sat, Dec 12, 5:00 PM CST" in the zone given.
export function fmtWhen(tz, ms, { zone = true } = {}) {
  const far = Math.abs(ms - Date.now()) > 300 * 86_400_000;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', ...(far ? { year: 'numeric' } : {}), hour: 'numeric', minute: '2-digit', ...(zone ? { timeZoneName: 'short' } : {}),
    }).format(new Date(ms));
  } catch { return new Date(ms).toISOString(); }
}
export const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function fmtClock(time) {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
}
export const minToTime = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
export const timeToMin = (s) => { const t = parseTime(s); return t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null; };

// ---------- quiet hours ----------
// If `at` falls inside a member's quiet hours, the moment those hours end; otherwise 0.
export function quietEndsAt(tz, qs, qe, at) {
  if (qs == null || qe == null || qs === qe) return 0;
  const l = utcToLocal(tz, at);
  const inside = qs < qe ? l.minutes >= qs && l.minutes < qe : l.minutes >= qs || l.minutes < qe;
  if (!inside) return 0;
  const date = qs < qe || l.minutes < qe ? l.date : addDays(l.date, 1);
  return localToUtc(tz, date, minToTime(qe));
}

// ---------- phone numbers ----------
// US and Canada only. Accepts "(212) 555-0142", "212-555-0142", "+1 212 555 0142"; returns "+12125550142" or ''.
export function normalizeUsPhone(input) {
  let d = String(input ?? '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) return '';
  if (/^\d11/.test(d) || /^(800|833|844|855|866|877|888|900)/.test(d)) return '';
  return `+1${d}`;
}
export const prettyPhone = (e164) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 || ''); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : ''; };
export const lastFour = (e164) => String(e164 || '').slice(-4);

// ---------- message text ----------
const GSM = new Set([...`@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà`]);
const GSM_EXT = new Set([...'^{}\\[~]|€']);
// How many text messages (parts) a text costs: 160 characters in one part, 153 per part after that. Emoji and some
// accented letters switch the whole text to 70 and 67.
export function smsParts(text) {
  let units = 0; let gsm = true;
  for (const ch of text) { if (GSM.has(ch)) units += 1; else if (GSM_EXT.has(ch)) units += 2; else { gsm = false; break; } }
  if (gsm) return { encoding: 'GSM', units, parts: units <= 160 ? 1 : Math.ceil(units / 153) };
  const u = text.length;
  return { encoding: 'Unicode', units: u, parts: u <= 70 ? 1 : Math.ceil(u / 67) };
}
// Phones turn straight quotes into curly ones, which would make every text Unicode (shorter parts). Undo that.
export function cleanText(s) {
  return String(s ?? '').replace(/\r\n?/g, '\n')
    .replace(/[‘’‛]/g, "'").replace(/[“”‟]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/ /g, ' ')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F​-‏‪-‮⁠-⁩﻿]/g, '')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
