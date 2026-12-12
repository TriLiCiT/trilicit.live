// Text messages (SMS) through Twilio.
//
// Members add and confirm their own phone number. Any member can then send a text right now or schedule one (once, or
// every day, week, month or year) to everyone, a ping group, or chosen people. The Twilio account and keys belong to
// the site owner and live only in hPanel environment variables (TWILIO_*): never in the code or the database.
//
// How it runs: scheduling is "pull based". tick() looks for texts that are due and sends them. It is safe to call as
// often as you like: each text is claimed before it is sent, so overlapping calls cannot double-send it, and one the
// site is unsure about after a crash is marked "unknown" and never resent. (A dropped connection right as Twilio takes
// a text is retried, so in that rare case it could arrive twice.) Hostinger stops a Node app that gets no visits for
// five minutes, so a timer inside the app cannot be trusted on its own: a cron job in hPanel opens /cron/tick every minute
// (see beat.js), and the app also catches up when it starts and when anyone visits.
import crypto from 'node:crypto';
import { SITE_NAME, shortName } from './views.js';
import {
  validTz, utcToLocal, localToUtc, parseDate, parseTime, firstRun, nextRun, REPEATS, quietEndsAt, normalizeUsPhone, smsParts, cleanText, timeToMin,
} from './sms-time.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
export const SITE_TZ = validTz(process.env.SITE_TIMEZONE) ? process.env.SITE_TIMEZONE : 'America/Chicago';
export const MAX_TEXT = 300;
export const MAX_ACTIVE = 20;      // repeating or waiting texts one member can have at a time
export const MAX_PEOPLE = 60;
const TAG = String(process.env.SMS_TAG || 'Smiths').replace(/[\[\]\r\n]/g, '').slice(0, 20) || 'Smiths';
const COUNTED = "('pending','sending','sent','delivered','undelivered','unknown')";
const BACKOFF = [60_000, 300_000, 900_000];   // wait before try 2, 3 and 4
const envNum = (k, d) => { const n = Number(process.env[k]); return Number.isFinite(n) && n >= 0 ? n : d; };   // the timing knobs below exist so tests can run fast
const MAX_TRIES = 4;
const MAX_HOLD_MS = 13 * 3600_000;            // a text held for quiet hours goes out within 13 hours or not at all
const CODE_MINUTES = 10;

// Twilio shows people's numbers and its own ids in some messages. Keep neither in what we store.
export const scrub = (s) => clip(String(s ?? '').replace(/\b(?:AC|SK|MG|SM|MM)[0-9a-f]{32}\b/gi, '•••').replace(/\+?\d[\d\s().-]{7,}\d/g, '•••'), 200);

// What went wrong, in words a family member can use. Codes: https://www.twilio.com/docs/api/errors
export const WHY = {
  21610: 'They replied STOP, so phone companies block our texts until they text START to our number.',
  21211: 'That does not look like a real phone number.',
  21214: 'That number cannot receive texts.', 21217: 'That number cannot receive texts.', 21401: 'That number cannot receive texts.',
  21614: 'That number cannot receive texts (it may be a landline).',
  21608: 'Twilio is still in trial mode, so it can only text numbers that were verified in Twilio first.',
  21408: 'Texting that area is not turned on in Twilio.',
  21606: 'The sending number in Twilio cannot send texts.', 21659: 'The sending number in Twilio is not valid.', 21660: 'The sending number does not belong to this Twilio account.', 21212: 'The sending number in Twilio is not valid.',
  20003: 'Twilio did not accept the login. Check TWILIO_ACCOUNT_SID and the password in hPanel.', 20005: 'The Twilio account is not active (is it suspended or out of money?).',
  20404: 'Twilio could not find that account. Check TWILIO_ACCOUNT_SID in hPanel.', 20429: 'Twilio asked us to slow down. It will try again.',
  30003: 'Their phone was off or out of range.', 30004: 'The message was blocked.', 30005: 'That number is not in service.', 30006: 'That number cannot get texts (a landline, or the carrier cannot be reached).',
  30007: 'The phone company filtered the message as spam.', 30008: 'The phone company could not deliver it (reason unknown).',
  30032: 'The toll-free number is not verified yet, so phone companies block its texts.', 30034: 'The sending number is not registered for texting yet (10DLC), so phone companies block its texts.',
};
const FROM_PROBLEM = new Set([21606, 21659, 21660, 21212]);
const ACCOUNT_PROBLEM = new Set([20003, 20005, 20404]);
const BAD_NUMBER = new Set([21211, 21214, 21217, 21401, 21614]);
const REGISTRATION = new Set([30032, 30034]);
export const whyText = (code, fallback = '') => WHY[code] || fallback || (code ? `It could not be delivered (code ${code}).` : 'It could not be delivered.');

// ---------- Twilio ----------
const SID_RE = /^AC[0-9a-f]{32}$/i; const TOKEN_RE = /^[0-9a-f]{32}$/i; const KEY_RE = /^SK[0-9a-f]{32}$/i; const SECRET_RE = /^[A-Za-z0-9]{20,64}$/;
const MSID_RE = /^MG[0-9a-f]{32}$/i; const FROM_RE = /^\+[1-9]\d{7,14}$/; const BASE_RE = /^(?:https:\/\/api\.twilio\.com|http:\/\/(?:127\.0\.0\.1|localhost):\d{2,5})$/;
const MSG_SID_RE = /^(?:SM|MM)[0-9a-f]{32}$/i;

