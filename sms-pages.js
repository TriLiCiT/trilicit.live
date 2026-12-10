// The Texts pages: each member's phone number and quiet hours, scheduling texts, what was sent and how it went, and the
// admin's connection, limits and problems page. The sending itself lives in sms.js.
import { esc, avatar, nameTag, when, fullTime } from './views.js';
import { fmtWhen, fmtClock, weekdayNames, parseDate, validTz, utcToLocal, addDays, prettyPhone, lastFour, minToTime } from './sms-time.js';
import { SITE_TZ, MAX_TEXT, whyText, WHY } from './sms.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ord = (n) => { const s = ['th', 'st', 'nd', 'rd']; const v = n % 100; return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`; };
const fmtDay = (d) => { const p = parseDate(d); return p ? `${MONTHS[p.mo - 1]} ${p.d}, ${p.y}` : ''; };
const ZONES = [
  ['America/New_York', 'Eastern time (New York)'], ['America/Chicago', 'Central time (Chicago)'], ['America/Denver', 'Mountain time (Denver)'], ['America/Phoenix', 'Arizona (no daylight time)'],
  ['America/Los_Angeles', 'Pacific time (Los Angeles)'], ['America/Anchorage', 'Alaska'], ['Pacific/Honolulu', 'Hawaii'], ['America/Halifax', 'Atlantic time (Halifax)'], ['America/St_Johns', 'Newfoundland'],
  ['America/Toronto', 'Eastern time (Toronto)'], ['America/Winnipeg', 'Central time (Winnipeg)'], ['America/Edmonton', 'Mountain time (Edmonton)'], ['America/Vancouver', 'Pacific time (Vancouver)'],
  ['Europe/London', 'London'], ['Europe/Paris', 'Central Europe (Paris)'], ['Asia/Tokyo', 'Japan'], ['Australia/Sydney', 'Sydney'], ['Pacific/Auckland', 'New Zealand'], ['UTC', 'UTC'],
];
const PRESETS = {
  reminder: { label: '📅 Event reminder', hint: 'Remind people about a get-together. Pick when the reminder should go out, such as the day before or a few hours ahead. You can make a second one for later.', text: "Reminder: family dinner Saturday at 5 at Ray's. Bring a dish to share!", v: { repeat: 'once', time: '17:00' } },
  birthday: { label: '🎂 Birthday or anniversary', hint: 'Pick the date of the birthday or anniversary. It repeats every year, and the year you pick does not matter. To wish the person happy birthday, choose "Pick people" and tick just them.', text: 'Happy birthday, {name}! 🎂 Love from the whole family.', v: { repeat: 'yearly', time: '08:00' } },
  announce: { label: '📣 Announcement', hint: 'Sends right away to everyone you choose.', text: 'Big news: ', v: { when: 'now' } },
  daily: { label: '☀️ Daily nudge', hint: 'Goes out every day at the time you pick. Anyone who gets it can switch it off for themselves.', text: 'Good morning, {name}! ', v: { repeat: 'daily', time: '08:00' } },
  weekly: { label: '🗓️ Weekly nudge', hint: 'Goes out on the days of the week you tick. Anyone who gets it can switch it off for themselves.', text: 'Weekly check-in: ', v: { repeat: 'weekly', time: '09:00', wd: 1 << 1 } },
};
const NOTES = {
  saved: 'Saved.', added: 'Done. Your text is scheduled.', sent: 'On its way. Watch the results under Recent texts.', deleted: 'Deleted.', paused: 'Paused.', resumed: 'Back on.',
  number: 'Your number is confirmed. You will now get texts.', removed: 'Your number was removed.', retry: 'Okay. We will try texting you again.', muted: 'Done. You will not get that one.', unmuted: 'Done. You will get that one again.',
  tested: 'Test text sent. Check your phone.',
};
const noteFor = (req) => (Object.hasOwn(NOTES, String(req.query.note)) ? NOTES[String(req.query.note)] : '');
const ROW_BAD = new Set(['failed', 'undelivered', 'unknown', 'expired']);

