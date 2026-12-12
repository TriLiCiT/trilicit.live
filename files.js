// The file area: folders ("categories"), uploads (normal and password-protected), the file page,
// the admin activity log, and the helpers the forum and chat reuse.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import zlib from 'node:zlib';
import multer from 'multer';
import { esc, when, bytes, avatar, nameTag, fullTime, SITE_NAME } from './views.js';
import { richWithMentions } from './mentions.js';
import { linkify } from './links.js';
import * as cf from './cryptofiles.js';
import { REACTIONS, reactionSummary, toggleReaction, reactionBar } from './reactions.js';
import { lbAttrs } from './photos.js';

// ---------- zip downloads ----------
// A plain "stored" zip (photos and videos are already compressed), written straight to the response so a big
// download never sits in memory. Classic zip without zip64 tops out at 4 GB, so callers keep under ZIP_MAX.
export const ZIP_MAX = 3.9 * 1024 ** 3;
function dosTime(ms) {
  const d = new Date(ms);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}
export async function writeZip(res, entries, isGone) {
  const central = [];
  let offset = 0;
  const put = async (buf) => { offset += buf.length; if (!res.write(buf)) await once(res, 'drain'); };
  for (const e of entries) {
    if (isGone()) return;
    const src = e.getPath ? (await e.getPath()) || e.path : e.path; // a smaller copy is made when it is needed
    const name = Buffer.from(e.name, 'utf8');
    const { time, date } = dosTime(e.at);
    const start = offset;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0808, 6); head.writeUInt16LE(0, 8);
    head.writeUInt16LE(time, 10); head.writeUInt16LE(date, 12); head.writeUInt16LE(name.length, 26);
    await put(Buffer.concat([head, name]));
    let crc = 0; let size = 0;
    try {
      for await (const chunk of fs.createReadStream(src)) {
        if (isGone()) return;
        crc = zlib.crc32(chunk, crc); size += chunk.length;
        await put(chunk);
      }
    } catch { /* a missing file goes in empty rather than breaking the whole download */ }
    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0); desc.writeUInt32LE(crc >>> 0, 4); desc.writeUInt32LE(size, 8); desc.writeUInt32LE(size, 12);
    await put(desc);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0808, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc >>> 0, 16); c.writeUInt32LE(size, 20); c.writeUInt32LE(size, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(start, 42);
    central.push(Buffer.concat([c, name]));
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  await put(cd); await put(end);
  res.end();
}

const INLINE = {
  photo: /^image\/(jpeg|png|gif|webp|avif|bmp)$/,
  video: /^video\/(mp4|webm|ogg|quicktime)$/,
  audio: /^audio\/(mpeg|mp3|mp4|x-m4a|m4a|aac|ogg|wav|x-wav|wave|webm|flac)$/,
};
export function kindOf(mime) {
  for (const [k, re] of Object.entries(INLINE)) if (re.test(mime)) return k;
  return 'file';
}

