// Notifications: the bell, the Notifications page, each member's alert settings, and the engine the rest of
// the site calls to tell people about things. Each alert goes to the bell and, when the member turned on
// push for a device, to that phone or browser too (see push.js).
import { esc, when, fullTime, SITE_NAME } from './views.js';

export const CATEGORIES = [
  { id: 'mention', icon: '📣', label: 'Mentions and pings', help: 'Someone @mentions you, pings a group you are in, uses @here or @everyone, or taps the Ping button on your page.', def: true },
  { id: 'reply', icon: '↩️', label: 'Replies', help: 'Someone replies to your chat message, writes in a chat thread you are in, replies in a forum thread you started, posted in or follow, or comments on (or reacts to) your photos and files.', def: true },
  { id: 'poll', icon: '📊', label: 'Polls', help: 'A new poll, and the result when a poll you made or voted in closes.', def: true },
  { id: 'forum', icon: '🗂️', label: 'New forum threads', help: 'Someone starts a new thread.', def: true },
  { id: 'wall', icon: '🧱', label: 'Your wall', help: 'Someone writes on your profile wall, or comments on a wall post of yours.', def: true },
  { id: 'calendar', icon: '📅', label: 'Birthdays and events', help: 'Birthdays, anniversaries and events on the day, new events, and changes to events you are going to.', def: true },
  { id: 'watch', icon: '🍿', label: 'Watch parties', help: 'Someone starts a watch party.', def: true },
  { id: 'stories', icon: '⭕', label: 'New stories', help: 'Someone posts a 24-hour story.', def: false },
  { id: 'texts', icon: '📱', label: 'Problems with texts', help: 'A text you sent did not reach someone, or something is wrong with your phone number.', def: true },
  { id: 'files', icon: '🖼️', label: 'New photos, videos and files', help: 'Someone adds something in Photo/Vid & Files. Busy days are merged into one alert.', def: false },
  { id: 'chat', icon: '💬', label: 'Every chat message', help: 'An alert for all new chat messages (merged into one). Can be a lot.', def: false },
];
const CAT_IDS = new Set(CATEGORIES.map((c) => c.id));
const ICONS = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.icon]));
const FOCUS_MS = 25_000; // a member with a visible page open gets in-page alerts, not a push on top
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
export const snippet = (s, n = 140) => clip(s, n);

function localMinutes(tz, t) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(t));
    return Number(parts.find((p) => p.type === 'hour').value) * 60 + Number(parts.find((p) => p.type === 'minute').value);
  } catch { return null; }
}
export const tzOk = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };
export function inQuiet(p, t) {
  if (p.quietStart == null || p.quietEnd == null || p.quietStart === p.quietEnd) return false;
  const cur = localMinutes(p.tz, t); if (cur == null) return false;
  return p.quietStart < p.quietEnd ? cur >= p.quietStart && cur < p.quietEnd : cur >= p.quietStart || cur < p.quietEnd;
}
const minToTime = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const timeToMin = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null; };

// A friendly name for a device from its user-agent text.
export function deviceLabel(ua) {
  const s = String(ua || '');
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Linux|X11/.test(s) ? 'Linux' : 'Device';
  const br = /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /SamsungBrowser/.test(s) ? 'Samsung Internet' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\/|CriOS/.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'browser';
  return `${os} · ${br}`;
}

