// Family life: the calendar (events with RSVPs and potluck sign-ups, birthdays, anniversaries and other yearly dates,
// with reminders on the day), the recipe book, and the family tree.
import { esc, when, avatar, nameTag, shortName } from './views.js';
import { linkify } from './links.js';
import { richWithMentions } from './mentions.js';
import { snippet } from './notify.js';
import { utcToLocal, addDays, localToUtc, validTz } from './sms-time.js';

const TZ = validTz(process.env.SITE_TIMEZONE || '') ? process.env.SITE_TIMEZONE : 'America/Chicago';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const clean = (s, n) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, n);
const one = (s, n) => clean(s, n).replace(/\s+/g, ' ');
const icon = (s) => String(s || '').replace(/[\u0000-\u001f\u007f<>&"']/g, '').trim().slice(0, 8);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || ''));
const pad = (n) => String(n).padStart(2, '0');
const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const ordinal = (n) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : n % 10 < 4 ? n % 10 : 0] || 'th'}`;
const fmtTime = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`; };
const fmtDay = (d, opts = { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { ...opts, timeZone: 'UTC' });
const today = () => utcToLocal(TZ, Date.now()).date;

export function mountFamily(app, ctx, F, { notifier, mentions }) {
  const { q, now, tx, page, csrfField, canDelete, audit } = ctx;
  const everyoneBut = (id) => mentions.users().map((u) => u.id).filter((x) => x !== id);

  // ---------- what happens on a day ----------
  // Every birthday, yearly date and event between two dates (inclusive), as { date, kind, title, ... }.
  function itemsBetween(from, to) {
    const out = [];
    const y0 = Number(from.slice(0, 4)); const y1 = Number(to.slice(0, 4));
    const inRange = (d) => d >= from && d <= to;
    const yearly = (month, day, y) => (month === 2 && day === 29 && !leap(y) ? `${y}-02-28` : `${y}-${pad(month)}-${pad(day)}`);
    for (const u of q("SELECT id, display_name, birthday FROM users WHERE disabled = 0 AND birthday != ''").all()) {
      const m = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(u.birthday); if (!m) continue;
      for (let y = y0; y <= y1; y++) {
        const d = yearly(Number(m[2]), Number(m[3]), y);
        if (inRange(d)) out.push({ date: d, kind: 'birthday', icon: '🎂', title: `${u.display_name}'s birthday`, extra: m[1] ? `turns ${y - Number(m[1])}` : '', href: `/family/${u.id}#wall`, user_id: u.id, name: u.display_name });
      }
    }
    for (const f of q('SELECT * FROM family_dates').all()) {
      for (let y = y0; y <= y1; y++) {
        const d = yearly(f.month, f.day, y);
        if (inRange(d)) out.push({ date: d, kind: f.kind, icon: f.icon || (f.kind === 'birthday' ? '🎂' : f.kind === 'anniversary' ? '💍' : '⭐'), title: f.title, extra: f.year && y > f.year ? (f.kind === 'birthday' ? `would be ${y - f.year}` : `${ordinal(y - f.year)}`) : '', href: '/calendar#dates', date_id: f.id });
      }
    }
    for (const e of q("SELECT * FROM events WHERE start_date <= ? AND COALESCE(NULLIF(end_date, ''), start_date) >= ? ORDER BY start_date, start_time").all(to, from)) {
      const last = e.end_date && e.end_date > e.start_date ? e.end_date : e.start_date;
      for (let d = e.start_date < from ? from : e.start_date; d <= last && d <= to; d = addDays(d, 1)) {
        out.push({ date: d, kind: 'event', icon: e.icon || '📅', title: e.title, time: d === e.start_date ? e.start_time : '', href: `/calendar/events/${e.id}`, event: e });
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date) || (a.kind === 'event') - (b.kind === 'event') || (a.time || '').localeCompare(b.time || ''));
  }
  const itemLine = (it, { date = false } = {}) => `<a class="cal-item cal-${it.kind}" href="${it.href}" title="${esc(it.title)}"><span class="cal-ic">${esc(it.icon)}</span> ${it.time ? `<b>${fmtTime(it.time)}</b> ` : ''}${esc(it.title)}${it.extra ? ` <span class="muted">(${esc(it.extra)})</span>` : ''}${date ? ` <span class="muted small">· ${fmtDay(it.date, { weekday: 'short', month: 'short', day: 'numeric' })}</span>` : ''}</a>`;

  // ---------- Home: today's banner and what is coming up ----------
  ctx.todayBanner = (req) => {
    const list = itemsBetween(today(), today());
    if (!list.length) return '';
    return `<section class="today-banner">${list.map((it) => `<div>${esc(it.icon)} <b>Today:</b> ${it.kind === 'birthday' ? `${it.user_id === req.user.id ? 'Happy birthday to you! 🎉' : `${esc(it.title)}${it.extra ? ` (${esc(it.extra)})` : ''}. <a href="${it.href}">Write on their wall</a>`}` : `<a href="${it.href}">${esc(it.title)}</a>${it.time ? ` at ${fmtTime(it.time)}` : ''}${it.extra ? ` <span class="muted">(${esc(it.extra)})</span>` : ''}`}</div>`).join('')}</section>`;
  };
  ctx.upcomingCard = () => {
    const list = itemsBetween(addDays(today(), 1), addDays(today(), 45)).slice(0, 6);
    return `<section class="card upcoming-card">
      <div class="card-head"><h2>📅 Coming up</h2><a href="/calendar" class="btn small">Calendar</a></div>
      ${list.length ? `<ul class="list cal-list">${list.map((it) => `<li>${itemLine(it, { date: true })}</li>`).join('')}</ul>` : '<p class="muted">Nothing on the calendar in the next few weeks. <a href="/calendar?new=1">Add an event</a> or put your birthday on <a href="/account#page">your account page</a>.</p>'}
    </section>`;
  };

  // ---------- the calendar ----------
  function calendarPage(req, { error = '' } = {}) {
    const t = today();
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : t.slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const first = `${month}-01`;
    const daysIn = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const lastDay = `${month}-${pad(daysIn)}`;
    const startDow = new Date(`${first}T12:00:00Z`).getUTCDay();
    const items = itemsBetween(first, lastDay);
    const byDay = new Map(); for (const it of items) byDay.set(it.date, [...(byDay.get(it.date) || []), it]);
    const prev = m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`; const next = m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
    const cells = [];
    for (let i = 0; i < startDow; i++) cells.push('<div class="cal-cell empty"></div>');
    for (let d = 1; d <= daysIn; d++) {
      const date = `${month}-${pad(d)}`; const list = byDay.get(date) || [];
      cells.push(`<div class="cal-cell${date === t ? ' today' : ''}${list.length ? ' busy' : ''}"><span class="cal-num">${d}</span>${list.map((it) => itemLine(it)).join('')}</div>`);
    }
    const upcoming = itemsBetween(t, addDays(t, 60));
    const dates = q('SELECT d.*, u.display_name AS who FROM family_dates d LEFT JOIN users u ON u.id = d.created_by ORDER BY d.month, d.day').all();
    const albums = q('SELECT id, name, icon FROM albums ORDER BY created_at DESC LIMIT 100').all();
    return page(req, {
      title: 'Calendar', active: 'calendar', body: `
    <div class="page-head"><h1>📅 Family calendar</h1><span class="row"><button type="button" class="btn small" data-toggle="#new-date">＋ Yearly date</button><button type="button" class="btn primary" data-toggle="#new-event">＋ New event</button></span></div>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}${req.query.ok === 'date' ? '<p class="ok">Added to the calendar. It comes back every year.</p>' : ''}${req.query.ok === 'deleted' ? '<p class="ok">Event deleted.</p>' : ''}
    <form id="new-event" class="card stack" method="post" action="/calendar/events"${req.query.new === '1' || error ? '' : ' hidden'}>${csrfField(req)}
      <h2>New event</h2>
      ${eventFields({ start_date: req.query.date && isDate(req.query.date) ? req.query.date : t }, albums)}
      <div><button class="btn primary">Add event</button></div>
    </form>
    <form id="new-date" class="card stack" method="post" action="/calendar/dates" hidden>${csrfField(req)}
      <h2>A date that comes back every year</h2>
      <p class="muted small">Anniversaries, remembrance days, birthdays of people without an account. Members add their own birthday on their account page.</p>
      <div class="row"><input name="icon" maxlength="8" placeholder="💍" class="icon-in" aria-label="Emoji"><input name="title" required maxlength="80" placeholder="e.g. Mom &amp; Dad's anniversary" class="grow" aria-label="What it is"></div>
      <div class="row"><select name="month" aria-label="Month" required>${MONTHS.map((n, i) => `<option value="${i + 1}">${n}</option>`).join('')}</select>
        <select name="day" aria-label="Day" required>${Array.from({ length: 31 }, (_, i) => `<option>${i + 1}</option>`).join('')}</select>
        <input name="year" inputmode="numeric" maxlength="4" placeholder="First year (optional)" class="year-in" aria-label="First year (optional)">
        <select name="kind" aria-label="Kind"><option value="anniversary">💍 Anniversary</option><option value="birthday">🎂 Birthday</option><option value="other">⭐ Other</option></select></div>
      <div><button class="btn primary">Add date</button></div>
    </form>
    <div class="cal-nav"><a class="btn small" href="/calendar?month=${prev}">‹ ${MONTHS[(m + 10) % 12].slice(0, 3)}</a><h2>${MONTHS[m - 1]} ${y}</h2><a class="btn small" href="/calendar?month=${next}">${MONTHS[m % 12].slice(0, 3)} ›</a>${month !== t.slice(0, 7) ? '<a class="btn small" href="/calendar">Today</a>' : ''}</div>
    <div class="cal-grid">${DAYS.map((d) => `<div class="cal-dow">${d}</div>`).join('')}${cells.join('')}</div>
    <div class="grid-home cal-below">
      <section class="card"><h2>Next 60 days</h2>${upcoming.length ? `<ul class="list cal-list">${upcoming.map((it) => `<li>${itemLine(it, { date: true })}</li>`).join('')}</ul>` : '<p class="muted">Nothing coming up.</p>'}</section>
      <section class="card" id="dates"><h2>Yearly dates</h2>${dates.length ? `<ul class="list">${dates.map((d) => `<li class="row between"><span>${esc(d.icon || (d.kind === 'anniversary' ? '💍' : d.kind === 'birthday' ? '🎂' : '⭐'))} <b>${esc(d.title)}</b> <span class="muted">${MONTHS[d.month - 1]} ${d.day}${d.year ? `, ${d.year}` : ''}</span></span>
        ${canDelete(req, d.created_by) ? `<form method="post" action="/calendar/dates/${d.id}/delete" data-confirm="Take this date off the calendar?">${csrfField(req)}<button class="link danger small">Remove</button></form>` : ''}</li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}
        <p class="muted small">Birthdays of members come from their account pages.</p></section>
    </div>`,
    });
  }
  function eventFields(e = {}, albums = []) {
    return `<div class="row"><input name="icon" maxlength="8" value="${esc(e.icon || '')}" placeholder="🎄" class="icon-in" aria-label="Emoji"><input name="title" required maxlength="100" value="${esc(e.title || '')}" placeholder="e.g. Christmas dinner" class="grow" aria-label="Event name"></div>
      <div class="grid-2"><label>Date<input type="date" name="start_date" required value="${esc(e.start_date || '')}"></label><label>Time <span class="muted small">(empty for all day)</span><input type="time" name="start_time" value="${esc(e.start_time || '')}"></label></div>
      <div class="grid-2"><label>Ends (date, optional)<input type="date" name="end_date" value="${esc(e.end_date || '')}"></label><label>Ends (time, optional)<input type="time" name="end_time" value="${esc(e.end_time || '')}"></label></div>
      <label>Where (optional)<input name="location" maxlength="160" value="${esc(e.location || '')}" placeholder="Grandma's house, 12 Oak St"></label>
      <label>Details (optional)<textarea name="description" rows="3" maxlength="3000" data-mentions placeholder="What to bring, parking, dress code…">${esc(e.description || '')}</textarea></label>
      <label class="check"><input type="checkbox" name="potluck" value="1"${e.potluck ? ' checked' : ''}> 🥧 Potluck: people sign up for what they're bringing</label>
      ${albums.length || !e.id ? `<label>Photo album <select name="album"><option value="">None</option>${e.id ? '' : '<option value="new">＋ Make a new album for it</option>'}${albums.map((a) => `<option value="${a.id}"${a.id === e.album_id ? ' selected' : ''}>${esc(a.icon || '🎉')} ${esc(a.name)}</option>`).join('')}</select></label>` : ''}`;
  }
  function readEvent(req) {
    const e = {
      title: one(req.body.title, 100), icon: icon(req.body.icon), start_date: String(req.body.start_date || ''), start_time: isTime(req.body.start_time) ? req.body.start_time : '',
      end_date: isDate(req.body.end_date) ? req.body.end_date : '', end_time: isTime(req.body.end_time) ? req.body.end_time : '',
      location: one(req.body.location, 160), description: clean(req.body.description, 3000), potluck: req.body.potluck === '1' ? 1 : 0,
    };
    if (!e.title) return { error: 'An event needs a name.' };
    if (!isDate(e.start_date)) return { error: 'Pick the date of the event.' };
    if (e.end_date && e.end_date < e.start_date) e.end_date = '';
    return { e };
  }
  function albumFor(req, value, e) {
    if (value === 'new') {
      const id = Number(q('INSERT INTO albums (name, description, icon, event_date, open, created_by, created_at) VALUES (?,?,?,?,1,?,?)').run(e.title.slice(0, 80), e.location, e.icon, e.start_date, req.user.id, now()).lastInsertRowid);
      audit(req.user.id, 'album_create', id, { name: e.title });
      return id;
    }
    return q('SELECT id FROM albums WHERE id = ?').get(Number(value))?.id || null;
  }
  app.get('/calendar', (req, res) => res.send(calendarPage(req)));
  app.post('/calendar/events', (req, res) => {
    const r = readEvent(req);
    if (r.error) return res.status(400).send(calendarPage(req, { error: r.error }));
    const e = r.e;
    const albumId = req.body.album ? albumFor(req, req.body.album, e) : null;
    const id = Number(q(`INSERT INTO events (title, description, location, start_date, start_time, end_date, end_time, icon, potluck, album_id, created_by, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.title, e.description, e.location, e.start_date, e.start_time, e.end_date, e.end_time, e.icon, e.potluck, albumId, req.user.id, now(), now()).lastInsertRowid);
    q("INSERT INTO event_rsvps (event_id, user_id, status, at) VALUES (?,?,'going',?)").run(id, req.user.id, now());
    audit(req.user.id, 'event_create', id, { title: e.title });
    notifier.notify({ to: everyoneBut(req.user.id), type: 'calendar', actor: req.user.id, title: `${req.user.display_name} added an event: ${e.title}`, body: `${fmtDay(e.start_date)}${e.start_time ? ` at ${fmtTime(e.start_time)}` : ''}${e.location ? ` · ${e.location}` : ''}`, url: `/calendar/events/${id}`, ref: `event:${id}` });
    res.redirect(`/calendar/events/${id}`);
  });
  app.post('/calendar/dates', (req, res) => {
    const title = one(req.body.title, 80); const month = Number(req.body.month); const day = Number(req.body.day);
    const year = /^\d{4}$/.test(String(req.body.year || '').trim()) ? Number(req.body.year) : null;
    if (!title || !(month >= 1 && month <= 12) || !(day >= 1 && day <= 31)) return res.status(400).send(calendarPage(req, { error: 'A yearly date needs a name, a month and a day.' }));
    const kind = ['anniversary', 'birthday', 'other'].includes(req.body.kind) ? req.body.kind : 'other';
    q('INSERT INTO family_dates (title, month, day, year, kind, icon, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)').run(title, month, day, year, kind, icon(req.body.icon), req.user.id, now());
    res.redirect('/calendar?ok=date#dates');
  });
  app.post('/calendar/dates/:id(\\d+)/delete', (req, res) => {
    const d = q('SELECT * FROM family_dates WHERE id = ?').get(Number(req.params.id));
    if (!d || !canDelete(req, d.created_by)) return res.status(403).send('Only the person who added it (or an admin) can remove it.');
    q('DELETE FROM family_dates WHERE id = ?').run(d.id);
    res.redirect('/calendar#dates');
  });

  // ---------- one event: RSVPs, potluck, album, add to my calendar ----------
  const eventById = (id) => q('SELECT e.*, u.display_name AS host FROM events e LEFT JOIN users u ON u.id = e.created_by WHERE e.id = ?').get(Number(id));
  const STATUS = { going: ['✅', 'Going'], maybe: ['🤔', 'Maybe'], no: ['❌', "Can't go"] };
  function eventPage(req, e, { error = '' } = {}) {
    const rsvps = q('SELECT r.*, u.display_name FROM event_rsvps r JOIN users u ON u.id = r.user_id WHERE r.event_id = ? ORDER BY r.at').all(e.id);
    const mine = rsvps.find((r) => r.user_id === req.user.id);
    const count = (s) => rsvps.filter((r) => r.status === s).reduce((n, r) => n + 1 + (s === 'going' ? r.guests : 0), 0);
    const items = e.potluck ? q('SELECT i.*, u.display_name AS who FROM event_items i LEFT JOIN users u ON u.id = i.claimed_by WHERE i.event_id = ? ORDER BY (i.claimed_by IS NOT NULL), i.id').all(e.id) : [];
    const album = e.album_id ? q('SELECT id, name, icon FROM albums WHERE id = ?').get(e.album_id) : null;
    const manage = canDelete(req, e.created_by);
    const past = (e.end_date || e.start_date) < today();
    const resolve = mentions.resolver();
    const albums = manage ? q('SELECT id, name, icon FROM albums ORDER BY created_at DESC LIMIT 100').all() : [];
    return page(req, {
      title: e.title, active: 'calendar', body: `
    <p><a href="/calendar?month=${e.start_date.slice(0, 7)}" class="muted">← Calendar</a></p>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}${req.query.ok === 'saved' ? '<p class="ok">Event saved.</p>' : ''}
    <section class="card event-head">
      <div class="event-date"><span>${MONTHS[Number(e.start_date.slice(5, 7)) - 1].slice(0, 3)}</span><b>${Number(e.start_date.slice(8))}</b></div>
      <div class="grow">
        <h1>${esc(e.icon || '📅')} ${esc(e.title)}</h1>
        <p><b>${fmtDay(e.start_date)}</b>${e.start_time ? ` at ${fmtTime(e.start_time)}` : ' · all day'}${e.end_date && e.end_date !== e.start_date ? ` – ${fmtDay(e.end_date)}${e.end_time ? ` ${fmtTime(e.end_time)}` : ''}` : e.end_time ? ` – ${fmtTime(e.end_time)}` : ''}${past ? ' <span class="tag off">past</span>' : ''}</p>
        ${e.location ? `<p>📍 ${esc(e.location)} <a class="small" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(e.location)}" target="_blank" rel="noopener noreferrer">Open in maps</a></p>` : ''}
        ${e.description ? `<div class="event-desc">${richWithMentions(e.description, resolve, esc, { meId: req.user.id })}</div>` : ''}
        <p class="muted small">Added by ${nameTag(e.host || 'someone')} ${when(e.created_at)}</p>
        <div class="row"><a class="btn small" href="/calendar/events/${e.id}/ics">📅 Add to my calendar</a>
          ${album ? `<a class="btn small" href="/albums/${album.id}">${esc(album.icon || '🎉')} Photos: ${esc(album.name)}</a>` : manage ? `<form method="post" action="/calendar/events/${e.id}/album">${csrfField(req)}<button class="btn small">🎉 Make a photo album for it</button></form>` : ''}
          <button type="button" class="btn small" data-share="/calendar/events/${e.id}" data-share-title="${esc(e.title)}">🔗 Share link</button>
          ${manage ? '<button type="button" class="btn small" data-toggle="#edit-event">✎ Edit</button>' : ''}</div>
      </div>
    </section>
    ${manage ? `<form id="edit-event" class="card stack" method="post" action="/calendar/events/${e.id}/edit" hidden>${csrfField(req)}<h2>Edit event</h2>${eventFields(e, albums)}
      <div class="row"><button class="btn primary">Save</button></div></form>
      <form id="delete-event" method="post" action="/calendar/events/${e.id}/delete" data-confirm="Delete this event, its RSVPs and potluck list? The photo album stays." hidden>${csrfField(req)}</form>` : ''}
    <section class="card rsvp">
      <h2>Who's coming?</h2>
      <p class="rsvp-counts"><b>${count('going')}</b> going${rsvps.some((r) => r.guests) ? ' (with guests)' : ''} · <b>${count('maybe')}</b> maybe · <b>${count('no')}</b> can't</p>
      <form method="post" action="/calendar/events/${e.id}/rsvp" class="stack">${csrfField(req)}
        <div class="row rsvp-buttons">${Object.entries(STATUS).map(([k, [ic, l]]) => `<button class="btn${mine?.status === k ? ' on primary' : ''}" name="status" value="${k}">${ic} ${l}</button>`).join('')}</div>
        <div class="row"><label class="small">Bringing guests? <input type="number" name="guests" min="0" max="20" value="${mine?.guests || 0}" class="num-in"></label>
          <input name="note" maxlength="120" value="${esc(mine?.note || '')}" placeholder="Note (optional), e.g. arriving late" class="grow" aria-label="Note"></div>
      </form>
      ${Object.entries(STATUS).map(([k, [ic, l]]) => { const list = rsvps.filter((r) => r.status === k); return list.length ? `<div class="rsvp-group"><h3>${ic} ${l}</h3><ul class="rsvp-list">${list.map((r) => `<li>${avatar(r.display_name, 'sm')} ${nameTag(r.display_name)}${r.guests ? ` <span class="muted">+${r.guests}</span>` : ''}${r.note ? ` <span class="muted small">“${esc(r.note)}”</span>` : ''}</li>`).join('')}</ul></div>` : ''; }).join('')}
    </section>
    ${e.potluck ? `<section class="card potluck">
      <h2>🥧 Potluck: who's bringing what</h2>
      ${items.length ? `<ul class="potluck-list">${items.map((i) => `<li class="${i.claimed_by ? 'taken' : 'open'}">
        <span class="grow"><b>${esc(i.label)}</b>${i.note ? ` <span class="muted small">(${esc(i.note)})</span>` : ''}</span>
        ${i.claimed_by ? `<span>${avatar(i.who || '?', 'sm')} ${nameTag(i.who || 'someone')}</span>${i.claimed_by === req.user.id ? `<form method="post" action="/calendar/items/${i.id}/claim">${csrfField(req)}<input type="hidden" name="off" value="1"><button class="link small">Not me anymore</button></form>` : ''}`
    : `<form method="post" action="/calendar/items/${i.id}/claim">${csrfField(req)}<button class="btn small primary">🙋 I'll bring it</button></form>`}
        ${canDelete(req, i.added_by) || manage ? `<form method="post" action="/calendar/items/${i.id}/delete">${csrfField(req)}<button class="link danger small" aria-label="Remove">✕</button></form>` : ''}
      </li>`).join('')}</ul>` : '<p class="muted">Nothing on the list yet.</p>'}
      <form method="post" action="/calendar/events/${e.id}/items" class="row potluck-add">${csrfField(req)}
        <input name="label" required maxlength="80" placeholder="e.g. Mashed potatoes, rolls, a pie" class="grow" aria-label="Dish or item">
        <input name="note" maxlength="60" placeholder="Note (optional)" aria-label="Note">
        <label class="check small"><input type="checkbox" name="mine" value="1" checked> I'm bringing it</label>
        <button class="btn small">Add</button></form>
      <p class="muted small">Untick “I'm bringing it” to add something that's still needed.</p>
    </section>` : ''}
    ${manage ? '<p class="center"><button type="submit" form="delete-event" class="link danger small">Delete this event</button></p>' : ''}
    <script src="/static/js/mention-pop.js" defer></script>`,
    });
  }
  const noEvent = (req, res) => res.status(404).send(page(req, { title: 'Not found', active: 'calendar', body: '<p>That event is gone. <a href="/calendar">Calendar</a></p>' }));
  app.get('/calendar/events/:id(\\d+)', (req, res) => {
    const e = eventById(req.params.id); if (!e) return noEvent(req, res);
    try { notifier.markRead(req.user.id, { sql: 'url = ?', args: [`/calendar/events/${e.id}`] }); } catch { /* alerts only */ }
    res.send(eventPage(req, e));
  });
  app.post('/calendar/events/:id(\\d+)/edit', (req, res) => {
    const old = eventById(req.params.id); if (!old) return noEvent(req, res);
    if (!canDelete(req, old.created_by)) return res.status(403).send('Only the person who added the event (or an admin) can change it.');
    const r = readEvent(req);
    if (r.error) return res.status(400).send(eventPage(req, old, { error: r.error }));
    const e = r.e;
    const albumId = req.body.album !== undefined ? (req.body.album ? albumFor(req, req.body.album, e) : null) : old.album_id;
    q('UPDATE events SET title = ?, description = ?, location = ?, start_date = ?, start_time = ?, end_date = ?, end_time = ?, icon = ?, potluck = ?, album_id = ?, updated_at = ? WHERE id = ?')
      .run(e.title, e.description, e.location, e.start_date, e.start_time, e.end_date, e.end_time, e.icon, e.potluck, albumId, now(), old.id);
    // People who said they're coming hear about a new date, time or place.
    if (old.start_date !== e.start_date || old.start_time !== e.start_time || old.location !== e.location) {
      const to = q("SELECT user_id FROM event_rsvps WHERE event_id = ? AND status IN ('going','maybe') AND user_id != ?").all(old.id, req.user.id).map((x) => x.user_id);
      notifier.notify({ to, type: 'calendar', actor: req.user.id, title: `Changed: ${e.title}`, body: `Now ${fmtDay(e.start_date)}${e.start_time ? ` at ${fmtTime(e.start_time)}` : ''}${e.location ? ` · ${e.location}` : ''}`, url: `/calendar/events/${old.id}`, ref: `eventchange:${old.id}`, merge: true });
    }
    res.redirect(`/calendar/events/${old.id}?ok=saved`);
  });
  app.post('/calendar/events/:id(\\d+)/delete', (req, res) => {
    const e = eventById(req.params.id); if (!e) return res.redirect('/calendar');
    if (!canDelete(req, e.created_by)) return res.status(403).send('Only the person who added the event (or an admin) can delete it.');
    q('DELETE FROM events WHERE id = ?').run(e.id);
    audit(req.user.id, 'event_delete', e.id, { title: e.title });
    res.redirect('/calendar?ok=deleted');
  });
  app.post('/calendar/events/:id(\\d+)/album', (req, res) => {
    const e = eventById(req.params.id); if (!e) return noEvent(req, res);
    if (!canDelete(req, e.created_by)) return res.status(403).send('Only the person who added the event (or an admin) can do that.');
    const id = albumFor(req, 'new', e);
    q('UPDATE events SET album_id = ? WHERE id = ?').run(id, e.id);
    res.redirect(`/albums/${id}`);
  });
  app.post('/calendar/events/:id(\\d+)/rsvp', (req, res) => {
    const e = eventById(req.params.id); if (!e) return noEvent(req, res);
    const status = STATUS[req.body.status] ? req.body.status : (q('SELECT status FROM event_rsvps WHERE event_id = ? AND user_id = ?').get(e.id, req.user.id)?.status || 'going');
    const guests = Math.max(0, Math.min(20, Math.floor(Number(req.body.guests) || 0)));
    const before = q('SELECT status FROM event_rsvps WHERE event_id = ? AND user_id = ?').get(e.id, req.user.id)?.status;
    q(`INSERT INTO event_rsvps (event_id, user_id, status, guests, note, at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(event_id, user_id) DO UPDATE SET status = excluded.status, guests = excluded.guests, note = excluded.note, at = excluded.at`)
      .run(e.id, req.user.id, status, status === 'going' ? guests : 0, one(req.body.note, 120), now());
    if (before !== status && e.created_by && e.created_by !== req.user.id) {
      notifier.notify({ to: [e.created_by], type: 'calendar', actor: req.user.id, title: (n) => (n > 1 ? `${n} new RSVPs for ${e.title}` : `${req.user.display_name}: ${STATUS[status][1].toLowerCase()} to ${e.title}`), body: '', url: `/calendar/events/${e.id}`, ref: `rsvp:${e.id}`, merge: true, pushEvery: 3600_000 });
    }
    res.redirect(`/calendar/events/${e.id}`);
  });
  app.post('/calendar/events/:id(\\d+)/items', (req, res) => {
    const e = eventById(req.params.id); if (!e || !e.potluck) return noEvent(req, res);
    const label = one(req.body.label, 80);
    if (label) q('INSERT INTO event_items (event_id, label, claimed_by, note, added_by, created_at) VALUES (?,?,?,?,?,?)').run(e.id, label, req.body.mine === '1' ? req.user.id : null, one(req.body.note, 60), req.user.id, now());
    res.redirect(`/calendar/events/${e.id}#potluck`);
  });
  app.post('/calendar/items/:id(\\d+)/claim', (req, res) => {
    const i = q('SELECT * FROM event_items WHERE id = ?').get(Number(req.params.id)); if (!i) return res.redirect('/calendar');
    if (req.body.off === '1') { if (i.claimed_by === req.user.id) q('UPDATE event_items SET claimed_by = NULL WHERE id = ?').run(i.id); }
    else q('UPDATE event_items SET claimed_by = ? WHERE id = ? AND claimed_by IS NULL').run(req.user.id, i.id);
    res.redirect(`/calendar/events/${i.event_id}#potluck`);
  });
  app.post('/calendar/items/:id(\\d+)/delete', (req, res) => {
    const i = q('SELECT i.*, e.created_by AS host FROM event_items i JOIN events e ON e.id = i.event_id WHERE i.id = ?').get(Number(req.params.id));
    if (!i || !(canDelete(req, i.added_by) || canDelete(req, i.host))) return res.status(403).send('You can remove what you added.');
    q('DELETE FROM event_items WHERE id = ?').run(i.id);
    res.redirect(`/calendar/events/${i.event_id}#potluck`);
  });
  // A calendar file for the phone's own calendar app.
  app.get('/calendar/events/:id(\\d+)/ics', (req, res) => {
    const e = eventById(req.params.id); if (!e) return noEvent(req, res);
    const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
    const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//TriLiCiT.Live//Family calendar//EN', 'BEGIN:VEVENT', `UID:event-${e.id}@trilicit.live`, `DTSTAMP:${stamp(now())}`];
    if (e.start_time) {
      const start = localToUtc(TZ, e.start_date, e.start_time);
      const end = e.end_time ? localToUtc(TZ, e.end_date || e.start_date, e.end_time) : start + 2 * 3600_000;
      lines.push(`DTSTART:${stamp(start)}`, `DTEND:${stamp(Math.max(end, start + 15 * 60_000))}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${e.start_date.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${addDays(e.end_date || e.start_date, 1).replace(/-/g, '')}`);
    }
    lines.push(`SUMMARY:${icsText(e.title)}`, `URL:${req.protocol}://${req.get('host')}/calendar/events/${e.id}`);
    if (e.location) lines.push(`LOCATION:${icsText(e.location)}`);
    if (e.description) lines.push(`DESCRIPTION:${icsText(e.description)}`);
    lines.push('END:VEVENT', 'END:VCALENDAR');
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${e.title.replace(/[^\w -]/g, '').slice(0, 40) || 'event'}.ics"`);
    res.send(lines.join('\r\n'));
  });

  // ---------- reminders, once a day after 8 AM ----------
  function remind() {
    try {
      const l = utcToLocal(TZ, now());
      if (l.minutes < 8 * 60) return;
      const key = Number(l.date.replace(/-/g, ''));
      if ((q("SELECT value FROM meta WHERE key = 'cal_reminded'").get()?.value || 0) >= key) return;
      q("INSERT INTO meta (key, value) VALUES ('cal_reminded', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key);
      for (const it of itemsBetween(l.date, l.date)) {
        if (it.kind === 'birthday') {
          notifier.notify({ to: everyoneBut(it.user_id), type: 'calendar', title: `🎂 Today is ${it.name}'s birthday!`, body: `${it.extra ? `${shortName(it.name)} ${it.extra}. ` : ''}Write on their wall.`, url: it.href, ref: `bday:${it.user_id}:${l.date}` });
          notifier.notify({ to: [it.user_id], type: 'calendar', title: '🎉 Happy birthday from the family!', body: 'Have a great day.', url: `/family/${it.user_id}#wall`, ref: `bdayme:${l.date}` });
        } else if (it.kind === 'event') {
          if (it.date !== it.event.start_date) continue;
          const no = new Set(q("SELECT user_id FROM event_rsvps WHERE event_id = ? AND status = 'no'").all(it.event.id).map((x) => x.user_id));
          notifier.notify({ to: mentions.users().map((u) => u.id).filter((x) => !no.has(x)), type: 'calendar', title: `${it.icon} Today: ${it.title}`, body: `${it.time ? `At ${fmtTime(it.time)}` : 'All day'}${it.event.location ? ` · ${it.event.location}` : ''}`, url: it.href, ref: `eventday:${it.event.id}` });
        } else {
          notifier.notify({ to: mentions.users().map((u) => u.id), type: 'calendar', title: `${it.icon} Today: ${it.title}`, body: it.extra ? `The ${it.extra}` : '', url: '/calendar', ref: `date:${it.date_id}:${l.date}` });
        }
      }
      // Tomorrow's events: a heads-up for everyone going or maybe going.
      for (const e of q('SELECT * FROM events WHERE start_date = ?').all(addDays(l.date, 1))) {
        const to = q("SELECT user_id FROM event_rsvps WHERE event_id = ? AND status IN ('going','maybe')").all(e.id).map((x) => x.user_id);
        notifier.notify({ to, type: 'calendar', title: `${e.icon || '📅'} Tomorrow: ${e.title}`, body: `${e.start_time ? `At ${fmtTime(e.start_time)}` : 'All day'}${e.location ? ` · ${e.location}` : ''}`, url: `/calendar/events/${e.id}`, ref: `eventsoon:${e.id}` });
      }
    } catch (err) { console.error('calendar reminders failed:', err.message); }
  }
  setInterval(remind, 15 * 60_000).unref();
  setTimeout(remind, 20_000).unref();

  // ---------- recipe book ----------
  const recipeById = (id) => q('SELECT r.*, u.display_name AS who FROM recipes r LEFT JOIN users u ON u.id = r.created_by WHERE r.id = ?').get(Number(id));
  const tagsOf = (s) => String(s || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 8);
  const mins = (n) => (n >= 60 ? `${Math.floor(n / 60)} h${n % 60 ? ` ${n % 60} min` : ''}` : `${n} min`);
  const recipeThumb = (r) => { if (!r.photo_id) return ''; const f = q('SELECT * FROM files WHERE id = ?').get(r.photo_id); return f && ctx.photos ? ctx.photos.thumbUrl(f) : f ? `/f/${f.id}` : ''; };
  app.get('/recipes', (req, res) => {
    const text = one(req.query.q, 60); const tag = one(req.query.tag, 30).toLowerCase(); const fav = req.query.fav === '1';
    const where = []; const args = [];
    if (text) { const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; where.push("(r.title LIKE ? ESCAPE '\\' OR r.ingredients LIKE ? ESCAPE '\\' OR r.source LIKE ? ESCAPE '\\' OR r.tags LIKE ? ESCAPE '\\')"); args.push(like, like, like, like); }
    if (tag) { where.push("(',' || lower(replace(r.tags, ', ', ',')) || ',') LIKE ?"); args.push(`%,${tag},%`); }
    if (fav) { where.push('EXISTS(SELECT 1 FROM recipe_favs v WHERE v.recipe_id = r.id AND v.user_id = ?)'); args.push(req.user.id); }
    const list = q(`SELECT r.*, u.display_name AS who, EXISTS(SELECT 1 FROM recipe_favs v WHERE v.recipe_id = r.id AND v.user_id = ${Number(req.user.id)}) AS fav FROM recipes r LEFT JOIN users u ON u.id = r.created_by ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.title COLLATE NOCASE`).all(...args);
    const allTags = [...new Set(q('SELECT tags FROM recipes').all().flatMap((r) => tagsOf(r.tags)))].sort();
    res.send(page(req, {
      title: 'Recipes', active: 'recipes', body: `
    <div class="page-head"><h1>🍳 Family recipe book</h1><a class="btn primary" href="/recipes/new">＋ Add a recipe</a></div>
    <form class="row search" method="get" action="/recipes"><input type="search" name="q" value="${esc(text)}" maxlength="60" placeholder="Search recipes or ingredients…" aria-label="Search recipes"><button class="btn small">Search</button>
      <a class="btn small${fav ? ' on' : ''}" href="/recipes${fav ? '' : '?fav=1'}">❤️ My favorites</a></form>
    ${allTags.length ? `<div class="row tag-row">${allTags.map((t) => `<a class="chip${t === tag ? ' on' : ''}" href="/recipes${t === tag ? '' : `?tag=${encodeURIComponent(t)}`}">${esc(t)}</a>`).join('')}</div>` : ''}
    ${list.length ? `<div class="recipe-grid">${list.map((r) => `<a class="recipe-card" href="/recipes/${r.id}">
      <span class="recipe-pic">${recipeThumb(r) ? `<img src="${recipeThumb(r)}" alt="" loading="lazy">` : '🍽️'}</span>
      <span class="recipe-info"><b>${esc(r.title)}${r.fav ? ' ❤️' : ''}</b><span class="muted small">${r.source ? `${esc(r.source)} · ` : ''}${r.prep_mins + r.cook_mins ? `${mins(r.prep_mins + r.cook_mins)} · ` : ''}serves ${r.servings}</span>
      ${tagsOf(r.tags).length ? `<span class="recipe-tags">${tagsOf(r.tags).map((t) => `<span>${esc(t)}</span>`).join('')}</span>` : ''}</span></a>`).join('')}</div>` : `<p class="muted center">${text || tag || fav ? 'No recipes match.' : 'No recipes yet. Add Grandma’s famous one!'}</p>`}`,
    }));
  });
  function recipeForm(req, r = {}, error = '') {
    return page(req, {
      title: r.id ? `Edit ${r.title}` : 'Add a recipe', active: 'recipes', body: `
    <p><a href="${r.id ? `/recipes/${r.id}` : '/recipes'}" class="muted">← ${r.id ? esc(r.title) : 'Recipes'}</a></p>
    <h1>${r.id ? 'Edit recipe' : 'Add a recipe'}</h1>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form class="card stack" method="post" action="${r.id ? `/recipes/${r.id}/edit` : '/recipes'}" enctype="multipart/form-data">${csrfField(req)}
      <label>Name<input name="title" required maxlength="100" value="${esc(r.title || '')}" placeholder="e.g. Grandma Rose's peach cobbler"></label>
      <div class="grid-2"><label>From (optional)<input name="source" maxlength="80" value="${esc(r.source || '')}" placeholder="Grandma Rose, a cookbook, a website"></label>
        <label>Tags (optional, with commas)<input name="tags" maxlength="120" value="${esc(r.tags || '')}" placeholder="dessert, holiday"></label></div>
      <div class="grid-3"><label>Serves<input type="number" name="servings" min="1" max="100" value="${r.servings || 4}"></label>
        <label>Prep (minutes)<input type="number" name="prep_mins" min="0" max="10000" value="${r.prep_mins || 0}"></label>
        <label>Cook (minutes)<input type="number" name="cook_mins" min="0" max="10000" value="${r.cook_mins || 0}"></label></div>
      <label>Ingredients <span class="muted small">(one per line, amounts first: “1 1/2 cups flour”, so they can be scaled)</span><textarea name="ingredients" rows="8" maxlength="6000" required>${esc(r.ingredients || '')}</textarea></label>
      <label>Steps <span class="muted small">(one per line)</span><textarea name="steps" rows="8" maxlength="12000" required>${esc(r.steps || '')}</textarea></label>
      <label>Notes and tips (optional)<textarea name="notes" rows="3" maxlength="3000">${esc(r.notes || '')}</textarea></label>
      <label class="file-pick">📷 ${r.photo_id ? 'Replace the photo' : 'Add a photo (optional)'}<input type="file" name="photo" accept="image/*"></label>
      ${r.photo_id ? '<label class="check small"><input type="checkbox" name="clear_photo" value="1"> Remove the photo</label>' : ''}
      <div><button class="btn primary">${r.id ? 'Save' : 'Add recipe'}</button></div>
    </form>`,
    });
  }
  function readRecipe(req) {
    const r = {
      title: one(req.body.title, 100), source: one(req.body.source, 80), tags: tagsOf(req.body.tags).join(', '),
      servings: Math.max(1, Math.min(100, Math.floor(Number(req.body.servings) || 4))), prep_mins: Math.max(0, Math.min(10000, Math.floor(Number(req.body.prep_mins) || 0))),
      cook_mins: Math.max(0, Math.min(10000, Math.floor(Number(req.body.cook_mins) || 0))), ingredients: clean(req.body.ingredients, 6000), steps: clean(req.body.steps, 12000), notes: clean(req.body.notes, 3000),
    };
    return r.title && r.ingredients && r.steps ? { r } : { r, error: 'A recipe needs a name, ingredients and steps.' };
  }
  const savePhoto = (req) => {
    if (!req.file) return null;
    if (!/^image\//.test(req.file.mimetype || '')) return null;
    return F.saveFiles(req, { folderId: F.systemFolder('recipes'), via: 'recipe' })[0] || null;
  };
  app.get('/recipes/new', (req, res) => res.send(recipeForm(req)));
  app.post('/recipes', F.withChatUpload('photo'), (req, res) => {
    const { r, error } = readRecipe(req);
    if (error) return res.status(400).send(recipeForm(req, r, error));
    const photo = savePhoto(req);
    const id = Number(q('INSERT INTO recipes (title, source, servings, prep_mins, cook_mins, ingredients, steps, notes, tags, photo_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(r.title, r.source, r.servings, r.prep_mins, r.cook_mins, r.ingredients, r.steps, r.notes, r.tags, photo, req.user.id, now(), now()).lastInsertRowid);
    audit(req.user.id, 'recipe_add', id, { title: r.title });
    res.redirect(`/recipes/${id}`);
  });
  app.get('/recipes/:id(\\d+)', (req, res) => {
    const r = recipeById(req.params.id);
    if (!r) return res.status(404).send(page(req, { title: 'Not found', active: 'recipes', body: '<p>That recipe is gone. <a href="/recipes">Recipes</a></p>' }));
    const fav = !!q('SELECT 1 FROM recipe_favs WHERE user_id = ? AND recipe_id = ?').get(req.user.id, r.id);
    const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);
    const photo = r.photo_id ? q('SELECT * FROM files WHERE id = ?').get(r.photo_id) : null;
    res.send(page(req, {
      title: r.title, active: 'recipes', body: `
    <p class="no-print"><a href="/recipes" class="muted">← Recipes</a></p>
    <article class="card recipe" data-recipe data-servings="${r.servings}">
      ${photo ? `<img class="recipe-hero" src="${ctx.photos ? ctx.photos.webUrl(photo) : `/f/${photo.id}`}" alt="${esc(r.title)}">` : ''}
      <h1>${esc(r.title)}</h1>
      <p class="muted">${r.source ? `From ${linkify(r.source)} · ` : ''}added by ${nameTag(r.who || 'someone')}${r.prep_mins ? ` · prep ${mins(r.prep_mins)}` : ''}${r.cook_mins ? ` · cook ${mins(r.cook_mins)}` : ''}</p>
      ${tagsOf(r.tags).length ? `<div class="recipe-tags">${tagsOf(r.tags).map((t) => `<a href="/recipes?tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join('')}</div>` : ''}
      <div class="row no-print recipe-tools">
        <span class="serves">Serves <button type="button" class="btn small" data-serve="-1" aria-label="Fewer servings">−</button> <b data-serves>${r.servings}</b> <button type="button" class="btn small" data-serve="1" aria-label="More servings">＋</button></span>
        <form method="post" action="/recipes/${r.id}/fav">${csrfField(req)}<button class="btn small${fav ? ' on' : ''}">${fav ? '❤️ Favorite' : '🤍 Favorite'}</button></form>
        <button type="button" class="btn small" data-print>🖨 Print</button>
        <button type="button" class="btn small" data-share="/recipes/${r.id}" data-share-title="${esc(r.title)}">🔗 Share link</button>
        ${canDelete(req, r.created_by) ? `<a class="btn small" href="/recipes/${r.id}/edit">✎ Edit</a>` : ''}
      </div>
      <div class="recipe-cols">
        <section><h2>Ingredients</h2><ul class="ingredients">${lines(r.ingredients).map((l) => `<li data-line="${esc(l)}">${esc(l)}</li>`).join('')}</ul></section>
        <section><h2>Steps</h2><ol class="steps">${lines(r.steps).map((l) => `<li><label><input type="checkbox" class="no-print"> <span>${esc(l)}</span></label></li>`).join('')}</ol></section>
      </div>
      ${r.notes ? `<section><h2>Notes</h2><p>${linkify(r.notes).replace(/\n/g, '<br>')}</p></section>` : ''}
    </article>
    ${canDelete(req, r.created_by) ? `<form method="post" action="/recipes/${r.id}/delete" class="center no-print" data-confirm="Delete this recipe for everyone?">${csrfField(req)}<button class="link danger small">Delete this recipe</button></form>` : ''}
    <script src="/static/js/recipe.js" defer></script>`,
    }));
  });
  app.get('/recipes/:id(\\d+)/edit', (req, res) => {
    const r = recipeById(req.params.id); if (!r || !canDelete(req, r.created_by)) return res.status(403).send('Only the person who added the recipe (or an admin) can change it.');
    res.send(recipeForm(req, r));
  });
  app.post('/recipes/:id(\\d+)/edit', F.withChatUpload('photo'), (req, res) => {
    const old = recipeById(req.params.id); if (!old || !canDelete(req, old.created_by)) return res.status(403).send('Only the person who added the recipe (or an admin) can change it.');
    const { r, error } = readRecipe(req);
    if (error) return res.status(400).send(recipeForm(req, { ...old, ...r }, error));
    const photo = savePhoto(req) || (req.body.clear_photo === '1' ? null : old.photo_id);
    q('UPDATE recipes SET title = ?, source = ?, servings = ?, prep_mins = ?, cook_mins = ?, ingredients = ?, steps = ?, notes = ?, tags = ?, photo_id = ?, updated_at = ? WHERE id = ?')
      .run(r.title, r.source, r.servings, r.prep_mins, r.cook_mins, r.ingredients, r.steps, r.notes, r.tags, photo, now(), old.id);
    if (old.photo_id && old.photo_id !== photo) dropRecipePhoto(old.photo_id, req.user.id);
    res.redirect(`/recipes/${old.id}`);
  });
  // A recipe's own photo (uploaded with the recipe, in "Recipe photos") goes when the recipe stops using it,
  // unless someone moved it to another folder or another recipe uses it.
  function dropRecipePhoto(fileId, actorId) {
    const f = q('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!f || f.folder_id !== F.systemFolder('recipes')) return;
    if (q('SELECT 1 FROM recipes WHERE photo_id = ?').get(fileId)) return;
    F.deleteFileRow(f, actorId, 'recipe photo no longer used');
  }
  app.post('/recipes/:id(\\d+)/delete', (req, res) => {
    const r = recipeById(req.params.id); if (!r || !canDelete(req, r.created_by)) return res.status(403).send('Only the person who added the recipe (or an admin) can delete it.');
    q('DELETE FROM recipes WHERE id = ?').run(r.id);
    if (r.photo_id) dropRecipePhoto(r.photo_id, req.user.id);
    audit(req.user.id, 'recipe_delete', r.id, { title: r.title });
    res.redirect('/recipes');
  });
  app.post('/recipes/:id(\\d+)/fav', (req, res) => {
    const r = recipeById(req.params.id); if (!r) return res.redirect('/recipes');
    if (q('DELETE FROM recipe_favs WHERE user_id = ? AND recipe_id = ?').run(req.user.id, r.id).changes === 0) q('INSERT INTO recipe_favs (user_id, recipe_id) VALUES (?,?)').run(req.user.id, r.id);
    res.redirect(`/recipes/${r.id}`);
  });

  // ---------- family tree ----------
  const person = (id) => q('SELECT * FROM tree_people WHERE id = ?').get(Number(id));
  const parentsOf = (id) => q('SELECT parent_id FROM tree_parents WHERE child_id = ?').all(id).map((r) => r.parent_id);
  const partnersOf = (id) => q('SELECT b AS id FROM tree_partners WHERE a = ? UNION SELECT a FROM tree_partners WHERE b = ?').all(id, id).map((r) => r.id);
  const descendants = (id) => { const out = new Set(); const walk = (x) => { for (const r of q('SELECT child_id FROM tree_parents WHERE parent_id = ?').all(x)) if (!out.has(r.child_id)) { out.add(r.child_id); walk(r.child_id); } }; walk(id); return out; };

  // Rows by generation (parents above children, partners side by side).
  function layoutTree() {
    const people = q('SELECT p.*, u.display_name AS member FROM tree_people p LEFT JOIN users u ON u.id = p.user_id').all();
    const byId = new Map(people.map((p) => [p.id, { ...p, parents: [], partners: [], gen: 0 }]));
    for (const r of q('SELECT * FROM tree_parents').all()) if (byId.has(r.child_id) && byId.has(r.parent_id)) byId.get(r.child_id).parents.push(r.parent_id);
    for (const r of q('SELECT * FROM tree_partners').all()) if (byId.has(r.a) && byId.has(r.b)) { byId.get(r.a).partners.push(r.b); byId.get(r.b).partners.push(r.a); }
    for (let round = 0; round < 30; round++) {
      let changed = false;
      for (const p of byId.values()) {
        const g = p.parents.length ? Math.max(...p.parents.map((x) => byId.get(x).gen)) + 1 : p.gen;
        const gp = p.partners.length ? Math.max(g, ...p.partners.map((x) => byId.get(x).gen)) : g;
        if (gp !== p.gen && gp < 50) { p.gen = gp; changed = true; }
      }
      if (!changed) break;
    }
    const rows = [];
    for (const p of byId.values()) (rows[p.gen] ||= []).push(p);
    // Order each row: children under their parents, partners next to each other.
    const pos = new Map();
    rows.forEach((row, g) => {
      if (!row) return;
      const key = (p) => (p.parents.length ? p.parents.reduce((s, x) => s + (pos.get(x) ?? 0), 0) / p.parents.length : (p.partners.map((x) => byId.get(x)).find((x) => x.parents.length) ? Infinity : p.id / 1e6));
      row.sort((a, b) => key(a) - key(b) || a.id - b.id);
      const out = []; const placed = new Set();
      for (const p of row) {
        if (placed.has(p.id)) continue;
        out.push(p); placed.add(p.id);
        for (const x of p.partners) { const o = byId.get(x); if (o && o.gen === g && !placed.has(x)) { out.push(o); placed.add(x); } }
      }
      out.forEach((p, i) => pos.set(p.id, i));
      rows[g] = out;
    });
    return { rows: rows.filter(Boolean), byId };
  }
  function treePage(req, error = '') {
    const { rows, byId } = layoutTree();
    const members = q('SELECT id, display_name FROM users WHERE disabled = 0 ORDER BY display_name COLLATE NOCASE').all();
    const linked = new Set([...byId.values()].map((p) => p.user_id).filter(Boolean));
    const opts = (sel) => `<option value="">—</option>${[...byId.values()].sort((a, b) => a.name.localeCompare(b.name)).map((p) => `<option value="${p.id}"${p.id === sel ? ' selected' : ''}>${esc(p.name)}${p.born ? ` (${esc(p.born)})` : ''}</option>`).join('')}`;
    const card = (p) => `<a class="tree-card${p.died ? ' passed' : ''}${p.user_id === req.user.id ? ' me' : ''}" href="/family/tree/${p.id}" data-id="${p.id}" data-parents="${p.parents.join(',')}" data-partners="${p.partners.join(',')}">
      ${p.photo_id ? `<img src="${ctx.photos ? ctx.photos.thumbUrl(q('SELECT * FROM files WHERE id = ?').get(p.photo_id) || { id: p.photo_id }) : `/f/${p.photo_id}`}" alt="">` : p.member ? avatar(p.member, 'lg') : `<span class="tree-initial">${esc(p.name.trim()[0] || '?')}</span>`}
      <b>${esc(p.name)}</b><span class="muted small">${p.born || p.died ? `${esc(p.born || '?')}${p.died ? ` – ${esc(p.died)}` : ''}` : '&nbsp;'}</span></a>`;
    return page(req, {
      title: 'Family tree', active: 'tree', body: `
    <p><a href="/family" class="muted">← Family</a></p>
    <div class="page-head"><div><h1>🌳 Family tree</h1><p class="muted">Anyone can add people and connect them. Tap a person to edit them or add their parents, partner and children.</p></div><button type="button" class="btn primary" data-toggle="#add-person">＋ Add a person</button></div>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form id="add-person" class="card stack" method="post" action="/family/tree"${byId.size && !error ? ' hidden' : ''}>${csrfField(req)}
      <h2>Add a person</h2>
      <div class="grid-2"><label>Name<input name="name" required maxlength="80" placeholder="Full name"></label>
        <label>Member here? <span class="muted small">(links to their page)</span><select name="user_id"><option value="">No</option>${members.filter((m) => !linked.has(m.id)).map((m) => `<option value="${m.id}">${esc(m.display_name)}</option>`).join('')}</select></label></div>
      <div class="grid-2"><label>Born (optional)<input name="born" maxlength="40" placeholder="1952, or March 3, 1952"></label><label>Passed away (optional)<input name="died" maxlength="40"></label></div>
      ${byId.size ? `<div class="grid-3"><label>Parent<select name="parent1">${opts()}</select></label><label>Other parent<select name="parent2">${opts()}</select></label><label>Partner / spouse<select name="partner">${opts()}</select></label></div>` : ''}
      <label>A line about them (optional)<input name="note" maxlength="200"></label>
      <div><button class="btn primary">Add to the tree</button></div>
    </form>
    ${rows.length ? `<div class="tree-wrap" data-tree><svg class="tree-lines" aria-hidden="true"></svg>${rows.map((row, g) => `<div class="tree-row" data-gen="${g}">${row.map(card).join('')}</div>`).join('')}</div>` : '<p class="muted center">The tree is empty. Start with yourself, your parents or your grandparents.</p>'}
    <script src="/static/js/tree.js" defer></script>`,
    });
  }
  app.get('/family/tree', (req, res) => res.send(treePage(req)));
  function setParents(childId, ids) {
    const banned = descendants(childId); banned.add(childId);
    q('DELETE FROM tree_parents WHERE child_id = ?').run(childId);
    for (const id of [...new Set(ids)].filter((x) => x && person(x) && !banned.has(x)).slice(0, 2)) q('INSERT OR IGNORE INTO tree_parents (child_id, parent_id) VALUES (?,?)').run(childId, id);
  }
  const addPartner = (a, b) => { if (a && b && a !== b && person(a) && person(b) && !partnersOf(a).includes(b)) q('INSERT OR IGNORE INTO tree_partners (a, b) VALUES (?,?)').run(Math.min(a, b), Math.max(a, b)); };
  const memberOk = (id, exceptPerson = 0) => { const n = Number(id); return n && q('SELECT 1 FROM users WHERE id = ?').get(n) && !q('SELECT 1 FROM tree_people WHERE user_id = ? AND id != ?').get(n, exceptPerson) ? n : null; };
  app.post('/family/tree', (req, res) => {
    const name = one(req.body.name, 80);
    if (!name) return res.status(400).send(treePage(req, 'A person needs a name.'));
    const id = Number(q('INSERT INTO tree_people (name, user_id, born, died, note, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(name, memberOk(req.body.user_id), one(req.body.born, 40), one(req.body.died, 40), one(req.body.note, 200), req.user.id, now()).lastInsertRowid);
    setParents(id, [Number(req.body.parent1), Number(req.body.parent2)]);
    addPartner(id, Number(req.body.partner));
    // Adding a child from someone's card: they become the parent.
    if (Number(req.body.child_of)) setParents(id, [Number(req.body.child_of), ...partnersOf(Number(req.body.child_of)).slice(0, 1)]);
    audit(req.user.id, 'tree_add', id, { name });
    res.redirect(Number(req.body.back) ? `/family/tree/${Number(req.body.back)}` : '/family/tree');
  });
  app.get('/family/tree/:id(\\d+)', (req, res) => {
    const p = person(req.params.id);
    if (!p) return res.redirect('/family/tree');
    const all = q('SELECT id, name, born FROM tree_people WHERE id != ? ORDER BY name COLLATE NOCASE').all(p.id);
    const parents = parentsOf(p.id); const partners = partnersOf(p.id);
    const children = q('SELECT p.* FROM tree_parents t JOIN tree_people p ON p.id = t.child_id WHERE t.parent_id = ? ORDER BY p.born, p.id').all(p.id);
    const banned = descendants(p.id);
    const opts = (sel, { skip = new Set() } = {}) => `<option value="">—</option>${all.filter((x) => !skip.has(x.id)).map((x) => `<option value="${x.id}"${x.id === sel ? ' selected' : ''}>${esc(x.name)}${x.born ? ` (${esc(x.born)})` : ''}</option>`).join('')}`;
    const members = q('SELECT id, display_name FROM users WHERE disabled = 0 ORDER BY display_name COLLATE NOCASE').all();
    const link = (id) => { const x = person(id); return x ? `<a href="/family/tree/${x.id}">${esc(x.name)}</a>` : ''; };
    const myPhotos = q("SELECT id, original_name FROM files WHERE kind = 'photo' AND is_private = 0 AND user_id = ? ORDER BY created_at DESC LIMIT 60").all(req.user.id);
    res.send(page(req, {
      title: p.name, active: 'tree', body: `
    <p><a href="/family/tree" class="muted">← Family tree</a></p>
    <section class="card"><h1>${esc(p.name)}</h1>
      <p class="muted">${p.born ? `Born ${esc(p.born)}` : ''}${p.died ? ` · Passed away ${esc(p.died)}` : ''}${p.user_id ? ` · <a href="/family/${p.user_id}">Their page here</a>` : ''}</p>
      ${p.note ? `<p>${esc(p.note)}</p>` : ''}
      <p>${parents.length ? `Parents: ${parents.map(link).join(' &amp; ')}` : ''}${partners.length ? `<br>Partner: ${partners.map(link).join(', ')}` : ''}${children.length ? `<br>Children: ${children.map((c) => link(c.id)).join(', ')}` : ''}</p>
    </section>
    <form class="card stack" method="post" action="/family/tree/${p.id}/edit">${csrfField(req)}
      <h2>Edit</h2>
      <div class="grid-2"><label>Name<input name="name" required maxlength="80" value="${esc(p.name)}"></label>
        <label>Member here?<select name="user_id"><option value="">No</option>${members.map((m) => `<option value="${m.id}"${m.id === p.user_id ? ' selected' : ''}>${esc(m.display_name)}</option>`).join('')}</select></label></div>
      <div class="grid-2"><label>Born<input name="born" maxlength="40" value="${esc(p.born)}"></label><label>Passed away<input name="died" maxlength="40" value="${esc(p.died)}"></label></div>
      <div class="grid-2"><label>Parent<select name="parent1">${opts(parents[0], { skip: banned })}</select></label><label>Other parent<select name="parent2">${opts(parents[1], { skip: banned })}</select></label></div>
      <label>Add a partner / spouse<select name="partner">${opts(0, { skip: new Set(partners) })}</select></label>
      ${partners.length ? `<div class="row">${partners.map((x) => `<label class="check small"><input type="checkbox" name="unpartner" value="${x}"> Remove ${esc(person(x)?.name || '')} as partner</label>`).join('')}</div>` : ''}
      <label>Photo <select name="photo_id"><option value="">${p.photo_id ? 'Keep the current photo' : 'None'}</option>${p.photo_id ? '<option value="0">Remove the photo</option>' : ''}${myPhotos.map((f) => `<option value="${f.id}">${esc(f.original_name)}</option>`).join('')}</select></label>
      <label>A line about them<input name="note" maxlength="200" value="${esc(p.note)}"></label>
      <div><button class="btn primary">Save</button></div>
    </form>
    <form class="card stack" method="post" action="/family/tree">${csrfField(req)}<input type="hidden" name="child_of" value="${p.id}"><input type="hidden" name="back" value="${p.id}">
      <h2>Add a child of ${esc(shortName(p.name))}</h2>
      <div class="grid-2"><label>Name<input name="name" required maxlength="80"></label><label>Born (optional)<input name="born" maxlength="40"></label></div>
      <p class="muted small">${partners.length ? `${esc(person(partners[0])?.name || '')} is added as the other parent. You can change that on the child's page.` : ''}</p>
      <div><button class="btn small">Add child</button></div>
    </form>
    ${canDelete(req, p.created_by) ? `<form method="post" action="/family/tree/${p.id}/delete" class="center" data-confirm="Take ${esc(p.name)} off the tree? Their connections go too.">${csrfField(req)}<button class="link danger small">Remove from the tree</button></form>` : ''}`,
    }));
  });
  app.post('/family/tree/:id(\\d+)/edit', (req, res) => {
    const p = person(req.params.id); if (!p) return res.redirect('/family/tree');
    const name = one(req.body.name, 80) || p.name;
    let photo = p.photo_id;
    if (req.body.photo_id === '0') photo = null;
    else if (Number(req.body.photo_id) && q("SELECT 1 FROM files WHERE id = ? AND kind = 'photo' AND is_private = 0").get(Number(req.body.photo_id))) photo = Number(req.body.photo_id);
    q('UPDATE tree_people SET name = ?, user_id = ?, born = ?, died = ?, note = ?, photo_id = ? WHERE id = ?').run(name, req.body.user_id ? memberOk(req.body.user_id, p.id) : null, one(req.body.born, 40), one(req.body.died, 40), one(req.body.note, 200), photo, p.id);
    setParents(p.id, [Number(req.body.parent1), Number(req.body.parent2)]);
    addPartner(p.id, Number(req.body.partner));
    for (const x of [].concat(req.body.unpartner || []).map(Number)) q('DELETE FROM tree_partners WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)').run(p.id, x, x, p.id);
    audit(req.user.id, 'tree_edit', p.id, { name });
    res.redirect(`/family/tree/${p.id}`);
  });
  app.post('/family/tree/:id(\\d+)/delete', (req, res) => {
    const p = person(req.params.id); if (!p) return res.redirect('/family/tree');
    if (!canDelete(req, p.created_by)) return res.status(403).send('Only the person who added them (or an admin) can remove them.');
    q('DELETE FROM tree_people WHERE id = ?').run(p.id);
    audit(req.user.id, 'tree_delete', p.id, { name: p.name });
    res.redirect('/family/tree');
  });
}
