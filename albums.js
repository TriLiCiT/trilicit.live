// Event albums ("Christmas 2026"): everyone adds their own shots of the same day. A photo can be in any number of
// albums wherever its folder is. Also guest links: a time-limited link to one album or folder for someone without an
// account (a cousin's new partner, the photographer). Guests only ever get files with the location removed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { esc, when, bytes, avatar, nameTag, layout, SITE_NAME, shortName } from './views.js';
import { lbAttrs } from './photos.js';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const DAYS = [[1, '1 day'], [7, '1 week'], [30, '30 days'], [90, '3 months'], [365, '1 year']];
const cleanOne = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const cleanIcon = (s) => String(s || '').replace(/[\u0000-\u001f\u007f<>&"']/g, '').trim().slice(0, 8);
const fmtDate = (d) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-US', { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : ''; };

export function mountAlbums(app, ctx, F, P) {
  const { q, now, tx, page, csrfField, canDelete, audit } = ctx;
  const { fileTile, SOCIAL_COLS, uploadFormHtml, bulkBarHtml, mediaNav, canEditFolder, getFolder, ensureFolder } = F;

  const albumById = (id) => q('SELECT * FROM albums WHERE id = ?').get(Number(id));
  const canManage = (req, a) => req.user.is_admin === 1 || a.created_by === req.user.id;
  const canAdd = (req, a) => !!a.open || canManage(req, a);
  const coverOf = (a) => q(`SELECT f.* FROM files f WHERE f.id = COALESCE(
      (SELECT c.id FROM files c WHERE c.id = ? AND c.kind = 'photo' AND c.is_private = 0),
      (SELECT f2.id FROM album_items ai JOIN files f2 ON f2.id = ai.file_id WHERE ai.album_id = ? AND f2.kind = 'photo' AND f2.is_private = 0 AND f2.live_of IS NULL ORDER BY COALESCE(f2.taken_at, f2.created_at) LIMIT 1))`).get(a.cover_id, a.id);

  // The folder that photos uploaded straight into an album are kept in: "Event albums / <album name>".
  ctx.albumFolder = (a, userId) => {
    if (a.folder_id && getFolder(a.folder_id)) return a.folder_id;
    const top = ensureFolder(null, 'Event albums', userId);
    const f = ensureFolder(top.id, cleanOne(a.name, 60) || `Album ${a.id}`, userId);
    q('UPDATE albums SET folder_id = ? WHERE id = ?').run(f.id, a.id);
    return f.id;
  };
  ctx.albumForUpload = (req, id) => { const a = id ? albumById(id) : null; return a && canAdd(req, a) ? a : null; };
  ctx.addToAlbum = (req, a, ids) => {
    const st = q('INSERT OR IGNORE INTO album_items (album_id, file_id, added_by, added_at) VALUES (?,?,?,?)');
    let n = 0;
    tx(() => { for (const id of ids) n += st.run(a.id, id, req.user.id, now()).changes; });
    return n;
  };
  ctx.albumOptions = (req) => q('SELECT * FROM albums ORDER BY created_at DESC').all().filter((a) => canAdd(req, a))
    .map((a) => `<option value="${a.id}">${esc(a.icon || '🎉')} ${esc(a.name)}</option>`).join('');

  // ---------- all albums ----------
  function listPage(req, error = '') {
    const albums = q(`SELECT a.*, (SELECT COUNT(*) FROM album_items ai JOIN files f ON f.id = ai.file_id WHERE ai.album_id = a.id AND f.live_of IS NULL) AS n,
        (SELECT COUNT(DISTINCT f.user_id) FROM album_items ai JOIN files f ON f.id = ai.file_id WHERE ai.album_id = a.id) AS people
        FROM albums a ORDER BY COALESCE(NULLIF(a.event_date, ''), date(a.created_at / 1000, 'unixepoch')) DESC, a.id DESC`).all();
    return page(req, {
      title: 'Event albums', active: 'media', body: `
    ${mediaNav('albums')}
    <div class="page-head"><div><h1>🎉 Event albums</h1><p class="muted">One album per get-together, where everyone adds their own shots. A photo can be in as many albums as you like; it stays in its folder too.</p></div>
      <button type="button" class="btn primary" data-toggle="#new-album">＋ New album</button></div>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form id="new-album" class="card stack" method="post" action="/albums"${error ? '' : ' hidden'}>${csrfField(req)}
      <div class="row"><input name="icon" maxlength="8" placeholder="🎄" class="icon-in" aria-label="Emoji"><input name="name" required maxlength="80" placeholder="e.g. Christmas 2026" class="grow" aria-label="Album name" data-focus></div>
      <div class="grid-2"><label>Date of the event (optional)<input type="date" name="event_date"></label>
        <label>About it (optional)<input name="description" maxlength="200" placeholder="At Grandma's house"></label></div>
      <label class="check"><input type="checkbox" name="open" value="1" checked> Everyone can add photos and videos</label>
      <div><button class="btn primary">Make the album</button></div>
    </form>
    ${albums.length ? `<div class="album-grid">${albums.map((a) => { const c = coverOf(a); return `
      <a class="album-card" href="/albums/${a.id}">
        <span class="album-cover">${c ? `<img src="${P.thumbUrl(c)}" alt="" loading="lazy">` : `<span class="album-empty">${esc(a.icon || '🎉')}</span>`}</span>
        <span class="album-info"><b>${esc(a.icon)} ${esc(a.name)}</b>
        <span class="muted small">${a.event_date ? `${esc(fmtDate(a.event_date))} · ` : ''}${a.n} item${a.n === 1 ? '' : 's'}${a.people ? ` · ${a.people} ${a.people === 1 ? 'person' : 'people'}` : ''}</span></span>
      </a>`; }).join('')}</div>` : '<p class="muted center">No albums yet. Make one for your next get-together!</p>'}`,
    });
  }
  app.get('/albums', (req, res) => res.send(listPage(req)));
  app.post('/albums', (req, res) => {
    const name = cleanOne(req.body.name, 80);
    if (!name) return res.status(400).send(listPage(req, 'An album needs a name.'));
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.event_date || '')) ? String(req.body.event_date) : '';
    const id = Number(q('INSERT INTO albums (name, description, icon, event_date, open, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(name, cleanOne(req.body.description, 200), cleanIcon(req.body.icon), date, req.body.open === '1' ? 1 : 0, req.user.id, now()).lastInsertRowid);
    audit(req.user.id, 'album_create', id, { name });
    res.redirect(`/albums/${id}?upload=1`);
  });

  // ---------- one album ----------
  function shareList(req, kind, refId) {
    return q('SELECT s.*, u.display_name AS who FROM share_links s LEFT JOIN users u ON u.id = s.created_by WHERE s.kind = ? AND s.ref_id = ? AND s.expires_at > ? ORDER BY s.created_at DESC').all(kind, refId, now());
  }
  // The "Share with a guest" box, shared by albums and folders.
  function sharePanel(req, kind, refId, newLink = '') {
    const links = shareList(req, kind, refId);
    return `<div id="share-panel" class="card stack share-panel"${newLink || req.query.share === '1' ? '' : ' hidden'}>
      <h2>🔗 Share with a guest</h2>
      ${newLink ? `<div class="linkbox"><p><b>Here is the link.</b> Send it to them. It is only shown this once, so copy it now.</p>
        <div class="copy-row"><input readonly value="${esc(newLink)}" id="guest-link"><button type="button" class="btn" data-copy="#guest-link">Copy</button></div></div>` : ''}
      <p class="muted small">Anyone with the link can see the photos and videos in this ${kind} (not private 🔒 ones) without an account, until it runs out. They do not see names, comments or anything else on the site. Locations are removed from the files before guests get them.</p>
      <form method="post" action="/share" class="row share-form">${csrfField(req)}<input type="hidden" name="kind" value="${kind}"><input type="hidden" name="ref_id" value="${refId}">
        <input name="label" maxlength="60" placeholder="Who is it for? (e.g. Photographer)" class="grow" aria-label="Who the link is for">
        <select name="days" aria-label="How long it works">${DAYS.map(([d, l]) => `<option value="${d}"${d === 7 ? ' selected' : ''}>Works for ${l}</option>`).join('')}</select>
        <label class="check inline"><input type="checkbox" name="download" value="1" checked> Can download</label>
        <button class="btn small primary">Make a link</button></form>
      ${links.length ? `<ul class="list">${links.map((s) => `<li class="row between"><span><b>${esc(s.label || 'Guest link')}</b> <span class="muted small">by ${esc(s.who || 'someone')} · runs out ${esc(when(s.expires_at).replace(' ago', ''))} · ${s.views} view${s.views === 1 ? '' : 's'}${s.allow_download ? '' : ' · no downloads'}</span></span>
        <form method="post" action="/share/${s.id}/revoke" data-confirm="Turn this link off now? Anyone who has it will not be able to open it.">${csrfField(req)}<button class="link danger small">Turn off</button></form></li>`).join('')}</ul>` : ''}
    </div>`;
  }
  ctx.sharePanel = sharePanel;
  const timeLeft = (ms) => { const d = Math.round((ms - Date.now()) / 864e5); return d >= 1 ? `in ${d} day${d === 1 ? '' : 's'}` : 'today'; };
  ctx.timeLeft = timeLeft;

  function albumPage(req, a, { newLink = '' } = {}) {
    const by = Number(req.query.by) || 0;
    const sort = req.query.sort === 'new' ? 'new' : 'story';
    const items = q(`SELECT f.*, u.display_name AS uploader, ai.added_by, ${SOCIAL_COLS(req.user.id)} FROM album_items ai JOIN files f ON f.id = ai.file_id JOIN users u ON u.id = f.user_id
                     WHERE ai.album_id = ? AND f.live_of IS NULL ${by ? 'AND f.user_id = ?' : ''}
                     ORDER BY ${sort === 'new' ? 'ai.added_at DESC, f.id DESC' : 'COALESCE(f.taken_at, f.created_at) ASC, f.id ASC'}`).all(a.id, ...(by ? [by] : []));
    const people = q(`SELECT u.id, u.display_name, COUNT(*) AS n FROM album_items ai JOIN files f ON f.id = ai.file_id JOIN users u ON u.id = f.user_id
                      WHERE ai.album_id = ? AND f.live_of IS NULL GROUP BY u.id ORDER BY n DESC`).all(a.id);
    const manage = canManage(req, a);
    const here = `/albums/${a.id}${by || sort !== 'story' ? `?${new URLSearchParams({ ...(by ? { by } : {}), ...(sort !== 'story' ? { sort } : {}) })}` : ''}`;
    const slides = items.some((f) => !f.is_private && (f.kind === 'photo' || f.kind === 'video'));
    const total = q('SELECT COUNT(*) AS n FROM album_items ai JOIN files f ON f.id = ai.file_id WHERE ai.album_id = ? AND f.live_of IS NULL').get(a.id).n;
    return page(req, {
      title: a.name, active: 'media', body: `
    ${mediaNav('albums')}
    <p><a href="/albums" class="muted">← All albums</a></p>
    <div class="page-head"><div><h1>${esc(a.icon || '🎉')} ${esc(a.name)}</h1>
      <p class="muted">${a.event_date ? `${esc(fmtDate(a.event_date))} · ` : ''}${total} item${total === 1 ? '' : 's'}${people.length ? ` from ${people.length} ${people.length === 1 ? 'person' : 'people'}` : ''}${a.description ? ` · ${esc(a.description)}` : ''}</p></div>
      <span class="row">${canAdd(req, a) ? '<button type="button" class="btn primary" data-toggle="#upload-form">⬆ Add your photos</button>' : ''}<button type="button" class="btn small" data-share="/albums/${a.id}" data-share-title="${esc(a.name)}">🔗 Share link</button></span></div>
    ${req.query.ok === 'added' ? `<p class="ok">Added ${Number(req.query.n) || 0} to the album.</p>` : ''}${req.query.ok === 'removed' ? `<p class="ok">Removed ${Number(req.query.n) || 0} from the album (they are still in Photo/Vid &amp; Files).</p>` : ''}${req.query.ok === 'saved' ? '<p class="ok">Album saved.</p>' : ''}${req.query.ok === 'cover' ? '<p class="ok">Album cover set.</p>' : ''}
    ${canAdd(req, a) ? uploadFormHtml(req, { albumId: a.id, show: req.query.upload === '1' || (!items.length && !by), title: `Add your photos to ${a.name}` }) : '<p class="muted small">Only the person who made this album can add to it.</p>'}
    <div class="files-bar">
      <span class="row people-chips">${people.length > 1 ? `<a class="chip${by ? '' : ' on'}" href="/albums/${a.id}${sort !== 'story' ? `?sort=${sort}` : ''}">Everyone</a>${people.map((p) => `<a class="chip${by === p.id ? ' on' : ''}" href="/albums/${a.id}?${new URLSearchParams({ by: p.id, ...(sort !== 'story' ? { sort } : {}) })}">${avatar(p.display_name, 'sm')} ${esc(shortName(p.display_name))} <span class="muted">${p.n}</span></a>`).join('')}` : ''}</span>
      <span class="row">
        ${items.length ? '<button type="button" class="btn small" data-select-mode aria-pressed="false">☑ Select</button>' : ''}
        ${slides ? '<button type="button" class="btn small" data-slideshow>▶ Slideshow</button>' : ''}
        <a class="btn small${sort === 'story' ? ' on' : ''}" href="/albums/${a.id}${by ? `?by=${by}` : ''}" title="In the order they were taken">⏱ As it happened</a>
        <a class="btn small${sort === 'new' ? ' on' : ''}" href="/albums/${a.id}?${new URLSearchParams({ ...(by ? { by } : {}), sort: 'new' })}">🆕 Newly added</a>
        ${items.length ? `<a class="btn small" href="/albums/${a.id}/zip" data-zip-link>⬇ Download all</a>` : ''}
        ${manage ? '<button type="button" class="btn small" data-toggle="#share-panel">🔗 Share with a guest</button><button type="button" class="btn small" data-toggle="#album-settings">⚙ Settings</button>' : ''}
      </span>
    </div>
    ${manage ? sharePanel(req, 'album', a.id, newLink) : ''}
    ${manage ? `<form id="album-settings" class="card stack" method="post" action="/albums/${a.id}/edit" hidden>${csrfField(req)}
      <h2>Album settings</h2>
      <div class="row"><input name="icon" maxlength="8" value="${esc(a.icon)}" placeholder="🎉" class="icon-in" aria-label="Emoji"><input name="name" required maxlength="80" value="${esc(a.name)}" class="grow" aria-label="Album name"></div>
      <div class="grid-2"><label>Date of the event<input type="date" name="event_date" value="${esc(a.event_date)}"></label><label>About it<input name="description" maxlength="200" value="${esc(a.description)}"></label></div>
      <label class="check"><input type="checkbox" name="open" value="1"${a.open ? ' checked' : ''}> Everyone can add photos and videos</label>
      <p class="muted small">To choose the cover, select one photo and press “🖼 Album cover”.</p>
      <div class="row"><button class="btn small primary">Save</button></div>
    </form>
    <form method="post" action="/albums/${a.id}/delete" class="album-delete" data-confirm="Delete this album? The photos and videos in it are NOT deleted: they stay in Photo/Vid & Files." hidden id="album-delete">${csrfField(req)}</form>` : ''}
    ${items.length ? `<div class="tiles big">${items.map((f) => fileTile(f, { meta: true, select: true, mine: canDelete(req, f.user_id) || manage || f.added_by === req.user.id })).join('')}</div>` : `<p class="muted center">${by ? 'Nothing from them here yet.' : 'Nothing here yet. Be the first to add your photos!'}</p>`}
    ${bulkBarHtml(req, here, { albumId: a.id, canAlbumManage: manage })}
    ${manage ? '<p class="center"><button type="submit" form="album-delete" class="link danger small">Delete this album (keeps the photos)</button></p>' : ''}
    <script src="/static/js/media.js" defer></script>`,
    });
  }
  const noAlbum = (req, res) => res.status(404).send(page(req, { title: 'Not found', active: 'media', body: '<p>That album is gone. <a href="/albums">All albums</a></p>' }));
  app.get('/albums/:id(\\d+)', (req, res) => {
    const a = albumById(req.params.id);
    if (!a) return noAlbum(req, res);
    res.send(albumPage(req, a));
  });
  app.post('/albums/:id(\\d+)/edit', (req, res) => {
    const a = albumById(req.params.id);
    if (!a || !canManage(req, a)) return res.status(403).send('Only the person who made the album (or an admin) can change it.');
    const name = cleanOne(req.body.name, 80) || a.name;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.event_date || '')) ? String(req.body.event_date) : '';
    q('UPDATE albums SET name = ?, icon = ?, event_date = ?, description = ?, open = ? WHERE id = ?').run(name, cleanIcon(req.body.icon), date, cleanOne(req.body.description, 200), req.body.open === '1' ? 1 : 0, a.id);
    res.redirect(`/albums/${a.id}?ok=saved`);
  });
  app.post('/albums/:id(\\d+)/delete', (req, res) => {
    const a = albumById(req.params.id);
    if (!a || !canManage(req, a)) return res.status(403).send('Only the person who made the album (or an admin) can delete it.');
    tx(() => { q("DELETE FROM share_links WHERE kind = 'album' AND ref_id = ?").run(a.id); q('DELETE FROM albums WHERE id = ?').run(a.id); });
    audit(req.user.id, 'album_delete', a.id, { name: a.name });
    res.redirect('/albums');
  });
  // From the select bar: take things out of an album, or pick its cover.
  ctx.albumBulk = (req, albumId, action, ids) => {
    const a = albumById(albumId); if (!a) return 0;
    if (action === 'cover') {
      if (!canManage(req, a)) return 0;
      const f = q("SELECT id FROM files WHERE id = ? AND kind = 'photo' AND is_private = 0").get(ids[0]);
      if (f) q('UPDATE albums SET cover_id = ? WHERE id = ?').run(f.id, a.id);
      return f ? 1 : 0;
    }
    let n = 0;
    for (const id of ids) {
      const it = q('SELECT ai.*, f.user_id FROM album_items ai JOIN files f ON f.id = ai.file_id WHERE ai.album_id = ? AND ai.file_id = ?').get(a.id, id);
      if (!it || !(canManage(req, a) || it.added_by === req.user.id || canDelete(req, it.user_id))) continue;
      n += q('DELETE FROM album_items WHERE album_id = ? AND file_id = ?').run(a.id, id).changes;
    }
    return n;
  };

  // Zip of a whole album (originals, or ?size=web for smaller copies).
  app.get('/albums/:id(\\d+)/zip', async (req, res) => {
    const a = albumById(req.params.id);
    if (!a) return noAlbum(req, res);
    const files = q('SELECT f.* FROM album_items ai JOIN files f ON f.id = ai.file_id WHERE ai.album_id = ? ORDER BY COALESCE(f.taken_at, f.created_at), f.id').all(a.id);
    F.sendZipOf(req, res, files, `${a.name}.zip`, { small: req.query.size === 'web' });
  });

  // ---------- making and turning off guest links ----------
  app.post('/share', (req, res) => {
    const kind = req.body.kind === 'folder' ? 'folder' : 'album';
    const refId = Number(req.body.ref_id);
    const target = kind === 'album' ? albumById(refId) : getFolder(refId);
    const allowed = target && (kind === 'album' ? canManage(req, target) : canEditFolder(req, target));
    if (!allowed) return res.status(403).send(`Only the person who made the ${kind} (or an admin) can share it with guests.`);
    const days = DAYS.some(([d]) => d === Number(req.body.days)) ? Number(req.body.days) : 7;
    const token = crypto.randomBytes(24).toString('base64url');
    q('INSERT INTO share_links (token_hash, kind, ref_id, label, allow_download, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(sha(token), kind, refId, cleanOne(req.body.label, 60), req.body.download === '1' ? 1 : 0, req.user.id, now(), now() + days * 864e5);
    audit(req.user.id, 'share_create', refId, { kind, name: target.name, days });
    // Take the locations out of everything in it now, so the first guest is not kept waiting.
    for (const f of guestFiles({ kind, ref_id: refId })) P.ensureClean(f);
    const link = `${req.protocol}://${req.get('host')}/s/${token}`;
    if (kind === 'album') return res.send(albumPage(req, target, { newLink: link }));
    res.send(ctx.folderPageWithLink(req, target, link));
  });
  app.post('/share/:id(\\d+)/revoke', (req, res) => {
    const s = q('SELECT * FROM share_links WHERE id = ?').get(Number(req.params.id));
    if (!s) return res.redirect('back');
    const target = s.kind === 'album' ? albumById(s.ref_id) : getFolder(s.ref_id);
    if (!(req.user.is_admin === 1 || s.created_by === req.user.id || (target && (s.kind === 'album' ? canManage(req, target) : canEditFolder(req, target))))) return res.status(403).send('You cannot turn this link off.');
    q('UPDATE share_links SET expires_at = ? WHERE id = ?').run(now() - 1, s.id);
    audit(req.user.id, 'share_revoke', s.ref_id, { kind: s.kind });
    res.redirect(s.kind === 'album' ? `/albums/${s.ref_id}?share=1` : `/media?folder=${s.ref_id}&share=1`);
  });

  // What a guest link shows: photos and videos (never private ones, never the clips behind Live Photos).
  function guestFiles(s) {
    const base = "f.is_private = 0 AND f.kind IN ('photo','video')";
    return s.kind === 'album'
      ? q(`SELECT f.*, (SELECT v.id FROM files v WHERE v.live_of = f.id LIMIT 1) AS live_id FROM album_items ai JOIN files f ON f.id = ai.file_id WHERE ai.album_id = ? AND ${base} ORDER BY COALESCE(f.taken_at, f.created_at), f.id`).all(s.ref_id)
      : q(`SELECT f.*, (SELECT v.id FROM files v WHERE v.live_of = f.id LIMIT 1) AS live_id FROM files f WHERE f.folder_id = ? AND ${base} ORDER BY COALESCE(f.taken_at, f.created_at), f.id`).all(s.ref_id);
  }

  return { guestFiles, albumById, coverOf };
}

// ---------- guest pages (no account): mounted before the sign-in check ----------
export function mountGuest(app, ctx, P, A) {
  const { q, now, UPLOAD_DIR } = ctx;
  const find = (token) => q('SELECT * FROM share_links WHERE token_hash = ? AND expires_at > ?').get(sha(token), now());
  const gone = (res) => res.status(404).send(layout({ title: 'Link expired', body: `<section class="login card"><h1>This link has run out</h1><p class="muted">Ask whoever sent it for a new one.</p></section>` }));
  // A tiny brake on people guessing links.
  const tries = new Map();
  const tooMany = (ip) => { const t = now(); const list = (tries.get(ip) || []).filter((x) => t - x < 600_000); tries.set(ip, list); return list.length > 60; };
  const miss = (ip) => tries.set(ip, [...(tries.get(ip) || []), now()]);
  const linkFor = (req, res) => {
    if (tooMany(req.ip)) { res.status(429).send('Too many tries. Wait a few minutes.'); return null; }
    const s = find(req.params.token);
    if (!s) { miss(req.ip); gone(res); return null; }
    const target = s.kind === 'album' ? A.albumById(s.ref_id) : q('SELECT * FROM folders WHERE id = ?').get(s.ref_id);
    if (!target) { gone(res); return null; }
    return { s, target };
  };
  const guestHeaders = (res) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Referrer-Policy', 'no-referrer'); };

  app.get('/s/:token', (req, res) => {
    const hit = linkFor(req, res); if (!hit) return;
    const { s, target } = hit;
    guestHeaders(res);
    q('UPDATE share_links SET views = views + 1, last_view = ? WHERE id = ?').run(now(), s.id);
    const files = A.guestFiles(s).filter((f) => !f.live_of);
    const base = `/s/${req.params.token}`;
    const tile = (f) => `<a class="tile tile-${f.kind}" href="${base}/f/${f.id}" ${lbAttrs(P, f, { base })} data-slide="${base}/f/${f.id}${f.kind === 'photo' ? '?size=web' : ''}" data-kind="${f.kind}" data-cap="${esc(f.caption || '')}">
      ${f.kind === 'photo' ? `<img src="${base}/t/${f.id}" alt="${esc(f.caption || '')}" loading="lazy">` : `<video src="${base}/f/${f.id}#t=0.5" preload="metadata" muted playsinline></video><span class="badge vid-badge">▶ Video</span>`}
      ${f.live_id || f.motion_at ? '<span class="live-badge">LIVE</span>' : ''}</a>`;
    const size = files.reduce((n, f) => n + f.size, 0);
    res.send(layout({
      title: target.name, body: `
    <div class="guest-head">
      <p class="muted small">${esc(SITE_NAME)} shared this with you${s.label ? ` (${esc(s.label)})` : ''}. The link works until ${esc(new Date(s.expires_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }))}.</p>
      <h1>${esc(target.icon || (s.kind === 'album' ? '🎉' : '📁'))} ${esc(target.name)}</h1>
      ${target.description ? `<p class="muted">${esc(target.description)}</p>` : ''}
      <div class="row"><span class="muted">${files.length} photo${files.length === 1 ? '' : 's'} and video${files.length === 1 ? '' : 's'}</span>
        ${files.length ? '<button type="button" class="btn small" data-slideshow>▶ Slideshow</button>' : ''}
        ${s.allow_download && files.length ? `<a class="btn small" href="${base}/zip?size=web">⬇ Download all (smaller)</a><a class="btn small" href="${base}/zip">⬇ Download all (originals, ${bytes(size)})</a>` : ''}</div>
    </div>
    ${files.length ? `<div class="tiles big guest-tiles">${files.map(tile).join('')}</div>` : '<p class="muted center">Nothing here yet.</p>'}
    ${s.allow_download ? '<meta name="lb-download" content="1">' : ''}
    <script src="/static/js/lightbox.js" defer></script>
    <script src="/static/js/media.js" defer></script>`,
    }));
  });

  const guestFile = (req, res) => {
    const hit = linkFor(req, res); if (!hit) return null;
    const f = A.guestFiles(hit.s).find((x) => x.id === Number(req.params.id)) || (() => {
      // the clip behind a Live Photo that is in the link
      const clip = q('SELECT * FROM files WHERE id = ? AND is_private = 0').get(Number(req.params.id));
      return clip && clip.live_of && A.guestFiles(hit.s).some((x) => x.id === clip.live_of) ? clip : null;
    })();
    if (!f) { res.status(404).send('Not found'); return null; }
    guestHeaders(res);
    P.ensureClean(f);
    return { ...hit, f };
  };
  app.get('/s/:token/t/:id(\\d+)', async (req, res) => {
    const hit = guestFile(req, res); if (!hit) return;
    const p = await P.sized(hit.f, 'thumb');
    if (!p) return res.redirect(`/s/${req.params.token}/f/${hit.f.id}`);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.type('image/webp').sendFile(p);
  });
  app.get('/s/:token/f/:id(\\d+)', async (req, res) => {
    const hit = guestFile(req, res); if (!hit) return;
    const { f, s } = hit;
    const dl = req.query.dl === '1';
    if (dl && !s.allow_download) return res.status(403).send('Downloads are turned off for this link.');
    if (req.query.size === 'web') {
      const p = await P.sized(f, 'web');
      if (p) {
        res.setHeader('Content-Disposition', `${dl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.original_name.replace(/\.[^.]+$/, '') + ' (smaller).jpg')}`);
        return res.type('image/jpeg').sendFile(p);
      }
    }
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', `${dl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.original_name)}`);
    res.sendFile(path.join(UPLOAD_DIR, f.stored_name), { headers: { 'Content-Type': f.mime } }, (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });
  app.get('/s/:token/m/:id(\\d+)', (req, res) => {
    const hit = guestFile(req, res); if (!hit) return;
    const pair = q('SELECT id FROM files WHERE live_of = ?').get(hit.f.id);
    if (pair) return res.redirect(`/s/${req.params.token}/f/${pair.id}`);
    if (!hit.f.motion_at) return res.status(404).end();
    const p = path.join(UPLOAD_DIR, hit.f.stored_name);
    res.type('video/mp4');
    fs.createReadStream(p, { start: hit.f.motion_at }).pipe(res);
  });
  app.get('/s/:token/zip', (req, res) => {
    const hit = linkFor(req, res); if (!hit) return;
    if (!hit.s.allow_download) return res.status(403).send('Downloads are turned off for this link.');
    guestHeaders(res);
    const files = A.guestFiles(hit.s);
    for (const f of files) P.ensureClean(f);
    ctx.F.sendZipOf(req, res, files, `${hit.target.name}.zip`, { small: req.query.size === 'web', guest: true });
  });
}