// Reads TWILIO_* settings each time it is asked, and never shows or logs the values.
export function createTwilio(env = process.env) {
  function read() {
    const v = (k) => String(env[k] || '').trim();
    const sid = v('TWILIO_ACCOUNT_SID'); const token = v('TWILIO_AUTH_TOKEN'); const key = v('TWILIO_API_KEY'); const secret = v('TWILIO_API_SECRET');
    const from = v('TWILIO_FROM'); const svc = v('TWILIO_MESSAGING_SERVICE_SID'); const base = (v('TWILIO_API_BASE') || 'https://api.twilio.com').replace(/\/+$/, '');
    const any = !!(sid || token || key || secret || from || svc || v('TWILIO_API_BASE'));
    const problems = [];
    const tokenOk = TOKEN_RE.test(token); const keyOk = KEY_RE.test(key) && SECRET_RE.test(secret);
    if (any) {
      if (!SID_RE.test(sid)) problems.push('TWILIO_ACCOUNT_SID is missing or does not look right. It starts with AC and is 34 characters long.');
      if (!tokenOk && !keyOk) problems.push(token || key || secret ? 'The Twilio password does not look right. Set TWILIO_AUTH_TOKEN (32 letters and numbers), or TWILIO_API_KEY (starts with SK) together with TWILIO_API_SECRET.' : 'The Twilio password is missing. Set TWILIO_AUTH_TOKEN.');
      if (!svc && !from) problems.push('The sender is missing. Set TWILIO_FROM to your Twilio phone number, like +18335550123.');
      if (from && !FROM_RE.test(from)) problems.push('TWILIO_FROM should look like +18335550123: a plus sign, the country code, then the number, with no spaces or dashes.');
      if (svc && !MSID_RE.test(svc)) problems.push('TWILIO_MESSAGING_SERVICE_SID should start with MG and be 34 characters long.');
      if (!BASE_RE.test(base)) problems.push('TWILIO_API_BASE is only used for testing. Remove it.');
    }
    return { any, problems, sid, from, svc, base, user: tokenOk ? sid : key, pass: tokenOk ? token : secret };
  }
  const state = () => { const c = read(); return !c.any ? 'unset' : c.problems.length ? 'invalid' : 'ok'; };
  const headers = (c) => ({ authorization: `Basic ${Buffer.from(`${c.user}:${c.pass}`).toString('base64')}`, accept: 'application/json' });

  // Sorts a failed request into what to do next.
  function classify(httpStatus, code) {
    if (code === 21610) return { kind: 'stopped', code };
    if (BAD_NUMBER.has(code)) return { kind: 'badnumber', code };
    if (ACCOUNT_PROBLEM.has(code) || FROM_PROBLEM.has(code) || httpStatus === 401 || httpStatus === 403) return { kind: 'config', code };
    if (code === 20429 || code === 21611 || httpStatus === 429 || httpStatus >= 500) return { kind: 'retry', code };
    return { kind: 'fail', code };
  }

  // to: '+12125550142'.  Resolves to { ok:true, sid, status } or { ok:false, kind, code, text }.
  async function send(to, body) {
    const c = read();
    if (!c.any || c.problems.length) return { ok: false, kind: 'config', code: 0, text: 'Twilio is not set up yet.' };
    const form = new URLSearchParams({ To: to, Body: body });
    if (c.svc) form.set('MessagingServiceSid', c.svc); else form.set('From', c.from);
    let r;
    try {
      r = await fetch(`${c.base}/2010-04-01/Accounts/${c.sid}/Messages.json`, { method: 'POST', headers: { ...headers(c), 'content-type': 'application/x-www-form-urlencoded' }, body: form, signal: AbortSignal.timeout(15_000) });
    } catch { return { ok: false, kind: 'retry', code: 0, text: 'Could not reach Twilio.' }; }
    let j = null; try { j = await r.json(); } catch { /* not JSON */ }
    if (r.status >= 200 && r.status < 300 && j && typeof j.sid === 'string') {
      if (j.status === 'failed' || j.status === 'canceled') return { ok: false, kind: 'fail', code: Number(j.error_code) || 0, text: scrub(j.error_message || 'Twilio could not send it.') };
      return { ok: true, sid: MSG_SID_RE.test(j.sid) ? j.sid : '', status: String(j.status || 'queued').slice(0, 20) };
    }
    const code = Number(j?.code) || 0;
    return { ...classify(r.status, code), ok: false, text: scrub(j?.message || `Twilio answered ${r.status}.`) };
  }

  // What Twilio knows about a text it took: { ok, status, code }.
  async function fetchStatus(sid) {
    const c = read();
    if (!c.any || c.problems.length || !MSG_SID_RE.test(sid)) return { ok: false };
    try {
      const r = await fetch(`${c.base}/2010-04-01/Accounts/${c.sid}/Messages/${sid}.json`, { headers: headers(c), signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return { ok: false };
      const j = await r.json();
      return { ok: true, status: String(j.status || '').slice(0, 20), code: j.error_code == null ? null : Number(j.error_code) || null, text: scrub(j.error_message || '') };
    } catch { return { ok: false }; }
  }
  const senderNumber = () => { const c = read(); return c.from && FROM_RE.test(c.from) ? c.from : ''; };
  const senderLabel = () => { const c = read(); return c.svc ? `a Messaging Service (ends in ${c.svc.slice(-4)})` : c.from; };
  return { state, problems: () => read().problems, send, fetchStatus, senderNumber, senderLabel, classify };
}

// ---------- the engine ----------
export function createSms(ctx, { notifier, provider = createTwilio() }) {
  const { q, now, tx, audit } = ctx;
  const getSetting = (k) => q('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const putSetting = (k, v) => q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);

  // ----- the admin's settings -----
  const DEFAULTS = { enabled: true, monthlyCap: 500, memberDaily: 50, who: 'members', graceMin: 60, blocked: [] };
  function cfg() {
    let s = {}; try { s = JSON.parse(getSetting('sms_config') || '{}') || {}; } catch { /* defaults */ }
    const num = (v, d, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
    return {
      enabled: typeof s.enabled === 'boolean' ? s.enabled : DEFAULTS.enabled,
      monthlyCap: num(s.monthlyCap, DEFAULTS.monthlyCap, 0, 100_000), memberDaily: num(s.memberDaily, DEFAULTS.memberDaily, 0, 5000),
      who: s.who === 'admins' ? 'admins' : 'members', graceMin: num(s.graceMin, DEFAULTS.graceMin, 5, 720),
      blocked: Array.isArray(s.blocked) ? s.blocked.map(Number).filter(Number.isInteger) : [],
    };
  }
  const saveCfg = (c) => putSetting('sms_config', JSON.stringify(c));
  const live = () => cfg().enabled && provider.state() === 'ok';
  const canSchedule = (user) => (cfg().who === 'admins' ? !!user.is_admin : !cfg().blocked.includes(user.id));

  // ----- counting what has been used -----
  const monthStart = (t) => localToUtc(SITE_TZ, `${utcToLocal(SITE_TZ, t).date.slice(0, 7)}-01`, '00:00');
  const usedSince = (t0) => q(`SELECT COALESCE(SUM(parts), 0) AS n FROM sms_outbox WHERE status IN ${COUNTED} AND created_at >= ?`).get(t0).n;
  const usedByMember = (uid, t0) => q(`SELECT COALESCE(SUM(o.parts), 0) AS n FROM sms_outbox o JOIN sms_runs r ON r.id = o.run_id WHERE r.created_by = ? AND o.kind = 'msg' AND o.status IN ${COUNTED} AND o.created_at >= ?`).get(uid, t0).n;
  const usage = (t = now()) => ({ used: usedSince(monthStart(t)), cap: cfg().monthlyCap, since: monthStart(t) });

  // ----- people and numbers -----
  const contactOf = (uid) => q('SELECT * FROM sms_contacts WHERE user_id = ?').get(uid) || null;
  const codeOf = (uid) => { const r = q('SELECT * FROM sms_codes WHERE user_id = ?').get(uid); return r && r.expires_at > now() ? r : null; };
  const hashCode = (salt, code) => crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');

  function tellAdmins(ref, title, body) {
    const ids = q('SELECT id FROM users WHERE is_admin = 1 AND disabled = 0').all().map((r) => r.id);
    notifier.notify({ to: ids, type: 'texts', title, body, url: '/admin/texts', ref, merge: true });
  }

  function newOutbox({ runId = null, kind, uid, phone, parts, status, sendAfter, expiresAt, reason = '' }) {
    const t = now();
    return Number(q(`INSERT INTO sms_outbox (run_id, kind, user_id, phone, parts, status, reason, send_after, expires_at, created_at, attempts, claimed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId, kind, uid, phone, parts, status, reason, sendAfter, expiresAt, t, status === 'sending' ? 1 : 0, status === 'sending' ? t : null).lastInsertRowid);
  }
  function settle(id, fields) {
    const sets = Object.keys(fields); const t = now();
    q(`UPDATE sms_outbox SET ${sets.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...sets.map((k) => fields[k]), id);
    return t;
  }
  // Applies what Twilio said about a failed send to the member's number.
  function flagContact(uid, phone, status, note) {
    const n = q('UPDATE sms_contacts SET status = ?, note = ?, updated_at = ? WHERE user_id = ? AND phone = ? AND status IN (\'on\', \'paused\')').run(status, note, now(), uid, phone).changes;
    if (n) {
      q("UPDATE sms_outbox SET status = 'cancelled', reason = 'number', done_at = ? WHERE user_id = ? AND kind = 'msg' AND status = 'pending'").run(now(), uid);
      notifier.notify({ to: [uid], type: 'texts', title: status === 'stopped' ? 'Texts to your phone are stopped' : 'Texts to your phone number are not working',
        body: status === 'stopped' ? `${note} To turn them back on, text START to the number our texts come from, then open Texts and press "I texted START".` : note, url: '/texts', ref: `smsnum:${status}`, merge: true });
    }
  }

  // Sends a confirmation code. Returns { ok } or { error }.
  async function startVerify(user, { phone: input, consent, tz }) {
    const c = cfg();
    if (provider.state() !== 'ok') return { error: 'Texting is not connected yet. Ask the site admin.' };
    if (!c.enabled) return { error: 'Texting is switched off right now.' };
    if (!consent) return { error: 'Tick the box to say you agree to get texts.' };
    const phone = normalizeUsPhone(input);
    if (!phone) return { error: 'Type a US or Canadian mobile number, like (555) 123-4567.' };
    const mine = contactOf(user.id);
    if (mine && mine.phone === phone) return { error: 'That is already your number.' };
    if (q('SELECT 1 FROM sms_contacts WHERE phone = ? AND user_id != ?').get(phone, user.id)) return { error: 'That number is already in use on this site.' };
    const t = now();
    if (q("SELECT COUNT(*) AS n FROM sms_outbox WHERE kind = 'code' AND user_id = ? AND created_at > ?").get(user.id, t - 3600_000).n >= 3) return { error: 'You have asked for a lot of codes. Wait an hour and try again.' };
    if (q("SELECT COUNT(*) AS n FROM sms_outbox WHERE kind = 'code' AND phone = ? AND created_at > ?").get(phone, t - 86_400_000).n >= 3) return { error: 'That number already got several codes today. Try again tomorrow.' };
    if (usedSince(monthStart(t)) + 1 > c.monthlyCap) return { error: 'The site has used up its text limit for this month. Ask the admin.' };
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const body = `${SITE_NAME} code: ${code}. Good for ${CODE_MINUTES} minutes. Reply STOP to opt out, HELP for help. Msg&data rates may apply.`;
    const id = newOutbox({ kind: 'code', uid: user.id, phone, parts: smsParts(body).parts, status: 'sending', sendAfter: t, expiresAt: t + CODE_MINUTES * 60_000 });
    const r = await provider.send(phone, body);
    if (!r.ok) {
      settle(id, { status: 'failed', error_code: r.code || null, error_text: r.text || '', done_at: now() });
      if (r.kind === 'config') tellAdmins(`smsconfig:${r.code || 'x'}`, 'Texting needs attention', whyText(r.code, r.text));
      const why = r.kind === 'config' ? 'Texting is having a problem on our side. The admin has been told.' : r.kind === 'retry' ? 'The text service could not be reached. Try again in a minute.' : whyText(r.code, 'That number did not accept the text.');
      return { error: `We could not text that number. ${why}` };
    }
    settle(id, { status: 'sent', provider_sid: r.sid, provider_status: r.status, sent_at: now() });
    const salt = crypto.randomBytes(8).toString('hex');
    q(`INSERT INTO sms_codes (user_id, phone, salt, hash, attempts, tz, consent_at, created_at, expires_at) VALUES (?,?,?,?,0,?,?,?,?)
       ON CONFLICT(user_id) DO UPDATE SET phone = excluded.phone, salt = excluded.salt, hash = excluded.hash, attempts = 0, tz = excluded.tz, consent_at = excluded.consent_at, created_at = excluded.created_at, expires_at = excluded.expires_at`)
      .run(user.id, phone, salt, hashCode(salt, code), validTz(tz) ? tz : (mine?.tz || SITE_TZ), t, t, t + CODE_MINUTES * 60_000);
    return { ok: true };
  }

  function checkCode(user, input) {
    const row = q('SELECT * FROM sms_codes WHERE user_id = ?').get(user.id);
    if (!row) return { error: 'There is no code waiting. Ask for a new one.' };
    if (row.expires_at <= now()) { q('DELETE FROM sms_codes WHERE user_id = ?').run(user.id); return { error: 'That code has expired. Ask for a new one.' }; }
    if (row.attempts >= 5) { q('DELETE FROM sms_codes WHERE user_id = ?').run(user.id); return { error: 'Too many wrong tries. Ask for a new code.' }; }
    q('UPDATE sms_codes SET attempts = attempts + 1 WHERE user_id = ?').run(user.id);
    const given = Buffer.from(hashCode(row.salt, String(input || '').replace(/\D/g, '')));
    const want = Buffer.from(row.hash);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return { error: `That code is not right. ${Math.max(0, 4 - row.attempts)} ${4 - row.attempts === 1 ? 'try' : 'tries'} left.` };
    try {
      tx(() => {
        const t = now();
        q(`INSERT INTO sms_contacts (user_id, phone, status, verified_at, consent_at, tz, quiet_start, quiet_end, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
           ON CONFLICT(user_id) DO UPDATE SET phone = excluded.phone, status = 'on', verified_at = excluded.verified_at, consent_at = excluded.consent_at, note = '', updated_at = excluded.updated_at`)
          .run(user.id, row.phone, 'on', t, row.consent_at, row.tz || SITE_TZ, 22 * 60, 7 * 60, t);
        q("UPDATE sms_outbox SET status = 'cancelled', reason = 'number', done_at = ? WHERE user_id = ? AND kind = 'msg' AND status = 'pending' AND phone != ?").run(t, user.id, row.phone);
        q('DELETE FROM sms_codes WHERE user_id = ?').run(user.id);
      });
    } catch { return { error: 'That number is already in use on this site.' }; }
    audit(user.id, 'sms_number_on', null, {});
    return { ok: true };
  }
  const cancelCode = (uid) => q('DELETE FROM sms_codes WHERE user_id = ?').run(uid);
  function removeNumber(user) {
    tx(() => {
      q("UPDATE sms_outbox SET status = 'cancelled', reason = 'number', done_at = ? WHERE user_id = ? AND kind = 'msg' AND status = 'pending'").run(now(), user.id);
      q('DELETE FROM sms_contacts WHERE user_id = ?').run(user.id);
      q('DELETE FROM sms_codes WHERE user_id = ?').run(user.id);
    });
    audit(user.id, 'sms_number_off', null, {});
  }
  function setContactStatus(uid, status) {
    const c = contactOf(uid); if (!c) return false;
    if (status === 'paused' && c.status !== 'on') return false;
    if (status === 'on' && !['paused', 'stopped', 'invalid'].includes(c.status)) return false;
    q('UPDATE sms_contacts SET status = ?, note = \'\', updated_at = ? WHERE user_id = ?').run(status, now(), uid);
    if (status === 'paused') q("UPDATE sms_outbox SET status = 'cancelled', reason = 'paused', done_at = ? WHERE user_id = ? AND kind = 'msg' AND status = 'pending'").run(now(), uid);
    return true;
  }
  function saveContactPrefs(uid, { tz, quietOn, quietStart, quietEnd }) {
    if (!contactOf(uid)) return { error: 'Add your number first.' };
    if (!validTz(tz)) return { error: 'Pick your time zone.' };
    let qs = null; let qe = null;
    if (quietOn) {
      qs = timeToMin(quietStart); qe = timeToMin(quietEnd);
      if (qs == null || qe == null) return { error: 'Pick a start and end time for quiet hours.' };
    }
    q('UPDATE sms_contacts SET tz = ?, quiet_start = ?, quiet_end = ?, updated_at = ? WHERE user_id = ?').run(tz, qs, qe, now(), uid);
    return { ok: true };
  }

  // ----- who a text goes to -----
  const activeUsers = () => q('SELECT id, display_name FROM users WHERE disabled = 0 ORDER BY display_name COLLATE NOCASE').all();
  function audienceUsers(kind, ref, senderId, includeMe) {
    let rows;
    if (kind === 'group') rows = q('SELECT u.id, u.display_name FROM group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ? AND u.disabled = 0').all(Number(ref) || 0);
    else if (kind === 'people') {
      const ids = String(ref).split(',').map(Number).filter(Number.isInteger);
      rows = ids.length ? q(`SELECT id, display_name FROM users WHERE disabled = 0 AND id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
    } else rows = q('SELECT id, display_name FROM users WHERE disabled = 0').all();
    if (kind !== 'people' && !includeMe) rows = rows.filter((u) => u.id !== senderId);
    return rows;
  }
  // {name} is the member's name as the site shows it ("Aunt May"); {first} is just its first word. Names here often include a title, so {name} is the safer one.
  const compose = (senderName, user, body) => `[${TAG}] ${senderName}: ${body.replaceAll('{name}', String(user.display_name)).replaceAll('{first}', shortName(String(user.display_name)))}`;
  const audienceLabel = (s) => {
    if (s.aud_kind === 'group') { const g = q('SELECT name FROM groups WHERE id = ?').get(Number(s.aud_ref)); return g ? `the ${g.name} group` : 'a group that was deleted'; }
    if (s.aud_kind === 'people') { const n = String(s.aud_ref).split(',').filter(Boolean).length; return `${n} chosen ${n === 1 ? 'person' : 'people'}`; }
    return 'everyone';
  };

  // Turns one send of a text into a waiting message for each person. Runs inside a transaction.
  function makeRun({ scheduleId = null, createdBy, kind, body, fireAt, audKind, audRef, includeMe, status = 'queued', note = '' }) {
    const t = now(); const c = cfg();
    const sender = q('SELECT display_name FROM users WHERE id = ?').get(createdBy)?.display_name || 'Someone';
    const users = status === 'queued' ? audienceUsers(audKind, audRef, createdBy, includeMe) : [];
    const runId = Number(q('INSERT INTO sms_runs (schedule_id, created_by, kind, status, note, body, sender_name, fire_at, created_at, total) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(scheduleId, createdBy, kind, status, note, body, sender, fireAt, t, users.length).lastInsertRowid);
    const counts = { noNumber: 0, muted: 0, capped: 0, held: 0 };
    if (status !== 'queued') return { runId, counts };
    let parts_over_site = false;
    let monthLeft = c.monthlyCap - usedSince(monthStart(t));
    let memberLeft = c.memberDaily - usedByMember(createdBy, t - 86_400_000);
    const grace = c.graceMin * 60_000;
    for (const u of users) {
      if (scheduleId && q('SELECT 1 FROM sms_mutes WHERE user_id = ? AND schedule_id = ?').get(u.id, scheduleId)) { counts.muted += 1; continue; }
      const ct = q("SELECT * FROM sms_contacts WHERE user_id = ? AND status = 'on'").get(u.id);
      if (!ct) { counts.noNumber += 1; continue; }
      const parts = smsParts(compose(sender, u, body)).parts;
      if (parts > monthLeft || parts > memberLeft) {
        counts.capped += 1; if (parts > monthLeft) parts_over_site = true;
        newOutbox({ runId, kind: 'msg', uid: u.id, phone: ct.phone, parts, status: 'skipped', reason: parts > monthLeft ? 'site limit' : 'daily limit', sendAfter: fireAt, expiresAt: fireAt });
        continue;
      }
      let sendAfter = fireAt;
      const until = quietEndsAt(ct.tz || SITE_TZ, ct.quiet_start, ct.quiet_end, fireAt);
      if (until) {
        if (until - fireAt > MAX_HOLD_MS) { newOutbox({ runId, kind: 'msg', uid: u.id, phone: ct.phone, parts, status: 'skipped', reason: 'quiet hours', sendAfter: fireAt, expiresAt: fireAt }); continue; }
        sendAfter = until; counts.held += 1;
      }
      monthLeft -= parts; memberLeft -= parts;
      newOutbox({ runId, kind: 'msg', uid: u.id, phone: ct.phone, parts, status: 'pending', sendAfter, expiresAt: sendAfter + grace });
    }
    q('UPDATE sms_runs SET no_number = ?, muted = ?, capped = ?, held = ? WHERE id = ?').run(counts.noNumber, counts.muted, counts.capped, counts.held, runId);
    if (parts_over_site) tellAdmins(`smscap:${new Date(monthStart(t)).toISOString().slice(0, 7)}`, 'The monthly text limit was reached', `Texts are being skipped until next month. If you want more, raise "Texts allowed per month" on the Texting page. This month ${usedSince(monthStart(t))} of ${c.monthlyCap} were used.`);
    return { runId, counts };
  }

  // ----- schedules: reading the form -----
  const cleanLine = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  function readForm(user, b, { editing = false } = {}) {
    const text = cleanText(b.text);
    if (!text) return { error: 'Type the message first.' };
    if (text.length > MAX_TEXT) return { error: `That message is ${text.length} characters long. The most is ${MAX_TEXT}.` };
    const v = { body: text, title: cleanLine(b.title, 40) };
    const aud = String(b.aud || 'everyone');
    if (aud === 'group') {
      const g = q('SELECT id FROM groups WHERE id = ?').get(Number(b.group_id));
      if (!g) return { error: 'Pick a group.' };
      v.aud_kind = 'group'; v.aud_ref = String(g.id);
    } else if (aud === 'people') {
      const ids = activeUsers().filter((u) => b[`u${u.id}`] === '1').map((u) => u.id);
      if (!ids.length) return { error: 'Pick at least one person.' };
      if (ids.length > MAX_PEOPLE) return { error: `Pick no more than ${MAX_PEOPLE} people.` };
      v.aud_kind = 'people'; v.aud_ref = ids.join(',');
    } else { v.aud_kind = 'everyone'; v.aud_ref = ''; }
    v.include_me = v.aud_kind !== 'people' && b.include_me === '1' ? 1 : 0;
    const mine = contactOf(user.id);
    v.tz = validTz(b.tz) ? b.tz : (mine?.tz || SITE_TZ);
    if (b.when === 'now') {
      if (editing) return { error: 'Use "Send now" on the list to send it again. Here, pick a date and time.' };
      v.now = true; v.repeat = 'once';
      return { value: v };
    }
    const date = parseDate(b.date) ? String(b.date) : ''; const time = parseTime(b.time);
    if (!date) return { error: 'Pick the date.' };
    if (!time) return { error: 'Pick the time.' };
    v.repeat = REPEATS.includes(b.repeat) ? b.repeat : 'once';
    v.local_date = date; v.local_time = time; v.weekdays = 0; v.ends_on = null;
    if (v.repeat === 'weekly') {
      for (let i = 0; i < 7; i++) if (b[`wd${i}`] === '1') v.weekdays |= 1 << i;
      if (!v.weekdays) return { error: 'Pick at least one day of the week.' };
    }
    if (v.repeat !== 'once' && b.ends) {
      if (!parseDate(b.ends)) return { error: 'The end date is not a real date.' };
      if (String(b.ends) < date) return { error: 'The end date is before the start date.' };
      v.ends_on = String(b.ends);
    }
    const first = firstRun(v, now());
    if (!first) return { error: v.repeat === 'once' ? 'That time has already passed. Pick a time that is still ahead.' : 'Nothing would be sent between the start and end dates. Change the dates.' };
    v.first = first;
    return { value: v };
  }

  const activeCount = (uid) => q("SELECT COUNT(*) AS n FROM sms_schedule WHERE created_by = ? AND state IN ('active', 'paused')").get(uid).n;
  function createSchedule(user, v) {
    if (provider.state() !== 'ok') return { error: 'Texting is not connected yet. Ask the site admin.' };
    if (!canSchedule(user)) return { error: 'You are not allowed to schedule texts. Ask the admin.' };
    if (activeCount(user.id) >= MAX_ACTIVE) return { error: `You already have ${MAX_ACTIVE} texts waiting or repeating. Delete one you do not need first.` };
    const t = now();
    const id = Number(q(`INSERT INTO sms_schedule (created_by, title, body, aud_kind, aud_ref, include_me, repeat, tz, local_date, local_time, weekdays, ends_on, next_run_at, next_local, state, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?)`)
      .run(user.id, v.title, v.body, v.aud_kind, v.aud_ref, v.include_me, v.repeat, v.tz, v.local_date, v.local_time, v.weekdays, v.ends_on, v.first.at, v.first.date, t, t).lastInsertRowid);
    audit(user.id, 'sms_schedule_add', id, { repeat: v.repeat });
    return { id };
  }
  function updateSchedule(user, s, v) {
    const t = now();
    q(`UPDATE sms_schedule SET title = ?, body = ?, aud_kind = ?, aud_ref = ?, include_me = ?, repeat = ?, tz = ?, local_date = ?, local_time = ?, weekdays = ?, ends_on = ?,
       next_run_at = ?, next_local = ?, state = ?, updated_at = ? WHERE id = ?`)
      .run(v.title, v.body, v.aud_kind, v.aud_ref, v.include_me, v.repeat, v.tz, v.local_date, v.local_time, v.weekdays, v.ends_on, v.first.at, v.first.date, s.state === 'paused' ? 'paused' : 'active', t, s.id);
    if (v.repeat === 'once') q('DELETE FROM sms_mutes WHERE schedule_id = ?').run(s.id);
    audit(user.id, 'sms_schedule_edit', s.id, { repeat: v.repeat });
  }
  function pauseSchedule(user, s) { q("UPDATE sms_schedule SET state = 'paused', updated_at = ? WHERE id = ? AND state = 'active'").run(now(), s.id); audit(user.id, 'sms_schedule_pause', s.id, {}); }
  function resumeSchedule(user, s) {
    const first = firstRun(s, now());
    if (first) q("UPDATE sms_schedule SET state = 'active', next_run_at = ?, next_local = ?, updated_at = ? WHERE id = ?").run(first.at, first.date, now(), s.id);
    else q("UPDATE sms_schedule SET state = 'done', next_run_at = NULL, updated_at = ? WHERE id = ?").run(now(), s.id);
    audit(user.id, 'sms_schedule_resume', s.id, {});
    return !!first;
  }
  function deleteSchedule(user, s) {
    tx(() => {
      q("UPDATE sms_outbox SET status = 'cancelled', reason = 'deleted', done_at = ? WHERE status = 'pending' AND run_id IN (SELECT id FROM sms_runs WHERE schedule_id = ?)").run(now(), s.id);
      q('DELETE FROM sms_schedule WHERE id = ?').run(s.id);
    });
    audit(user.id, 'sms_schedule_delete', s.id, {});
  }
  const setMuted = (uid, scheduleId, muted) => (muted
    ? q('INSERT OR IGNORE INTO sms_mutes (user_id, schedule_id) VALUES (?,?)').run(uid, scheduleId)
    : q('DELETE FROM sms_mutes WHERE user_id = ? AND schedule_id = ?').run(uid, scheduleId));

  // "Send now": a text right away, from the form or from a saved schedule.
  function sendNow(user, { body, audKind, audRef, includeMe, scheduleId = null }) {
    if (!live()) return { error: 'Texting is switched off or not connected right now.' };
    if (!canSchedule(user)) return { error: 'You are not allowed to send texts. Ask the admin.' };
    const t = now();
    const r = tx(() => makeRun({ scheduleId, createdBy: user.id, kind: 'manual', body, fireAt: t, audKind, audRef, includeMe }));
    audit(user.id, 'sms_send_now', r.runId, {});
    setImmediate(() => tick('save'));
    return r;
  }

  // Admin: a test text to the admin's own phone.
  async function sendTest(user) {
    const c = contactOf(user.id);
    if (!c || c.status !== 'on') return { error: 'Add and confirm your own number on the Texts page first.' };
    if (provider.state() !== 'ok') return { error: 'Twilio is not connected yet.' };
    const t = now();
    if (q("SELECT COUNT(*) AS n FROM sms_outbox WHERE kind = 'test' AND user_id = ? AND created_at > ?").get(user.id, t - 3600_000).n >= 5) return { error: 'That is enough tests for one hour.' };
    const body = `[${TAG}] Test text from ${SITE_NAME}. If you can read this, texting works.`;
    const id = newOutbox({ kind: 'test', uid: user.id, phone: c.phone, parts: smsParts(body).parts, status: 'sending', sendAfter: t, expiresAt: t + 600_000 });
    const r = await provider.send(c.phone, body);
    if (!r.ok) { settle(id, { status: 'failed', error_code: r.code || null, error_text: r.text || '', done_at: now() }); return { error: `Twilio said no: ${whyText(r.code, r.text)}${r.code ? ` (code ${r.code})` : ''}` }; }
    settle(id, { status: 'sent', provider_sid: r.sid, provider_status: r.status, sent_at: now() });
    return { ok: true };
  }

  // ----- the engine -----
  const state = { running: false, again: false, lastTickAt: 0, problem: null };

  function fireSchedule(id, t) {
    const s = q('SELECT * FROM sms_schedule WHERE id = ?').get(id);
    if (!s || s.state !== 'active' || !s.next_run_at || s.next_run_at > t) return null;
    const grace = cfg().graceMin * 60_000; const isLive = live();
    // Go through every time that came due. The latest one that is still inside the grace period goes out; older ones
    // are skipped: a text that arrives hours late (or after the site was asleep for days) does more harm than good.
    let at = s.next_run_at; let date = s.next_local; let fire = null; let missed = 0; let firstMissed = 0;
    for (let i = 0; i < 800; i++) {
      if (t - at <= grace) fire = { at, date };
      else { missed += 1; firstMissed = firstMissed || at; }
      const nx = nextRun(s, date);
      if (!nx || nx.at > t) break;
      at = nx.at; date = nx.date;
    }
    const next = s.repeat === 'once' ? null : firstRun(s, t);
    q('UPDATE sms_schedule SET next_run_at = ?, next_local = ?, last_run_at = ?, state = ?, updated_at = ? WHERE id = ?')
      .run(next ? next.at : null, next ? next.date : '', fire ? fire.at : s.last_run_at, next ? 'active' : 'done', t, s.id);
    const base = { scheduleId: s.id, createdBy: s.created_by, kind: 'scheduled', body: s.body, audKind: s.aud_kind, audRef: s.aud_ref, includeMe: s.include_me };
    const out = { s, run: null, missed: false, blocked: false };
    if (missed) {
      out.missed = true;
      makeRun({ ...base, fireAt: firstMissed, status: 'missed', note: missed === 1 ? 'The site was not running at the time and it was too late to send.' : `The site was not running, and ${missed} times were skipped because it was too late to send.` });
    }
    if (fire) {
      out.blocked = !isLive;
      out.run = makeRun({ ...base, fireAt: fire.at, status: isLive ? 'queued' : 'blocked', note: isLive ? '' : 'Texting was switched off or not connected.' }).runId;
    }
    return out;
  }
  function expandDue(t) {
    for (const s of q("SELECT id FROM sms_schedule WHERE state = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT 50").all(t)) {
      try {
        const r = tx(() => fireSchedule(s.id, t));
        if (r && (r.missed || r.blocked)) {
          const msg = r.blocked ? 'Texting was switched off or not connected when it was due, so it was not sent.' : 'It did not go out. The site was not running when it was due, and sending it late could confuse people. Open Texts to send it now or set a new time.';
          notifier.notify({ to: [r.s.created_by], type: 'texts', title: `A scheduled text did not go out: ${clip(r.s.body, 50)}`, body: msg, url: '/texts', ref: `smsmiss:${r.s.id}`, merge: true });
        }
      } catch (e) { console.error('scheduled text failed:', e.message); }
    }
  }

  function housekeeping(t) {
    q("UPDATE sms_outbox SET status = 'unknown', error_text = 'The site stopped while sending this one. It may or may not have gone out.', done_at = ? WHERE status = 'sending' AND claimed_at < ?").run(t, t - 120_000);
    q("UPDATE sms_outbox SET status = 'expired', error_text = 'It was too late to send by the time the site was able to.', done_at = ? WHERE status = 'pending' AND expires_at <= ?").run(t, t);
    q('DELETE FROM sms_codes WHERE expires_at < ?').run(t - 3600_000);
    if (t - (state.lastClean || 0) > 3600_000) {
      state.lastClean = t;
      q('DELETE FROM sms_runs WHERE created_at < ?').run(t - 90 * 86_400_000);
      q('DELETE FROM sms_outbox WHERE created_at < ? AND run_id IS NULL').run(t - 90 * 86_400_000);
    }
  }

  function claimNext(t) {
    const r = q("SELECT * FROM sms_outbox WHERE status = 'pending' AND kind = 'msg' AND send_after <= ? AND expires_at > ? ORDER BY send_after, id LIMIT 1").get(t, t);
    if (!r) return null;
    const n = q("UPDATE sms_outbox SET status = 'sending', claimed_at = ?, attempts = attempts + 1 WHERE id = ? AND status = 'pending'").run(t, r.id).changes;
    return n ? { ...r, attempts: r.attempts + 1 } : null;
  }

  async function deliver(row) {
    const run = q('SELECT * FROM sms_runs WHERE id = ?').get(row.run_id);
    const user = q('SELECT id, display_name, disabled FROM users WHERE id = ?').get(row.user_id);
    const contact = q("SELECT 1 FROM sms_contacts WHERE user_id = ? AND phone = ? AND status = 'on'").get(row.user_id, row.phone);
    if (!run || !user || user.disabled || !contact) { settle(row.id, { status: 'skipped', reason: 'number off', done_at: now() }); return; }
    const r = await provider.send(row.phone, compose(run.sender_name, user, run.body));
    const t = now();
    if (r.ok) { settle(row.id, { status: 'sent', provider_sid: r.sid, provider_status: r.status, sent_at: t, error_code: null, error_text: '' }); state.problem = null; return; }
    const base = { error_code: r.code || null, error_text: r.text || '' };
    if (r.kind === 'stopped') {
      settle(row.id, { ...base, status: 'failed', reason: 'stopped', done_at: t });
      flagContact(row.user_id, row.phone, 'stopped', 'You replied STOP, so phone companies block our texts.');
    } else if (r.kind === 'badnumber') {
      settle(row.id, { ...base, status: 'failed', reason: 'bad number', done_at: t });
      flagContact(row.user_id, row.phone, 'invalid', 'This number cannot get texts. Check it, or change it to a mobile number.');
    } else if (r.kind === 'config') {
      state.problem = { code: r.code || 0, text: whyText(r.code, r.text), at: t, until: t + envNum('SMS_PROBLEM_MS', 300_000) };
      settle(row.id, { status: 'pending', attempts: Math.max(0, row.attempts - 1) });
      tellAdmins(`smsconfig:${r.code || 'x'}`, 'Texting needs attention', whyText(r.code, r.text));
    } else if (r.kind === 'retry' && row.attempts < MAX_TRIES && t + BACKOFF[row.attempts - 1] * envNum('SMS_RETRY_SCALE', 1) < row.expires_at) {
      settle(row.id, { ...base, status: 'pending', send_after: t + BACKOFF[row.attempts - 1] * envNum('SMS_RETRY_SCALE', 1) });
    } else {
      settle(row.id, { ...base, status: 'failed', reason: r.kind === 'retry' ? 'gave up' : '', done_at: t });
    }
  }

  async function drain(deadline) {
    const pace = Number(process.env.SMS_PACE_MS || 250);
    while (Date.now() < deadline) {
      if (state.problem && state.problem.until > now()) return;       // wait out an account problem; a retry after the wait is the probe
      const row = claimNext(now());
      if (!row) return;
      try { await deliver(row); } catch (e) { console.error('sending a text failed:', e.message); settle(row.id, { status: 'unknown', error_text: 'Something went wrong inside the site while sending.', done_at: now() }); }
      await sleep(pace);
    }
  }

  // Twilio tells us afterwards whether the phone company took the text.
  async function checkSent(deadline) {
    const t = now();
    const rows = q(`SELECT * FROM sms_outbox WHERE status = 'sent' AND provider_sid != '' AND sent_at > ? AND ((checked_at IS NULL AND sent_at < ?) OR checked_at < ?) ORDER BY id LIMIT 15`).all(t - 3 * 3600_000, t - envNum('SMS_CHECK_FIRST_MS', 10_000), t - envNum('SMS_CHECK_EVERY_MS', 90_000));
    for (const row of rows) {
      if (Date.now() > deadline) return;
      const r = await provider.fetchStatus(row.provider_sid);
      const at = now();
      if (!r.ok) { q('UPDATE sms_outbox SET checked_at = ? WHERE id = ?').run(at, row.id); continue; }
      if (r.status === 'delivered' || r.status === 'read') settle(row.id, { status: 'delivered', provider_status: r.status, checked_at: at, done_at: at });
      else if (r.status === 'undelivered' || r.status === 'failed' || r.status === 'canceled') {
        settle(row.id, { status: r.status === 'undelivered' ? 'undelivered' : 'failed', provider_status: r.status, error_code: r.code, error_text: r.text, checked_at: at, done_at: at });
        if (REGISTRATION.has(r.code)) tellAdmins(`smsconfig:${r.code}`, 'Phone companies are blocking our texts', whyText(r.code));
        if (r.code === 30006 || r.code === 30005) flagContact(row.user_id, row.phone, 'invalid', 'This number cannot get texts. Check it, or change it to a mobile number.');
      } else settle(row.id, { provider_status: r.status, checked_at: at });
    }
  }

  // Tell the person who made a text if it did not reach someone. One alert per text, folded together if more fail later.
  function sendAlerts() {
    const rows = q(`SELECT o.id, o.run_id, o.status, o.error_code, o.reason, u.display_name AS who, r.created_by, r.body FROM sms_outbox o
                    JOIN sms_runs r ON r.id = o.run_id JOIN users u ON u.id = o.user_id
                    WHERE o.alerted = 0 AND o.kind = 'msg' AND (o.status IN ('failed','undelivered','unknown','expired') OR (o.status = 'skipped' AND o.reason IN ('site limit','daily limit','quiet hours'))) ORDER BY o.id LIMIT 200`).all();
    const byRun = new Map();
    for (const r of rows) byRun.set(r.run_id, [...(byRun.get(r.run_id) || []), r]);
    for (const [runId, list] of byRun) {
      // One alert per text. Later failures fold into it, so it always lists every problem so far, not just the newest batch.
      const all = q(`SELECT o.status, o.error_code, o.reason, u.display_name AS who FROM sms_outbox o JOIN users u ON u.id = o.user_id
                     WHERE o.run_id = ? AND o.kind = 'msg' AND (o.status IN ('failed','undelivered','unknown','expired') OR (o.status = 'skipped' AND o.reason IN ('site limit','daily limit','quiet hours'))) ORDER BY o.id`).all(runId);
      const SKIPS = { 'site limit': 'the family\'s monthly text limit was reached', 'daily limit': 'your daily text limit was reached', 'quiet hours': 'it fell in their quiet hours' };
      const lines = all.slice(0, 4).map((r) => `${r.who}: ${r.status === 'skipped' ? SKIPS[r.reason] : r.status === 'unknown' ? 'it may or may not have gone out' : r.status === 'expired' ? 'it was too late to send' : whyText(r.error_code, r.reason === 'stopped' ? WHY[21610] : '')}`);
      notifier.notify({
        to: [list[0].created_by], type: 'texts', title: `A text did not reach everyone: ${clip(list[0].body, 40)}`,
        body: `${lines.join(' · ')}${all.length > 4 ? ` · and ${all.length - 4} more` : ''}`, url: '/texts', ref: `smsrun:${runId}`, merge: true,
      });
      q(`UPDATE sms_outbox SET alerted = 1 WHERE id IN (${list.map(() => '?').join(',')})`).run(...list.map((r) => r.id));
    }
  }

  // Do everything that is due. Safe to call at any time, from anywhere, as often as you like.
  async function tick(source = 'timer') {
    if (state.running) { state.again = true; return { busy: true }; }
    state.running = true;
    try {
      for (let round = 0; round < 3; round++) {
        state.again = false;
        const started = Date.now();
        housekeeping(started);
        expandDue(started);
        if (live()) { await drain(started + 20_000); await checkSent(started + 26_000); }
        sendAlerts();
        state.lastTickAt = Date.now();
        if (!state.again) break;
      }
    } catch (e) { console.error('text tick failed:', e.message); } finally { state.running = false; }
    return { ok: true, source };
  }

  // The newest problems, for the admin page.
  const problems = (limit = 30) => q(`SELECT o.*, u.display_name AS who, r.sender_name, r.body AS run_body FROM sms_outbox o JOIN users u ON u.id = o.user_id LEFT JOIN sms_runs r ON r.id = o.run_id
    WHERE o.status IN ('failed','undelivered','unknown','expired') ORDER BY o.id DESC LIMIT ?`).all(limit);

  return {
    provider, cfg, saveCfg, live, canSchedule, usage, usedSince, monthStart, contactOf, codeOf, startVerify, checkCode, cancelCode, removeNumber, setContactStatus, saveContactPrefs,
    activeUsers, audienceUsers, audienceLabel, compose, readForm, createSchedule, updateSchedule, pauseSchedule, resumeSchedule, deleteSchedule, setMuted, sendNow, sendTest,
    tick, problems, state, tellAdmins, MAX_TEXT,
  };
}
