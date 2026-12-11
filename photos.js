// Photos and videos, the extras: small thumbnails and "smaller copy" downloads, the date a photo was taken and where
// (read from the photo itself), removing locations from files, iPhone Live Photos and Android motion photos,
// the timeline and the family map, saving edits (with undo), video trims, photo of the week and Throwback Thursday.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { esc, when, nameTag } from './views.js';
import { readPhotoInfo, stripPhotoLocation, findVideoLocation, stripVideoLocation, findMotionVideo } from './public/js/exif.js';
import { inspectImage } from './imageinfo.js';
import { localToUtc, validTz, utcToLocal, addDays } from './sms-time.js';

// The picture library. If it cannot load on the server, the site still works: it just shows full-size photos.
// Loaded in the background (no top-level await: Hostinger starts the app with require(), which cannot wait).
let sharp = null;
const sharpReady = import('sharp').then((m) => {
  sharp = m.default;
  sharp.concurrency(1);
  sharp.cache(false);
}).catch((e) => { console.warn('Photos: sharp is not available, so thumbnails and smaller copies are off:', e.message); });

const SITE_TZ = validTz(process.env.SITE_TIMEZONE || '') ? process.env.SITE_TIMEZONE : 'America/Chicago';
const SIZES = { thumb: { px: 480, ext: 'webp' }, web: { px: 2048, ext: 'jpg' } };
const RESIZABLE = /^image\/(jpeg|png|webp|avif|gif|bmp)$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const round1km = (n) => Math.round(n * 100) / 100;

// One picture job at a time, so a page full of new thumbnails cannot use up the server's memory.
let chain = Promise.resolve();
const inFlight = new Map();
function oneAtATime(key, fn) {
  if (inFlight.has(key)) return inFlight.get(key);
  const p = chain.then(fn, fn).finally(() => inFlight.delete(key));
  chain = p.catch(() => {});
  inFlight.set(key, p);
  return p;
}

