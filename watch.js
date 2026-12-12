// Watch parties: everyone watches the same video at the same spot. A party keeps one shared state (playing or
// paused, the position, and when that position was set); each viewer's page (public/js/watch.js) polls it about
// once a second and nudges its own player to match. Anyone watching can play, pause or jump. Each party has its
// own chat, and emoji reactions that float across the video.
// Videos: a family video from Photo/Vid & Files, or a YouTube video (played in YouTube's privacy-enhanced player).
import { esc, when, shortName } from './views.js';
import { snippet } from './notify.js';

const YT_RE = /(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i;
export function youtubeId(s) {
  const t = String(s || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(t)) return t;
  const m = t.match(YT_RE);
  return m ? m[1] : '';
}
export function youtubeStart(s) {
  const m = String(s || '').match(/[?&#](?:t|start)=(\d+h)?(\d+m)?(\d+)?s?(?:&|$)/);
  if (!m) return 0;
  return (parseInt(m[1] || 0, 10) * 3600) + (parseInt(m[2] || 0, 10) * 60) + parseInt(m[3] || 0, 10);
}
export const REACTS = ['😂', '❤️', '😮', '👏', '🔥', '😭', '🍿'];
const IDLE_MS = 30 * 60_000; // a party nobody has had open for 30 minutes ends by itself
const HERE_MS = 15_000; // counted as watching if their page checked in this recently
const MAX_POS = 24 * 3600;
const clean = (s, n) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, n);
const clock = (sec) => { const t = Math.max(0, Math.floor(sec)); const h = Math.floor(t / 3600); const m = Math.floor((t % 3600) / 60); const s = String(t % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`; };

// The watch pages may show YouTube's player and thumbnails; the rest of the site stays locked to itself.
function allowYouTube(res) {
  const csp = String(res.getHeader('Content-Security-Policy') || '');
  if (!csp) return;
  res.setHeader('Content-Security-Policy', csp
    .replace('frame-src ', 'frame-src https://www.youtube-nocookie.com https://www.youtube.com ')
    .replace('img-src ', 'img-src https://i.ytimg.com '));
}

// Best effort: the video's real title from YouTube. Falls back quietly when YouTube can't be reached.
async function youtubeTitle(id) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return '';
    const j = await r.json();
    return clean(j.title, 120);
  } catch { return ''; }
}

export function mountWatch(app, ctx, F, { notifier, mentions }) {
  const { q, now, page, csrfField, canDelete } = ctx;
  const partyById = (id) => q('SELECT * FROM watch_parties WHERE id = ?').get(Number(id));
  const videoOk = (id) => q("SELECT * FROM files WHERE id = ? AND kind = 'video' AND is_private = 0").get(Number(id));
  const nameOf = (uid) => q('SELECT display_name FROM users WHERE id = ?').get(uid)?.display_name || 'Someone';
  const live = () => q(`SELECT p.*, u.display_name AS host,
      (SELECT COUNT(*) FROM watch_viewers v WHERE v.party_id = p.id AND v.seen_at > ?) AS watching
      FROM watch_parties p LEFT JOIN users u ON u.id = p.host_id WHERE p.ended_at IS NULL ORDER BY p.id DESC`).all(now() - HERE_MS);
  // Express 4 does not catch errors from async routes; an uncaught one would stop the whole site.
  const safe = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const where = (p) => (p.playing ? p.pos + (now() - p.pos_at) / 1000 : p.pos);

  function say(partyId, userId, kind, body) {
    return Number(q('INSERT INTO watch_chat (party_id, user_id, kind, body, created_at) VALUES (?,?,?,?,?)').run(partyId, userId, kind, body, now()).lastInsertRowid);
  }
  // Play/pause notes in the chat: a burst of clicks by one person becomes one line.
  function note(p, userId, body) {
    const last = q('SELECT * FROM watch_chat WHERE party_id = ? ORDER BY id DESC LIMIT 1').get(p.id);
    if (last && last.kind === 'system' && last.user_id === userId && now() - last.created_at < 4000) {
      q('UPDATE watch_chat SET body = ?, created_at = ? WHERE id = ?').run(body, now(), last.id);
      // Edited lines must reach pages that already have them: give it a new id.
      const id = Number(q('INSERT INTO watch_chat (party_id, user_id, kind, body, created_at) SELECT party_id, user_id, kind, body, created_at FROM watch_chat WHERE id = ?').run(last.id).lastInsertRowid);
      q('DELETE FROM watch_chat WHERE id = ?').run(last.id);
      return id;
    }
    return say(p.id, userId, 'system', body);
  }

  function videoFields(req) {
    const yt = youtubeId(req.body.youtube);
    if (String(req.body.youtube || '').trim() && !yt) return { error: 'That does not look like a YouTube link. Copy the link from the Share button on YouTube.' };
    if (yt) return { kind: 'youtube', yt_id: yt, file_id: null, start: youtubeStart(req.body.youtube) };
    const f = videoOk(req.body.file_id);
    if (!f) return { error: 'Pick a family video or paste a YouTube link.' };
    return { kind: 'file', file_id: f.id, yt_id: null, file: f };
  }
  const fileTitle = (f) => clean(f.caption || f.original_name.replace(/\.[a-z0-9]{2,5}$/i, ''), 120);

  // ---------- the list, and starting a party ----------
  const videoChoices = (selected) => {
    const vids = q("SELECT f.id, f.original_name, f.caption, f.created_at, u.display_name AS uploader FROM files f LEFT JOIN users u ON u.id = f.user_id WHERE f.kind = 'video' AND f.is_private = 0 AND f.live_of IS NULL ORDER BY f.created_at DESC LIMIT 300").all();
    return `<option value="">Choose a family video…</option>${vids.map((v) => `<option value="${v.id}"${Number(selected) === v.id ? ' selected' : ''}>${esc(v.caption || v.original_name)} · ${esc(shortName(v.uploader || ''))}</option>`).join('')}`;
  };
  function startForm(req, { error = '', fileId = 0, youtube = '' } = {}) {
    return `<section class="card stack watch-start">
      <h2>🍿 Start a watch party</h2>
      ${error ? `<p class="flash bad">${esc(error)}</p>` : ''}
      <form method="post" action="/watch" class="stack">${csrfField(req)}
        <label>A family video<select name="file_id">${videoChoices(fileId)}</select></label>
        <p class="muted small or-line">or</p>
        <label>A YouTube link<input name="youtube" value="${esc(youtube)}" placeholder="https://youtu.be/…" inputmode="url" autocomplete="off"></label>
        <label>Name the party <span class="muted">(optional)</span><input name="title" maxlength="80" placeholder="e.g. Movie night"></label>
        <div><button class="btn primary">🍿 Start the party</button></div>
        <p class="muted small">Everyone gets an alert. Anyone watching can play, pause or skip, and it happens for everybody.</p>
      </form></section>`;
  }
  const thumb = (p) => (p.kind === 'youtube' ? `<img src="https://i.ytimg.com/vi/${esc(p.yt_id)}/mqdefault.jpg" alt="" loading="lazy">`
    : p.file_id ? `<video src="/f/${p.file_id}#t=1" preload="metadata" muted playsinline></video>` : '<span class="vid-broken">🎬</span>');

  app.get('/watch', (req, res) => {
    allowYouTube(res);
    const parties = live();
    const past = q(`SELECT p.*, u.display_name AS host FROM watch_parties p LEFT JOIN users u ON u.id = p.host_id
                    WHERE p.ended_at IS NOT NULL ORDER BY p.ended_at DESC LIMIT 12`).all();
    res.send(page(req, {
      title: 'Watch party', active: 'watch', body: `
      ${F.mediaNav ? F.mediaNav('watch') : ''}
      <div class="page-head"><div><h1>🍿 Watch party</h1><p class="muted">Watch a video together, in sync, with a chat beside it.</p></div></div>
      ${parties.length ? `<section class="card"><h2><span class="live">●</span> Live now</h2><div class="watch-grid">${parties.map((p) => `
        <a class="watch-card live-card" href="/watch/${p.id}"><span class="watch-thumb">${thumb(p)}<span class="badge">${p.playing ? '▶ Playing' : '⏸ Paused'}</span></span>
          <b>${esc(p.title)}</b><span class="muted small">Started by ${esc(p.host || 'someone')} · ${p.watching ? `${p.watching} watching` : 'nobody watching yet'}</span></a>`).join('')}</div></section>` : ''}
      <div class="grid-2">
        ${startForm(req, { fileId: req.query.file, youtube: req.query.youtube })}
        <section class="card"><h2>Past parties</h2>
          ${past.length ? `<ul class="list">${past.map((p) => `<li><span><b>${esc(p.title)}</b> <span class="muted small">· ${esc(p.host || '')} · ${when(p.created_at)}</span></span>
            <form method="post" action="/watch" class="inline">${csrfField(req)}${p.kind === 'youtube' ? `<input type="hidden" name="youtube" value="${esc(p.yt_id)}">` : `<input type="hidden" name="file_id" value="${p.file_id || ''}">`}<input type="hidden" name="title" value="${esc(p.title)}"><button class="btn small"${p.kind === 'file' && !p.file_id ? ' disabled title="That video was deleted"' : ''}>↻ Watch again</button></form></li>`).join('')}</ul>`
            : '<p class="muted">No parties yet. Start the first one!</p>'}
        </section>
      </div>`,
    }));
  });

  app.post('/watch', safe(async (req, res) => {
    const v = videoFields(req);
    if (v.error) {
      allowYouTube(res);
      return res.status(400).send(page(req, { title: 'Watch party', active: 'watch', body: `${F.mediaNav ? F.mediaNav('watch') : ''}<h1>🍿 Watch party</h1>${startForm(req, { error: v.error, fileId: req.body.file_id, youtube: req.body.youtube })}` }));
    }
    let title = clean(req.body.title, 80);
    if (!title) title = v.kind === 'file' ? fileTitle(v.file) : (await youtubeTitle(v.yt_id)) || 'YouTube video';
    const t = now();
    const start = v.kind === 'file' ? Number(v.file.trim_start) || 0 : v.start || 0;
    const id = Number(q(`INSERT INTO watch_parties (title, kind, file_id, yt_id, host_id, playing, pos, pos_at, version, last_by, last_action, created_at, last_active)
                         VALUES (?,?,?,?,?,0,?,?,1,?,'start',?,?)`).run(title, v.kind, v.file_id, v.yt_id, req.user.id, start, t, req.user.id, t, t).lastInsertRowid);
    say(id, req.user.id, 'system', `${req.user.display_name} started the party 🍿`);
    const others = mentions.users().map((x) => x.id).filter((x) => x !== req.user.id);
    notifier.notify({ to: others, type: 'watch', actor: req.user.id, title: `🍿 ${req.user.display_name} started a watch party`, body: title, url: `/watch/${id}`, ref: `watch:${id}` });
    res.redirect(`/watch/${id}`);
  }));

  // ---------- the party page ----------
  app.get('/watch/:id(\\d+)', (req, res) => {
    const p = partyById(req.params.id);
    if (!p) return res.status(404).send(page(req, { title: 'Watch party', body: '<p>That watch party is gone. <a href="/watch">See watch parties</a></p>' }));
    allowYouTube(res);
    const f = p.file_id ? q('SELECT * FROM files WHERE id = ?').get(p.file_id) : null;
    const mine = canDelete(req, p.host_id);
    const ended = !!p.ended_at;
    const player = p.kind === 'youtube'
      // The page script fills in src, so YouTube's player gets this page's exact origin for its messages.
      ? `<iframe id="watch-yt" data-yt="${esc(p.yt_id)}" title="${esc(p.title)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`
      : f ? `<video id="watch-video" src="${F.fileUrl(f)}" controls playsinline preload="auto"></video>` : '<div class="vid-broken">🎬<small>This video was deleted</small></div>';
    res.send(page(req, {
      title: `🍿 ${p.title}`, active: 'watch', body: `
      <div class="watch-head"><a href="/watch" class="back">← Watch parties</a>
        <h1>🍿 ${esc(p.title)}</h1>
        ${ended ? '' : `<span class="row watch-tools">
          <button type="button" class="btn small" data-toggle="#watch-change">🔁 Change video</button>
          <button type="button" class="btn small" data-copy-link>🔗 Copy link</button>
          ${mine ? `<form method="post" action="/watch/${p.id}/end" data-confirm="End the party for everyone?">${csrfField(req)}<button class="btn small danger">End party</button></form>` : ''}</span>`}
      </div>
      ${ended ? `<section class="card"><p>This party ended ${when(p.ended_at)}.</p>
        <form method="post" action="/watch">${csrfField(req)}${p.kind === 'youtube' ? `<input type="hidden" name="youtube" value="${esc(p.yt_id)}">` : `<input type="hidden" name="file_id" value="${p.file_id || ''}">`}<input type="hidden" name="title" value="${esc(p.title)}"><button class="btn primary"${p.kind === 'file' && !f ? ' disabled' : ''}>↻ Watch it again</button></form></section>` : ''}
      <form id="watch-change" class="card stack" hidden data-watch-change>
        <label>A family video<select name="file_id">${videoChoices(p.file_id)}</select></label>
        <label>or a YouTube link<input name="youtube" placeholder="https://youtu.be/…" inputmode="url" autocomplete="off"></label>
        <div><button class="btn small primary">Switch for everyone</button></div>
      </form>
      <div id="watch" class="watch${ended ? ' ended' : ''}" data-id="${p.id}" data-kind="${p.kind}" data-me="${req.user.id}" data-reacts="${esc(REACTS.join(' '))}">
        <div class="watch-stage">
          <div class="watch-player">${player}
            <div class="watch-floats" aria-hidden="true"></div>
            ${ended ? '' : `<button type="button" class="watch-join" hidden><span>▶</span>Join the party</button>`}
          </div>
          <div class="watch-status" aria-live="polite"><span class="ws-state"></span> <span class="ws-who muted"></span></div>
          ${ended ? '' : `<div class="watch-reacts">${REACTS.map((e) => `<button type="button" data-react="${e}" aria-label="React ${e}">${e}</button>`).join('')}</div>`}
        </div>
        <aside class="watch-side card">
          <div class="watch-viewers"><span class="muted small">👀 Watching:</span> <span class="wv-list"></span></div>
          <ol class="watch-chat" aria-live="polite"></ol>
          ${ended ? '' : `<form class="watch-say row"><input name="body" maxlength="500" placeholder="Say something…" autocomplete="off" aria-label="Chat message" class="grow"><button class="btn small primary">Send</button></form>`}
        </aside>
      </div>
      <script src="/static/js/links.js" defer></script>
      <script src="/static/js/watch.js" defer></script>`,
    }));
  });

  // ---------- the shared state ----------
  const shape = (p) => ({
    id: p.id, title: p.title, kind: p.kind, playing: !!p.playing, pos: p.pos, at: p.pos_at, version: p.version,
    by: p.last_by ? nameOf(p.last_by) : '', byMe: false, action: p.last_action, ended: !!p.ended_at,
    src: p.kind === 'file' && p.file_id ? (() => { const f = q('SELECT * FROM files WHERE id = ?').get(p.file_id); return f ? F.fileUrl(f) : ''; })() : '',
    yt: p.yt_id || '',
  });
  const chatSince = (pid, since) => (since
    ? q('SELECT c.id, c.user_id, c.kind, c.body, c.created_at, u.display_name AS name FROM watch_chat c LEFT JOIN users u ON u.id = c.user_id WHERE c.party_id = ? AND c.id > ? ORDER BY c.id LIMIT 200').all(pid, since)
    : q('SELECT * FROM (SELECT c.id, c.user_id, c.kind, c.body, c.created_at, u.display_name AS name FROM watch_chat c LEFT JOIN users u ON u.id = c.user_id WHERE c.party_id = ? AND c.kind != \'react\' ORDER BY c.id DESC LIMIT 80) ORDER BY id').all(pid));
  function stateFor(req, p, since) {
    const s = shape(p); s.byMe = p.last_by === req.user.id;
    const viewers = q('SELECT u.id, u.display_name AS name FROM watch_viewers v JOIN users u ON u.id = v.user_id WHERE v.party_id = ? AND v.seen_at > ? ORDER BY v.seen_at').all(p.id, now() - HERE_MS);
    return { now: now(), party: s, chat: chatSince(p.id, Number(since) || 0), viewers };
  }

  app.get('/api/watch/:id(\\d+)', (req, res) => {
    const p = partyById(req.params.id);
    if (!p) return res.status(404).json({ error: 'That party is gone.' });
    if (!p.ended_at) {
      const t = now();
      q('INSERT INTO watch_viewers (party_id, user_id, seen_at) VALUES (?,?,?) ON CONFLICT(party_id, user_id) DO UPDATE SET seen_at = excluded.seen_at').run(p.id, req.user.id, t);
      if (t - p.last_active > 30_000) q('UPDATE watch_parties SET last_active = ? WHERE id = ?').run(t, p.id);
    }
    res.json(stateFor(req, p, req.query.since));
  });

  const liveParty = (req, res) => {
    const p = partyById(req.params.id);
    if (!p) { res.status(404).json({ error: 'That party is gone.' }); return null; }
    if (p.ended_at) { res.status(410).json({ error: 'This party has ended.' }); return null; }
    return p;
  };

  app.post('/api/watch/:id(\\d+)/control', (req, res) => {
    const p = liveParty(req, res); if (!p) return;
    const action = String(req.body.action || '');
    if (!['play', 'pause', 'seek'].includes(action)) return res.status(400).json({ error: 'Unknown action.' });
    let pos = Number(req.body.pos);
    if (!Number.isFinite(pos)) pos = where(p);
    pos = Math.min(Math.max(0, pos), MAX_POS);
    const playing = action === 'play' ? 1 : action === 'pause' ? 0 : p.playing;
    q('UPDATE watch_parties SET playing = ?, pos = ?, pos_at = ?, version = version + 1, last_by = ?, last_action = ?, last_active = ? WHERE id = ?')
      .run(playing, pos, now(), req.user.id, action, now(), p.id);
    const who = shortName(req.user.display_name);
    note(p, req.user.id, action === 'play' ? `▶️ ${who} pressed play at ${clock(pos)}` : action === 'pause' ? `⏸️ ${who} paused at ${clock(pos)}` : `⏩ ${who} jumped to ${clock(pos)}`);
    res.json(stateFor(req, partyById(p.id), req.body.since));
  });

  // Flood limit for chat and reactions: plenty for a lively room, not enough to drown it.
  const recent = new Map();
  const tooFast = (uid, max, perMs) => {
    const t = now(); const list = (recent.get(uid) || []).filter((x) => t - x < perMs);
    if (list.length >= max) return true;
    list.push(t); recent.set(uid, list); return false;
  };

  app.post('/api/watch/:id(\\d+)/chat', (req, res) => {
    const p = liveParty(req, res); if (!p) return;
    const body = clean(req.body.body, 500).replace(/\n+/g, ' ');
    if (!body) return res.status(400).json({ error: 'Write something first.' });
    if (tooFast(`c${req.user.id}`, 8, 10_000)) return res.status(429).json({ error: 'Slow down a little.' });
    say(p.id, req.user.id, 'msg', body);
    q('UPDATE watch_parties SET last_active = ? WHERE id = ?').run(now(), p.id);
    // @mentions in a party ping people who are not in the room.
    const here = new Set(q('SELECT user_id FROM watch_viewers WHERE party_id = ? AND seen_at > ?').all(p.id, now() - HERE_MS).map((r) => r.user_id));
    for (const [uid, why] of mentions.targets(mentions.parse(body), req.user.id)) {
      if (here.has(uid)) continue;
      notifier.notify({ to: [uid], type: 'mention', actor: req.user.id, title: `${mentions.titleFor(req.user.display_name, why)} at a watch party`, body: snippet(body), url: `/watch/${p.id}`, ref: `watch:${p.id}`, urgent: true });
    }
    res.json(stateFor(req, p, req.body.since));
  });

  app.post('/api/watch/:id(\\d+)/react', (req, res) => {
    const p = liveParty(req, res); if (!p) return;
    const e = String(req.body.emoji || '');
    if (!REACTS.includes(e)) return res.status(400).json({ error: 'Pick one of the reaction buttons.' });
    if (tooFast(`r${req.user.id}`, 12, 6_000)) return res.status(429).json({ error: 'Easy there!' });
    say(p.id, req.user.id, 'react', e);
    res.json({ ok: true });
  });

  app.post('/api/watch/:id(\\d+)/video', safe(async (req, res) => {
    const p = liveParty(req, res); if (!p) return;
    const v = videoFields(req);
    if (v.error) return res.status(400).json({ error: v.error });
    const title = v.kind === 'file' ? fileTitle(v.file) : (await youtubeTitle(v.yt_id)) || 'YouTube video';
    const start = v.kind === 'file' ? Number(v.file.trim_start) || 0 : v.start || 0;
    q('UPDATE watch_parties SET kind = ?, file_id = ?, yt_id = ?, title = ?, playing = 0, pos = ?, pos_at = ?, version = version + 1, last_by = ?, last_action = \'video\', last_active = ? WHERE id = ?')
      .run(v.kind, v.file_id, v.yt_id, title, start, now(), req.user.id, now(), p.id);
    say(p.id, req.user.id, 'system', `🔁 ${shortName(req.user.display_name)} switched to “${title}”`);
    res.json({ ok: true, reload: true });
  }));

  app.post('/watch/:id(\\d+)/end', (req, res) => {
    const p = partyById(req.params.id);
    if (!p) return res.redirect('/watch');
    if (!canDelete(req, p.host_id)) return res.status(403).send('Only the person who started the party (or an admin) can end it.');
    endParty(p, `${shortName(req.user.display_name)} ended the party`);
    res.redirect(`/watch/${p.id}`);
  });

  function endParty(p, why) {
    if (p.ended_at) return;
    q('UPDATE watch_parties SET ended_at = ?, playing = 0, version = version + 1 WHERE id = ?').run(now(), p.id);
    say(p.id, null, 'system', `🏁 ${why}`);
  }
  function sweep() {
    try {
      for (const p of q('SELECT * FROM watch_parties WHERE ended_at IS NULL AND last_active < ?').all(now() - IDLE_MS)) endParty(p, 'The party ended after everyone left');
      // Old reactions are only for the moment; keep the chat itself.
      q("DELETE FROM watch_chat WHERE kind = 'react' AND created_at < ?").run(now() - 24 * 3600_000);
    } catch (e) { console.error('watch party cleanup failed:', e.message); }
  }
  setInterval(sweep, 5 * 60_000).unref();
  setTimeout(sweep, 30_000).unref();

  // ---------- Home banner and the button on video pages ----------
  ctx.watchBanner = () => {
    const parties = live();
    if (!parties.length) return '';
    return parties.slice(0, 3).map((p) => `<a class="watch-banner" href="/watch/${p.id}"><span class="live">●</span> <b>🍿 Watch party live:</b> ${esc(p.title)}
      <span class="muted">· ${p.watching ? `${p.watching} watching` : `started by ${esc(shortName(p.host || ''))}`}</span><span class="btn small primary">Join</span></a>`).join('');
  };
  ctx.watchButton = (req, f) => (f.kind === 'video' && !f.is_private
    ? `<form method="post" action="/watch" class="inline">${csrfField(req)}<input type="hidden" name="file_id" value="${f.id}"><button class="btn">🍿 Watch together</button></form>` : '');
}