export function createNotifier(ctx, push) {
  const { q, now } = ctx;

  function prefsOf(uid) {
    const row = q('SELECT * FROM notify_prefs WHERE user_id = ?').get(uid);
    let saved = {}; try { saved = JSON.parse(row?.prefs || '{}'); } catch { /* defaults */ }
    const cats = {}; for (const c of CATEGORIES) cats[c.id] = typeof saved[c.id] === 'boolean' ? saved[c.id] : c.def;
    return { cats, quietStart: row?.quiet_start ?? null, quietEnd: row?.quiet_end ?? null, tz: row?.tz || '', showText: row ? !!row.show_text : true, allowPings: row ? !!row.allow_pings : true };
  }
  function savePrefs(uid, p) {
    q(`INSERT INTO notify_prefs (user_id, prefs, quiet_start, quiet_end, tz, show_text, allow_pings) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(user_id) DO UPDATE SET prefs = excluded.prefs, quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, tz = excluded.tz, show_text = excluded.show_text, allow_pings = excluded.allow_pings`)
      .run(uid, JSON.stringify(p.cats), p.quietStart, p.quietEnd, p.tz, p.showText ? 1 : 0, p.allowPings ? 1 : 0);
  }
  const unreadCount = (uid) => q('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL').get(uid).n;

  // to: member ids.  type: one of the categories.  title can be a function of the merged count.
  // merge + ref: fold repeated alerts about the same thing into one row while it is unread.
  // Returns the ids of the members who got a bell entry.
  function notify({ to, type, actor = null, title, body = '', url = '/', ref = '', merge = false, pushEvery = 0, urgent = false }) {
    if (!CAT_IDS.has(type)) throw new Error(`unknown notification type ${type}`);
    if (!/^\/(?!\/)/.test(url)) url = '/';
    const t = now();
    const delivered = [];
    for (const uid of new Set((to || []).map(Number))) {
      if (!uid || uid === actor) continue;
      const u = q('SELECT id, disabled, focus_at FROM users WHERE id = ?').get(uid);
      if (!u || u.disabled) continue;
      const prefs = prefsOf(uid);
      if (!prefs.cats[type]) continue;
      delivered.push(uid);
      let row = merge && ref ? q('SELECT * FROM notifications WHERE user_id = ? AND type = ? AND ref = ? AND read_at IS NULL ORDER BY id DESC LIMIT 1').get(uid, type, ref) : null;
      let count = 1; let shownTitle;
      if (row) {
        count = row.count + 1; shownTitle = clip(typeof title === 'function' ? title(count) : title, 140);
        q('UPDATE notifications SET count = ?, title = ?, body = ?, url = ?, actor_id = ?, updated_at = ? WHERE id = ?').run(count, shownTitle, clip(body, 300), url, actor, t, row.id);
      } else {
        shownTitle = clip(typeof title === 'function' ? title(1) : title, 140);
        const id = Number(q('INSERT INTO notifications (user_id, type, actor_id, title, body, url, ref, count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(uid, type, actor, shownTitle, clip(body, 300), url, ref, 1, t, t).lastInsertRowid);
        row = { id, pushed_at: 0 };
      }
      // Push: only if this member has a device, is not in quiet hours, has no visible page open, and is not being flooded.
      if (!push.hasDevices(uid) || inQuiet(prefs, t) || u.focus_at > t - FOCUS_MS) continue;
      if (pushEvery && row.pushed_at && t - row.pushed_at < pushEvery) continue;
      q('UPDATE notifications SET pushed_at = ? WHERE id = ?').run(t, row.id);
      push.sendToUser(uid, {
        title: shownTitle, body: prefs.showText ? clip(body, 180) : 'Tap to open', url, ts: t, type,
        tag: `${type}-${ref || row.id}`.slice(0, 60), count: unreadCount(uid),
      }, { urgency: urgent ? 'high' : 'normal' }).catch(() => {});
    }
    return delivered;
  }

  // Marks alerts read: one by id, the ones matching a trusted SQL condition, or all of them.
  function markRead(uid, { id = 0, sql = '', args = [] } = {}) {
    const t = now();
    if (id) return q('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL').run(t, id, uid).changes;
    if (sql) return q(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND (${sql})`).run(t, uid, ...args).changes;
    return q('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(t, uid).changes;
  }

  return { notify, prefsOf, savePrefs, unreadCount, markRead };
}

export function mountNotify(app, ctx, notifier, push) {
  const { q, now, page, csrfField, audit } = ctx;

  // ----- the Notifications page -----
  app.get('/notifications', (req, res) => {
    const rows = q('SELECT n.*, u.display_name AS actor FROM notifications n LEFT JOIN users u ON u.id = n.actor_id WHERE n.user_id = ? ORDER BY n.updated_at DESC, n.id DESC LIMIT 100').all(req.user.id);
    const unread = rows.filter((r) => !r.read_at).length;
    res.send(page(req, {
      title: 'Notifications', active: 'notifications', body: `
    <div class="page-head"><h1>Notifications</h1>
      <span class="row">
        ${unread ? `<form method="post" action="/notifications/read-all">${csrfField(req)}<button class="btn small">Mark all as read</button></form>` : ''}
        <a class="btn small" href="/notifications/settings">⚙ Settings</a>
      </span></div>
    <div id="alert-prompt" class="card prompt" hidden>
      <b>Get alerts on this device</b>
      <p class="muted" id="alert-prompt-text">Turn on alerts to hear about mentions, replies and new posts even when the site is closed.</p>
      <div class="row"><button type="button" class="btn primary" id="alert-prompt-on">Turn on alerts</button><a class="btn" href="/notifications/settings">More options</a></div>
    </div>
    ${rows.length ? `<ul class="notes">${rows.map((n) => `
      <li><a class="card note${n.read_at ? '' : ' unread'}" href="/notifications/${n.id}/open">
        <span class="ico" aria-hidden="true">${ICONS[n.type] || '🔔'}</span>
        <span class="grow"><b>${esc(n.title)}</b>${n.count > 1 ? ` <span class="count-badge">${n.count}</span>` : ''}${n.body ? `<span class="muted note-body">${esc(n.body)}</span>` : ''}
        <span class="muted small">${fullTime(n.updated_at, 'short')}</span></span>
        ${n.read_at ? '' : '<span class="dot" title="New"></span>'}
      </a></li>`).join('')}</ul>` : '<p class="muted center">Nothing yet. Mentions, replies, polls and new posts will show up here.</p>'}`,
    }));
  });
  app.get('/notifications/:id(\\d+)/open', (req, res) => {
    const n = q('SELECT * FROM notifications WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
    if (!n) return res.redirect('/notifications');
    notifier.markRead(req.user.id, { id: n.id });
    res.redirect(/^\/(?!\/)/.test(n.url) ? n.url : '/');
  });
  app.post('/notifications/read-all', (req, res) => { notifier.markRead(req.user.id); res.redirect('/notifications'); });

  // ----- settings -----
  function settingsPage(req, { msg = '', error = '' } = {}) {
    const p = notifier.prefsOf(req.user.id);
    const devices = q('SELECT id, ua, created_at, last_ok FROM push_subs WHERE user_id = ? ORDER BY id').all(req.user.id);
    const quietOn = p.quietStart != null && p.quietEnd != null;
    return page(req, {
      title: 'Notification settings', active: 'notifications', body: `
    <p><a href="/notifications" class="muted">← Notifications</a></p>
    <h1>Notification settings</h1>
    ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}
    <section class="card stack" id="push-panel" data-enabled="1">
      <h2>Alerts on this device</h2>
      <p id="push-status" class="muted">Checking this device…</p>
      <div id="push-ios" class="note-box" hidden>
        <b>iPhone and iPad: add the site to your Home Screen first</b>
        <ol class="steps">
          <li>Open this site in <b>Safari</b> and tap the <b>Share</b> button (the square with an arrow).</li>
          <li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li>
          <li>Open <b>${esc(SITE_NAME)}</b> from your Home Screen (not from Safari), sign in, and come back to this page.</li>
          <li>Tap <b>Turn on alerts</b>. This needs iOS or iPadOS 16.4 or newer.</li>
        </ol>
      </div>
      <div class="row">
        <button type="button" class="btn primary" id="push-on" hidden>Turn on alerts</button>
        <button type="button" class="btn" id="push-test" hidden>Send me a test alert</button>
        <button type="button" class="btn" id="push-off" hidden>Turn off on this device</button>
      </div>
      <p id="push-msg" class="muted" role="status"></p>
      ${devices.length ? `<h3 class="sub">Devices that get alerts</h3>
      <ul class="list devices">${devices.map((d) => `<li class="row between" data-device="${d.id}"><span>${esc(deviceLabel(d.ua))} <span class="muted small">· added ${when(d.created_at)}</span><span class="tag this-device" hidden>this device</span></span>
        <form method="post" action="/notifications/device/${d.id}/remove">${csrfField(req)}<button class="link danger">Remove</button></form></li>`).join('')}</ul>` : '<p class="muted small">No devices yet. Alerts will always show up in the bell on the site.</p>'}
    </section>
    <form method="post" action="/notifications/settings" class="stack" id="notify-form">
      ${csrfField(req)}
      <input type="hidden" name="tz" id="tz" value="${esc(p.tz)}">
      <section class="card stack">
        <h2>What to tell me about</h2>
        <p class="muted small">These choose what shows up in the bell and, on devices with alerts turned on, what gets sent to them.</p>
        ${CATEGORIES.map((c) => `<label class="check opt-row"><input type="checkbox" name="cat_${c.id}" value="1"${p.cats[c.id] ? ' checked' : ''}><span><b>${c.icon} ${esc(c.label)}</b><span class="muted small block">${esc(c.help)}</span></span></label>`).join('')}
      </section>
      <section class="card stack">
        <h2>Privacy and quiet time</h2>
        <label class="check opt-row"><input type="checkbox" name="show_text" value="1"${p.showText ? ' checked' : ''}><span><b>Show the message in the alert</b><span class="muted small block">Turn this off to show only who it is from. Handy if your phone's screen can be seen by others.</span></span></label>
        <label class="check opt-row"><input type="checkbox" name="allow_pings" value="1"${p.allowPings ? ' checked' : ''}><span><b>Let people use the Ping button on my page</b></span></label>
        <label class="check opt-row"><input type="checkbox" name="quiet_on" id="quiet-on" value="1"${quietOn ? ' checked' : ''}><span><b>Quiet hours for phone and browser alerts</b><span class="muted small block">Alerts still collect in the bell, they just do not buzz your device.</span></span></label>
        <div class="row" id="quiet-times"${quietOn ? '' : ' hidden'}>
          <label>From<input type="time" name="quiet_start" value="${quietOn ? minToTime(p.quietStart) : '22:00'}"></label>
          <label>Until<input type="time" name="quiet_end" value="${quietOn ? minToTime(p.quietEnd) : '07:00'}"></label>
          <span class="muted small" id="tz-note">${p.tz ? `Time zone: ${esc(p.tz)}` : ''}</span>
        </div>
      </section>
      <section class="card stack">
        <h2>On this device only</h2>
        <label class="check opt-row"><input type="checkbox" id="pref-sound" checked><span><b>Play a soft sound for in-page alerts</b></span></label>
        <label class="check opt-row"><input type="checkbox" id="pref-still"><span><b>Pause animated pictures</b><span class="muted small block">Animated profile pictures and moving name effects stay still. Also switched on automatically if your device asks for reduced motion.</span></span></label>
      </section>
      <div><button class="btn primary">Save settings</button></div>
    </form>
    <script src="/static/js/notify-settings.js" defer></script>`,
    });
  }
  app.get('/notifications/settings', (req, res) => res.send(settingsPage(req, { msg: req.query.ok === '1' ? 'Saved.' : '' })));
  app.post('/notifications/settings', (req, res) => {
    const b = req.body || {};
    const cats = {}; for (const c of CATEGORIES) cats[c.id] = b[`cat_${c.id}`] === '1';
    const tz = String(b.tz || '').slice(0, 60);
    let quietStart = null; let quietEnd = null;
    if (b.quiet_on === '1') {
      quietStart = timeToMin(b.quiet_start); quietEnd = timeToMin(b.quiet_end);
      if (quietStart == null || quietEnd == null) return res.status(400).send(settingsPage(req, { error: 'Pick a start and end time for quiet hours.' }));
    }
    notifier.savePrefs(req.user.id, { cats, quietStart, quietEnd, tz: tz && tzOk(tz) ? tz : '', showText: b.show_text === '1', allowPings: b.allow_pings === '1' });
    res.redirect('/notifications/settings?ok=1');
  });
  app.post('/notifications/device/:id(\\d+)/remove', (req, res) => {
    q('DELETE FROM push_subs WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.user.id);
    res.redirect('/notifications/settings');
  });

  // ----- the page asks for what is new -----
  app.get('/api/notifications', (req, res) => {
    const since = Math.max(0, Math.floor(Number(req.query.since) || 0));
    const items = q('SELECT n.id, n.type, n.title, n.body, n.url, n.count, n.updated_at FROM notifications n WHERE n.user_id = ? AND n.read_at IS NULL AND n.updated_at > ? ORDER BY n.updated_at DESC LIMIT 8').all(req.user.id, since);
    const showText = notifier.prefsOf(req.user.id).showText;
    res.json({ now: now(), unread: notifier.unreadCount(req.user.id), items: items.map((n) => ({ ...n, body: showText ? n.body : '' })) });
  });
  app.post('/api/notifications/read', (req, res) => {
    const id = Math.floor(Number(req.body?.id) || 0);
    notifier.markRead(req.user.id, id ? { id } : {});
    res.json({ ok: true, unread: notifier.unreadCount(req.user.id) });
  });

  // ----- push devices -----
  app.get('/api/push/key', (req, res) => res.json({ key: push.publicKey() }));
  app.post('/api/push/subscribe', (req, res) => {
    const v = push.validateSubscription(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    const id = push.save(req.user.id, v.sub, String(req.get('user-agent') || '').slice(0, 200));
    res.json({ ok: true, id, devices: q('SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?').get(req.user.id).n });
  });
  app.post('/api/push/unsubscribe', (req, res) => {
    q('DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?').run(req.user.id, String(req.body?.endpoint || ''));
    res.json({ ok: true });
  });
  const lastTest = new Map();
  app.post('/api/push/test', async (req, res) => {
    const t = now();
    if (t - (lastTest.get(req.user.id) || 0) < 4000) return res.status(429).json({ error: 'Wait a few seconds between tests.' });
    lastTest.set(req.user.id, t);
    const endpoint = String(req.body?.endpoint || '');
    const r = await push.sendToUser(req.user.id, { title: 'Test alert', body: `If you can see this, alerts from ${SITE_NAME} work on this device.`, url: '/notifications', ts: t, type: 'test', tag: 'test', count: notifier.unreadCount(req.user.id) }, { endpoint: endpoint || undefined, urgency: 'high' });
    if (!r.devices) return res.status(404).json({ error: 'This device is not signed up for alerts yet.' });
    if (!r.sent) return res.status(502).json({ error: 'The test alert could not be delivered. Try turning alerts off and on again on this device.' });
    res.json({ ok: true, sent: r.sent });
  });

  // ----- the Ping button -----
  const pings = new Map(); // "from:to" -> time, and from -> [times]
  app.post('/api/ping/:id(\\d+)', (req, res) => {
    const me = req.user; const toId = Number(req.params.id);
    const target = q('SELECT id, display_name, disabled FROM users WHERE id = ?').get(toId);
    if (!target || target.disabled) return res.status(404).json({ error: 'No such member.' });
    if (toId === me.id) return res.status(400).json({ error: 'You cannot ping yourself.' });
    const p = notifier.prefsOf(toId);
    if (!p.allowPings || !p.cats.mention) return res.status(403).json({ error: `${target.display_name} has pings turned off.` });
    const t = now(); const pair = `${me.id}:${toId}`;
    if (t - (pings.get(pair) || 0) < 60_000) return res.status(429).json({ error: `You pinged ${target.display_name} a moment ago. Give them a minute.` });
    const mine = (pings.get(me.id) || []).filter((x) => t - x < 600_000);
    if (mine.length >= 10) return res.status(429).json({ error: 'That is a lot of pings. Try again in a few minutes.' });
    mine.push(t); pings.set(me.id, mine); pings.set(pair, t);
    const note = String(req.body?.note || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
    notifier.notify({ to: [toId], type: 'mention', actor: me.id, title: `${me.display_name} pinged you 👋`, body: note || 'Tap to open the chat', url: '/chat', ref: `ping:${me.id}`, urgent: true });
    audit(me.id, 'ping', toId, {});
    res.json({ ok: true, name: target.display_name });
  });
}