export function createPhotos(ctx) {
  const { q, now, DATA_DIR, UPLOAD_DIR } = ctx;
  const CACHE = path.join(DATA_DIR, 'cache');
  for (const k of Object.keys(SIZES)) fs.mkdirSync(path.join(CACHE, k), { recursive: true });
  const fileOf = (stored) => path.join(UPLOAD_DIR, stored);
  const canResize = (f) => !!sharp && !f.is_private && f.kind === 'photo' && RESIZABLE.test(f.mime);

  // ---------- thumbnails and smaller copies ----------
  // Returns the path of a cached smaller version, making it the first time. null when there can't be one.
  async function sized(f, size) {
    await sharpReady;
    if (!canResize(f) || !SIZES[size]) return null;
    const { px, ext } = SIZES[size];
    const out = path.join(CACHE, size, `${f.stored_name}.${ext}`);
    if (fs.existsSync(out)) return out;
    return oneAtATime(out, async () => {
      if (fs.existsSync(out)) return out;
      const tmp = `${out}.${process.pid}.tmp`;
      try {
        let img = sharp(fileOf(f.stored_name), { failOn: 'none', limitInputPixels: 120_000_000 }).rotate()
          .resize({ width: px, height: px, fit: 'inside', withoutEnlargement: true });
        img = ext === 'webp' ? img.webp({ quality: 72 }) : img.flatten({ background: '#ffffff' }).jpeg({ quality: 84, mozjpeg: true });
        await img.toFile(tmp);
        fs.renameSync(tmp, out);
        return out;
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        console.error(`Photos: could not make a ${size} copy of file ${f.id}:`, e.message);
        return null;
      }
    });
  }
  function forget(f) {
    for (const stored of [f.stored_name, f.original_stored].filter(Boolean)) {
      for (const [k, { ext }] of Object.entries(SIZES)) fs.rmSync(path.join(CACHE, k, `${stored}.${ext}`), { force: true });
    }
  }
  const thumbUrl = (f) => (canResize(f) ? `/t/${f.id}?v=${f.edited_at || 0}` : `/f/${f.id}`);
  const webUrl = (f) => (canResize(f) ? `/f/${f.id}?size=web&v=${f.edited_at || 0}` : `/f/${f.id}`);

  // ---------- reading and removing what is inside a file ----------
  function readHead(p, n) {
    const fd = fs.openSync(p, 'r');
    try { const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, 0); return b.subarray(0, got); } finally { fs.closeSync(fd); }
  }
  // The "moov" box of an MP4 or MOV: where it is and its bytes (capped, so a strange file cannot eat memory).
  function readMoov(p) {
    const fd = fs.openSync(p, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const h = Buffer.alloc(16);
      let pos = 0;
      for (let n = 0; pos + 8 <= size && n < 1000; n++) {
        fs.readSync(fd, h, 0, 16, pos);
        let len = h.readUInt32BE(0); const type = h.toString('latin1', 4, 8);
        if (len === 1) len = Number(h.readBigUInt64BE(8)); else if (len === 0) len = size - pos;
        if (len < 8) return null;
        if (type === 'moov') {
          if (len > 64 * 1024 * 1024) return null;
          const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos);
          return { pos, b };
        }
        pos += len;
      }
      return null;
    } finally { fs.closeSync(fd); }
  }
  function writeAt(p, pos, b) { const fd = fs.openSync(p, 'r+'); try { fs.writeSync(fd, b, 0, b.length, pos); } finally { fs.closeSync(fd); } }
  const isMp4 = (f) => /^video\/(mp4|quicktime)$/.test(f.mime);

  // Where the photo or video was taken, from the file itself. null when it does not say.
  function locationIn(f) {
    if (f.is_private) return null;
    try {
      if (f.mime === 'image/jpeg') { const i = readPhotoInfo(readHead(fileOf(f.stored_name), 256 * 1024)); return i.lat != null ? { lat: i.lat, lng: i.lng } : null; }
      if (isMp4(f)) { const m = readMoov(fileOf(f.stored_name)); return m ? findVideoLocation(m.b) : null; }
    } catch { /* unreadable: no location */ }
    return null;
  }
  // Removes the location from the file in place. Returns true when something was removed.
  function stripLocation(f) {
    if (f.is_private) return false;
    let changed = false;
    try {
      const p = fileOf(f.stored_name);
      if (f.mime === 'image/jpeg') {
        const head = readHead(p, 256 * 1024);
        if (stripPhotoLocation(head)) { writeAt(p, 0, head); changed = true; }
      } else if (isMp4(f)) {
        const m = readMoov(p);
        if (m && stripVideoLocation(m.b)) { writeAt(p, m.pos, m.b); changed = true; }
      }
      q('UPDATE files SET loc_clean = 1 WHERE id = ?').run(f.id);
      if (changed) forget(f);
    } catch (e) { console.error(`Photos: could not remove the location from file ${f.id}:`, e.message); }
    return changed;
  }
  const ensureClean = (f) => { if (!f.loc_clean && !f.is_private) stripLocation(f); };

  // "2026:12:24 18:30:00" (+ "-06:00") -> a moment in time. With no time zone in the photo, the site's is used.
  function takenMs(taken, offset) {
    const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2})/.exec(taken || '');
    if (!m || +m[1] < 1900 || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
    const date = `${m[1]}-${m[2]}-${m[3]}`; const time = `${m[4]}:${m[5]}`;
    if (/^[+-]\d{2}:\d{2}$/.test(offset || '')) {
      const sign = offset[0] === '-' ? -1 : 1;
      return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4))) * 60_000;
    }
    try { return localToUtc(SITE_TZ, date, time); } catch { return null; }
  }

  // Reads the date taken and checks for an Android motion clip. `extra` comes from the uploader's browser when it
  // made a big photo smaller before sending it (that removes the info from the file itself).
  function readInfo(f, extra = null) {
    let taken = null; let loc = null; let motion = 0;
    try {
      const p = fileOf(f.stored_name);
      if (!f.is_private && f.kind === 'photo' && f.mime === 'image/jpeg') {
        const info = readPhotoInfo(readHead(p, 256 * 1024));
        taken = takenMs(info.taken, info.offset);
        if (info.lat != null) loc = { lat: info.lat, lng: info.lng };
        if (f.size < 40 * 1024 * 1024) { const all = fs.readFileSync(p); motion = findMotionVideo(all) || 0; }
      } else if (!f.is_private && isMp4(f)) {
        const m = readMoov(p);
        if (m) loc = findVideoLocation(m.b);
      }
    } catch { /* unreadable: nothing to add */ }
    if (extra && typeof extra === 'object') {
      if (!taken && extra.taken) taken = takenMs(String(extra.taken), String(extra.offset || ''));
      if (!loc && Number.isFinite(Number(extra.lat)) && Number.isFinite(Number(extra.lng)) && (extra.lat || extra.lng)) loc = { lat: Number(extra.lat), lng: Number(extra.lng) };
    }
    if (taken && (taken < Date.UTC(1900, 0, 1) || taken > now() + 2 * 864e5)) taken = null;
    q('UPDATE files SET taken_at = ?, motion_at = ?, meta_done = 1 WHERE id = ?').run(taken, motion, f.id);
    return { taken, loc };
  }

  // iPhone exports a Live Photo as IMG_1234.JPG + IMG_1234.MOV. When both are in the same folder, the clip is tucked
  // behind the photo (it plays when you press on the photo) instead of showing up as a second item.
  function pairLive(ids) {
    const base = (n) => String(n).replace(/\.[^.]+$/, '').toLowerCase();
    for (const id of ids) {
      const f = q('SELECT * FROM files WHERE id = ?').get(id);
      if (!f || f.is_private || !['photo', 'video'].includes(f.kind)) continue;
      const others = q('SELECT * FROM files WHERE folder_id IS ? AND user_id = ? AND id != ? AND is_private = 0 AND kind = ? AND live_of IS NULL')
        .all(f.folder_id, f.user_id, f.id, f.kind === 'photo' ? 'video' : 'photo');
      const match = others.find((o) => base(o.original_name) === base(f.original_name));
      if (!match) continue;
      const [photo, video] = f.kind === 'photo' ? [f, match] : [match, f];
      if (video.size > 60 * 1024 * 1024 || q('SELECT 1 FROM files WHERE live_of = ?').get(photo.id)) continue;
      q('UPDATE files SET live_of = ? WHERE id = ?').run(photo.id, video.id);
    }
  }

  // Everything that happens right after an upload. opts: { strip, map, extras: [per-file info from the browser] }
  function afterUpload(ids, { strip = true, map = false, extras = [] } = {}) {
    ids.forEach((id, i) => {
      const f = q('SELECT * FROM files WHERE id = ?').get(id);
      if (!f) return;
      const { loc } = readInfo(f, extras[i]);
      if (map && loc) q('UPDATE files SET lat = ?, lng = ? WHERE id = ?').run(round1km(loc.lat), round1km(loc.lng), f.id);
      if (strip) stripLocation(f);
    });
    pairLive(ids);
  }

  // Photos from before this existed: read their dates in the background, a few at a time.
  function backfill() {
    const batch = q("SELECT * FROM files WHERE meta_done = 0 AND kind IN ('photo','video') ORDER BY id LIMIT 20").all();
    if (!batch.length) return;
    for (const f of batch) readInfo(f);
    setTimeout(backfill, 500).unref();
  }
  setTimeout(backfill, 5000).unref();

  // ---------- photo of the week and Throwback Thursday ----------
  // The Monday of the week a moment is in, in the site's time zone.
  const mondayOf = (ms) => { const l = utcToLocal(SITE_TZ, ms); return addDays(l.date, -((l.weekday + 6) % 7)); };
  const weekStartMs = (monday) => localToUtc(SITE_TZ, monday, '00:00');
  // Votes: reactions, stars and comments given during the week, on any photo or video (old ones too).
  function leader(monday) {
    const a = weekStartMs(monday); const z = weekStartMs(addDays(monday, 7));
    return q(`SELECT f.*, u.display_name AS uploader,
        (SELECT COUNT(*) FROM file_reactions r WHERE r.file_id = f.id AND r.created_at >= ? AND r.created_at < ?) +
        (SELECT COUNT(*) FROM file_favs v WHERE v.file_id = f.id AND v.created_at >= ? AND v.created_at < ?) +
        (SELECT COUNT(*) FROM file_comments c WHERE c.file_id = f.id AND c.created_at >= ? AND c.created_at < ?) AS score
      FROM files f JOIN users u ON u.id = f.user_id
      WHERE f.is_private = 0 AND f.kind IN ('photo','video') AND f.live_of IS NULL
      ORDER BY score DESC, f.created_at DESC LIMIT 1`).get(a, z, a, z, a, z);
  }
  // Settles every finished week that has not been decided yet (looks back up to 8 weeks).
  function settleWeeks() {
    const thisWeek = mondayOf(now());
    for (let i = 1; i <= 8; i++) {
      const wk = addDays(thisWeek, -7 * i);
      if (q('SELECT 1 FROM potw WHERE week = ?').get(wk)) break;
      const l = leader(wk);
      q('INSERT OR IGNORE INTO potw (week, file_id, score, decided_at) VALUES (?,?,?,?)').run(wk, l && l.score > 0 ? l.id : null, l?.score || 0, now());
    }
  }
  function photoOfWeek() {
    settleWeeks();
    const thisWeek = mondayOf(now());
    const pick = q(`SELECT p.*, f.*, u.display_name AS uploader, p.week AS week FROM potw p JOIN files f ON f.id = p.file_id JOIN users u ON u.id = f.user_id
                    WHERE f.is_private = 0 AND (p.week = ? OR p.week < ?) ORDER BY (p.week = ? AND p.picked_by IS NOT NULL) DESC, p.week DESC LIMIT 1`).get(thisWeek, thisWeek, thisWeek);
    const lead = leader(thisWeek);
    return { pick, leader: lead && lead.score > 0 ? lead : null, thisWeek };
  }
  function setPhotoOfWeek(fileId, userId) {
    const wk = mondayOf(now());
    q('INSERT INTO potw (week, file_id, score, picked_by, decided_at) VALUES (?,?,?,?,?) ON CONFLICT(week) DO UPDATE SET file_id = excluded.file_id, picked_by = excluded.picked_by, decided_at = excluded.decided_at')
      .run(wk, fileId, 0, userId, now());
  }
  // On Thursdays (site time), one older photo for everyone: the same one all day.
  function throwback() {
    const l = utcToLocal(SITE_TZ, now());
    if (l.weekday !== 4) return null;
    const seed = Number.parseInt(crypto.createHash('sha256').update(l.date).digest('hex').slice(0, 8), 16);
    for (const age of [365, 180, 60]) {
      const where = "f.is_private = 0 AND f.kind = 'photo' AND f.live_of IS NULL AND COALESCE(f.taken_at, f.created_at) < ?";
      const n = q(`SELECT COUNT(*) AS n FROM files f WHERE ${where}`).get(now() - age * 864e5).n;
      if (n) return q(`SELECT f.*, u.display_name AS uploader FROM files f JOIN users u ON u.id = f.user_id WHERE ${where} ORDER BY f.id LIMIT 1 OFFSET ?`).get(now() - age * 864e5, seed % n);
    }
    return null;
  }

  const monthLabel = (ms) => { const l = utcToLocal(SITE_TZ, ms); const [y, m] = l.date.split('-'); return { key: `${y}-${m}`, label: `${MONTHS[Number(m) - 1]} ${y}`, year: y }; };

  return {
    sharp: !!sharp, sized, forget, thumbUrl, webUrl, canResize, locationIn, stripLocation, ensureClean, afterUpload, readInfo,
    photoOfWeek, setPhotoOfWeek, throwback, monthLabel, mondayOf, SITE_TZ, round1km, takenMs,
  };
}