const KINDS = [['', 'Everything'], ['photo', 'Photos'], ['video', 'Videos'], ['audio', 'Audio'], ['file', 'Other files'], ['fav', '★ My favorites']];
const SORTS = {
  new: ['Newest first', 'f.created_at DESC, f.id DESC'],
  old: ['Oldest first', 'f.created_at ASC, f.id ASC'],
  name: ['Name (A to Z)', 'f.original_name COLLATE NOCASE ASC'],
  namez: ['Name (Z to A)', 'f.original_name COLLATE NOCASE DESC'],
  size: ['Biggest first', 'f.size DESC'],
  small: ['Smallest first', 'f.size ASC'],
  who: ['Uploader', 'u.display_name COLLATE NOCASE ASC, f.created_at DESC'],
  loved: ['Most loved', 'n_reacts DESC, n_comments DESC, f.created_at DESC'],
  talk: ['Most comments', 'n_comments DESC, f.created_at DESC'],
};
const FOLDER_SORTS = { name: 'f.name COLLATE NOCASE', new: 'f.created_at DESC', busy: 'n_files DESC, f.name COLLATE NOCASE' };
// What a bulk action did, for the note at the top of the page afterwards.
const DONE = { moved: 'Moved', deleted: 'Deleted', faved: 'Starred', unfaved: 'Unstarred', captioned: 'Changed the caption on' };
const PER_PAGE = 60;
const SITE_ZIP_NAME = `${SITE_NAME} files`.replace(/[\\/:*?"<>|]/g, '_');
const MAX_DEPTH = 6;
const PROBLEMS = {
  exists: 'A folder with that name is already there.',
  deep: `Folders can only go ${MAX_DEPTH} levels deep.`,
  name: 'Please type a folder name.',
  system: 'That folder is looked after by the site and cannot be changed.',
  gone: 'That folder no longer exists.',
  inside: 'A folder cannot go inside itself or one of its own folders.',
  notempty: 'You can only delete a folder with everything in it when everything in it is yours.',
  nothing: 'Nothing was selected.',
};

class UploadProblem extends Error {}

export function mountFiles(app, ctx) {
  const { q, now, page, csrfField, csrfOk, canDelete, requireAdmin, audit, tx, UPLOAD_DIR, MAX_UPLOAD_MB, tooManyTries, recordFail } = ctx;

  // ---------- folders ----------
  const cleanFolderName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  const getFolder = (id) => (id ? q('SELECT * FROM folders WHERE id = ?').get(Number(id)) : null);
  const systemFolder = (kind) => q('SELECT id FROM folders WHERE kind = ?').get(kind)?.id ?? null;

  function folderChain(id) {
    const out = [];
    let cur = getFolder(id);
    for (let guard = 0; cur && guard < 20; guard++) { out.unshift(cur); cur = cur.parent_id ? getFolder(cur.parent_id) : null; }
    return out;
  }
  const folderLabel = (id) => (id ? folderChain(id).map((f) => f.name).join(' / ') || 'Unsorted' : 'Unsorted');

  // Every folder with its full path, in tree order. Used for pickers and the list view.
  function folderTree() {
    const rows = q('SELECT * FROM folders').all();
    const kids = new Map();
    for (const r of rows) {
      const k = r.parent_id && rows.some((x) => x.id === r.parent_id) ? r.parent_id : 0;
      kids.set(k, [...(kids.get(k) || []), r]);
    }
    const out = [];
    const walk = (parent, depth, prefix) => {
      const list = (kids.get(parent) || []).sort((a, b) => (a.kind !== '') - (b.kind !== '') || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      for (const f of list) { const p = prefix ? `${prefix} / ${f.name}` : f.name; out.push({ ...f, depth, path: p }); walk(f.id, depth + 1, p); }
    };
    walk(0, 0, '');
    return out;
  }
  function folderOptions(selected, { skipSystem = false, skipId = 0, blank = 'Unsorted (no folder)' } = {}) {
    const banned = new Set();
    if (skipId) { // a folder cannot be moved inside itself
      banned.add(skipId);
      for (const f of folderTree()) if (banned.has(f.parent_id)) banned.add(f.id);
    }
    return `<option value="">${esc(blank)}</option>` + folderTree()
      .filter((f) => !(skipSystem && f.kind) && !banned.has(f.id) && f.depth < MAX_DEPTH)
      .map((f) => `<option value="${f.id}"${Number(selected) === f.id ? ' selected' : ''}>${'  '.repeat(f.depth)}${f.depth ? '↳ ' : ''}${esc(f.name)}</option>`).join('');
  }

  function ensureFolder(parentId, name, userId) {
    const existing = q('SELECT * FROM folders WHERE COALESCE(parent_id, 0) = ? AND name = ?').get(parentId || 0, name);
    if (existing) return existing;
    if (folderChain(parentId).length >= MAX_DEPTH) throw new UploadProblem('deep');
    const id = Number(q("INSERT INTO folders (parent_id, name, kind, created_by, created_at) VALUES (?,?,'',?,?)").run(parentId || null, name, userId, now()).lastInsertRowid);
    audit(userId, 'folder_create', id, { name, in: folderLabel(parentId) });
    return getFolder(id);
  }

  // ---------- storing uploads ----------
  // Writes each incoming file straight to disk. If the upload form asked for a private file, the bytes are
  // encrypted on the way in, so the readable version never touches the disk.
  // (The form puts its options before the file input, so they have already arrived when the file does.)
  class VaultStorage {
    _handleFile(req, file, cb) {
      const name = crypto.randomBytes(16).toString('hex');
      const dest = path.join(UPLOAD_DIR, name);
      (async () => {
        if (req.allowPrivate && req.body?.private === '1') {
          const pw = String(req.body.file_password || '');
          if (pw.length < 8 || pw.length > 200) throw new UploadProblem('Private files need a password of at least 8 characters.');
          if (pw !== String(req.body.file_password2 || '')) throw new UploadProblem('The two passwords for the private file do not match.');
          const key = await cf.newFileKey(pw);
          const enc = cf.encryptStream(key);
          await pipeline(file.stream, enc, fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
          return { filename: name, path: dest, size: enc.plainSize, encrypted: true, enc_meta: key.meta };
        }
        let size = 0;
        const counter = new Transform({ transform(c, _e, done) { size += c.length; done(null, c); } });
        await pipeline(file.stream, counter, fs.createWriteStream(dest, { flags: 'wx' }));
        return { filename: name, path: dest, size, encrypted: false };
      })().then((info) => cb(null, info), (err) => { fs.rmSync(dest, { force: true }); cb(err); });
    }
    _removeFile(_req, file, cb) { fs.rmSync(file.path, { force: true }); cb(null); }
  }
  const storage = new VaultStorage();
  const upload = multer({ storage, limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 30 } });
  const chatUpload = multer({ storage, limits: { fileSize: Math.min(MAX_UPLOAD_MB, 50) * 1024 * 1024, files: 1 } });

  function wrapUpload(mw, { allowPrivate = false, limitMb = MAX_UPLOAD_MB } = {}) {
    return (req, res, next) => {
      req.allowPrivate = allowPrivate;
      mw(req, res, (err) => {
        const cleanup = () => (req.files || (req.file ? [req.file] : [])).forEach((f) => fs.rmSync(f.path, { force: true }));
        if (err) {
          cleanup();
          const msg = err instanceof UploadProblem ? err.message
            : err.code === 'LIMIT_FILE_SIZE' ? `A file is bigger than the ${limitMb} MB limit.`
              : 'The upload did not work. Please try again.';
          return res.status(400).send(msg);
        }
        if (!csrfOk(req)) { cleanup(); return res.status(403).send('This form expired. Refresh the page and try again.'); }
        // Fail closed: if a private upload somehow arrived unencrypted, throw it away instead of keeping it.
        if (allowPrivate && req.body.private === '1' && (req.files || []).some((f) => !f.encrypted)) {
          cleanup();
          return res.status(400).send('That upload could not be made private. Please try again.');
        }
        next();
      });
    };
  }
  const withUpload = (field = 'files') => wrapUpload(upload.array(field, 30));
  const withPrivateUpload = (field = 'files') => wrapUpload(upload.array(field, 30), { allowPrivate: true });
  const withChatUpload = (field = 'file') => wrapUpload(chatUpload.single(field), { limitMb: Math.min(MAX_UPLOAD_MB, 50) });

  // Saves the uploaded files into the database and the activity log. Returns the new file ids.
  // folderFor(index) can put each file in its own folder (used when a whole folder is uploaded).
  // photo: { strip, map, extras } for photos.afterUpload. Locations are taken out of files unless asked not to.
  function saveFiles(req, { postId = null, caption = '', folderId = null, via = 'files', folderFor = null, photo = {} } = {}) {
    const ins = q('INSERT INTO files (stored_name, original_name, mime, kind, size, caption, user_id, post_id, created_at, folder_id, is_private, enc_meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    const files = req.files || (req.file ? [req.file] : []);
    const ids = files.map((f, i) => {
      // Browsers send file names as latin1; turn them back into proper text.
      const original = Buffer.from(f.originalname, 'latin1').toString('utf8').replace(/^.*[\\/]/, '').slice(0, 200) || 'file';
      const mime = f.mimetype || 'application/octet-stream';
      const fid = folderFor ? folderFor(i) : folderId;
      const id = Number(ins.run(f.filename, original, mime, kindOf(mime), f.size, caption, req.user.id, postId, now(), fid, f.encrypted ? 1 : 0, f.enc_meta || null).lastInsertRowid);
      audit(req.user.id, 'upload', id, { name: original, size: f.size, folder: folderLabel(fid), private: !!f.encrypted, via });
      return id;
    });
    try { ctx.photos?.afterUpload(ids, photo); } catch (e) { console.error('photo info failed:', e.message); }
    return ids;
  }

  function deleteFileRow(f, userId, via = '') {
    // The clip behind a Live Photo goes with it.
    for (const clip of q('SELECT * FROM files WHERE live_of = ?').all(f.id)) deleteFileRow(clip, userId, via || 'live photo');
    q('DELETE FROM files WHERE id = ?').run(f.id);
    fs.rmSync(path.join(UPLOAD_DIR, f.stored_name), { force: true });
    if (f.original_stored) fs.rmSync(path.join(UPLOAD_DIR, f.original_stored), { force: true });
    try { ctx.photos?.forget(f); } catch { /* cache only */ }
    cf.revokeFile(f.id);
    audit(userId, 'file_delete', f.id, { name: f.original_name, size: f.size, folder: folderLabel(f.folder_id), private: !!f.is_private, via });
  }

  // ---------- small renderers (also used by the forum, home page and chat) ----------
  const fileUrl = (f, download = false) => `/f/${f.id}/${encodeURIComponent(f.original_name)}${download ? '?dl=1' : ''}`;
  const privUrl = (f, download = false) => `/p/${f.id}/${encodeURIComponent(f.original_name)}${download ? '?dl=1' : ''}`;

  // select: show a checkbox for picking several things at once (it belongs to the page's bulk-form).
  function fileTile(f, { meta = false, select = false, mine = false } = {}) {
    let inner;
    if (f.is_private) inner = `<div class="icon">🔒</div><div class="fname">${esc(f.original_name)}</div>`;
    else if (f.kind === 'photo') inner = `<img src="${ctx.photos ? ctx.photos.thumbUrl(f) : fileUrl(f)}" alt="${esc(f.caption || f.original_name)}" loading="lazy">`;
    else if (f.kind === 'video') inner = `<video src="${fileUrl(f)}#t=${Number(f.trim_start) || 0.5}" preload="metadata" muted playsinline></video><span class="badge vid-badge">▶ Video</span>${f.trim_start || f.trim_end ? '<span class="trim-badge" title="Trimmed">✂</span>' : ''}`;
    else if (f.kind === 'audio') inner = `<div class="icon">🎵</div><div class="fname">${esc(f.original_name)}</div>`;
    else inner = `<div class="icon">📄</div><div class="fname">${esc(f.original_name)}</div>`;
    const social = (f.n_reacts || f.n_comments) ? `<span class="social-badge">${f.n_reacts ? `❤️ ${f.n_reacts}` : ''}${f.n_reacts && f.n_comments ? ' ' : ''}${f.n_comments ? `💬 ${f.n_comments}` : ''}</span>` : '';
    const slide = !f.is_private && (f.kind === 'photo' || f.kind === 'video') ? ` data-slide="${f.kind === 'photo' && ctx.photos ? ctx.photos.webUrl(f) : fileUrl(f)}" data-kind="${f.kind}" data-cap="${esc(f.caption || f.original_name)}"${f.trim_start || f.trim_end ? ` data-trim="${Number(f.trim_start) || 0},${Number(f.trim_end) || 0}"` : ''}` : '';
    const lb = ctx.photos ? lbAttrs(ctx.photos, f) : '';
    const live = !f.is_private && f.kind === 'photo' && (f.live_id || f.motion_at) ? '<span class="live-badge" title="Live photo: press and hold to play">LIVE</span>' : '';
    const tile = `<a class="tile tile-${f.kind}${f.is_private ? ' tile-private' : ''}" href="/media/${f.id}" data-href="/media/${f.id}" title="${esc(f.original_name)}"${slide} ${lb}>${inner}${live}${f.is_private && f.kind === 'photo' ? '<span class="badge">🔒 Private</span>' : ''}${f.fav ? '<span class="star-badge" title="In your favorites">★</span>' : ''}${social}</a>`;
    if (!meta) return tile;
    const box = select ? `<label class="sel-box" title="Select"><input type="checkbox" name="ids" value="${f.id}" form="bulk-form" data-mine="${mine ? 1 : 0}" data-private="${f.is_private ? 1 : 0}" aria-label="Select ${esc(f.original_name)}"></label>` : '';
    return `<div class="tile-wrap" data-sel-item>${box}${tile}<div class="tile-meta"><span class="who">${nameTag(f.uploader)}</span><span>${fullTime(f.created_at, 'short')}</span></div></div>`;
  }

  function attachmentsHtml(files) {
    if (!files.length) return '';
    return `<div class="attach">${files.map((f) => {
      if (f.is_private) return `<a class="file-chip" href="/media/${f.id}">🔒 ${esc(f.original_name)}</a>`;
      if (f.kind === 'photo') return `<a href="/media/${f.id}" data-href="/media/${f.id}" ${ctx.photos ? lbAttrs(ctx.photos, f) : ''}><img src="${ctx.photos ? ctx.photos.webUrl(f) : fileUrl(f)}" alt="${esc(f.original_name)}" loading="lazy"></a>`;
      if (f.kind === 'video') return `<video src="${fileUrl(f)}" controls preload="metadata" playsinline></video>`;
      if (f.kind === 'audio') return `<div class="audio-row"><span>🎵 ${esc(f.original_name)}</span><audio src="${fileUrl(f)}" controls preload="none"></audio></div>`;
      return `<a class="file-chip" href="${fileUrl(f, true)}">📄 ${esc(f.original_name)} <span class="muted">${bytes(f.size)}</span></a>`;
    }).join('')}</div>`;
  }

  // The file picker. The page script (app.js) adds previews, removing files, pasting pictures, a progress line
  // and Cancel. folders: also offer "Upload a whole folder", which keeps the folders inside it.
  function uploadInput(label = 'Add photos, videos or files', { folders = false } = {}) {
    return `<div class="row pick-row"><label class="file-pick">📎 ${label}<input type="file" name="files" multiple data-max-mb="${MAX_UPLOAD_MB}"></label>
  ${folders ? '<label class="file-pick alt" title="Keeps the folders inside it">📁 Upload a whole folder<input type="file" data-dir-pick webkitdirectory multiple></label>' : ''}
  <span class="muted small paste-hint">You can also paste a picture (Ctrl+V or long-press → Paste).</span></div>
  <div class="picked muted"></div>
  <div class="up-status small" hidden></div>
  <progress class="up-progress" max="100" value="0" hidden></progress>`;
  }

  // ---------- serving files ----------
  // Normal files. Only photos, video, audio and PDF ever display in the browser; anything else downloads.
  app.get('/f/:id/:name?', async (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f) return res.status(404).send('Not found');
    if (f.is_private) return res.status(403).send('This file is password protected. Open it from Photo/Vid & Files.');
    // ?size=web: a smaller copy (about 2048 px) for phones and quick downloads.
    if (req.query.size === 'web' && ctx.photos) {
      const p = await ctx.photos.sized(f, 'web');
      if (p) {
        res.setHeader('Cache-Control', 'private, max-age=604800');
        res.setHeader('Content-Disposition', `${req.query.dl === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(`${f.original_name.replace(/\.[^.]+$/, '')} (smaller).jpg`)}`);
        return res.type('image/jpeg').sendFile(p, (err) => { if (err && !res.headersSent) res.status(404).end(); });
      }
    }
    const inline = f.kind !== 'file' || f.mime === 'application/pdf';
    const forceDl = req.query.dl === '1' || !inline;
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('Content-Disposition', `${forceDl ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.original_name)}`);
    res.sendFile(path.join(UPLOAD_DIR, f.stored_name), {
      headers: { 'Content-Type': inline ? f.mime : 'application/octet-stream' },
    }, (err) => { if (err && !res.headersSent) res.status(404).send('File missing'); });
  });

  // Private files: decrypted on the fly, only for someone who has just typed the password.
  app.get('/p/:id/:name?', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || !f.is_private) return res.status(404).send('Not found');
    const key = cf.granted(req.user.id, f.id);
    if (!key) return res.status(403).send('This file is locked. Open its page and type the password first.');
    const inline = (f.kind !== 'file' || f.mime === 'application/pdf') && req.query.dl !== '1';
    res.setHeader('Content-Type', inline ? f.mime : 'application/octet-stream');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.original_name)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    const size = f.size;
    if (size === 0) { res.setHeader('Content-Length', '0'); return res.status(200).end(); }
    let start = 0; let end = size - 1; let status = 200;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') start = Math.max(0, size - Number(m[2]));
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(size - 1, Number(m[2])); }
        if (start > end || start >= size) { res.setHeader('Content-Range', `bytes */${size}`); return res.status(416).end(); }
        status = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      }
    }
    res.status(status);
    res.setHeader('Content-Length', String(end - start + 1));
    const stream = cf.decryptRange(path.join(UPLOAD_DIR, f.stored_name), key, size, start, end);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });

  // ---------- browsing: /media ----------
  const qs = (o) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(o)) if (v !== '' && v != null && v !== false) p.set(k, String(v));
    const s = p.toString();
    return s ? `?${s}` : '';
  };
  const likeEsc = (s) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

  function crumbs(cur, extra = '') {
    const chain = cur ? folderChain(cur.id) : [];
    return `<nav class="crumbs" aria-label="Where you are">
      ${chain.length || extra ? '<a href="/media">All files</a>' : '<b>All files</b>'}
      ${chain.map((f, i) => ` <span>/</span> ${i === chain.length - 1 && !extra ? `<b>${esc(f.name)}</b>` : `<a href="/media?folder=${f.id}">${esc(f.name)}</a>`}`).join('')}
      ${extra ? ` <span>/</span> <b>${esc(extra)}</b>` : ''}
    </nav>`;
  }

  function privateFields() {
    return `<label class="check lockcheck"><input type="checkbox" name="private" value="1" id="private-toggle"> 🔒 Private: needs a password to open</label>
      <div id="private-fields" class="private-fields" hidden>
        <div class="grid-2">
          <label>Password for these files<input type="password" name="file_password" minlength="8" maxlength="200" autocomplete="new-password" placeholder="at least 8 characters"></label>
          <label>Password again<input type="password" name="file_password2" minlength="8" maxlength="200" autocomplete="new-password"></label>
        </div>
        <p class="muted small">Only the contents are locked: the file name, caption and who uploaded it stay visible. Tell the people you want to share it with the password. <b>If it is forgotten there is no way to get the file back, not even for the admin.</b></p>
      </div>`;
  }

  // Badges and counts for tiles: is it in my favorites, how many reactions and comments.
  const SOCIAL_COLS = (uid) => `EXISTS(SELECT 1 FROM file_favs ff WHERE ff.file_id = f.id AND ff.user_id = ${Number(uid)}) AS fav,
      (SELECT COUNT(*) FROM file_reactions r WHERE r.file_id = f.id) AS n_reacts,
      (SELECT COUNT(*) FROM file_comments c WHERE c.file_id = f.id) AS n_comments,
      (SELECT v.id FROM files v WHERE v.live_of = f.id LIMIT 1) AS live_id`;
  // The folder's chosen cover, or else its newest photo.
  const COVER_COL = `COALESCE((SELECT c.id FROM files c WHERE c.id = f.cover_id AND c.kind = 'photo' AND c.is_private = 0),
      (SELECT c.id FROM files c WHERE c.folder_id = f.id AND c.kind = 'photo' AND c.is_private = 0 ORDER BY c.created_at DESC, c.id DESC LIMIT 1)) AS cover`;
  const folderIcon = (f) => esc(f.icon) || ({ chat: '💬', forum: '🗂️', stories: '⭕', recipes: '🍳' }[f.kind] || '📁');
  const canEditFolder = (req, f) => !!f && (req.user.is_admin === 1 || (f.created_by === req.user.id && !f.kind));

  // A folder and every folder inside it, at any depth.
  function subtreeIds(id) {
    const out = [id];
    for (let i = 0; i < out.length && out.length < 5000; i++) for (const r of q('SELECT id FROM folders WHERE parent_id = ?').all(out[i])) out.push(r.id);
    return out;
  }
  function subtreeHeight(id) {
    let h = 1;
    const walk = (fid, d) => { h = Math.max(h, d); for (const r of q('SELECT id FROM folders WHERE parent_id = ?').all(fid)) walk(r.id, d + 1); };
    walk(id, 1);
    return h;
  }

  // Tabs across the top of every photo page.
  function mediaNav(active) {
    const tabs = [['files', '/media', '📁 Folders'], ['albums', '/albums', '🎉 Albums'], ['timeline', '/media/timeline', '🗓️ Timeline'], ['map', '/media/map', '🗺️ Map'], ['potw', '/media/potw', '👑 Photo of the week'], ['watch', '/watch', '🍿 Watch party']];
    return `<nav class="media-nav">${tabs.map(([k, href, label]) => `<a href="${href}" class="${k === active ? 'on' : ''}">${label}</a>`).join('')}</nav>`;
  }

  // The upload box (Photo/Vid & Files and albums). albumId: also add everything to that album.
  function uploadFormHtml(req, { cur = null, albumId = 0, show = false, title = 'Upload' } = {}) {
    return `<form id="upload-form" class="card stack upload-box" method="post" action="/media/upload" enctype="multipart/form-data" data-upload data-batch${show ? '' : ' hidden'}>
      ${csrfField(req)}
      <h2>${esc(title)}</h2>
      ${albumId ? `<input type="hidden" name="album_id" value="${albumId}">` : `<div class="grid-2">
        <label>Put it in this folder<select name="folder_id">${folderOptions(cur?.id, { skipSystem: true })}</select></label>
        <label>…or start a new folder (optional)<input name="new_folder" maxlength="60" placeholder="e.g. Thanksgiving 2026"></label>
      </div>`}
      <label>Caption (optional)<input name="caption" maxlength="300" placeholder="e.g. Thanksgiving 2026 at Aunt May's"></label>
      ${albumId ? '' : privateFields()}
      <fieldset class="up-options"><input type="hidden" name="has_options" value="1">
        <label class="check"><input type="checkbox" name="strip_location" value="1" checked> 📍 Remove the location from photos and videos <span class="muted small">(recommended: it can show where someone lives)</span></label>
        <label class="check"><input type="checkbox" name="add_to_map" value="1"> 🗺️ Put them on the family map <span class="muted small">(rounded to about 1 km)</span></label>
        <label class="check"><input type="checkbox" data-shrink> 📉 Make big photos smaller before uploading <span class="muted small">(faster, uses less space; up to 2560 px)</span></label>
      </fieldset>
      ${uploadInput(`Choose photos, videos, audio or files (up to ${MAX_UPLOAD_MB} MB each)`, { folders: !albumId })}
      <p class="drop-hint">…or drag and drop files anywhere in this box. You can keep adding more before you press Upload. Everyone can see who uploaded what, and when.</p>
      <div class="row"><button class="btn primary">Upload</button><button type="button" class="btn up-cancel" hidden>Cancel</button></div>
    </form>`;
  }

  // The bar that appears in select mode. albumId: the album page's extra choices.
  function bulkBarHtml(req, here, { albumId = 0, canAlbumManage = false } = {}) {
    const albums = ctx.albumOptions ? ctx.albumOptions(req) : '';
    return `<form id="bulk-form" class="bulk-bar" method="post" action="/media/bulk" hidden>
      ${csrfField(req)}<input type="hidden" name="back" value="${esc(here)}">${albumId ? `<input type="hidden" name="album_id" value="${albumId}">` : ''}
      <div class="bulk-top"><b class="bulk-count">0 selected</b>
        <button type="button" class="btn small" data-select-all-btn>Select all</button>
        <button type="button" class="btn small" data-select-none>Clear</button>
        <span class="muted small bulk-hint">Tip: hold Shift to select a range.</span>
        <button type="button" class="btn small bulk-close" data-select-mode aria-label="Stop selecting">✕</button></div>
      <div class="bulk-actions">
        ${albumId ? `<button class="btn small" name="action" value="unalbum">➖ Take out of album</button>${canAlbumManage ? '<button class="btn small" name="action" value="cover" data-one>🖼 Album cover</button>' : ''}` : `<span class="row"><span class="muted small bulk-move-label">Move to</span><select name="folder_id" aria-label="Move to folder">${folderOptions(null, { blank: 'Unsorted (no folder)' })}</select><button class="btn small" name="action" value="move">📂 Move here</button></span>
        ${albums ? `<span class="row"><select name="to_album" aria-label="Add to album">${albums}</select><button class="btn small" name="action" value="album">➕ Add to album</button></span>` : ''}`}
        <button type="button" class="btn small" data-bulk-zip>⬇ Zip</button>
        <button type="button" class="btn small" data-bulk-zip="web" title="Photos as smaller copies: much quicker to download">⬇ Zip (smaller)</button>
        <button type="button" class="btn small" data-collage>🧩 Collage</button>
        <button class="btn small" name="action" value="fav">★ Star</button>
        <button class="btn small" name="action" value="unfav">☆ Unstar</button>
        ${albumId ? '' : `<span class="row"><input name="caption" maxlength="300" placeholder="New caption for the selected files" aria-label="New caption" class="bulk-caption"><button class="btn small" name="action" value="caption">✎ Set caption</button></span>
        <button class="btn small" name="action" value="unlocate" title="Takes the GPS location out of the files">📍 Remove location</button>
        <button class="btn small danger" name="action" value="delete" data-bulk-delete>🗑 Delete</button>`}
      </div>
      <p class="muted small bulk-mine" hidden></p>
    </form>`;
  }

  function okNote(req) {
    const k = String(req.query.ok || '');
    if (k === 'moved' && !req.query.n) return '<p class="ok">Moved.</p>';
    if (k === 'folder') return '<p class="ok">Folder saved.</p>';
    if (k === 'cover') return '<p class="ok">Folder cover set.</p>';
    if (k === 'sweep') return '<p class="ok">Removing the location from every photo and video on the site. It runs in the background and is done in a few minutes.</p>';
    if (k === 'albumed') return `<p class="ok">Added ${Math.max(0, Number(req.query.n) || 0)} to the album. <a href="/albums/${Number(req.query.album) || ''}">Open it</a></p>`;
    if (k === 'unlocated') return `<p class="ok">Removed the location from ${Math.max(0, Number(req.query.n) || 0)} file${Number(req.query.n) === 1 ? '' : 's'}.${Number(req.query.s) ? ` <span class="muted">${Number(req.query.s)} skipped: not yours.</span>` : ''}</p>`;
    if (!DONE[k]) return '';
    const n = Math.max(0, Number(req.query.n) || 0); const s = Math.max(0, Number(req.query.s) || 0);
    return `<p class="ok">${DONE[k]} ${n} item${n === 1 ? '' : 's'}.${s ? ` <span class="muted">${s} skipped: you can only change things you uploaded or folders you made.</span>` : ''}</p>`;
  }

  app.get('/media', (req, res) => {
    try { ctx.onFilesViewed?.(req.user); } catch (e) { console.error('files alert clear failed:', e.message); }
    const folderId = Number(req.query.folder) || 0;
    if (folderId && !getFolder(folderId)) return res.redirect('/media?e=gone');
    res.send(mediaPage(req));
  });
  ctx.folderPageWithLink = (req, folder, link) => { req.query = { folder: String(folder.id) }; return mediaPage(req, { newLink: link }); };

  function mediaPage(req, { newLink = '' } = {}) {
    const folderId = Number(req.query.folder) || 0;
    const cur = folderId ? getFolder(folderId) : null;
    const text = String(req.query.q || '').trim().slice(0, 80);
    const kind = KINDS.some(([k]) => k === req.query.kind) ? req.query.kind : '';
    const all = req.query.all === '1' || kind === 'fav';
    const sortKey = SORTS[req.query.sort] ? req.query.sort : 'new';
    const fsort = FOLDER_SORTS[req.query.fsort] ? req.query.fsort : 'name';
    const view = req.query.view === 'list' ? 'list' : 'grid';
    const pageNo = Math.max(1, Number(req.query.p) || 1);
    const browsing = !all && !text;
    const state = { folder: cur?.id || '', all: req.query.all === '1' ? 1 : '', kind, q: text, sort: sortKey === 'new' ? '' : sortKey, fsort: fsort === 'name' ? '' : fsort, view: view === 'grid' ? '' : view };

    const tree = new Map(folderTree().map((f) => [f.id, f]));
    const subfolders = browsing ? q(`SELECT f.*,
        (SELECT COUNT(*) FROM files x WHERE x.folder_id = f.id AND x.live_of IS NULL) AS n_files,
        (SELECT COUNT(*) FROM folders y WHERE y.parent_id = f.id) AS n_dirs, ${COVER_COL}
        FROM folders f WHERE COALESCE(f.parent_id, 0) = ? ORDER BY (f.kind != ''), ${FOLDER_SORTS[fsort]}`).all(cur ? cur.id : 0) : [];

    const where = []; const args = [];
    where.push('f.live_of IS NULL'); // the clip behind a Live Photo shows with its photo, not on its own
    if (browsing) { where.push('f.folder_id IS ?'); args.push(cur ? cur.id : null); }
    else if (cur) { // searching inside a folder looks inside its subfolders too
      const ids = [...tree.values()].filter((f) => f.id === cur.id || f.path.startsWith(`${tree.get(cur.id)?.path} / `)).map((f) => f.id);
      where.push(`f.folder_id IN (${ids.map(() => '?').join(',') || 'NULL'})`); args.push(...ids);
    }
    if (kind === 'fav') { where.push('EXISTS(SELECT 1 FROM file_favs ff WHERE ff.file_id = f.id AND ff.user_id = ?)'); args.push(req.user.id); }
    else if (kind) { where.push('f.kind = ?'); args.push(kind); }
    if (text) {
      where.push("(f.original_name LIKE ? ESCAPE '\\' OR f.caption LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\')");
      args.push(likeEsc(text), likeEsc(text), likeEsc(text));
    }
    const rows = q(`SELECT f.*, u.display_name AS uploader, ${SOCIAL_COLS(req.user.id)} FROM files f JOIN users u ON u.id = f.user_id
                    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${SORTS[sortKey][1]} LIMIT ? OFFSET ?`)
      .all(...args, PER_PAGE + 1, (pageNo - 1) * PER_PAGE);
    const more = rows.length > PER_PAGE;
    const files = rows.slice(0, PER_PAGE);
    const total = q('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS s FROM files').get();
    const fcount = (id) => (tree.get(id) ? tree.get(id).path : 'Unsorted');
    const mine = (f) => canDelete(req, f.user_id);

    const canManage = canEditFolder(req, cur);
    const err = PROBLEMS[req.query.e] ? `<p class="error">${esc(PROBLEMS[req.query.e])}</p>` : '';
    const ok = okNote(req);
    const slides = files.some((f) => !f.is_private && (f.kind === 'photo' || f.kind === 'video'));

    // Folders the site keeps by itself (chat uploads, stories, recipe photos…) fold away under the family's own folders.
    const cardOf = (f) => `
        <div class="folder-wrap" data-sel-item>
          ${canEditFolder(req, f) && !f.kind ? `<label class="sel-box" title="Select"><input type="checkbox" name="fids" value="${f.id}" form="bulk-form" data-mine="1" aria-label="Select folder ${esc(f.name)}"></label>` : ''}
          <a class="folder-card${f.kind ? ' sys' : ''}${f.cover ? ' has-cover' : ''}" href="/media?folder=${f.id}">
            ${f.cover ? `<span class="folder-cover"><img src="/f/${f.cover}" alt="" loading="lazy"></span>` : ''}
            <span class="folder-ico">${folderIcon(f)}</span>
            <span class="folder-name">${esc(f.name)}</span>
            ${f.description ? `<span class="folder-desc">${esc(f.description)}</span>` : ''}
            <span class="muted small">${f.n_files} file${f.n_files === 1 ? '' : 's'}${f.n_dirs ? ` · ${f.n_dirs} folder${f.n_dirs === 1 ? '' : 's'}` : ''}</span>
          </a>
        </div>`;
    const ownFolders = subfolders.filter((f) => !f.kind);
    const siteFolders = subfolders.filter((f) => f.kind);
    const folderCards = subfolders.length ? `${ownFolders.length ? `<div class="folders">${ownFolders.map(cardOf).join('')}</div>` : ''}
      ${siteFolders.length ? (ownFolders.length
        ? `<details class="sys-folders"${req.query.sys ? ' open' : ''}><summary>📦 <span class="lbl-long">Folders the site keeps (${siteFolders.length}): chat uploads, stories, recipe photos…</span><span class="lbl-short">Site folders (${siteFolders.length})</span></summary><div class="folders">${siteFolders.map(cardOf).join('')}</div></details>`
        : `<div class="folders">${siteFolders.map(cardOf).join('')}</div>`) : ''}` : '';

    const listRows = files.map((f) => `<tr data-sel-item>
        <td class="selcol"><input type="checkbox" name="ids" value="${f.id}" form="bulk-form" data-mine="${mine(f) ? 1 : 0}" data-private="${f.is_private ? 1 : 0}" aria-label="Select ${esc(f.original_name)}"></td>
        <td class="nm"><a href="/media/${f.id}">${f.is_private ? '🔒' : f.kind === 'photo' ? '🖼️' : f.kind === 'video' ? '🎞️' : f.kind === 'audio' ? '🎵' : '📄'} ${esc(f.original_name)}</a>${f.fav ? ' <span class="star-inline" title="In your favorites">★</span>' : ''}${f.caption ? `<div class="muted small">${esc(f.caption)}</div>` : ''}${f.n_reacts || f.n_comments ? `<div class="muted small">${f.n_reacts ? `❤️ ${f.n_reacts} ` : ''}${f.n_comments ? `💬 ${f.n_comments}` : ''}</div>` : ''}</td>
        <td class="muted"><a href="/media?folder=${f.folder_id || ''}">${esc(fcount(f.folder_id))}</a></td>
        <td>${avatar(f.uploader, 'sm')} ${nameTag(f.uploader)}</td>
        <td>${fullTime(f.created_at)}</td>
        <td class="muted">${bytes(f.size)}</td></tr>`).join('');

    const pager = (pageNo > 1 || more) ? `<div class="pager">${pageNo > 1 ? `<a class="btn small" href="/media${qs({ ...state, p: pageNo - 1 > 1 ? pageNo - 1 : '' })}">‹ Back</a>` : '<span></span>'}<span class="muted">Page ${pageNo}</span>${more ? `<a class="btn small" href="/media${qs({ ...state, p: pageNo + 1 })}">More ›</a>` : '<span></span>'}</div>` : '';

    const empty = !files.length && !subfolders.length;
    const showUpload = (empty && browsing) || req.query.upload === '1';
    const here = `/media${qs({ ...state, p: pageNo > 1 ? pageNo : '' })}`;
    const selectable = files.length > 0 || subfolders.some((f) => canEditFolder(req, f) && !f.kind);
    return page(req, {
      title: cur ? cur.name : 'Photo/Vid & Files', active: 'media', body: `
    ${mediaNav('files')}
    <div class="page-head"><div><h1>${cur ? `${folderIcon(cur)} ${esc(cur.name)}` : 'Photo/Vid &amp; Files'}</h1>${cur?.description ? `<p class="muted folder-about">${esc(cur.description)}</p>` : ''}</div>
      <span class="row"><span class="muted">${total.n} item${total.n === 1 ? '' : 's'} on the site · ${bytes(total.s)} used</span><button type="button" class="btn primary" data-toggle="#upload-form">⬆ Upload${cur ? ' here' : ''}</button></span></div>
    ${crumbs(cur, !browsing ? (text ? `Search: ${text}` : kind === 'fav' ? 'My favorites' : 'Everything') : '')}
    ${err}${ok}
    ${uploadFormHtml(req, { cur, show: showUpload })}

    <div class="files-bar">
      <form class="row search" method="get" action="/media">
        ${cur ? `<input type="hidden" name="folder" value="${cur.id}">` : ''}${kind ? `<input type="hidden" name="kind" value="${kind}">` : ''}${view === 'list' ? '<input type="hidden" name="view" value="list">' : ''}${fsort !== 'name' ? `<input type="hidden" name="fsort" value="${fsort}">` : ''}
        <input type="search" name="q" value="${esc(text)}" placeholder="Search names, captions, people…" maxlength="80" aria-label="Search files">
        <select name="sort" aria-label="Sort files by" data-autosubmit>${Object.entries(SORTS).map(([k, [label]]) => `<option value="${k}"${k === sortKey ? ' selected' : ''}>${label}</option>`).join('')}</select>
        <button class="btn small" title="Search" aria-label="Search">🔍</button>
      </form>
      <span class="row">
        ${selectable ? '<button type="button" class="btn small" data-select-mode aria-pressed="false">☑ Select</button>' : ''}
        ${slides ? '<button type="button" class="btn small" data-slideshow>▶ Slideshow</button>' : ''}
        <span class="seg" role="group" aria-label="View"><a class="btn small${view === 'grid' ? ' on' : ''}" href="/media${qs({ ...state, view: '', p: '' })}" title="Grid" aria-label="Show as a grid">▦</a><a class="btn small${view === 'list' ? ' on' : ''}" href="/media${qs({ ...state, view: 'list', p: '' })}" title="List" aria-label="Show as a list">☰</a></span>
        ${all ? `<a class="btn small" href="/media${qs({ ...state, all: '', kind: kind === 'fav' ? '' : kind, p: '' })}">📁 Folders</a>` : `<a class="btn small" href="/media${qs({ ...state, all: 1, p: '' })}">All files</a>`}
      </span>
    </div>
    <nav class="tabs">${KINDS.map(([k, label]) => `<a href="/media${qs({ ...state, kind: k, p: '' })}" class="${k === kind ? 'on' : ''}">${label}</a>`).join('')}</nav>

    ${subfolders.length > 1 ? `<div class="row folder-sort muted small">Folders: ${Object.entries({ name: 'A to Z', new: 'Newest', busy: 'Most files' }).map(([k, l]) => (k === fsort ? `<b>${l}</b>` : `<a href="/media${qs({ ...state, fsort: k === 'name' ? '' : k, p: '' })}">${l}</a>`)).join(' · ')}</div>` : ''}
    ${folderCards}
    ${files.length ? (view === 'list'
      ? `<div class="table-wrap"><table class="members filetable"><thead><tr><th class="selcol"><input type="checkbox" data-select-all aria-label="Select everything on this page"></th><th>Name</th><th>Folder</th><th>Uploaded by</th><th>When</th><th>Size</th></tr></thead><tbody>${listRows}</tbody></table></div>`
      : `<div class="tiles big">${files.map((f) => fileTile(f, { meta: true, select: true, mine: mine(f) })).join('')}</div>`) : ''}
    ${empty ? `<p class="muted center">${text ? 'Nothing matches that search.' : kind === 'fav' ? 'No favorites yet. Open a photo and press ☆ Favorite, or select some and press ★ Star.' : 'Nothing here yet. Upload something above, or make a new folder.'}</p>` : ''}
    ${pager}

    ${bulkBarHtml(req, here)}

    <section class="card folder-tools">
      <h2>Folders</h2>
      <form method="post" action="/media/folders" class="row">
        ${csrfField(req)}<input type="hidden" name="parent_id" value="${cur ? cur.id : ''}">
        <input name="icon" maxlength="8" placeholder="📁" class="icon-in" aria-label="Emoji (optional)">
        <input name="name" required maxlength="60" placeholder="${cur ? `New folder inside ${esc(cur.name)}` : 'New folder name'}">
        <button class="btn small">Create folder</button>
      </form>
      ${cur ? `<div class="row folder-actions"><a class="btn small" href="/media/folders/${cur.id}/zip" data-zip-link>⬇ Download this folder (.zip)</a><a class="btn small" href="/media/folders/${cur.id}/zip?size=web" data-zip-link title="Photos as smaller copies">⬇ Smaller copies (.zip)</a>${canManage ? '<button type="button" class="btn small" data-toggle="#share-panel">🔗 Share with a guest</button>' : ''}${canManage && !cur.kind ? '<button type="button" class="btn small" data-toggle="#folder-settings">⚙ Folder settings</button>' : ''}</div>` : ''}
      ${canManage && cur && ctx.sharePanel ? ctx.sharePanel(req, 'folder', cur.id, newLink) : ''}
      ${canManage && cur && !cur.kind ? folderSettings(req, cur) : ''}
    </section>
    ${req.user.is_admin === 1 && !cur ? `<section class="card admin-tools"><h2>Admin: locations</h2>
      ${ctx.sweepStatus?.() ? `<p class="muted">Removing locations… ${ctx.sweepStatus().done} of ${ctx.sweepStatus().total} done.</p>` : `<p class="muted small">New uploads have their location removed unless the uploader unticks it. Photos and videos uploaded before that may still have it inside. ${q("SELECT COUNT(*) AS n FROM files WHERE is_private = 0 AND loc_clean = 0 AND kind IN ('photo','video')").get().n} not checked yet.</p>
      <form method="post" action="/admin/media/unlocate-all" data-confirm="Remove the GPS location from every photo and video on the site? The pictures themselves do not change. Photos already on the family map stay there.">${csrfField(req)}<button class="btn small">📍 Remove the location from every photo and video</button></form>`}
    </section>` : ''}
    <script src="/static/js/media.js" defer></script>`,
    });
  }

  function folderSettings(req, cur) {
    const inside = subtreeIds(cur.id);
    const count = q(`SELECT COUNT(*) AS n, COALESCE(SUM(user_id != ?), 0) AS others FROM files WHERE folder_id IN (${inside.map(() => '?').join(',')})`).get(req.user.id, ...inside);
    const canWipe = req.user.is_admin === 1 || count.others === 0;
    const cover = cur.cover_id ? q('SELECT id, original_name FROM files WHERE id = ?').get(cur.cover_id) : null;
    return `<div id="folder-settings" class="stack folder-settings" hidden>
      <form method="post" action="/media/folders/${cur.id}/edit" class="stack">${csrfField(req)}
        <div class="row"><input name="icon" maxlength="8" value="${esc(cur.icon)}" placeholder="📁" class="icon-in" aria-label="Emoji">
          <input name="name" required maxlength="60" value="${esc(cur.name)}" aria-label="Folder name" class="grow"></div>
        <label>About this folder (optional)<input name="description" maxlength="160" value="${esc(cur.description)}" placeholder="e.g. Everything from the 2026 reunion"></label>
        <label>Put this folder inside<select name="parent_id">${folderOptions(cur.parent_id, { skipSystem: true, skipId: cur.id, blank: 'The top level (no folder)' })}</select></label>
        <p class="muted small">Cover picture: ${cover ? `<a href="/media/${cover.id}">${esc(cover.original_name)}</a> <label class="check inline"><input type="checkbox" name="clear_cover" value="1"> Go back to the newest photo</label>` : 'the newest photo in it. To choose one, open a photo here and press “Use as folder cover”.'}</p>
        <div><button class="btn small primary">Save folder</button></div>
      </form>
      <div class="row danger-zone">
        <form method="post" action="/media/folders/${cur.id}/delete" data-confirm="Delete this folder? Its files and folders are NOT deleted: they move up one level.">${csrfField(req)}<button class="btn small danger">Delete folder (keep what's in it)</button></form>
        ${canWipe && count.n ? `<form method="post" action="/media/folders/${cur.id}/delete" data-confirm="${esc(`Delete this folder AND the ${count.n} file${count.n === 1 ? '' : 's'} in it (and its folders) for everyone? This cannot be undone.`)}">${csrfField(req)}<input type="hidden" name="everything" value="1"><button class="btn small danger">Delete folder and everything in it (${count.n})</button></form>` : ''}
      </div>
    </div>`;
  }

  // ---------- picking several things at once ----------
  const idList = (v) => [...new Set([].concat(v ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  const safeBack = (s) => (/^\/(media(\/\d+)?|albums\/\d+)(?:[?#]|$)/.test(String(s || '')) ? String(s) : '/media');
  const withNote = (back, o) => { const u = new URL(back, 'http://x'); for (const k of ['ok', 'n', 's', 'e']) u.searchParams.delete(k); for (const [k, v] of Object.entries(o)) if (v) u.searchParams.set(k, String(v)); return u.pathname + u.search; };

  // Moves a folder (and everything in it) under another one. Returns a PROBLEMS key, or '' when it worked.
  function moveFolder(userId, f, to) {
    if (f.kind) return 'system';
    if (to && !getFolder(to)) return 'gone';
    if ((to || null) === (f.parent_id || null)) return '';
    if (to && subtreeIds(f.id).includes(to)) return 'inside';
    if (folderChain(to).length + subtreeHeight(f.id) > MAX_DEPTH) return 'deep';
    if (q('SELECT 1 FROM folders WHERE COALESCE(parent_id, 0) = ? AND name = ? AND id != ?').get(to || 0, f.name, f.id)) return 'exists';
    const from = folderLabel(f.parent_id);
    q('UPDATE folders SET parent_id = ? WHERE id = ?').run(to || null, f.id);
    audit(userId, 'folder_move', f.id, { name: f.name, from, to: folderLabel(to) });
    return '';
  }
  // Deletes a folder. everything: also its files and folders (only if they are all yours, or you are the admin).
  function deleteFolder(req, f, everything = false) {
    if (everything) {
      const inside = subtreeIds(f.id);
      const files = q(`SELECT * FROM files WHERE folder_id IN (${inside.map(() => '?').join(',')})`).all(...inside);
      if (files.some((x) => !canDelete(req, x.user_id))) return 'notempty';
      if (inside.some((id) => getFolder(id)?.kind)) return 'system';
      for (const x of files) deleteFileRow(x, req.user.id, 'folder delete');
      tx(() => { for (const id of inside.slice().reverse()) q('DELETE FROM folders WHERE id = ?').run(id); });
      audit(req.user.id, 'folder_delete', f.id, { name: f.name, files: files.length, everything: true });
      return '';
    }
    tx(() => {
      const parent = f.parent_id || null;
      q('UPDATE files SET folder_id = ? WHERE folder_id = ?').run(parent, f.id);
      for (const child of q('SELECT * FROM folders WHERE parent_id = ?').all(f.id)) {
        let name = child.name; let n = 2;
        while (q('SELECT 1 FROM folders WHERE COALESCE(parent_id, 0) = ? AND name = ?').get(parent || 0, name)) name = `${child.name} (${n++})`;
        q('UPDATE folders SET parent_id = ?, name = ? WHERE id = ?').run(parent, name, child.id);
      }
      q('DELETE FROM folders WHERE id = ?').run(f.id);
    });
    audit(req.user.id, 'folder_delete', f.id, { name: f.name });
    return '';
  }

  app.post('/media/bulk', (req, res) => {
    const back = safeBack(req.body.back);
    const ids = idList(req.body.ids); const fids = idList(req.body.fids);
    const action = String(req.body.action || '');
    if (!ids.length && !fids.length) return res.redirect(withNote(back, { e: 'nothing' }));
    const files = ids.length ? q(`SELECT * FROM files WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
    const folders = fids.map(getFolder).filter(Boolean);
    let done = 0; let skipped = 0; let problem = '';
    const mineFiles = files.filter((f) => canDelete(req, f.user_id));
    const mineFolders = folders.filter((f) => canEditFolder(req, f) && !f.kind);
    switch (action) {
      case 'move': {
        let to = Number(req.body.folder_id) || null;
        if (to && !getFolder(to)) to = null;
        tx(() => {
          for (const f of mineFiles) {
            if ((f.folder_id || null) === to) { done++; continue; }
            q('UPDATE files SET folder_id = ? WHERE id = ? OR live_of = ?').run(to, f.id, f.id);
            audit(req.user.id, 'file_move', f.id, { name: f.original_name, from: folderLabel(f.folder_id), to: folderLabel(to) });
            done++;
          }
          for (const f of mineFolders) { const p = moveFolder(req.user.id, f, to); if (p) { problem = problem || p; skipped++; } else done++; }
        });
        skipped += (files.length - mineFiles.length) + (folders.length - mineFolders.length);
        return res.redirect(withNote(back, { ok: done ? 'moved' : '', n: done, s: skipped, e: problem }));
      }
      case 'delete': {
        for (const f of mineFiles) { deleteFileRow(f, req.user.id, 'bulk'); done++; }
        for (const f of mineFolders) { if (getFolder(f.id)) { deleteFolder(req, getFolder(f.id)); done++; } }
        skipped = (files.length - mineFiles.length) + (folders.length - mineFolders.length);
        const b = back.includes('folder=') && fids.includes(Number(new URL(back, 'http://x').searchParams.get('folder'))) ? '/media' : back;
        return res.redirect(withNote(b, { ok: 'deleted', n: done, s: skipped }));
      }
      case 'fav': case 'unfav': {
        const st = action === 'fav' ? q('INSERT OR IGNORE INTO file_favs (user_id, file_id, created_at) VALUES (?,?,?)') : q('DELETE FROM file_favs WHERE user_id = ? AND file_id = ?');
        tx(() => { for (const f of files) { if (action === 'fav') st.run(req.user.id, f.id, now()); else st.run(req.user.id, f.id); done++; } });
        return res.redirect(withNote(back, { ok: action === 'fav' ? 'faved' : 'unfaved', n: done, s: folders.length }));
      }
      case 'album': {
        const a = ctx.albumForUpload?.(req, Number(req.body.to_album));
        if (!a) return res.redirect(withNote(back, { e: 'nothing' }));
        const n = ctx.addToAlbum(req, a, files.map((f) => f.id));
        return res.redirect(withNote(back, { ok: 'albumed', n, album: a.id }));
      }
      case 'unalbum': case 'cover': {
        const n = ctx.albumBulk?.(req, Number(req.body.album_id), action, files.map((f) => f.id)) || 0;
        return res.redirect(`/albums/${Number(req.body.album_id)}?ok=${action === 'cover' ? 'cover' : 'removed'}&n=${n}`);
      }
      case 'unlocate': {
        for (const f of mineFiles) { ctx.photos?.stripLocation(f); q('UPDATE files SET lat = NULL, lng = NULL WHERE id = ?').run(f.id); done++; }
        return res.redirect(withNote(back, { ok: 'unlocated', n: done, s: files.length - mineFiles.length }));
      }
      case 'caption': {
        const caption = String(req.body.caption || '').trim().slice(0, 300);
        tx(() => { for (const f of mineFiles) { q('UPDATE files SET caption = ? WHERE id = ?').run(caption, f.id); done++; } });
        return res.redirect(withNote(back, { ok: 'captioned', n: done, s: (files.length - mineFiles.length) + folders.length }));
      }
      default: return res.redirect(back);
    }
  });

  // ---------- zip downloads: picked files, or a whole folder ----------
  const zipSafe = (s) => String(s || 'file').replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').replace(/^\.+/, '_').slice(0, 180) || 'file';
  // small: photos go in as smaller copies (made when needed), which is much quicker on a phone.
  function zipEntries(fileRows, folderIds, { small = false } = {}) {
    const entries = []; const used = new Set(); let skippedPrivate = 0;
    const add = (f, dir) => {
      if (f.is_private) { skippedPrivate++; return; }
      const base = zipSafe(f.original_name); const dot = base.lastIndexOf('.');
      let name = dir ? `${dir}/${base}` : base; let n = 2;
      while (used.has(name.toLowerCase())) name = `${dir ? `${dir}/` : ''}${dot > 0 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`}`, n++;
      if (small && ctx.photos?.canResize(f)) name = name.replace(/\.[^./]+$/, '') + '.jpg';
      while (used.has(name.toLowerCase())) name = name.replace(/(\.[^./]+)?$/, (ext) => ` (${n++})${ext || ''}`);
      used.add(name.toLowerCase());
      const e = { name, path: path.join(UPLOAD_DIR, f.stored_name), at: f.taken_at || f.created_at, size: f.size };
      if (small && ctx.photos?.canResize(f)) { e.getPath = () => ctx.photos.sized(f, 'web'); e.size = Math.min(f.size, 1.5 * 1024 * 1024); }
      entries.push(e);
    };
    for (const f of fileRows) add(f, '');
    for (const fid of folderIds) {
      const top = getFolder(fid); if (!top) continue;
      const rootDepth = folderChain(fid).length - 1;
      for (const id of subtreeIds(fid)) {
        const dir = folderChain(id).slice(rootDepth).map((x) => zipSafe(x.name)).join('/');
        for (const f of q('SELECT * FROM files WHERE folder_id = ? ORDER BY created_at, id').all(id)) add(f, dir);
      }
    }
    return { entries, skippedPrivate };
  }
  function sendZip(req, res, { entries, skippedPrivate }, name) {
    const sum = entries.reduce((a, e) => a + e.size, 0);
    const back = '<p><a href="javascript:history.back()">← Back</a></p>';
    if (!entries.length) return res.status(400).send(page(req, { title: 'Nothing to download', active: 'media', body: `<h1>Nothing to download</h1><p class="muted">${skippedPrivate ? 'Private (🔒) files are left out of zip downloads; open each one with its password instead.' : 'There are no files in that.'}</p>${back}` }));
    if (sum > ZIP_MAX || entries.length > 65000) return res.status(400).send(page(req, { title: 'Too big', active: 'media', body: `<h1>That is too much for one download</h1><p class="muted">It comes to ${bytes(sum)}; one zip can hold up to ${bytes(ZIP_MAX)}. Pick fewer things, or download a folder at a time.</p>${back}` }));
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Cache-Control', 'private, no-store');
    if (skippedPrivate) res.setHeader('X-Skipped-Private', String(skippedPrivate));
    let gone = false; res.on('close', () => { gone = true; });
    writeZip(res, entries, () => gone).catch((e) => { console.error('zip failed:', e.message); res.destroy(); });
  }
  // Picked files also bring the clip behind a Live Photo.
  const withClips = (rows) => { const ids = new Set(rows.map((f) => f.id)); return [...rows, ...rows.flatMap((f) => q('SELECT * FROM files WHERE live_of = ?').all(f.id)).filter((c) => !ids.has(c.id))]; };
  app.get('/media/zip', (req, res) => {
    const ids = idList(req.query.ids); const fids = idList(req.query.fids);
    const files = ids.length ? q(`SELECT * FROM files WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, id`).all(...ids) : [];
    const stamp = new Date().toISOString().slice(0, 10);
    const small = req.query.size === 'web';
    sendZip(req, res, zipEntries(withClips(files), fids, { small }), `${SITE_ZIP_NAME} ${stamp}${small ? ' (smaller)' : ''}.zip`);
  });
  app.get('/media/folders/:id(\\d+)/zip', (req, res) => {
    const f = getFolder(req.params.id);
    if (!f) return res.redirect('/media?e=gone');
    const small = req.query.size === 'web';
    sendZip(req, res, zipEntries([], [f.id], { small }), `${zipSafe(f.name)}${small ? ' (smaller)' : ''}.zip`);
  });
  // For albums and guest links.
  function sendZipOf(req, res, files, name, { small = false } = {}) {
    sendZip(req, res, zipEntries(withClips(files), [], { small }), `${zipSafe(name.replace(/\.zip$/, ''))}${small ? ' (smaller)' : ''}.zip`);
  }

  app.post('/media/upload', withPrivateUpload('files'), (req, res) => {
    const files = req.files || [];
    const album = ctx.albumForUpload?.(req, Number(req.body.album_id) || 0) || null;
    const done = (id) => res.redirect(album ? `/albums/${album.id}` : id ? `/media?folder=${id}` : '/media');
    let folderId = album ? ctx.albumFolder(album, req.user.id) : Number(req.body.folder_id) || null;
    if (folderId && !getFolder(folderId)) folderId = null;
    const nf = cleanFolderName(req.body.new_folder);
    const drop = () => files.forEach((f) => fs.rmSync(f.path, { force: true }));
    if (nf) {
      try { folderId = ensureFolder(folderId, nf, req.user.id).id; } catch (e) {
        drop();
        return res.status(400).send(PROBLEMS[e.message] || 'That folder could not be made.');
      }
    }
    if (!files.length) return done(folderId);
    // "Upload a whole folder": each file says which folder inside the upload it came from (e.g. "Trip/Day 1").
    // Those folders are made inside the chosen folder, so the structure is kept.
    let paths = [];
    try { paths = JSON.parse(String(req.body.relpaths || '[]')); } catch { paths = []; }
    let folderFor = null;
    if (Array.isArray(paths) && paths.length === files.length && paths.some((p) => String(p || '').includes('/'))) {
      const made = new Map();
      try {
        const ids = paths.map((p) => {
          const parts = String(p || '').split('/').slice(0, -1).map(cleanFolderName).filter(Boolean).slice(0, MAX_DEPTH);
          let at = folderId;
          for (const part of parts) {
            const key = `${at || 0}/${part.toLowerCase()}`;
            if (!made.has(key)) made.set(key, ensureFolder(at, part, req.user.id).id);
            at = made.get(key);
          }
          return at;
        });
        folderFor = (i) => ids[i];
      } catch (e) {
        drop();
        return res.status(400).send(PROBLEMS[e.message] || 'Those folders could not be made.');
      }
    }
    let extras = [];
    try { extras = JSON.parse(String(req.body.clientmeta || '[]')); } catch { extras = []; }
    const photo = { strip: req.body.has_options === '1' ? req.body.strip_location === '1' : true, map: req.body.add_to_map === '1', extras: Array.isArray(extras) ? extras : [] };
    const ids = saveFiles(req, { caption: String(req.body.caption || '').trim().slice(0, 300), folderId, folderFor, via: album ? 'album' : 'files', photo });
    if (album) ctx.addToAlbum(req, album, ids);
    // Big uploads come in several parts (batch=more on all but the last). Only the last part tells people,
    // so a 200-photo upload is one alert. Never with file names, and private files are not announced at all.
    const publicCount = ids.length ? q(`SELECT COUNT(*) AS n FROM files WHERE is_private = 0 AND id IN (${ids.map(() => '?').join(',')})`).get(...ids).n : 0;
    const earlier = Math.min(Math.max(0, Number(req.body.earlier_public) || 0), 100000);
    if (req.body.batch !== 'more') {
      try { ctx.onUploaded?.({ user: req.user, count: publicCount + earlier, folderId, folder: folderLabel(folderId) }); } catch (e) { console.error('upload alert failed:', e.message); }
    }
    done(folderId);
  });

  // ---------- folder actions ----------
  const cleanIcon = (s) => String(s || '').replace(/[\u0000-\u001f\u007f<>&"']/g, '').trim().slice(0, 8);
  app.post('/media/folders', (req, res) => {
    const parent = Number(req.body.parent_id) || null;
    const name = cleanFolderName(req.body.name);
    const back = (e) => res.redirect(`/media${qs({ folder: parent || '', e })}`);
    if (parent && !getFolder(parent)) return res.redirect('/media?e=gone');
    if (!name) return back('name');
    if (q('SELECT 1 FROM folders WHERE COALESCE(parent_id, 0) = ? AND name = ?').get(parent || 0, name)) return back('exists');
    try {
      const f = ensureFolder(parent, name, req.user.id);
      const icon = cleanIcon(req.body.icon);
      if (icon) q('UPDATE folders SET icon = ? WHERE id = ?').run(icon, f.id);
      res.redirect(`/media?folder=${f.id}`);
    } catch (e) { back(e.message); }
  });
  const folderEditor = (req) => {
    const f = getFolder(req.params.id);
    return canEditFolder(req, f) ? f : null;
  };
  app.post('/media/folders/:id/rename', (req, res) => {
    const f = folderEditor(req);
    if (!f) return res.status(403).send('Only the person who made a folder (or the admin) can rename it.');
    const name = cleanFolderName(req.body.name);
    if (!name) return res.redirect(`/media${qs({ folder: f.id, e: 'name' })}`);
    try { q('UPDATE folders SET name = ? WHERE id = ?').run(name, f.id); } catch { return res.redirect(`/media${qs({ folder: f.id, e: 'exists' })}`); }
    audit(req.user.id, 'folder_rename', f.id, { from: f.name, to: name });
    res.redirect(`/media?folder=${f.id}`);
  });
  // Folder settings: name, emoji, one line about it, where it lives, and the cover picture.
  app.post('/media/folders/:id/edit', (req, res) => {
    const f = folderEditor(req);
    if (!f || f.kind) return res.status(403).send('Only the person who made a folder (or the admin) can change it, and the built-in folders stay as they are.');
    const back = (e) => res.redirect(`/media${qs({ folder: f.id, e })}`);
    const name = cleanFolderName(req.body.name);
    if (!name) return back('name');
    const parentIn = req.body.parent_id === undefined ? f.parent_id : (Number(req.body.parent_id) || null);
    const p = moveFolder(req.user.id, f, parentIn);
    if (p) return back(p);
    if (name !== f.name) {
      try { q('UPDATE folders SET name = ? WHERE id = ?').run(name, f.id); } catch { return back('exists'); }
      audit(req.user.id, 'folder_rename', f.id, { from: f.name, to: name });
    }
    q('UPDATE folders SET icon = ?, description = ? WHERE id = ?').run(cleanIcon(req.body.icon), String(req.body.description || '').replace(/\s+/g, ' ').trim().slice(0, 160), f.id);
    if (req.body.clear_cover === '1') q('UPDATE folders SET cover_id = NULL WHERE id = ?').run(f.id);
    res.redirect(`/media${qs({ folder: f.id, ok: 'folder' })}`);
  });
  app.post('/media/folders/:id/move', (req, res) => {
    const f = folderEditor(req);
    if (!f) return res.status(403).send('Only the person who made a folder (or the admin) can move it.');
    const p = moveFolder(req.user.id, f, Number(req.body.parent_id) || null);
    res.redirect(`/media${qs({ folder: f.id, e: p, ok: p ? '' : 'moved' })}`);
  });
  app.post('/media/folders/:id/delete', (req, res) => {
    const f = folderEditor(req);
    if (!f || f.kind) return res.status(403).send('Only the person who made a folder (or the admin) can delete it, and the built-in folders stay.');
    const p = deleteFolder(req, f, req.body.everything === '1');
    if (p) return res.redirect(`/media${qs({ folder: f.id, e: p })}`);
    res.redirect(f.parent_id && getFolder(f.parent_id) ? `/media?folder=${f.parent_id}` : '/media');
  });

  // ---------- one file ----------
  const loadFile = (id) => q(`SELECT f.*, u.display_name AS uploader, u.id AS uploader_id, (SELECT v.id FROM files v WHERE v.live_of = f.id LIMIT 1) AS live_id
                               FROM files f JOIN users u ON u.id = f.user_id WHERE f.id = ?`).get(Number(id));
  const fmtSec = (s) => { s = Math.round(Number(s) || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const isFav = (uid, fid) => !!q('SELECT 1 FROM file_favs WHERE user_id = ? AND file_id = ?').get(uid, fid);

  function commentsHtml(req, f) {
    const list = q('SELECT c.*, u.display_name AS author FROM file_comments c JOIN users u ON u.id = c.user_id WHERE c.file_id = ? ORDER BY c.id').all(f.id);
    const resolve = ctx.mentions ? ctx.mentions.resolver() : () => null;
    return `<section class="card comments" id="comments">
      <h2>Comments${list.length ? ` (${list.length})` : ''}</h2>
      ${list.length ? `<ul class="comment-list">${list.map((c) => `
        <li id="c${c.id}">${avatar(c.author, 'sm')}<div class="grow"><div class="comment-head"><b>${nameTag(c.author)}</b> <span class="muted small">${when(c.created_at)}</span>
          ${canDelete(req, c.user_id) ? `<form method="post" action="/media/comments/${c.id}/delete" class="push" data-confirm="Delete this comment?">${csrfField(req)}<button class="link danger small">Delete</button></form>` : ''}</div>
          <div class="comment-body">${richWithMentions(c.body, resolve, esc, { meId: req.user.id })}</div></div></li>`).join('')}</ul>` : '<p class="muted">No comments yet. Say something nice!</p>'}
      <form method="post" action="/media/${f.id}/comments" class="stack">${csrfField(req)}
        <textarea name="body" rows="2" maxlength="2000" required placeholder="Write a comment… (type @ to mention someone)" data-mentions aria-label="Write a comment"></textarea>
        <div><button class="btn small primary">Comment</button></div>
      </form>
    </section>
    <script src="/static/js/mention-pop.js" defer></script>`;
  }

  function filePage(req, f, key, { error = '', ok = '' } = {}) {
    const locked = f.is_private && !key;
    const src = (dl) => (f.is_private ? privUrl(f, dl) : fileUrl(f, dl));
    const owner = f.user_id === req.user.id;
    const prev = q('SELECT id FROM files WHERE folder_id IS ? AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at ASC, id ASC LIMIT 1').get(f.folder_id, f.created_at, f.created_at, f.id);
    const next = q('SELECT id FROM files WHERE folder_id IS ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT 1').get(f.folder_id, f.created_at, f.created_at, f.id);
    const pos = q('SELECT COUNT(*) AS n FROM files WHERE folder_id IS ? AND (created_at > ? OR (created_at = ? AND id >= ?))').get(f.folder_id, f.created_at, f.created_at, f.id).n;
    const inFolder = q('SELECT COUNT(*) AS n FROM files WHERE folder_id IS ?').get(f.folder_id).n;
    const post = f.post_id ? q('SELECT thread_id FROM posts WHERE id = ?').get(f.post_id) : null;
    const cur = getFolder(f.folder_id);
    const fav = isFav(req.user.id, f.id);
    const mine = canDelete(req, f.user_id);
    let viewer;
    if (locked) {
      viewer = `<div class="lock-panel"><div class="icon big">🔒</div><h2>This file is password protected</h2>
        <form method="post" action="/media/${f.id}/unlock" class="stack narrow">${csrfField(req)}
          <label>Password<input type="password" name="password" required autocomplete="off" autofocus></label>
          <button class="btn primary">Unlock</button></form>
        <p class="muted small">${owner ? 'You set this password.' : `${esc(f.uploader)} chose the password: ask them for it.`} Nobody can reset it, not even the admin.</p></div>`;
    } else if (f.kind === 'photo') {
      const shown = f.is_private ? src() : (ctx.photos ? ctx.photos.webUrl(f) : src());
      const clip = f.is_private ? '' : f.live_id ? `/f/${f.live_id}` : f.motion_at ? `/m/${f.id}` : '';
      viewer = `<div class="photo-stage"><a href="${src()}" target="_blank" rel="noopener" title="Open full size"><img src="${shown}" alt="${esc(f.caption || f.original_name)}" id="main-photo"></a>${clip ? `<video class="live-clip" src="${clip}" playsinline muted preload="none" hidden></video><button type="button" class="live-btn" data-live-play title="Press and hold to play">◉ LIVE</button>` : ''}</div>`;
    } else if (f.kind === 'video') viewer = `<video src="${src()}" controls playsinline preload="metadata" id="main-video"${f.trim_start || f.trim_end ? ` data-trim="${Number(f.trim_start) || 0},${Number(f.trim_end) || 0}"` : ''}></video>`;
    else if (f.kind === 'audio') viewer = `<div class="icon big">🎵</div><audio src="${src()}" controls></audio>`;
    else if (f.mime === 'application/pdf' && !f.is_private) viewer = `<div class="icon big">📄</div><p>${esc(f.original_name)}</p><p><a class="btn small" href="${src()}" target="_blank" rel="noopener">Open the PDF</a></p>`;
    else viewer = `<div class="icon big">📄</div><p>${esc(f.original_name)}</p>`;

    const canCover = !f.is_private && f.kind === 'photo' && cur && !cur.kind && canEditFolder(req, cur);
    // Less-used actions live under "More options" so the photo page is not a wall of buttons.
    const moreHtml = [
      `${canCover ? `<form method="post" action="/media/${f.id}/cover">${csrfField(req)}<button class="btn small"${cur.cover_id === f.id ? ' disabled' : ''}>${cur.cover_id === f.id ? '🖼 This is the folder cover' : '🖼 Use as folder cover'}</button></form>` : ''}`,
      `${mine ? `<details class="manage"><summary class="btn small">✎ Rename or change caption</summary>
          <form method="post" action="/media/${f.id}/edit" class="stack menu inline">${csrfField(req)}
            <label>Name<input name="name" required maxlength="200" value="${esc(f.original_name)}"></label>
            <label>Caption<input name="caption" maxlength="300" value="${esc(f.caption)}" placeholder="What's happening here?"></label>
            <div><button class="btn small primary">Save</button></div></form></details>
          <details class="manage"><summary class="btn small">📂 Move to another folder</summary>
          <form method="post" action="/media/${f.id}/move" class="row menu inline">${csrfField(req)}<select name="folder_id" aria-label="Move to folder">${folderOptions(f.folder_id)}</select><button class="btn small">Move</button></form></details>` : ''}`,
      `${!f.is_private && ['photo', 'video'].includes(f.kind) ? `<div class="row file-more">
          ${ctx.albumOptions && ctx.albumOptions(req) ? `<form method="post" action="/media/bulk" class="row">${csrfField(req)}<input type="hidden" name="back" value="/media/${f.id}"><input type="hidden" name="ids" value="${f.id}"><select name="to_album" aria-label="Album">${ctx.albumOptions(req)}</select><button class="btn small" name="action" value="album">➕ Add to album</button></form>` : ''}
          ${mine ? (f.lat != null ? `<form method="post" action="/media/${f.id}/map">${csrfField(req)}<button class="btn small" title="Take it off the family map">🗺️ Take off the map</button></form>` : !f.loc_clean ? `<form method="post" action="/media/${f.id}/map">${csrfField(req)}<input type="hidden" name="on" value="1"><button class="btn small" title="Uses the location inside the file, rounded to about 1 km">🗺️ Put on the map</button></form>` : '') : ''}
          ${mine && !f.loc_clean ? `<form method="post" action="/media/${f.id}/unlocate" data-confirm="Remove the GPS location from inside this file? The picture itself does not change.">${csrfField(req)}<button class="btn small">📍 Remove location from the file</button></form>` : ''}
          ${f.kind === 'photo' ? `<form method="post" action="/media/${f.id}/profile" class="row">${csrfField(req)}<select name="as" aria-label="Where on my profile"><option value="header">as my profile header</option><option value="back">as my profile background</option></select><button class="btn small">🧑 Use on my profile</button></form>` : ''}
          ${req.user.is_admin === 1 ? `<form method="post" action="/media/${f.id}/potw">${csrfField(req)}<button class="btn small" title="Choose this as this week's photo of the week">👑 Photo of the week</button></form>` : ''}
        </div>` : ''}`,
    ].map((x) => x.trim()).filter(Boolean).join('\n');
    return page(req, {
      title: f.caption || f.original_name, active: 'media', body: `
    <div class="viewer-nav">
      <a href="/media${cur ? `?folder=${cur.id}` : ''}" class="muted">← ${cur ? esc(cur.name) : 'All files'}</a>
      <span class="row">${inFolder > 1 ? `<span class="muted small">${pos} of ${inFolder}</span>` : ''}${prev ? `<a href="/media/${prev.id}" class="btn small" data-nav="prev" title="Newer (← key)">‹ Newer</a>` : ''} ${next ? `<a href="/media/${next.id}" class="btn small" data-nav="next" title="Older (→ key)">Older ›</a>` : ''}</span>
    </div>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
    <figure class="viewer card" data-swipe>${viewer}
      <figcaption>
        ${f.caption ? `<p class="caption">${linkify(f.caption)}</p>` : ''}
        <div class="row file-quick">
          <form method="post" action="/media/${f.id}/fav" data-fav>${csrfField(req)}<button class="btn small fav-btn${fav ? ' on' : ''}" aria-pressed="${fav}">${fav ? '★ Favorite' : '☆ Favorite'}</button></form>
          ${reactionBar(`/media/${f.id}/react`, reactionSummary(q, 'file', f.id, req.user.id), csrfField(req))}
          <button type="button" class="btn small" data-share="/media/${f.id}" data-share-title="${esc(f.caption || f.original_name)}">🔗 Share link</button>
        </div>
        <dl class="facts">
          <dt>Uploaded by</dt><dd><a href="/family/${f.uploader_id}">${avatar(f.uploader, 'sm')} ${nameTag(f.uploader)}</a></dd>
          ${f.taken_at ? `<dt>Taken</dt><dd>${fullTime(f.taken_at)}</dd>` : ''}
          <dt>Uploaded</dt><dd>${fullTime(f.created_at)} <span class="muted">(${when(f.created_at)})</span></dd>
          ${f.lat != null ? '<dt>Place</dt><dd><a href="/media/map">🗺️ On the family map</a></dd>' : ''}
          ${f.trim_start || f.trim_end ? `<dt>Trimmed</dt><dd>Plays ${fmtSec(f.trim_start || 0)} to ${f.trim_end ? fmtSec(f.trim_end) : 'the end'} <span class="muted">(the full video is still there to download)</span></dd>` : ''}
          ${f.edited_at && f.original_stored ? '<dt>Edited</dt><dd>Yes <span class="muted">(the original is kept)</span></dd>' : ''}
          <dt>Folder</dt><dd>${cur ? `<a href="/media?folder=${cur.id}">${esc(folderLabel(cur.id))}</a>` : '<a href="/media">Unsorted</a>'}</dd>
          <dt>File</dt><dd>${esc(f.original_name)} · ${bytes(f.size)} · <span class="muted">${esc(f.mime)}</span><span class="muted" data-dims></span></dd>
          <dt>Access</dt><dd>${f.is_private ? '🔒 Password protected' : 'Anyone in the family'}</dd>
          ${post ? `<dt>From</dt><dd><a href="/forum/${post.thread_id}">a forum post</a></dd>` : ''}
        </dl>
        ${locked ? '' : `<div class="row"><a class="btn" href="${src(true)}">⬇ ${f.kind === 'photo' && !f.is_private && ctx.photos?.canResize(f) ? `Original (${bytes(f.size)})` : 'Download'}</a>
          ${f.kind === 'photo' && !f.is_private && ctx.photos?.canResize(f) ? `<a class="btn" href="/f/${f.id}?size=web&amp;dl=1">⬇ Smaller copy</a>` : ''}
          ${mine && f.kind === 'photo' && !f.is_private && /^image\/(jpeg|png|webp)$/.test(f.mime) ? `<button type="button" class="btn" data-photo-editor="/f/${f.id}" data-save="/media/${f.id}/edited" data-mime="${esc(f.mime)}">🎨 Edit photo</button>` : ''}
          ${mine && f.original_stored ? `<form method="post" action="/media/${f.id}/revert" data-confirm="Undo every edit and go back to the original photo?">${csrfField(req)}<button class="btn">↺ Undo all edits</button></form>` : ''}
          ${mine && f.kind === 'video' && !f.is_private ? '<button type="button" class="btn" data-toggle="#trim-panel">✂️ Trim</button>' : ''}
          ${ctx.watchButton ? ctx.watchButton(req, f) : ''}
          ${f.is_private ? `<form method="post" action="/media/${f.id}/lock">${csrfField(req)}<button class="btn">Lock it again</button></form>` : ''}
          ${mine ? `<form method="post" action="/media/${f.id}/delete" data-confirm="Delete this for everyone?${f.is_private ? ' A private file cannot be recovered.' : ''}">${csrfField(req)}<button class="btn danger">Delete</button></form>` : ''}</div>`}
        ${locked && mine ? `<div class="row"><form method="post" action="/media/${f.id}/delete" data-confirm="Delete this private file for everyone? It cannot be recovered.">${csrfField(req)}<button class="btn danger">Delete</button></form></div>` : ''}
        ${mine && f.kind === 'video' && !f.is_private ? `<form id="trim-panel" method="post" action="/media/${f.id}/trim" class="stack trim-panel" hidden data-trim-editor>${csrfField(req)}
          <p class="muted small">Pick the part to keep. Only that part plays on the site (and in slideshows); the full video stays downloadable.</p>
          <div class="trim-row"><label>Start <output data-out="start">0:00</output><input type="range" name="start" aria-label="Trim start" min="0" step="0.1" value="${Number(f.trim_start) || 0}"></label>
          <button type="button" class="btn small" data-trim-set="start">Start at current spot</button></div>
          <div class="trim-row"><label>End <output data-out="end">end</output><input type="range" name="end" aria-label="Trim end" min="0" step="0.1" value="${Number(f.trim_end) || 0}"></label>
          <button type="button" class="btn small" data-trim-set="end">End at current spot</button></div>
          <div class="row"><button type="button" class="btn small" data-trim-preview>▶ Preview</button><button class="btn small primary">Save trim</button>${f.trim_start || f.trim_end ? '<button class="btn small" name="clear" value="1">Play the whole video again</button>' : ''}</div>
        </form>` : ''}
        ${moreHtml ? `<details class="more-actions"${req.query.more ? ' open' : ''}><summary class="btn small">⋯ More options</summary><div class="more-body">${moreHtml}</div></details>` : ''}
        ${f.is_private && owner ? `<details class="manage"><summary class="btn small">Change this file's password</summary>
          <form method="post" action="/media/${f.id}/password" class="stack menu inline">${csrfField(req)}
            <label>Current password<input type="password" name="current" required autocomplete="off"></label>
            <label>New password<input type="password" name="password" required minlength="8" maxlength="200" autocomplete="new-password"></label>
            <label>New password again<input type="password" name="confirm" required minlength="8" maxlength="200" autocomplete="new-password"></label>
            <div><button class="btn small primary">Change password</button></div></form></details>` : ''}
      </figcaption>
    </figure>
    ${commentsHtml(req, f)}
    <script src="/static/js/media.js" defer></script>`,
    });
  }

  app.get('/media/:id(\\d+)', (req, res) => {
    const f = loadFile(req.params.id);
    if (!f) return res.status(404).send(page(req, { title: 'Not found', body: '<p>That file is gone. <a href="/media">Back</a></p>' }));
    const ok = {
      pw: 'Password changed. Anyone who had it open will need to type the new one.', saved: 'Saved.', cover: 'This is now the folder cover.', moved: 'Moved.',
      edited: 'Edit saved. “Undo all edits” brings the original back.', reverted: 'Back to the original.', trimmed: 'Trim saved.', shorttrim: 'That trim is too short: keep at least half a second.',
      mapped: 'It is on the family map now (rounded to about 1 km).', unmapped: 'Taken off the family map.', noloc: 'This file has no location inside it (or it was already removed), so it cannot go on the map.',
      unlocated: 'The location is out of the file.', potw: 'Chosen as this week’s photo of the week.', albumed: 'Added to the album.',
    }[req.query.ok] || '';
    try { ctx.onFileViewed?.(req.user, f.id); } catch (e) { console.error('file alert clear failed:', e.message); }
    res.send(filePage(req, f, f.is_private ? cf.granted(req.user.id, f.id) : null, { ok }));
  });

  // Rename and caption (the uploader or the admin). A name without an extension keeps the old one.
  app.post('/media/:id(\\d+)/edit', (req, res) => {
    const f = loadFile(req.params.id);
    if (!f || !canDelete(req, f.user_id)) return res.status(403).send('You can only change things you uploaded.');
    let name = String(req.body.name || '').replace(/[\u0000-\u001f\u007f\\/]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    const oldExt = /\.[A-Za-z0-9]{1,8}$/.exec(f.original_name)?.[0] || '';
    if (!name) name = f.original_name;
    if (oldExt && !/\.[A-Za-z0-9]{1,8}$/.test(name)) name = `${name}${oldExt}`.slice(0, 200);
    const caption = String(req.body.caption ?? f.caption).trim().slice(0, 300);
    q('UPDATE files SET original_name = ?, caption = ? WHERE id = ?').run(name, caption, f.id);
    if (name !== f.original_name) audit(req.user.id, 'file_rename', f.id, { name, from: f.original_name });
    res.redirect(`/media/${f.id}?ok=saved`);
  });

  // Favorites are just for you. Answers with JSON when the page asks for it, otherwise goes back to the file.
  app.post('/media/:id(\\d+)/fav', (req, res) => {
    const f = q('SELECT id FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f) return res.status(404).send('Not found');
    const on = !isFav(req.user.id, f.id);
    if (on) q('INSERT OR IGNORE INTO file_favs (user_id, file_id, created_at) VALUES (?,?,?)').run(req.user.id, f.id, now());
    else q('DELETE FROM file_favs WHERE user_id = ? AND file_id = ?').run(req.user.id, f.id);
    if (req.accepts(['html', 'json']) === 'json') return res.json({ fav: on });
    res.redirect(`/media/${f.id}`);
  });

  app.post('/media/:id(\\d+)/react', (req, res) => {
    const f = q('SELECT id, user_id, kind, original_name, caption, is_private FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f) return res.status(404).send('Not found');
    const emoji = String(req.body.emoji || '');
    const before = q('SELECT 1 FROM file_reactions WHERE file_id = ? AND user_id = ? AND emoji = ?').get(f.id, req.user.id, emoji);
    const list = toggleReaction(q, 'file', f.id, req.user.id, emoji, now());
    if (!before && REACTIONS.includes(emoji)) { try { ctx.onFileReaction?.({ user: req.user, file: f, emoji }); } catch (e) { console.error('reaction alert failed:', e.message); } }
    if (req.accepts(['html', 'json']) === 'json') return res.json({ reactions: list });
    res.redirect(`/media/${f.id}`);
  });

  app.post('/media/:id(\\d+)/comments', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f) return res.status(404).send('Not found');
    const body = String(req.body.body || '').trim().slice(0, 2000);
    if (!body) return res.redirect(`/media/${f.id}#comments`);
    const id = Number(q('INSERT INTO file_comments (file_id, user_id, body, created_at) VALUES (?,?,?,?)').run(f.id, req.user.id, body, now()).lastInsertRowid);
    try { ctx.onFileComment?.({ user: req.user, file: f, body, commentId: id }); } catch (e) { console.error('comment alert failed:', e.message); }
    res.redirect(`/media/${f.id}#c${id}`);
  });
  app.post('/media/comments/:cid(\\d+)/delete', (req, res) => {
    const c = q('SELECT * FROM file_comments WHERE id = ?').get(Number(req.params.cid));
    if (!c || !canDelete(req, c.user_id)) return res.status(403).send('You can only delete your own comments.');
    q('DELETE FROM file_comments WHERE id = ?').run(c.id);
    res.redirect(`/media/${c.file_id}#comments`);
  });

  app.post('/media/:id(\\d+)/cover', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    const cur = f && getFolder(f.folder_id);
    if (!f || !cur || cur.kind || f.is_private || f.kind !== 'photo' || !canEditFolder(req, cur)) return res.status(403).send('Only the person who made the folder (or the admin) can choose its cover, and it has to be a photo that is not private.');
    q('UPDATE folders SET cover_id = ? WHERE id = ?').run(f.id, cur.id);
    res.redirect(`/media/${f.id}?ok=cover`);
  });

  app.post('/media/:id/unlock', async (req, res) => {
    const f = loadFile(req.params.id);
    if (!f) return res.status(404).send('Not found');
    if (!f.is_private) return res.redirect(`/media/${f.id}`);
    const k1 = `unlock:${req.user.id}:${f.id}`; const k2 = `unlock-user:${req.user.id}`;
    if (tooManyTries(k1, k2)) return res.status(429).send(filePage(req, f, null, { error: 'Too many wrong passwords. Please wait 15 minutes and try again.' }));
    const key = await cf.openFileKey(f.enc_meta, String(req.body.password || ''));
    if (!key) {
      recordFail(k1, k2);
      audit(req.user.id, 'private_unlock_failed', f.id, { name: f.original_name });
      return res.status(401).send(filePage(req, f, null, { error: 'That password is not right.' }));
    }
    cf.grant(req.user.id, f.id, key);
    audit(req.user.id, 'private_unlock', f.id, { name: f.original_name });
    res.redirect(`/media/${f.id}`);
  });
  app.post('/media/:id/lock', (req, res) => { cf.revoke(req.user.id, Number(req.params.id)); res.redirect(`/media/${Number(req.params.id)}`); });

  app.post('/media/:id/password', async (req, res) => {
    const f = loadFile(req.params.id);
    if (!f || !f.is_private || f.user_id !== req.user.id) return res.status(403).send('Only the person who uploaded a private file can change its password.');
    const pw = String(req.body.password || '');
    if (pw.length < 8 || pw.length > 200) return res.status(400).send(filePage(req, f, cf.granted(req.user.id, f.id), { error: 'The new password needs at least 8 characters.' }));
    if (pw !== String(req.body.confirm || '')) return res.status(400).send(filePage(req, f, cf.granted(req.user.id, f.id), { error: 'The two new passwords do not match.' }));
    const k1 = `unlock:${req.user.id}:${f.id}`;
    if (tooManyTries(k1)) return res.status(429).send(filePage(req, f, null, { error: 'Too many wrong passwords. Please wait 15 minutes and try again.' }));
    const meta = await cf.changePassword(f.enc_meta, String(req.body.current || ''), pw);
    if (!meta) { recordFail(k1); return res.status(401).send(filePage(req, f, cf.granted(req.user.id, f.id), { error: 'The current password is not right.' })); }
    q('UPDATE files SET enc_meta = ? WHERE id = ?').run(meta, f.id);
    cf.revokeFile(f.id);
    audit(req.user.id, 'private_password_change', f.id, { name: f.original_name });
    res.redirect(`/media/${f.id}?ok=pw`);
  });

  app.post('/media/:id/move', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || !canDelete(req, f.user_id)) return res.status(403).send('You can only move things you uploaded.');
    let to = Number(req.body.folder_id) || null;
    if (to && !getFolder(to)) to = null;
    q('UPDATE files SET folder_id = ? WHERE id = ?').run(to, f.id);
    audit(req.user.id, 'file_move', f.id, { name: f.original_name, from: folderLabel(f.folder_id), to: folderLabel(to) });
    res.redirect(`/media/${f.id}?ok=moved`);
  });

  app.post('/media/:id/delete', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || !canDelete(req, f.user_id)) return res.status(403).send('You can only delete things you uploaded.');
    deleteFileRow(f, req.user.id);
    res.redirect(f.folder_id && getFolder(f.folder_id) ? `/media?folder=${f.folder_id}` : '/media');
  });

  // ---------- admin: who uploaded what, and when ----------
  const ACTIONS = {
    upload: 'Uploaded', file_delete: 'Deleted a file', file_move: 'Moved a file', file_rename: 'Renamed a file', folder_create: 'Made a folder', folder_rename: 'Renamed a folder', folder_move: 'Moved a folder',
    folder_delete: 'Deleted a folder', private_unlock: 'Opened a private file', private_unlock_failed: 'Wrong password on a private file',
    private_password_change: 'Changed a private file password', profile_photo: 'Changed profile photo',
    board_add: 'Added a forum board', board_edit: 'Changed a forum board', board_delete: 'Deleted a forum board', board_access: 'Changed who can add boards',
    thread_pin: 'Pinned a thread', thread_unpin: 'Unpinned a thread', thread_lock: 'Locked a thread', thread_unlock: 'Unlocked a thread', thread_move: 'Moved a thread', thread_rename: 'Renamed a thread', thread_delete: 'Deleted a thread',
    sms_number_on: 'Turned on texts', sms_number_off: 'Removed phone number', sms_schedule_add: 'Scheduled a text', sms_schedule_edit: 'Changed a scheduled text', sms_schedule_pause: 'Paused a scheduled text',
    sms_schedule_resume: 'Resumed a scheduled text', sms_schedule_delete: 'Deleted a scheduled text', sms_send_now: 'Sent a text now', sms_settings: 'Changed texting settings', sms_block: 'Changed who can schedule texts',
    recipe_delete: 'Deleted a recipe', tree_edit: 'Changed the family tree',
  };
  const parse = (s) => { try { return JSON.parse(s) || {}; } catch { return {}; } };
  function describe(r) {
    const d = parse(r.detail);
    const name = d.name ? `<b>${esc(d.name)}</b>` : 'a file';
    const link = (label) => (r.target_id && q('SELECT 1 FROM files WHERE id = ?').get(r.target_id) ? `<a href="/media/${r.target_id}">${label}</a>` : label);
    switch (r.action) {
      case 'upload': return `${link(name)} (${bytes(d.size || 0)}) to <i>${esc(d.folder || 'Unsorted')}</i>${d.private ? ' 🔒 private' : ''}${d.via && d.via !== 'files' ? ` <span class="muted">via ${esc(d.via)}</span>` : ''}`;
      case 'file_delete': return `${name}${d.folder ? ` from <i>${esc(d.folder)}</i>` : ''}${d.private ? ' 🔒' : ''}${d.via ? ` <span class="muted">(${esc(d.via)})</span>` : ''}`;
      case 'file_move': return `${link(name)}: <i>${esc(d.from)}</i> → <i>${esc(d.to)}</i>`;
      case 'folder_create': return `<i>${esc(d.name)}</i>${d.in && d.in !== 'Unsorted' ? ` inside <i>${esc(d.in)}</i>` : ''}`;
      case 'folder_rename': return `<i>${esc(d.from)}</i> → <i>${esc(d.to)}</i>`;
      case 'folder_delete': return `<i>${esc(d.name)}</i>${d.everything ? ` <span class="warn">and the ${Number(d.files) || 0} file${d.files === 1 ? '' : 's'} in it</span>` : ''}`;
      case 'folder_move': return `<i>${esc(d.name)}</i>: <i>${esc(d.from)}</i> → <i>${esc(d.to)}</i>`;
      case 'file_rename': return `<i>${esc(d.from)}</i> → ${link(name)}`;
      case 'thread_pin': case 'thread_unpin': case 'thread_lock': case 'thread_unlock': case 'thread_delete': return `<b>${esc(d.title || '')}</b>`;
      case 'thread_move': return `<b>${esc(d.title || '')}</b> → <i>${esc(d.to || '')}</i>`;
      case 'thread_rename': return `<i>${esc(d.from || '')}</i> → <b>${esc(d.title || '')}</b>`;
      case 'private_unlock': case 'private_unlock_failed': case 'private_password_change': return link(name);
      case 'profile_photo': return '';
      case 'recipe_delete': return `<b>${esc(d.title || '')}</b>`;
      case 'tree_edit': return `<a href="/family/tree/${Number(r.target_id)}">${esc(d.name || '')}</a>`;
      case 'board_add': return `<b>${esc(d.name)}</b>`;
      case 'board_edit': return d.from && d.from !== d.name ? `<i>${esc(d.from)}</i> → <b>${esc(d.name)}</b>` : `<b>${esc(d.name)}</b>`;
      case 'board_delete': return `<b>${esc(d.name)}</b>${d.moved ? ` <span class="muted">(${d.moved} thread${d.moved === 1 ? '' : 's'} moved to the main board)</span>` : ''}`;
      case 'board_access': return d.open ? 'Every member can add boards' : 'Only admins can add boards';
      case 'sms_schedule_add': case 'sms_schedule_edit': return d.repeat ? `<span class="muted">${esc({ once: 'one time', daily: 'every day', weekly: 'every week', monthly: 'every month', yearly: 'every year' }[d.repeat] || d.repeat)}</span>` : '';
      case 'sms_settings': return `texting ${d.enabled ? 'on' : 'off'}, up to ${Number(d.monthlyCap) || 0} texts a month`;
      case 'sms_block': return `<b>${esc(q('SELECT display_name FROM users WHERE id = ?').get(r.target_id)?.display_name || 'A member')}</b> ${d.blocked ? 'can no longer schedule texts' : 'can schedule texts again'}`;
      case 'sms_number_on': case 'sms_number_off': case 'sms_schedule_pause': case 'sms_schedule_resume': case 'sms_schedule_delete': case 'sms_send_now': return '';
      default: return esc(r.detail || '');
    }
  }
  function activityRows(userId, action, limit, offset) {
    const where = []; const args = [];
    if (userId) { where.push('a.user_id = ?'); args.push(userId); }
    if (action) { where.push('a.action = ?'); args.push(action); }
    return q(`SELECT a.*, u.display_name AS who FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
              ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.at DESC, a.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  }
  app.get('/admin/activity', requireAdmin, (req, res) => {
    const userId = Number(req.query.user) || 0;
    const action = ACTIONS[req.query.action] ? req.query.action : '';
    const pageNo = Math.max(1, Number(req.query.p) || 1);
    const rows = activityRows(userId, action, 101, (pageNo - 1) * 100);
    const more = rows.length > 100;
    const users = q('SELECT id, display_name FROM users ORDER BY display_name COLLATE NOCASE').all();
    const state = { user: userId || '', action };
    const per = q(`SELECT u.id, u.display_name, COUNT(f.id) AS n, MAX(f.created_at) AS last FROM users u LEFT JOIN files f ON f.user_id = u.id GROUP BY u.id ORDER BY n DESC, u.display_name COLLATE NOCASE`).all();
    res.send(page(req, {
      title: 'Activity log', active: 'admin', body: `
    <p><a href="/admin" class="muted">← Members</a></p>
    <div class="page-head"><h1>Activity log</h1><a class="btn small" href="/admin/activity.csv${qs(state)}">Download as spreadsheet (CSV)</a></div>
    <section class="card">
      <h2>Uploads per person</h2>
      <div class="table-wrap"><table class="members"><thead><tr><th>Member</th><th>Files uploaded</th><th>Last upload</th><th></th></tr></thead><tbody>
        ${per.map((u) => `<tr><td>${avatar(u.display_name, 'sm')} ${nameTag(u.display_name)}</td><td>${u.n}</td><td>${u.last ? fullTime(u.last) : '<span class="muted">never</span>'}</td><td class="actions"><a class="btn small" href="/admin/activity${qs({ user: u.id, action: 'upload' })}">See uploads</a></td></tr>`).join('')}
      </tbody></table></div>
    </section>
    <form class="card row" method="get" action="/admin/activity">
      <label class="inline">Who <select name="user"><option value="">Everyone</option>${users.map((u) => `<option value="${u.id}"${u.id === userId ? ' selected' : ''}>${esc(u.display_name)}</option>`).join('')}</select></label>
      <label class="inline">What <select name="action"><option value="">Everything</option>${Object.entries(ACTIONS).map(([k, v]) => `<option value="${k}"${k === action ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></label>
      <button class="btn small primary">Show</button>
    </form>
    <section class="card">
      <div class="table-wrap"><table class="members"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr></thead><tbody>
        ${rows.slice(0, 100).map((r) => `<tr><td class="nowrap">${fullTime(r.at)}</td><td class="nowrap">${r.who ? `${avatar(r.who, 'sm')} ${nameTag(r.who)}` : '<span class="muted">(removed)</span>'}</td><td class="${r.action === 'private_unlock_failed' ? 'warn' : ''}">${esc(ACTIONS[r.action] || r.action)}</td><td>${describe(r)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted center">Nothing logged yet.</td></tr>'}
      </tbody></table></div>
      ${(pageNo > 1 || more) ? `<div class="pager">${pageNo > 1 ? `<a class="btn small" href="/admin/activity${qs({ ...state, p: pageNo - 1 > 1 ? pageNo - 1 : '' })}">‹ Newer</a>` : '<span></span>'}<span class="muted">Page ${pageNo}</span>${more ? `<a class="btn small" href="/admin/activity${qs({ ...state, p: pageNo + 1 })}">Older ›</a>` : '<span></span>'}</div>` : ''}
    </section>`,
    }));
  });

  app.get('/admin/activity.csv', requireAdmin, (req, res) => {
    const userId = Number(req.query.user) || 0;
    const action = ACTIONS[req.query.action] ? req.query.action : '';
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
    const lines = [['When (UTC)', 'Who', 'What', 'File or folder', 'Size (bytes)', 'Folder', 'Private'].map(cell).join(',')];
    for (const r of activityRows(userId, action, 5000, 0)) {
      const d = parse(r.detail);
      lines.push([new Date(r.at).toISOString(), r.who || '', ACTIONS[r.action] || r.action, d.name || d.to || '', d.size ?? '', d.folder || d.from || '', d.private ? 'yes' : ''].map(cell).join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="smackdown-smiths-activity.csv"');
    res.send(`﻿${lines.join('\r\n')}\r\n`);
  });

  return {
    withUpload, withPrivateUpload, withChatUpload, saveFiles, deleteFileRow, fileUrl, privUrl, fileTile, attachmentsHtml, uploadInput, systemFolder, kindOf, folderOptions, getFolder, folderLabel,
    SOCIAL_COLS, uploadFormHtml, bulkBarHtml, mediaNav, canEditFolder, ensureFolder, sendZipOf,
  };
}