export function mountSms(app, ctx, sms) {
  const { q, now, page, csrfField, requireAdmin, audit } = ctx;
  const T = sms.provider;
  const connected = () => T.state() === 'ok';

  const tzName = (z) => (ZONES.find(([k]) => k === z)?.[1]) || String(z || '').replace(/_/g, ' ');
  function tzSelect(name, value, { auto = false } = {}) {
    const known = ZONES.some(([z]) => z === value);
    const opts = (!known && validTz(value) ? [[value, value.replace(/_/g, ' ')]] : []).concat(ZONES);
    const pick = value || SITE_TZ;
    return `<select name="${name}"${auto ? ' data-tz-auto="1"' : ''}>${opts.map(([z, l]) => `<option value="${esc(z)}"${z === pick ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  }
  function repeatLabel(s) {
    const t = fmtClock(s.local_time); const a = parseDate(s.local_date);
    const until = s.ends_on ? `, until ${fmtDay(s.ends_on)}` : '';
    if (s.repeat === 'daily') return `Every day at ${t}${until}`;
    if (s.repeat === 'weekly') return `Every ${weekdayNames.filter((_, i) => s.weekdays & (1 << i)).join(', ')} at ${t}${until}`;
    if (s.repeat === 'monthly') return `Monthly on the ${ord(a.d)} at ${t}${until}`;
    if (s.repeat === 'yearly') return `Every year on ${MONTHS[a.mo - 1]} ${a.d} at ${t}${until}`;
    return 'One time';
  }
  const nameOf = (id) => q('SELECT display_name FROM users WHERE id = ?').get(id)?.display_name || 'someone';
  const snip = (s, n = 70) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

  // ---------- results of each send ----------
  function runRows(runId) { return q('SELECT o.*, u.display_name AS who FROM sms_outbox o JOIN users u ON u.id = o.user_id WHERE o.run_id = ? ORDER BY u.display_name COLLATE NOCASE').all(runId); }
  function recipLabel(r, tz) {
    switch (r.status) {
      case 'delivered': return '✅ delivered';
      case 'sent': return '✓ sent, waiting for the phone company to confirm';
      case 'pending': case 'sending': return r.send_after > now() + 60_000 ? `⏳ waiting until ${fmtWhen(tz, r.send_after, { zone: false })} (their quiet hours)` : '⏳ about to send';
      case 'failed': case 'undelivered': return `⚠️ ${whyText(r.error_code, r.reason === 'stopped' ? WHY[21610] : r.reason === 'gave up' ? 'Twilio could not be reached after several tries.' : '')}`;
      case 'unknown': return '⚠️ may or may not have gone out (the site stopped while sending)';
      case 'expired': return '⚠️ it was too late to send by the time the site could';
      case 'skipped': return `skipped (${r.reason || 'not sent'})`;
      case 'cancelled': return 'cancelled';
      default: return r.status;
    }
  }
  function tally(rows) {
    const n = { delivered: 0, sent: 0, waiting: 0, bad: 0, skipped: 0 };
    for (const r of rows) {
      if (r.status === 'delivered') n.delivered += 1; else if (r.status === 'sent') n.sent += 1;
      else if (r.status === 'pending' || r.status === 'sending') n.waiting += 1; else if (ROW_BAD.has(r.status)) n.bad += 1; else n.skipped += 1;
    }
    return n;
  }
  function runLine(run, rows) {
    if (run.status === 'missed') return '⚠️ did not go out';
    if (run.status === 'blocked') return '⚠️ not sent (texting was off)';
    const n = tally(rows); const bits = [];
    if (n.delivered) bits.push(`✅ ${n.delivered} delivered`);
    if (n.sent) bits.push(`✓ ${n.sent} sent`);
    if (n.waiting) bits.push(`⏳ ${n.waiting} waiting`);
    if (n.bad) bits.push(`⚠️ ${n.bad} did not go through`);
    if (n.skipped) bits.push(`${n.skipped} skipped`);
    if (!bits.length) bits.push(run.total ? 'nobody had texts turned on' : 'nobody to text');
    return bits.join(' · ');
  }
  function runBlock(run, tz) {
    const rows = runRows(run.id);
    const extra = [];
    if (run.no_number) extra.push(`${run.no_number} ${run.no_number === 1 ? 'person has' : 'people have'} not turned texts on`);
    if (run.muted) extra.push(`${run.muted} turned this one off for themselves`);
    return `<details class="sms-run"><summary><b>${esc(snip(run.body, 60))}</b> <span class="muted small">· ${fmtWhen(tz, run.fire_at, { zone: false })}</span><br><span class="small">${esc(runLine(run, rows))}</span></summary>
      ${run.note ? `<p class="muted small">${esc(run.note)}</p>` : ''}
      ${rows.length ? `<ul class="list sms-recips">${rows.map((r) => `<li><span>${avatar(r.who, 'sm')} ${esc(r.who)}</span> <span class="muted small">${esc(recipLabel(r, tz))}</span></li>`).join('')}</ul>` : ''}
      ${extra.length ? `<p class="muted small">${esc(extra.join('. '))}.</p>` : ''}</details>`;
  }

  // ---------- the member page ----------
  function phoneCard(req) {
    const uid = req.user.id; const c = sms.contactOf(uid); const code = sms.codeOf(uid);
    if (!connected()) return `<section class="card stack"><h2>Your phone</h2><p class="muted">Texting is not connected yet.${req.user.is_admin ? ' <a href="/admin/texts">Connect it here</a>.' : ' Ask the site admin to set it up.'}</p></section>`;
    const disclosure = `<label class="check opt-row"><input type="checkbox" name="consent" value="1" required><span>I agree to get texts from this site at this number: a confirmation code, and the texts family members choose to send me (reminders, birthdays, announcements, nudges). How many depends on what the family sets up. Message and data rates may apply. I can reply <b>STOP</b> to any text to stop them, or pause or remove my number here at any time.</span></label>`;
    const addForm = (label) => `<form method="post" action="/texts/number" class="stack">${csrfField(req)}<input type="hidden" name="tz" class="js-tz" value="${esc(c?.tz || '')}">
        <label>Mobile number (US or Canada)<input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(555) 123-4567" required maxlength="30"></label>
        ${disclosure}<div><button class="btn primary">${label}</button></div></form>`;
    if (code) {
      return `<section class="card stack"><h2>Your phone</h2>
        <p>We texted a 6-digit code to <b>${esc(prettyPhone(code.phone))}</b>. It works for 10 minutes. It can take a minute to arrive.</p>
        <form method="post" action="/texts/number/verify" class="row">${csrfField(req)}<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" placeholder="123456" required style="max-width:10rem" data-focus="1"><button class="btn primary">Confirm</button></form>
        <form method="post" action="/texts/number/cancel">${csrfField(req)}<button class="link">Use a different number</button></form></section>`;
    }
    if (!c) {
      return `<section class="card stack"><h2>Your phone</h2>
        <p class="muted">Add your mobile number to get texts from the family. You confirm it with a code, and nobody else can add your number for you.</p>${addForm('Text me a code')}</section>`;
    }
    const sender = T.senderNumber();
    const statusBox = {
      on: '<p class="ok">✅ Texts are <b>on</b> for this number.</p>',
      paused: '<p class="note-box">⏸ Texts are <b>paused</b>. You will not get any until you turn them back on.</p>',
      stopped: `<div class="note-box stack tight"><b>🛑 Texts to this number are stopped.</b><span>${esc(c.note || 'You replied STOP, so phone companies block our texts.')}</span><span>${sender ? `Text <b>START</b> to <b>${esc(prettyPhone(sender) || sender)}</b>, or reply START to any text you got from us.` : 'Reply <b>START</b> to any text you got from us.'} Then press the button.</span>
        <form method="post" action="/texts/number/retry">${csrfField(req)}<button class="btn small">I texted START</button></form></div>`,
      invalid: `<div class="note-box stack tight"><b>⚠️ This number is not working.</b><span>${esc(c.note || 'It cannot get texts.')}</span></div>`,
    }[c.status];
    const quietOn = c.quiet_start != null && c.quiet_end != null && c.quiet_start !== c.quiet_end;
    return `<section class="card stack"><h2>Your phone</h2>
      <p>Your number: <b>${esc(prettyPhone(c.phone))}</b></p>${statusBox}
      <div class="row">
        ${c.status === 'on' ? `<form method="post" action="/texts/number/pause">${csrfField(req)}<button class="btn small">Pause texts</button></form>` : ''}
        ${c.status === 'paused' ? `<form method="post" action="/texts/number/resume">${csrfField(req)}<button class="btn small primary">Turn texts back on</button></form>` : ''}
        <button type="button" class="btn small" data-toggle="#change-number">Change number</button>
        <form method="post" action="/texts/number/remove" data-confirm="Remove your number? You will stop getting texts, and you can add it again any time.">${csrfField(req)}<button class="btn small danger">Remove my number</button></form>
      </div>
      <div id="change-number" class="stack" hidden><h3 class="sub">Use a different number</h3>${addForm('Text my new number a code')}</div>
      <form method="post" action="/texts/prefs" class="stack sms-prefs">${csrfField(req)}
        <h3 class="sub">When to text me</h3>
        <label>Your time zone ${tzSelect('tz', c.tz)}</label>
        <label class="check opt-row"><input type="checkbox" name="quiet_on" id="sms-quiet-on" value="1"${quietOn ? ' checked' : ''}><span><b>Quiet hours</b><span class="muted small block">A text that would arrive during these hours waits until they are over. If that would mean waiting most of a day, it is skipped instead, so nothing arrives stale.</span></span></label>
        <div class="row" id="sms-quiet-times"${quietOn ? '' : ' hidden'}>
          <label>From<input type="time" name="quiet_start" value="${quietOn ? minToTime(c.quiet_start) : '22:00'}"></label>
          <label>Until<input type="time" name="quiet_end" value="${quietOn ? minToTime(c.quiet_end) : '07:00'}"></label>
        </div>
        <div><button class="btn small">Save</button></div>
      </form></section>`;
  }

  function scheduleItem(req, s, { admin = false } = {}) {
    const back = admin ? '<input type="hidden" name="back" value="/admin/texts">' : '';
    const act = (what, label, { confirm = '', cls = '' } = {}) => `<form method="post" action="/texts/${s.id}/${what}"${confirm ? ` data-confirm="${esc(confirm)}"` : ''}>${csrfField(req)}${back}<button class="btn small ${cls}">${label}</button></form>`;
    const lastRun = q('SELECT * FROM sms_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT 1').get(s.id);
    const who = sms.audienceLabel(s);
    const next = s.state === 'active' && s.next_run_at ? `next: ${fmtWhen(s.tz, s.next_run_at)}` : s.state === 'paused' ? 'paused' : 'finished';
    return `<li class="sms-item">
      <div class="row between"><span class="sms-msg"><b>${esc(snip(s.body, 90))}</b></span><span>${s.state === 'paused' ? '<span class="tag off">paused</span>' : s.state === 'done' ? '<span class="tag off">finished</span>' : ''}</span></div>
      <div class="muted small">${admin ? `From ${esc(nameOf(s.created_by))} · ` : ''}To ${esc(who)} · ${esc(repeatLabel(s))} · ${esc(next)}</div>
      ${lastRun ? `<div class="small">${runBlock(lastRun, s.tz)}</div>` : ''}
      <div class="row">
        ${admin ? '' : `<a class="btn small" href="/texts/${s.id}/edit">Edit</a>`}
        ${s.state === 'active' ? act('pause', 'Pause') : s.state === 'paused' ? act('resume', 'Resume', { cls: 'primary' }) : ''}
        ${admin ? '' : act('sendnow', 'Send now', { confirm: `Send this text to ${who} right now?` })}
        ${admin ? '' : `<a class="btn small" href="/texts/new?copy=${s.id}">Copy</a>`}
        ${act('delete', 'Delete', { confirm: 'Delete this text? Anything waiting to go out is cancelled.', cls: 'danger' })}
      </div></li>`;
  }

  function mainPage(req, { error = '' } = {}) {
    const uid = req.user.id; const c = sms.contactOf(uid); const tz = c?.tz || SITE_TZ;
    const mine = q("SELECT * FROM sms_schedule WHERE created_by = ? ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, next_run_at, id DESC").all(uid);
    const runs = q('SELECT * FROM sms_runs WHERE created_by = ? ORDER BY id DESC LIMIT 12').all(uid);
    const incoming = q("SELECT * FROM sms_schedule WHERE created_by != ? AND state = 'active' AND repeat != 'once' ORDER BY id").all(uid)
      .filter((s) => sms.audienceUsers(s.aud_kind, s.aud_ref, s.created_by, s.include_me).some((u) => u.id === uid));
    const muted = new Set(q('SELECT schedule_id FROM sms_mutes WHERE user_id = ?').all(uid).map((r) => r.schedule_id));
    const cfg = sms.cfg(); const allowed = sms.canSchedule(req.user); const live = sms.live();
    const u = sms.usage();
    return page(req, {
      title: 'Texts', active: 'texts', body: `
    <div class="page-head"><h1>Texts</h1><span class="row">${req.user.is_admin ? '<a class="btn small" href="/admin/texts">Texting settings</a>' : ''}${connected() && allowed ? '<a class="btn small primary" href="/texts/new">＋ New text</a>' : ''}</span></div>
    ${noteFor(req) ? `<p class="ok">${esc(noteFor(req))}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}
    ${connected() && !cfg.enabled ? '<p class="note-box">Texting is switched off by the admin right now. Nothing will be sent until it is turned back on.</p>' : ''}
    <p class="muted">Send a text to family phones right now or at a time you pick, once or on a repeat: reminders, birthdays, announcements, daily or weekly nudges. People only get texts after they add and confirm their own number.</p>
    ${phoneCard(req)}
    ${connected() && !allowed ? '<p class="note-box">The admin has turned off scheduling texts for your account. You can still get texts.</p>' : ''}
    ${connected() && allowed ? `<section class="card stack"><h2>Start a text</h2>
      <div class="row">${Object.entries(PRESETS).map(([k, p]) => `<a class="btn small" href="/texts/new?preset=${k}">${esc(p.label)}</a>`).join('')}</div>
      <p class="muted small">This month the family has used ${u.used} of ${u.cap} texts. Long texts and texts with emoji count as more than one.${live ? '' : ' Sending is off right now.'}</p></section>` : ''}
    ${mine.length ? `<section class="card"><h2>Your texts</h2><ul class="sms-list">${mine.map((s) => scheduleItem(req, s)).join('')}</ul></section>` : ''}
    ${runs.length ? `<section class="card"><h2>Recent texts</h2><p class="muted small">Open one to see who got it. Times are in ${esc(tzName(tz))}.</p>${runs.map((r) => runBlock(r, tz)).join('')}</section>` : ''}
    ${incoming.length ? `<section class="card stack"><h2>Repeating texts you get</h2><p class="muted small">You can switch one off for yourself without leaving the family.</p>
      <ul class="sms-list">${incoming.map((s) => `<li class="sms-item"><div class="row between"><span><b>${esc(s.title || `A repeating text from ${nameOf(s.created_by)}`)}</b><br><span class="muted small">From ${esc(nameOf(s.created_by))} · ${esc(repeatLabel(s))}</span></span>
        <form method="post" action="/texts/${s.id}/${muted.has(s.id) ? 'unmute' : 'mute'}">${csrfField(req)}<button class="btn small${muted.has(s.id) ? ' primary' : ''}">${muted.has(s.id) ? 'Turn back on' : 'Stop these for me'}</button></form></div></li>`).join('')}</ul></section>` : ''}
    <script src="/static/js/texts.js" defer></script>`,
    });
  }

  // ---------- number routes ----------
  app.get('/texts', (req, res) => res.send(mainPage(req)));
  const done = (res, note, to = '/texts') => res.redirect(`${to}?note=${note}`);
  app.post('/texts/number', async (req, res) => {
    const r = await sms.startVerify(req.user, { phone: req.body.phone, consent: req.body.consent === '1', tz: String(req.body.tz || '') });
    if (r.error) return res.status(400).send(mainPage(req, { error: r.error }));
    res.redirect('/texts');
  });
  app.post('/texts/number/verify', (req, res) => {
    const r = sms.checkCode(req.user, req.body.code);
    if (r.error) return res.status(400).send(mainPage(req, { error: r.error }));
    done(res, 'number');
  });
  app.post('/texts/number/cancel', (req, res) => { sms.cancelCode(req.user.id); res.redirect('/texts'); });
  app.post('/texts/number/pause', (req, res) => { sms.setContactStatus(req.user.id, 'paused'); done(res, 'paused'); });
  app.post('/texts/number/resume', (req, res) => { sms.setContactStatus(req.user.id, 'on'); done(res, 'resumed'); });
  app.post('/texts/number/retry', (req, res) => { sms.setContactStatus(req.user.id, 'on'); done(res, 'retry'); });
  app.post('/texts/number/remove', (req, res) => { sms.removeNumber(req.user); done(res, 'removed'); });
  app.post('/texts/prefs', (req, res) => {
    const r = sms.saveContactPrefs(req.user.id, { tz: String(req.body.tz || ''), quietOn: req.body.quiet_on === '1', quietStart: req.body.quiet_start, quietEnd: req.body.quiet_end });
    if (r.error) return res.status(400).send(mainPage(req, { error: r.error }));
    done(res, 'saved');
  });

  // ---------- writing and editing a text ----------
  const tomorrow = (tz) => addDays(utcToLocal(tz, now()).date, 1);
  function formValues(req, { schedule = null, preset = '', body = null, copyOf = null } = {}) {
    const mineTz = sms.contactOf(req.user.id)?.tz || '';
    const base = { text: '', title: '', aud: 'everyone', group_id: '', people: new Set(), include_me: false, when: 'later', date: '', time: '09:00', tz: mineTz, repeat: 'once', wd: 0, ends: '', placeholder: '', hint: '' };
    const src = schedule || copyOf;
    if (src) {
      return { ...base, text: src.body, title: src.title, aud: src.aud_kind, group_id: src.aud_kind === 'group' ? src.aud_ref : '', people: new Set(src.aud_kind === 'people' ? src.aud_ref.split(',') : []), include_me: !!src.include_me,
        date: schedule ? src.local_date : '', time: src.local_time, tz: src.tz, repeat: src.repeat, wd: src.weekdays, ends: src.ends_on || '' };
    }
    if (body) {
      let wd = 0; for (let i = 0; i < 7; i++) if (body[`wd${i}`] === '1') wd |= 1 << i;
      const people = new Set(sms.activeUsers().filter((u) => body[`u${u.id}`] === '1').map((u) => String(u.id)));
      return { ...base, text: String(body.text ?? ''), title: String(body.title ?? ''), aud: ['group', 'people'].includes(body.aud) ? body.aud : 'everyone', group_id: String(body.group_id ?? ''), people, include_me: body.include_me === '1',
        when: body.when === 'now' ? 'now' : 'later', date: String(body.date ?? ''), time: String(body.time ?? '09:00'), tz: validTz(body.tz) ? body.tz : mineTz, repeat: String(body.repeat ?? 'once'), wd, ends: String(body.ends ?? '') };
    }
    const p = PRESETS[preset];
    return p ? { ...base, ...p.v, placeholder: p.text, hint: p.hint, text: '' } : base;
  }
  function formPage(req, { v, error = '', editing = null }) {
    const tz = validTz(v.tz) ? v.tz : SITE_TZ;
    const date = v.date || tomorrow(tz);
    const groups = q('SELECT id, name FROM groups ORDER BY name COLLATE NOCASE').all();
    const users = sms.activeUsers();
    const prefix = `[Smiths] ${req.user.display_name}: `.length;
    const days = weekdayNames.map((d, i) => `<label class="check sms-day"><input type="checkbox" name="wd${i}" value="1"${v.wd & (1 << i) ? ' checked' : ''}> ${d}</label>`).join('');
    const showLater = v.when !== 'now';
    return page(req, {
      title: editing ? 'Edit text' : 'New text', active: 'texts', body: `
    <p><a href="/texts" class="muted">← Texts</a></p>
    <h1>${editing ? 'Edit text' : 'New text'}</h1>
    ${!editing ? `<div class="row">${Object.entries(PRESETS).map(([k, p]) => `<a class="btn small" href="/texts/new?preset=${k}">${esc(p.label)}</a>`).join('')}</div>` : ''}
    ${v.hint ? `<p class="note-box">${esc(v.hint)}</p>` : ''}
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form method="post" action="${editing ? `/texts/${editing.id}/edit` : '/texts/new'}" class="stack" id="sms-form">
      ${csrfField(req)}
      <section class="card stack">
        <label>Message<textarea name="text" id="sms-text" rows="4" maxlength="${MAX_TEXT + 20}" required placeholder="${esc(v.placeholder || 'What should the text say?')}" data-prefix="${prefix}" data-max="${MAX_TEXT}">${esc(v.text)}</textarea></label>
        <div class="muted small" id="sms-count" aria-live="polite"></div>
        <p class="muted small">Every text starts with <span class="mono">[Smiths] ${esc(req.user.display_name)}:</span> so people know who it is from. Write <span class="mono">{name}</span> to put each person's name in it (like Aunt May), or <span class="mono">{first}</span> for just the first word.</p>
        <label>Short name (optional)<input name="title" maxlength="40" value="${esc(v.title)}" placeholder="Like: Sunday dinner"><span class="muted small block">People who get a repeating text see this name on their Texts page instead of the message.</span></label>
      </section>
      <fieldset class="sms-field"><legend>Who gets it</legend>
        <label class="check"><input type="radio" name="aud" value="everyone"${v.aud === 'everyone' ? ' checked' : ''}> Everyone</label>
        <label class="check"><input type="radio" name="aud" value="group"${v.aud === 'group' ? ' checked' : ''}> A group</label>
        <div id="aud-group"${v.aud === 'group' ? '' : ' hidden'}>${groups.length ? `<select name="group_id">${groups.map((g) => `<option value="${g.id}"${String(g.id) === String(v.group_id) ? ' selected' : ''}>${esc(g.name)}</option>`).join('')}</select>` : '<p class="muted small">There are no groups yet. An admin can make them on the Ping groups page.</p>'}</div>
        <label class="check"><input type="radio" name="aud" value="people"${v.aud === 'people' ? ' checked' : ''}> Pick people</label>
        <div id="aud-people" class="sms-people"${v.aud === 'people' ? '' : ' hidden'}>${users.map((u) => `<label class="check"><input type="checkbox" name="u${u.id}" value="1"${v.people.has(String(u.id)) ? ' checked' : ''}> ${avatar(u.display_name, 'sm')} ${esc(u.display_name)}</label>`).join('')}</div>
        <label class="check" id="aud-me"${v.aud === 'people' ? ' hidden' : ''}><input type="checkbox" name="include_me" value="1"${v.include_me ? ' checked' : ''}> Also text me a copy</label>
        <p class="muted small">Only people who added and confirmed their own number get a text. The results page shows who got it.</p>
      </fieldset>
      <fieldset class="sms-field"><legend>When</legend>
        ${editing ? '' : `<label class="check"><input type="radio" name="when" value="now"${v.when === 'now' ? ' checked' : ''}> Right now</label>`}
        <label class="check"><input type="radio" name="when" value="later"${showLater ? ' checked' : ''}> ${editing ? 'On this date and time' : 'On a date and time'}</label>
        <div id="when-later" class="stack"${showLater ? '' : ' hidden'}>
          <div class="row"><label>Date<input type="date" name="date" value="${esc(date)}"></label><label>Time<input type="time" name="time" value="${esc(v.time)}"></label></div>
          <label>Time zone ${tzSelect('tz', v.tz, { auto: !v.tz })}</label>
          <label>Repeat <select name="repeat" id="sms-repeat">${[['once', 'Does not repeat'], ['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month'], ['yearly', 'Every year']].map(([k, l]) => `<option value="${k}"${v.repeat === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
          <div id="rep-weekly" class="sms-days"${v.repeat === 'weekly' ? '' : ' hidden'}>${days}</div>
          <label id="rep-ends"${v.repeat === 'once' ? ' hidden' : ''}>Stop repeating after (optional)<input type="date" name="ends" value="${esc(v.ends)}"></label>
          <p class="muted small">Repeating texts keep the same clock time all year. A text that cannot go out within about an hour of its time (for example because the site was asleep) is skipped, and you are told.</p>
        </div>
      </fieldset>
      <div class="row"><button class="btn primary" id="sms-submit"${editing ? ' data-edit="1"' : ''}>${editing ? 'Save changes' : v.when === 'now' ? 'Send now' : 'Schedule it'}</button><a class="btn" href="/texts">Cancel</a></div>
    </form>
    <script src="/static/js/texts.js" defer></script>`,
    });
  }
  const guard = (req, res) => {
    if (!connected()) { res.status(400).send(mainPage(req, { error: 'Texting is not connected yet. Ask the site admin.' })); return false; }
    if (!sms.canSchedule(req.user)) { res.status(403).send(mainPage(req, { error: 'The admin has turned off scheduling texts for your account.' })); return false; }
    return true;
  };
  app.get('/texts/new', (req, res) => {
    if (!guard(req, res)) return;
    let copyOf = null;
    if (req.query.copy) { const s = q('SELECT * FROM sms_schedule WHERE id = ?').get(Number(req.query.copy)); if (s && s.created_by === req.user.id) copyOf = s; }
    res.send(formPage(req, { v: formValues(req, { preset: String(req.query.preset || ''), copyOf }) }));
  });
  app.post('/texts/new', (req, res) => {
    if (!guard(req, res)) return;
    const r = sms.readForm(req.user, req.body);
    if (r.error) return res.status(400).send(formPage(req, { v: formValues(req, { body: req.body }), error: r.error }));
    if (r.value.now) {
      const s = sms.sendNow(req.user, { body: r.value.body, audKind: r.value.aud_kind, audRef: r.value.aud_ref, includeMe: r.value.include_me });
      if (s.error) return res.status(400).send(formPage(req, { v: formValues(req, { body: req.body }), error: s.error }));
      return done(res, 'sent');
    }
    const c = sms.createSchedule(req.user, r.value);
    if (c.error) return res.status(400).send(formPage(req, { v: formValues(req, { body: req.body }), error: c.error }));
    setImmediate(() => sms.tick('save'));
    done(res, 'added');
  });

  function owned(req, res) {
    const s = q('SELECT * FROM sms_schedule WHERE id = ?').get(Number(req.params.id));
    if (!s) { res.status(404).send(mainPage(req, { error: 'That text is gone.' })); return null; }
    if (s.created_by !== req.user.id && !req.user.is_admin) { res.status(403).send(mainPage(req, { error: 'That text belongs to someone else.' })); return null; }
    return s;
  }
  const backTo = (req) => (req.body?.back === '/admin/texts' && req.user.is_admin ? '/admin/texts' : '/texts');
  app.get('/texts/:id(\\d+)/edit', (req, res) => {
    const s = owned(req, res); if (!s) return;
    if (s.created_by !== req.user.id) return res.status(403).send(mainPage(req, { error: 'Only the person who made a text can change it. You can pause or delete it.' }));
    res.send(formPage(req, { v: formValues(req, { schedule: s }), editing: s }));
  });
  app.post('/texts/:id(\\d+)/edit', (req, res) => {
    const s = owned(req, res); if (!s) return;
    if (s.created_by !== req.user.id) return res.status(403).send(mainPage(req, { error: 'Only the person who made a text can change it.' }));
    const r = sms.readForm(req.user, req.body, { editing: true });
    if (r.error) return res.status(400).send(formPage(req, { v: formValues(req, { body: req.body }), error: r.error, editing: s }));
    sms.updateSchedule(req.user, s, r.value);
    done(res, 'saved');
  });
  app.post('/texts/:id(\\d+)/pause', (req, res) => { const s = owned(req, res); if (!s) return; sms.pauseSchedule(req.user, s); done(res, 'paused', backTo(req)); });
  app.post('/texts/:id(\\d+)/resume', (req, res) => {
    const s = owned(req, res); if (!s) return;
    if (!sms.resumeSchedule(req.user, s)) return res.status(400).send(mainPage(req, { error: 'There is nothing left to send for that one (its date has passed), so it is finished. Edit it to pick a new time.' }));
    done(res, 'resumed', backTo(req));
  });
  app.post('/texts/:id(\\d+)/delete', (req, res) => { const s = owned(req, res); if (!s) return; sms.deleteSchedule(req.user, s); done(res, 'deleted', backTo(req)); });
  app.post('/texts/:id(\\d+)/sendnow', (req, res) => {
    const s = owned(req, res); if (!s) return;
    if (s.created_by !== req.user.id) return res.status(403).send(mainPage(req, { error: 'Only the person who made a text can send it.' }));
    const r = sms.sendNow(req.user, { body: s.body, audKind: s.aud_kind, audRef: s.aud_ref, includeMe: s.include_me, scheduleId: s.id });
    if (r.error) return res.status(400).send(mainPage(req, { error: r.error }));
    done(res, 'sent');
  });
  app.post('/texts/:id(\\d+)/:what(mute|unmute)', (req, res) => {
    const s = q('SELECT * FROM sms_schedule WHERE id = ?').get(Number(req.params.id));
    if (!s || s.repeat === 'once' || !sms.audienceUsers(s.aud_kind, s.aud_ref, s.created_by, s.include_me).some((u) => u.id === req.user.id)) return res.status(404).send(mainPage(req, { error: 'That text is gone.' }));
    sms.setMuted(req.user.id, s.id, req.params.what === 'mute');
    done(res, req.params.what === 'mute' ? 'muted' : 'unmuted');
  });

  // ---------- admin ----------
  function adminPage(req, { msg = '', error = '' } = {}) {
    const st = T.state(); const c = sms.cfg(); const u = sms.usage(); const beat = ctx.beat?.status() || {};
    const ago = (t) => (t ? when(t) : 'never');
    const contacts = q('SELECT c.*, u.display_name FROM sms_contacts c JOIN users u ON u.id = c.user_id WHERE u.disabled = 0 ORDER BY u.display_name COLLATE NOCASE').all();
    const members = q('SELECT id, display_name, is_admin FROM users WHERE disabled = 0 ORDER BY display_name COLLATE NOCASE').all();
    const byMember = q(`SELECT r.created_by AS id, COALESCE(SUM(o.parts), 0) AS parts FROM sms_outbox o JOIN sms_runs r ON r.id = o.run_id WHERE o.status IN ('pending','sending','sent','delivered','undelivered','unknown') AND o.created_at >= ? GROUP BY r.created_by`).all(u.since);
    const used = new Map(byMember.map((r) => [r.id, r.parts]));
    const schedules = q("SELECT * FROM sms_schedule ORDER BY CASE state WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, next_run_at LIMIT 100").all();
    const bad = sms.problems(25);
    const problem = sms.state.problem;
    const statusText = { on: 'on', paused: 'paused', stopped: 'stopped (replied STOP)', invalid: 'number not working' };
    const sender = T.senderLabel();
    const pinged = beat.lastPing && Date.now() - beat.lastPing < 3 * 60_000;
    return page(req, {
      title: 'Texting settings', active: 'admin', body: `
    <p><a href="/admin" class="muted">← Members</a> · <a href="/texts" class="muted">Texts</a></p>
    <h1>Texting settings</h1>
    ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}
    <section class="card stack"><h2>Connection to Twilio</h2>
      ${st === 'ok' ? `<p class="ok">✅ Connected. Texts are sent from <b>${esc(sender)}</b>.</p>` : st === 'invalid' ? `<p class="error">⚠️ Twilio is only partly set up:</p><ul>${T.problems().map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : '<p>Not connected yet. Texting uses <b>Twilio</b>, a company that sends texts for a small fee (about a cent or two each in the US). Nothing is sent, and members cannot add numbers, until this is connected.</p>'}
      ${problem ? `<p class="error">⚠️ The last send failed: ${esc(problem.text)}${problem.code ? ` (code ${problem.code})` : ''}. ${when(problem.at)}. Sending will try again in a few minutes.</p>` : ''}
      ${st === 'ok' ? '' : `<ol class="steps">
        <li>Make a free account at <b>twilio.com</b> and <b>upgrade it</b> (add a card). A free trial can only text numbers you verify one by one in Twilio.</li>
        <li>In Twilio, buy a phone number that can send texts. A <b>toll-free</b> number (starts 833, 844, 855…) is the simplest: get it <b>verified</b> in Twilio (Messaging → Toll-free verification). A local number needs A2P 10DLC registration instead.</li>
        <li>From the Twilio Console home page copy your <b>Account SID</b> and <b>Auth Token</b>.</li>
        <li>In Hostinger hPanel open this site's <b>Node.js app → Environment variables</b> and add <span class="mono">TWILIO_ACCOUNT_SID</span>, <span class="mono">TWILIO_AUTH_TOKEN</span> and <span class="mono">TWILIO_FROM</span> (your Twilio number like <span class="mono">+18335550123</span>). Never paste them anywhere else. Save and restart the app.</li>
        <li>Come back here, then add your own number on the Texts page and press <b>Send me a test text</b>.</li></ol>`}
      <form method="post" action="/admin/texts/test">${csrfField(req)}<button class="btn"${st === 'ok' ? '' : ' disabled'}>Send me a test text</button></form>
    </section>
    <section class="card stack"><h2>Keeping texts on time</h2>
      <p>${pinged ? `✅ The wake-up call is working (last one ${esc(ago(beat.lastPing))}).` : `⚠️ No wake-up call in the last few minutes${beat.lastPing ? ` (last one ${esc(ago(beat.lastPing))})` : ''}.`}</p>
      <p class="muted small">Hostinger puts the site to sleep when nobody visits for 5 minutes, and a sleeping site cannot send texts. A cron job in hPanel (Advanced → Cron Jobs) should open <span class="mono">${esc(`${req.protocol}://${req.get('host')}/cron/tick`)}</span> every minute. Until it does, texts only go out when someone visits, and a text that is more than ${c.graceMin} minutes late is skipped. Details are in HOSTINGER-SETUP.txt.</p>
      <p class="muted small">Last time texts were checked: ${esc(ago(beat.lastTick))}.</p>
    </section>
    <form method="post" action="/admin/texts" class="card stack">${csrfField(req)}<h2>Limits and rules</h2>
      <label class="check opt-row"><input type="checkbox" name="enabled" value="1"${c.enabled ? ' checked' : ''}><span><b>Texting is on</b><span class="muted small block">Turn this off to stop every text at once. Nothing waiting is sent while it is off.</span></span></label>
      <div class="row"><label>Texts allowed per month<input type="number" name="monthlyCap" min="0" max="100000" value="${c.monthlyCap}"></label>
        <label>Most one member can send per day<input type="number" name="memberDaily" min="0" max="5000" value="${c.memberDaily}"></label>
        <label>Send up to this many minutes late<input type="number" name="graceMin" min="5" max="720" value="${c.graceMin}"></label></div>
      <p class="muted small">This month: <b>${u.used}</b> of ${c.monthlyCap} used. A long text, or one with emoji, counts as more than one. Confirmation codes count too.</p>
      <label>Who can send and schedule texts<select name="who"><option value="members"${c.who === 'members' ? ' selected' : ''}>Any member</option><option value="admins"${c.who === 'admins' ? ' selected' : ''}>Admins only</option></select></label>
      <div><button class="btn primary">Save</button></div>
    </form>
    <section class="card"><h2>Who has texts</h2>
      <div class="table-wrap"><table class="members"><thead><tr><th>Name</th><th>Phone</th><th>Sent this month</th><th>Can schedule</th></tr></thead><tbody>
      ${members.map((m) => { const ct = contacts.find((x) => x.user_id === m.id); const blocked = c.blocked.includes(m.id); return `<tr>
        <td>${avatar(m.display_name, 'sm')} ${nameTag(m.display_name)}</td>
        <td>${ct ? `••• ${esc(lastFour(ct.phone))} <span class="muted small">${esc(statusText[ct.status] || ct.status)}</span>` : '<span class="muted">no number</span>'}</td>
        <td>${used.get(m.id) || 0}</td>
        <td>${c.who === 'admins' && !m.is_admin ? '<span class="muted">no (admins only)</span>' : `<form method="post" action="/admin/texts/block/${m.id}">${csrfField(req)}<button class="btn small${blocked ? ' danger' : ''}">${blocked ? 'Blocked. Allow' : 'Allowed. Block'}</button></form>`}</td></tr>`; }).join('')}
      </tbody></table></div></section>
    <section class="card"><h2>Scheduled texts</h2>${schedules.length ? `<ul class="sms-list">${schedules.map((s) => scheduleItem(req, s, { admin: true })).join('')}</ul>` : '<p class="muted">Nobody has scheduled a text yet.</p>'}</section>
    <section class="card"><h2>Recent problems</h2>${bad.length ? `<div class="table-wrap"><table class="members"><thead><tr><th>When</th><th>To</th><th>What happened</th></tr></thead><tbody>${bad.map((p) => `<tr><td class="nowrap">${fullTime(p.created_at, 'short')}</td><td>${esc(p.who)}${p.kind !== 'msg' ? ` <span class="muted small">(${esc(p.kind)})</span>` : ''}</td>
      <td>${esc(p.status === 'unknown' ? 'May or may not have gone out' : p.status === 'expired' ? 'Too late to send' : whyText(p.error_code, p.error_text))}${p.error_code ? ` <span class="muted small">code ${p.error_code}</span>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nothing has gone wrong.</p>'}</section>`,
    });
  }
  app.get('/admin/texts', requireAdmin, (req, res) => res.send(adminPage(req, { msg: noteFor(req) })));
  app.post('/admin/texts', requireAdmin, (req, res) => {
    const old = sms.cfg(); const b = req.body || {};
    const skipped = [];
    const int = (v, d, lo, hi, what) => {
      const n = Math.floor(Number(v));
      if (String(v ?? '').trim() !== '' && Number.isFinite(n) && n >= lo && n <= hi) return n;
      if (String(v ?? '').trim() !== '') skipped.push(`${what} must be a number from ${lo.toLocaleString('en-US')} to ${hi.toLocaleString('en-US')}`);
      return d;
    };
    const next = {
      ...old, enabled: b.enabled === '1', who: b.who === 'admins' ? 'admins' : 'members',
      monthlyCap: int(b.monthlyCap, old.monthlyCap, 0, 100_000, 'The monthly limit'), memberDaily: int(b.memberDaily, old.memberDaily, 0, 5000, 'The daily limit per member'),
      graceMin: int(b.graceMin, old.graceMin, 5, 720, 'The late-send window (minutes)'),
    };
    sms.saveCfg(next);
    audit(req.user.id, 'sms_settings', null, { enabled: next.enabled, monthlyCap: next.monthlyCap });
    res.send(adminPage(req, skipped.length ? { msg: `Saved, except: ${skipped.join('; ')}. Those were left as they were.` } : { msg: 'Saved.' }));
  });
  app.post('/admin/texts/test', requireAdmin, async (req, res) => {
    const r = await sms.sendTest(req.user);
    res.send(adminPage(req, r.error ? { error: r.error } : { msg: 'Test text sent. Check your phone. It can take a minute.' }));
  });
  app.post('/admin/texts/block/:id(\\d+)', requireAdmin, (req, res) => {
    const id = Number(req.params.id); const c = sms.cfg();
    if (!q('SELECT 1 FROM users WHERE id = ?').get(id)) return res.status(404).send(adminPage(req, { error: 'No such member.' }));
    c.blocked = c.blocked.includes(id) ? c.blocked.filter((x) => x !== id) : [...c.blocked, id];
    sms.saveCfg(c); audit(req.user.id, 'sms_block', id, { blocked: c.blocked.includes(id) });
    res.redirect('/admin/texts');
  });
}