// ---------- pages and actions ----------
export function mountPhotos(app, ctx, F, P) {
  const { q, now, page, csrfOk, canDelete, audit, UPLOAD_DIR, requireAdmin } = ctx;
  const { fileTile } = F;

  // Thumbnails: small, cached, and never for private files.
  app.get('/t/:id(\\d+)', async (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || f.is_private) return res.status(404).send('Not found');
    const p = await P.sized(f, 'thumb');
    if (!p) return res.redirect(`/f/${f.id}`);
    res.setHeader('Cache-Control', 'private, max-age=604800');
    res.type('image/webp').sendFile(p, (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });

  // The short clip of a motion photo: an iPhone Live Photo's paired video, or the clip inside an Android photo.
  app.get('/m/:id(\\d+)', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || f.is_private) return res.status(404).send('Not found');
    const pair = q('SELECT id FROM files WHERE live_of = ?').get(f.id);
    if (pair) return res.redirect(`/f/${pair.id}`);
    if (!f.motion_at) return res.status(404).send('Not found');
    const p = path.join(UPLOAD_DIR, f.stored_name);
    let size; try { size = fs.statSync(p).size; } catch { return res.status(404).send('Not found'); }
    const total = size - f.motion_at;
    let start = 0; let end = total - 1; let status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m && (m[1] || m[2])) {
      if (m[1] === '') start = Math.max(0, total - Number(m[2])); else { start = Number(m[1]); if (m[2]) end = Math.min(total - 1, Number(m[2])); }
      if (start > end) { res.setHeader('Content-Range', `bytes */${total}`); return res.status(416).end(); }
      status = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    }
    res.status(status);
    res.setHeader('Content-Type', 'video/mp4'); res.setHeader('Accept-Ranges', 'bytes'); res.setHeader('Content-Length', String(end - start + 1));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    fs.createReadStream(p, { start: f.motion_at + start, end: f.motion_at + end }).pipe(res);
  });

  // ---------- timeline: everything by month, newest first ----------
  const TL_PAGE = 240;
  app.get('/media/timeline', (req, res) => {
    const kind = ['photo', 'video'].includes(req.query.kind) ? req.query.kind : '';
    const before = Number(req.query.before) || 0;
    const kinds = kind ? `f.kind = '${kind}'` : "f.kind IN ('photo','video')";
    const base = `FROM files f JOIN users u ON u.id = f.user_id WHERE ${kinds} AND f.live_of IS NULL`;
    const at = 'COALESCE(f.taken_at, f.created_at)';
    const rows = q(`SELECT f.*, u.display_name AS uploader, ${at} AS at, ${F.SOCIAL_COLS(req.user.id)} ${base} ${before ? `AND ${at} < ?` : ''} ORDER BY at DESC, f.id DESC LIMIT ?`)
      .all(...(before ? [before] : []), TL_PAGE + 1);
    const more = rows.length > TL_PAGE; const list = rows.slice(0, TL_PAGE);
    // The scrubber: every year and month that has something, with counts.
    const months = new Map();
    for (const r of q(`SELECT ${at} AS at ${base}`).all()) {
      const m = P.monthLabel(r.at); const e = months.get(m.key) || { ...m, n: 0, newest: r.at }; e.n++; if (r.at > e.newest) e.newest = r.at; months.set(m.key, e);
    }
    const years = new Map();
    for (const m of [...months.values()].sort((a, b) => b.key.localeCompare(a.key))) years.set(m.year, [...(years.get(m.year) || []), m]);
    const groups = [];
    for (const f of list) { const m = P.monthLabel(f.at); if (!groups.length || groups.at(-1).key !== m.key) groups.push({ ...m, items: [] }); groups.at(-1).items.push(f); }
    const tab = (k, l) => `<a href="/media/timeline${k ? `?kind=${k}` : ''}" class="${k === kind ? 'on' : ''}">${l}</a>`;
    const monthLink = (m) => `/media/timeline?${new URLSearchParams({ ...(kind ? { kind } : {}), before: String(m.newest + 1) })}#m-${m.key}`;
    res.send(page(req, {
      title: 'Timeline', active: 'media', body: `
    ${F.mediaNav('timeline')}
    <div class="page-head"><div><h1>🗓️ Timeline</h1><p class="muted">Every photo and video by the month it was taken (or uploaded, when the photo does not say).</p></div>
      <span class="row">${list.length ? '<button type="button" class="btn small" data-slideshow>▶ Slideshow</button>' : ''}</span></div>
    <nav class="tabs">${tab('', 'Photos &amp; videos')}${tab('photo', 'Photos')}${tab('video', 'Videos')}</nav>
    <div class="timeline-wrap">
      <div class="timeline">
        ${groups.length ? groups.map((g) => `<section class="tl-month" id="m-${g.key}"><h2 class="tl-head">${g.label} <span class="muted small">${months.get(g.key)?.n || g.items.length}</span></h2>
          <div class="tiles">${g.items.map((f) => fileTile(f)).join('')}</div></section>`).join('') : '<p class="muted center">No photos or videos yet.</p>'}
        ${more ? `<div class="pager"><span></span><a class="btn small" href="/media/timeline?${new URLSearchParams({ ...(kind ? { kind } : {}), before: String(list.at(-1).at) })}">Older ›</a></div>` : ''}
      </div>
      ${years.size ? `<nav class="scrubber" aria-label="Jump to a month">${[...years.entries()].map(([y, ms]) => `<details${before ? '' : ' open'}><summary>${y}</summary>${ms.map((m) => `<a href="${monthLink(m)}">${m.label.split(' ')[0].slice(0, 3)} <span>${m.n}</span></a>`).join('')}</details>`).join('')}</nav>` : ''}
    </div>
    <script src="/static/js/media.js" defer></script>`,
    }));
  });

  // Songs for slideshow music: every audio file on the site that is not private.
  app.get('/api/media/audio', (req, res) => {
    res.json(q("SELECT id, original_name, caption FROM files WHERE kind = 'audio' AND is_private = 0 AND id NOT IN (SELECT file_id FROM chat WHERE voice_secs IS NOT NULL AND file_id IS NOT NULL) ORDER BY created_at DESC LIMIT 300").all()
      .map((f) => ({ id: f.id, name: f.caption || f.original_name.replace(/\.[^.]+$/, ''), src: `/f/${f.id}` })));
  });

  // ---------- the family map ----------
  app.get('/media/map', (req, res) => {
    const n = q("SELECT COUNT(*) AS n FROM files WHERE lat IS NOT NULL AND is_private = 0 AND live_of IS NULL").get().n;
    res.send(page(req, {
      title: 'Family map', active: 'media', body: `
    <link rel="stylesheet" href="/static/vendor/leaflet/leaflet.css">
    ${F.mediaNav('map')}
    <div class="page-head"><div><h1>🗺️ Family map</h1><p class="muted">Photos and videos people chose to put on the map. Places are rounded to about 1 km, so no exact addresses.</p></div></div>
    ${n ? '' : '<p class="card muted">Nothing on the map yet. When you upload, tick “🗺️ Put them on the family map”, or open one of your photos that still has its location and press “Put on the map”.</p>'}
    <div id="family-map" class="family-map" data-points="/api/media/map"></div>
    <p class="muted small">Map © OpenStreetMap contributors.</p>
    <script src="/static/vendor/leaflet/leaflet.js" defer></script>
    <script src="/static/js/map.js" defer></script>`,
    }));
  });
  app.get('/api/media/map', (req, res) => {
    const rows = q(`SELECT f.id, f.kind, f.caption, f.original_name, f.lat, f.lng, f.mime, f.is_private, f.edited_at, COALESCE(f.taken_at, f.created_at) AS at
                    FROM files f WHERE f.lat IS NOT NULL AND f.is_private = 0 AND f.live_of IS NULL ORDER BY at DESC LIMIT 3000`).all();
    res.json(rows.map((f) => ({ id: f.id, lat: f.lat, lng: f.lng, kind: f.kind, cap: f.caption || f.original_name, thumb: f.kind === 'photo' ? P.thumbUrl(f) : '', at: f.at })));
  });

  // ---------- one photo: map, location, edits, trims, photo of the week ----------
  const loadMine = (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || !canDelete(req, f.user_id)) { res.status(403).send('You can only change things you uploaded.'); return null; }
    return f;
  };
  app.post('/media/:id(\\d+)/map', (req, res) => {
    const f = loadMine(req, res); if (!f) return;
    if (req.body.on === '1') {
      const loc = P.locationIn(f);
      if (!loc) return res.redirect(`/media/${f.id}?ok=noloc`);
      q('UPDATE files SET lat = ?, lng = ? WHERE id = ?').run(P.round1km(loc.lat), P.round1km(loc.lng), f.id);
      return res.redirect(`/media/${f.id}?ok=mapped`);
    }
    q('UPDATE files SET lat = NULL, lng = NULL WHERE id = ?').run(f.id);
    res.redirect(`/media/${f.id}?ok=unmapped`);
  });
  app.post('/media/:id(\\d+)/unlocate', (req, res) => {
    const f = loadMine(req, res); if (!f) return;
    P.stripLocation(f);
    res.redirect(`/media/${f.id}?ok=unlocated`);
  });

  // Admin: remove the location from every photo and video already on the site (runs in the background).
  let sweeping = null;
  app.post('/admin/media/unlocate-all', requireAdmin, (req, res) => {
    if (!sweeping) {
      const ids = q("SELECT id FROM files WHERE is_private = 0 AND loc_clean = 0 AND kind IN ('photo','video')").all().map((r) => r.id);
      sweeping = { total: ids.length, done: 0, started: now() };
      audit(req.user.id, 'unlocate_all', null, { count: ids.length });
      const step = () => {
        const batch = ids.splice(0, 10);
        for (const id of batch) { const f = q('SELECT * FROM files WHERE id = ?').get(id); if (f) P.stripLocation(f); sweeping.done++; }
        if (ids.length) setTimeout(step, 50); else setTimeout(() => { sweeping = null; }, 60_000);
      };
      setImmediate(step);
    }
    res.redirect('/media?ok=sweep');
  });
  ctx.sweepStatus = () => sweeping;

  // Saving an edited photo (the editor runs in the browser). The untouched original is kept until "Undo all edits".
  const editUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 60 * 1024 * 1024, files: 1 } });
  app.post('/media/:id(\\d+)/edited', (req, res, next) => editUpload.single('image')(req, res, (err) => {
    if (err) return res.status(400).send('That edit was too big to save.');
    if (!csrfOk(req)) return res.status(403).send('This page expired. Refresh it and try again.');
    next();
  }), (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || !canDelete(req, f.user_id)) return res.status(403).send('You can only edit photos you uploaded.');
    if (f.is_private || f.kind !== 'photo') return res.status(400).send('Only photos that are not private can be edited.');
    const info = req.file && inspectImage(req.file.buffer);
    if (!info || !['jpg', 'png', 'webp'].includes(info.ext)) return res.status(400).send('The edited picture did not arrive in one piece. Try again.');
    const stored = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(path.join(UPLOAD_DIR, stored), req.file.buffer, { flag: 'wx' });
    P.forget(f);
    if (f.original_stored) fs.rmSync(path.join(UPLOAD_DIR, f.stored_name), { force: true }); // an earlier edit
    const name = f.original_name.replace(/\.[A-Za-z0-9]{1,8}$/, '') + (info.ext === 'jpg' ? (/\.jpe?g$/i.test(f.original_name) ? f.original_name.match(/\.jpe?g$/i)[0] : '.jpg') : `.${info.ext}`);
    q('UPDATE files SET stored_name = ?, original_stored = COALESCE(original_stored, ?), size = ?, mime = ?, original_name = ?, edited_at = ?, loc_clean = 1 WHERE id = ?')
      .run(stored, f.stored_name, req.file.size, info.mime, name, now(), f.id);
    audit(req.user.id, 'photo_edit', f.id, { name });
    res.json({ ok: true, url: `/media/${f.id}?ok=edited` });
  });
  app.post('/media/:id(\\d+)/revert', (req, res) => {
    const f = loadMine(req, res); if (!f) return;
    if (!f.original_stored) return res.redirect(`/media/${f.id}`);
    const p = path.join(UPLOAD_DIR, f.original_stored);
    let st; try { st = fs.statSync(p); } catch { return res.status(410).send('The original is missing.'); }
    const info = inspectImage(Buffer.from(fs.readFileSync(p).subarray(0, 512 * 1024)));
    P.forget(f);
    fs.rmSync(path.join(UPLOAD_DIR, f.stored_name), { force: true });
    const mime = info?.mime || f.mime;
    const name = info ? f.original_name.replace(/\.[A-Za-z0-9]{1,8}$/, `.${info.ext}`) : f.original_name;
    q('UPDATE files SET stored_name = ?, original_stored = NULL, size = ?, mime = ?, original_name = ?, edited_at = ?, loc_clean = 0 WHERE id = ?').run(f.original_stored, st.size, mime, name, now(), f.id);
    audit(req.user.id, 'photo_revert', f.id, { name });
    res.redirect(`/media/${f.id}?ok=reverted`);
  });

  // Video trims: only the chosen part plays, everywhere on the site. The full video is still there to download.
  app.post('/media/:id(\\d+)/trim', (req, res) => {
    const f = loadMine(req, res); if (!f) return;
    if (f.kind !== 'video') return res.redirect(`/media/${f.id}`);
    if (req.body.clear === '1') q('UPDATE files SET trim_start = NULL, trim_end = NULL WHERE id = ?').run(f.id);
    else {
      const a = Math.max(0, Number(req.body.start) || 0); const z = Number(req.body.end) || 0;
      if (z && z - a < 0.5) return res.redirect(`/media/${f.id}?ok=shorttrim`);
      q('UPDATE files SET trim_start = ?, trim_end = ? WHERE id = ?').run(a || null, z || null, f.id);
    }
    res.redirect(`/media/${f.id}?ok=trimmed`);
  });

  // An admin can choose this week's photo of the week by hand.
  app.post('/media/:id(\\d+)/potw', requireAdmin, (req, res) => {
    const f = q('SELECT id, is_private FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || f.is_private) return res.status(400).send('That cannot be the photo of the week.');
    P.setPhotoOfWeek(f.id, req.user.id);
    res.redirect(`/media/${f.id}?ok=potw`);
  });

  // Every past photo of the week.
  app.get('/media/potw', (req, res) => {
    P.photoOfWeek();
    const rows = q(`SELECT p.week, p.score, p.picked_by, f.*, u.display_name AS uploader FROM potw p JOIN files f ON f.id = p.file_id JOIN users u ON u.id = f.user_id
                    WHERE f.is_private = 0 ORDER BY p.week DESC LIMIT 104`).all();
    const { leader } = P.photoOfWeek();
    res.send(page(req, {
      title: 'Photo of the week', active: 'media', body: `
    ${F.mediaNav('potw')}
    <div class="page-head"><div><h1>👑 Photo of the week</h1><p class="muted">Every week, the photo or video that got the most love (reactions, ★ stars and comments) wins. Old photos count too!</p></div></div>
    ${leader ? `<section class="card"><h2>Leading this week</h2><div class="potw-row">${fileTile(leader)}<div><p>${leader.caption ? esc(leader.caption) : esc(leader.original_name)}</p><p class="muted small">by ${nameTag(leader.uploader)} · ${leader.score} vote${leader.score === 1 ? '' : 's'} this week</p><p class="muted small">Vote by reacting to, starring or commenting on your favorites.</p></div></div></section>` : '<p class="card muted">No votes yet this week. React to, star or comment on a photo to vote for it.</p>'}
    <h2 class="sect">Hall of fame</h2>
    ${rows.length ? `<div class="potw-grid">${rows.map((r) => `<figure class="potw-item">${fileTile(r)}<figcaption><b>Week of ${esc(fmtWeek(r.week))}</b><span class="muted small">${nameTag(r.uploader)}${r.picked_by ? ' · picked by an admin' : ` · ${r.score} vote${r.score === 1 ? '' : 's'}`}</span></figcaption></figure>`).join('')}</div>` : '<p class="muted">The first winner is decided when this week ends.</p>'}
    <script src="/static/js/media.js" defer></script>`,
    }));
  });
  const fmtWeek = (d) => { const [y, m, dd] = d.split('-'); return `${MONTHS[Number(m) - 1].slice(0, 3)} ${Number(dd)}, ${y}`; };

  // ---------- Home page cards ----------
  ctx.photoCards = (req) => {
    const { pick, leader } = P.photoOfWeek();
    const tb = P.throwback();
    const cards = [];
    if (pick || leader) {
      const f = pick || leader;
      cards.push(`<section class="card potw-card">
        <div class="card-head"><h2>👑 Photo of the week</h2><a href="/media/potw" class="btn small">Hall of fame</a></div>
        <a class="potw-hero" href="/media/${f.id}" ${lbAttrs(P, f)}><img src="${f.kind === 'photo' ? P.webUrl(f) : ''}" alt="${esc(f.caption || f.original_name)}" ${f.kind === 'photo' ? '' : 'hidden'}>${f.kind === 'video' ? `<video src="/f/${f.id}#t=0.5" preload="metadata" muted playsinline></video>` : ''}</a>
        <p class="muted small">${pick ? `${pick.week === P.mondayOf(now()) ? 'This week' : `Week of ${fmtWeek(pick.week)}`} · ` : 'Leading this week · '}${f.caption ? `${esc(f.caption)} · ` : ''}by ${nameTag(f.uploader)}</p>
        ${pick && leader && leader.id !== pick.id ? `<p class="muted small">Leading this week: <a href="/media/${leader.id}">${esc(leader.caption || leader.original_name)}</a>. React, star or comment to vote.</p>` : '<p class="muted small">React, ★ star or comment on photos to vote for next week’s.</p>'}
      </section>`);
    }
    if (tb) {
      cards.push(`<section class="card tbt-card">
        <div class="card-head"><h2>⏪ Throwback Thursday</h2><a href="/media/timeline" class="btn small">Timeline</a></div>
        <a class="potw-hero" href="/media/${tb.id}" ${lbAttrs(P, tb)}><img src="${P.webUrl(tb)}" alt="${esc(tb.caption || tb.original_name)}"></a>
        <p class="muted small">${esc(when(tb.taken_at || tb.created_at))}${tb.caption ? ` · ${esc(tb.caption)}` : ''} · ${nameTag(tb.uploader)}</p>
      </section>`);
    }
    return cards.join('');
  };
}

// The attributes the full-screen viewer reads from a tile or picture link.
export function lbAttrs(P, f, { base = '' } = {}) {
  if (f.is_private || !['photo', 'video'].includes(f.kind)) return '';
  const src = base ? `${base}/f/${f.id}` : `/f/${f.id}`;
  const full = f.kind === 'photo' ? (base ? `${src}?size=web` : P.webUrl(f)) : src;
  const live = f.live_id ? (base ? `${base}/f/${f.live_id}` : `/f/${f.live_id}`) : f.motion_at ? (base ? `${base}/m/${f.id}` : `/m/${f.id}`) : '';
  return `data-lb="${esc(full)}" data-orig="${esc(src)}" data-kind="${f.kind}" data-cap="${esc(f.caption || '')}" data-name="${esc(f.original_name)}"${live ? ` data-live="${esc(live)}"` : ''}${f.trim_start || f.trim_end ? ` data-trim="${Number(f.trim_start) || 0},${Number(f.trim_end) || 0}"` : ''}`;
}
