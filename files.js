// The file area: folders ("categories"), uploads (normal and password-protected), the file page,
// the admin activity log, and the helpers the forum and chat reuse.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import multer from 'multer';
import { esc, when, bytes, avatar, nameTag, fullTime } from './views.js';
import * as cf from './cryptofiles.js';

const INLINE = {
  photo: /^image\/(jpeg|png|gif|webp|avif|bmp)$/,
  video: /^video\/(mp4|webm|ogg|quicktime)$/,
  audio: /^audio\/(mpeg|mp3|mp4|x-m4a|m4a|aac|ogg|wav|x-wav|wave|webm|flac)$/,
};
export function kindOf(mime) {
  for (const [k, re] of Object.entries(INLINE)) if (re.test(mime)) return k;
  return 'file';
}

const KINDS = [['', 'Everything'], ['photo', 'Photos'], ['video', 'Videos'], ['audio', 'Audio'], ['file', 'Other files']];
const SORTS = {
  new: ['Newest first', 'f.created_at DESC, f.id DESC'],
  old: ['Oldest first', 'f.created_at ASC, f.id ASC'],
  name: ['Name (A to Z)', 'f.original_name COLLATE NOCASE ASC'],
  size: ['Biggest first', 'f.size DESC'],
  who: ['Uploader', 'u.display_name COLLATE NOCASE ASC, f.created_at DESC'],
};
const PER_PAGE = 60;
const MAX_DEPTH = 6;
const PROBLEMS = {
  exists: 'A folder with that name is already there.',
  deep: `Folders can only go ${MAX_DEPTH} levels deep.`,
  name: 'Please type a folder name.',
  system: 'That folder is looked after by the site and cannot be changed.',
  gone: 'That folder no longer exists.',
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
  function saveFiles(req, { postId = null, caption = '', folderId = null, via = 'files' } = {}) {
    const ins = q('INSERT INTO files (stored_name, original_name, mime, kind, size, caption, user_id, post_id, created_at, folder_id, is_private, enc_meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    const files = req.files || (req.file ? [req.file] : []);
    const where = folderLabel(folderId);
    return files.map((f) => {
      // Browsers send file names as latin1; turn them back into proper text.
      const original = Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 200) || 'file';
      const mime = f.mimetype || 'application/octet-stream';
      const id = Number(ins.run(f.filename, original, mime, kindOf(mime), f.size, caption, req.user.id, postId, now(), folderId, f.encrypted ? 1 : 0, f.enc_meta || null).lastInsertRowid);
      audit(req.user.id, 'upload', id, { name: original, size: f.size, folder: where, private: !!f.encrypted, via });
      return id;
    });
  }

  function deleteFileRow(f, userId, via = '') {
    q('DELETE FROM files WHERE id = ?').run(f.id);
    fs.rmSync(path.join(UPLOAD_DIR, f.stored_name), { force: true });
    cf.revokeFile(f.id);
    audit(userId, 'file_delete', f.id, { name: f.original_name, size: f.size, folder: folderLabel(f.folder_id), private: !!f.is_private, via });
  }

  // ---------- small renderers (also used by the forum, home page and chat) ----------
  const fileUrl = (f, download = false) => `/f/${f.id}/${encodeURIComponent(f.original_name)}${download ? '?dl=1' : ''}`;
  const privUrl = (f, download = false) => `/p/${f.id}/${encodeURIComponent(f.original_name)}${download ? '?dl=1' : ''}`;

  function fileTile(f, { meta = false } = {}) {
    let inner;
    if (f.is_private) inner = `<div class="icon">🔒</div><div class="fname">${esc(f.original_name)}</div>`;
    else if (f.kind === 'photo') inner = `<img src="${fileUrl(f)}" alt="${esc(f.caption || f.original_name)}" loading="lazy">`;
    else if (f.kind === 'video') inner = `<video src="${fileUrl(f)}#t=0.5" preload="metadata" muted playsinline></video><span class="badge">▶ Video</span>`;
    else if (f.kind === 'audio') inner = `<div class="icon">🎵</div><div class="fname">${esc(f.original_name)}</div>`;
    else inner = `<div class="icon">📄</div><div class="fname">${esc(f.original_name)}</div>`;
    const tile = `<a class="tile tile-${f.kind}${f.is_private ? ' tile-private' : ''}" href="/media/${f.id}" title="${esc(f.original_name)}">${inner}${f.is_private && f.kind === 'photo' ? '<span class="badge">🔒 Private</span>' : ''}</a>`;
    if (!meta) return tile;
    return `<div class="tile-wrap">${tile}<div class="tile-meta"><span class="who">${nameTag(f.uploader)}</span><span>${fullTime(f.created_at, 'short')}</span></div></div>`;
  }

  function attachmentsHtml(files) {
    if (!files.length) return '';
    return `<div class="attach">${files.map((f) => {
      if (f.is_private) return `<a class="file-chip" href="/media/${f.id}">🔒 ${esc(f.original_name)}</a>`;
      if (f.kind === 'photo') return `<a href="/media/${f.id}"><img src="${fileUrl(f)}" alt="${esc(f.original_name)}" loading="lazy"></a>`;
      if (f.kind === 'video') return `<video src="${fileUrl(f)}" controls preload="metadata" playsinline></video>`;
      if (f.kind === 'audio') return `<div class="audio-row"><span>🎵 ${esc(f.original_name)}</span><audio src="${fileUrl(f)}" controls preload="none"></audio></div>`;
      return `<a class="file-chip" href="${fileUrl(f, true)}">📄 ${esc(f.original_name)} <span class="muted">${bytes(f.size)}</span></a>`;
    }).join('')}</div>`;
  }

  function uploadInput(label = 'Add photos, videos or files') {
    return `<label class="file-pick">📎 ${label}<input type="file" name="files" multiple></label>
  <div class="picked muted"></div>
  <progress class="up-progress" max="100" value="0" hidden></progress>`;
  }

  // ---------- serving files ----------
  // Normal files. Only photos, video, audio and PDF ever display in the browser; anything else downloads.
  app.get('/f/:id/:name?', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f) return res.status(404).send('Not found');
    if (f.is_private) return res.status(403).send('This file is password protected. Open it from Photo/Vid & Files.');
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

  app.get('/media', (req, res) => {
    try { ctx.onFilesViewed?.(req.user); } catch (e) { console.error('files alert clear failed:', e.message); }
    const folderId = Number(req.query.folder) || 0;
    const cur = folderId ? getFolder(folderId) : null;
    if (folderId && !cur) return res.redirect('/media?e=gone');
    const text = String(req.query.q || '').trim().slice(0, 80);
    const all = req.query.all === '1';
    const kind = KINDS.some(([k]) => k === req.query.kind) ? req.query.kind : '';
    const sortKey = SORTS[req.query.sort] ? req.query.sort : 'new';
    const view = req.query.view === 'list' ? 'list' : 'grid';
    const pageNo = Math.max(1, Number(req.query.p) || 1);
    const browsing = !all && !text;
    const state = { folder: cur?.id || '', all: all ? 1 : '', kind, q: text, sort: sortKey === 'new' ? '' : sortKey, view: view === 'grid' ? '' : view };

    const tree = new Map(folderTree().map((f) => [f.id, f]));
    const subfolders = browsing ? q(`SELECT f.*,
        (SELECT COUNT(*) FROM files x WHERE x.folder_id = f.id) AS n_files,
        (SELECT COUNT(*) FROM folders y WHERE y.parent_id = f.id) AS n_dirs
        FROM folders f WHERE COALESCE(f.parent_id, 0) = ? ORDER BY (f.kind != ''), f.name COLLATE NOCASE`).all(cur ? cur.id : 0) : [];

    const where = []; const args = [];
    if (browsing) { where.push('f.folder_id IS ?'); args.push(cur ? cur.id : null); }
    else if (cur) { // searching inside a folder looks inside its subfolders too
      const ids = [...tree.values()].filter((f) => f.id === cur.id || f.path.startsWith(`${tree.get(cur.id)?.path} / `)).map((f) => f.id);
      where.push(`f.folder_id IN (${ids.map(() => '?').join(',') || 'NULL'})`); args.push(...ids);
    }
    if (kind) { where.push('f.kind = ?'); args.push(kind); }
    if (text) {
      where.push("(f.original_name LIKE ? ESCAPE '\\' OR f.caption LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\')");
      args.push(likeEsc(text), likeEsc(text), likeEsc(text));
    }
    const rows = q(`SELECT f.*, u.display_name AS uploader FROM files f JOIN users u ON u.id = f.user_id
                    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${SORTS[sortKey][1]} LIMIT ? OFFSET ?`)
      .all(...args, PER_PAGE + 1, (pageNo - 1) * PER_PAGE);
    const more = rows.length > PER_PAGE;
    const files = rows.slice(0, PER_PAGE);
    const total = q('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS s FROM files').get();
    const fcount = (id) => (tree.get(id) ? tree.get(id).path : 'Unsorted');

    const canManage = cur && (cur.created_by === req.user.id || req.user.is_admin === 1);
    const err = PROBLEMS[req.query.e] ? `<p class="error">${esc(PROBLEMS[req.query.e])}</p>` : '';
    const ok = req.query.ok === 'moved' ? '<p class="ok">Moved.</p>' : '';

    const folderCards = subfolders.length ? `<div class="folders">${subfolders.map((f) => `
        <a class="folder-card${f.kind ? ' sys' : ''}" href="/media?folder=${f.id}">
          <span class="folder-ico">${f.kind === 'chat' ? '💬' : f.kind === 'forum' ? '🗂️' : '📁'}</span>
          <span class="folder-name">${esc(f.name)}</span>
          <span class="muted small">${f.n_files} file${f.n_files === 1 ? '' : 's'}${f.n_dirs ? ` · ${f.n_dirs} folder${f.n_dirs === 1 ? '' : 's'}` : ''}</span>
        </a>`).join('')}</div>` : '';

    const listRows = files.map((f) => `<tr>
        <td class="nm"><a href="/media/${f.id}">${f.is_private ? '🔒' : f.kind === 'photo' ? '🖼️' : f.kind === 'video' ? '🎞️' : f.kind === 'audio' ? '🎵' : '📄'} ${esc(f.original_name)}</a>${f.caption ? `<div class="muted small">${esc(f.caption)}</div>` : ''}</td>
        <td class="muted"><a href="/media?folder=${f.folder_id || ''}">${esc(fcount(f.folder_id))}</a></td>
        <td>${avatar(f.uploader, 'sm')} ${nameTag(f.uploader)}</td>
        <td>${fullTime(f.created_at)}</td>
        <td class="muted">${bytes(f.size)}</td></tr>`).join('');

    const pager = (pageNo > 1 || more) ? `<div class="pager">${pageNo > 1 ? `<a class="btn small" href="/media${qs({ ...state, p: pageNo - 1 > 1 ? pageNo - 1 : '' })}">‹ Newer</a>` : '<span></span>'}<span class="muted">Page ${pageNo}</span>${more ? `<a class="btn small" href="/media${qs({ ...state, p: pageNo + 1 })}">Older ›</a>` : '<span></span>'}</div>` : '';

    const empty = !files.length && !subfolders.length;
    const showUpload = empty || req.query.upload === '1';
    res.send(page(req, {
      title: cur ? cur.name : 'Photo/Vid & Files', active: 'media', body: `
    <div class="page-head"><h1>${cur ? esc(cur.name) : 'Photo/Vid &amp; Files'}</h1><span class="row"><span class="muted">${total.n} item${total.n === 1 ? '' : 's'} on the site · ${bytes(total.s)} used</span><button type="button" class="btn primary" data-toggle="#upload-form">⬆ Upload${cur ? ' here' : ''}</button></span></div>
    ${crumbs(cur, !browsing ? (text ? `Search: ${text}` : 'Everything') : '')}
    ${err}${ok}
    <form id="upload-form" class="card stack upload-box" method="post" action="/media/upload" enctype="multipart/form-data" data-upload${showUpload ? '' : ' hidden'}>
      ${csrfField(req)}
      <h2>Upload</h2>
      <div class="grid-2">
        <label>Put it in this folder<select name="folder_id">${folderOptions(cur?.id, { skipSystem: true })}</select></label>
        <label>…or start a new folder (optional)<input name="new_folder" maxlength="60" placeholder="e.g. Thanksgiving 2026"></label>
      </div>
      <label>Caption (optional)<input name="caption" maxlength="300" placeholder="e.g. Thanksgiving 2026 at Aunt May's"></label>
      ${privateFields()}
      ${uploadInput(`Choose photos, videos, audio or files (up to ${MAX_UPLOAD_MB} MB each)`)}
      <p class="drop-hint">…or drag and drop files anywhere in this box. Everyone can see who uploaded what, and when.</p>
      <div><button class="btn primary">Upload</button></div>
    </form>

    <div class="files-bar">
      <form class="row search" method="get" action="/media">
        ${cur ? `<input type="hidden" name="folder" value="${cur.id}">` : ''}${kind ? `<input type="hidden" name="kind" value="${kind}">` : ''}${view === 'list' ? '<input type="hidden" name="view" value="list">' : ''}
        <input type="search" name="q" value="${esc(text)}" placeholder="Search names, captions, people…" maxlength="80" aria-label="Search files">
        <select name="sort" aria-label="Sort by" data-autosubmit>${Object.entries(SORTS).map(([k, [label]]) => `<option value="${k}"${k === sortKey ? ' selected' : ''}>${label}</option>`).join('')}</select>
        <button class="btn small">Go</button>
      </form>
      <span class="row">
        <a class="btn small${view === 'grid' ? ' on' : ''}" href="/media${qs({ ...state, view: '', p: '' })}">▦ Grid</a>
        <a class="btn small${view === 'list' ? ' on' : ''}" href="/media${qs({ ...state, view: 'list', p: '' })}">☰ List</a>
        ${all ? `<a class="btn small" href="/media${qs({ ...state, all: '', p: '' })}">Back to folders</a>` : `<a class="btn small" href="/media${qs({ ...state, all: 1, p: '' })}">Show everything</a>`}
      </span>
    </div>
    <nav class="tabs">${KINDS.map(([k, label]) => `<a href="/media${qs({ ...state, kind: k, p: '' })}" class="${k === kind ? 'on' : ''}">${label}</a>`).join('')}</nav>

    ${folderCards}
    ${files.length ? (view === 'list'
      ? `<div class="table-wrap"><table class="members filetable"><thead><tr><th>Name</th><th>Folder</th><th>Uploaded by</th><th>When</th><th>Size</th></tr></thead><tbody>${listRows}</tbody></table></div>`
      : `<div class="tiles big">${files.map((f) => fileTile(f, { meta: true })).join('')}</div>`) : ''}
    ${empty ? `<p class="muted center">${text ? 'Nothing matches that search.' : 'Nothing here yet. Upload something above, or make a new folder.'}</p>` : ''}
    ${pager}

    <section class="card folder-tools">
      <h2>Folders</h2>
      <form method="post" action="/media/folders" class="row">
        ${csrfField(req)}<input type="hidden" name="parent_id" value="${cur ? cur.id : ''}">
        <input name="name" required maxlength="60" placeholder="${cur ? `New folder inside ${esc(cur.name)}` : 'New folder name'}">
        <button class="btn small">Create folder</button>
      </form>
      ${canManage && !cur.kind ? `<details class="manage"><summary class="btn small">Rename or delete “${esc(cur.name)}”</summary>
        <div class="menu inline">
          <form method="post" action="/media/folders/${cur.id}/rename" class="row">${csrfField(req)}<input name="name" required maxlength="60" value="${esc(cur.name)}"><button class="btn small">Rename</button></form>
          <form method="post" action="/media/folders/${cur.id}/delete" data-confirm="Delete this folder? Its files and folders are NOT deleted: they move up one level.">${csrfField(req)}<button class="btn small danger">Delete folder (keeps the files)</button></form>
        </div></details>` : ''}
    </section>`,
    }));
  });

  app.post('/media/upload', withPrivateUpload('files'), (req, res) => {
    const files = req.files || [];
    const done = (id) => res.redirect(id ? `/media?folder=${id}` : '/media');
    let folderId = Number(req.body.folder_id) || null;
    if (folderId && !getFolder(folderId)) folderId = null;
    const nf = cleanFolderName(req.body.new_folder);
    if (nf) {
      try { folderId = ensureFolder(folderId, nf, req.user.id).id; } catch (e) {
        files.forEach((f) => fs.rmSync(f.path, { force: true }));
        return res.status(400).send(PROBLEMS[e.message] || 'That folder could not be made.');
      }
    }
    if (!files.length) return done(folderId);
    const ids = saveFiles(req, { caption: String(req.body.caption || '').trim().slice(0, 300), folderId, via: 'files' });
    // Lets the site tell people about new uploads. Never with file names, and private files are not announced at all.
    const publicCount = ids.length ? q(`SELECT COUNT(*) AS n FROM files WHERE is_private = 0 AND id IN (${ids.map(() => '?').join(',')})`).get(...ids).n : 0;
    try { ctx.onUploaded?.({ user: req.user, count: publicCount, folderId, folder: folderLabel(folderId) }); } catch (e) { console.error('upload alert failed:', e.message); }
    done(folderId);
  });

  // ---------- folder actions ----------
  app.post('/media/folders', (req, res) => {
    const parent = Number(req.body.parent_id) || null;
    const name = cleanFolderName(req.body.name);
    const back = (e) => res.redirect(`/media${qs({ folder: parent || '', e })}`);
    if (parent && !getFolder(parent)) return res.redirect('/media?e=gone');
    if (!name) return back('name');
    if (q('SELECT 1 FROM folders WHERE COALESCE(parent_id, 0) = ? AND name = ?').get(parent || 0, name)) return back('exists');
    try { const f = ensureFolder(parent, name, req.user.id); res.redirect(`/media?folder=${f.id}`); } catch (e) { back(e.message); }
  });
  const folderEditor = (req) => {
    const f = getFolder(req.params.id);
    return f && (req.user.is_admin === 1 || (f.created_by === req.user.id && !f.kind)) ? f : null;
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
  app.post('/media/folders/:id/delete', (req, res) => {
    const f = folderEditor(req);
    if (!f || f.kind) return res.status(403).send('Only the person who made a folder (or the admin) can delete it, and the built-in folders stay.');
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
    res.redirect(f.parent_id ? `/media?folder=${f.parent_id}` : '/media');
  });

  // ---------- one file ----------
  const loadFile = (id) => q(`SELECT f.*, u.display_name AS uploader, u.id AS uploader_id FROM files f JOIN users u ON u.id = f.user_id WHERE f.id = ?`).get(Number(id));

  function filePage(req, f, key, { error = '', ok = '' } = {}) {
    const locked = f.is_private && !key;
    const src = (dl) => (f.is_private ? privUrl(f, dl) : fileUrl(f, dl));
    const owner = f.user_id === req.user.id;
    const prev = q('SELECT id FROM files WHERE folder_id IS ? AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at ASC, id ASC LIMIT 1').get(f.folder_id, f.created_at, f.created_at, f.id);
    const next = q('SELECT id FROM files WHERE folder_id IS ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT 1').get(f.folder_id, f.created_at, f.created_at, f.id);
    const post = f.post_id ? q('SELECT thread_id FROM posts WHERE id = ?').get(f.post_id) : null;
    const cur = getFolder(f.folder_id);
    let viewer;
    if (locked) {
      viewer = `<div class="lock-panel"><div class="icon big">🔒</div><h2>This file is password protected</h2>
        <form method="post" action="/media/${f.id}/unlock" class="stack narrow">${csrfField(req)}
          <label>Password<input type="password" name="password" required autocomplete="off" autofocus></label>
          <button class="btn primary">Unlock</button></form>
        <p class="muted small">${owner ? 'You set this password.' : `${esc(f.uploader)} chose the password: ask them for it.`} Nobody can reset it, not even the admin.</p></div>`;
    } else if (f.kind === 'photo') viewer = `<img src="${src()}" alt="${esc(f.caption || f.original_name)}">`;
    else if (f.kind === 'video') viewer = `<video src="${src()}" controls playsinline preload="metadata"></video>`;
    else if (f.kind === 'audio') viewer = `<div class="icon big">🎵</div><audio src="${src()}" controls></audio>`;
    else viewer = `<div class="icon big">📄</div><p>${esc(f.original_name)}</p>`;

    const where = cur ? crumbs(cur, '').replace('<b>', '<a href="/media?folder=' + cur.id + '"><b>').replace('</b></nav>', '</b></a></nav>') : '<a href="/media">Unsorted</a>';
    return page(req, {
      title: f.caption || f.original_name, active: 'media', body: `
    <div class="viewer-nav">
      <a href="/media${cur ? `?folder=${cur.id}` : ''}" class="muted">← ${cur ? esc(cur.name) : 'All files'}</a>
      <span>${prev ? `<a href="/media/${prev.id}" class="btn small">‹ Newer</a>` : ''} ${next ? `<a href="/media/${next.id}" class="btn small">Older ›</a>` : ''}</span>
    </div>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}${ok ? `<p class="ok">${esc(ok)}</p>` : ''}
    <figure class="viewer card">${viewer}
      <figcaption>
        ${f.caption ? `<p class="caption">${esc(f.caption)}</p>` : ''}
        <dl class="facts">
          <dt>Uploaded by</dt><dd><a href="/family/${f.uploader_id}">${avatar(f.uploader, 'sm')} ${nameTag(f.uploader)}</a></dd>
          <dt>Uploaded</dt><dd>${fullTime(f.created_at)} <span class="muted">(${when(f.created_at)})</span></dd>
          <dt>Folder</dt><dd>${cur ? `<a href="/media?folder=${cur.id}">${esc(folderLabel(cur.id))}</a>` : '<a href="/media">Unsorted</a>'}</dd>
          <dt>File</dt><dd>${esc(f.original_name)} · ${bytes(f.size)} · <span class="muted">${esc(f.mime)}</span></dd>
          <dt>Access</dt><dd>${f.is_private ? '🔒 Password protected' : 'Anyone in the family'}</dd>
          ${post ? `<dt>From</dt><dd><a href="/forum/${post.thread_id}">a forum post</a></dd>` : ''}
        </dl>
        ${locked ? '' : `<div class="row"><a class="btn" href="${src(true)}">Download</a>
          ${f.is_private ? `<form method="post" action="/media/${f.id}/lock">${csrfField(req)}<button class="btn">Lock it again</button></form>` : ''}
          ${canDelete(req, f.user_id) ? `<form method="post" action="/media/${f.id}/delete" data-confirm="Delete this for everyone?${f.is_private ? ' A private file cannot be recovered.' : ''}">${csrfField(req)}<button class="btn danger">Delete</button></form>` : ''}</div>`}
        ${locked && canDelete(req, f.user_id) ? `<div class="row"><form method="post" action="/media/${f.id}/delete" data-confirm="Delete this private file for everyone? It cannot be recovered.">${csrfField(req)}<button class="btn danger">Delete</button></form></div>` : ''}
        ${canDelete(req, f.user_id) ? `<details class="manage"><summary class="btn small">Move to another folder</summary>
          <form method="post" action="/media/${f.id}/move" class="row menu inline">${csrfField(req)}<select name="folder_id">${folderOptions(f.folder_id)}</select><button class="btn small">Move</button></form></details>` : ''}
        ${f.is_private && owner ? `<details class="manage"><summary class="btn small">Change this file's password</summary>
          <form method="post" action="/media/${f.id}/password" class="stack menu inline">${csrfField(req)}
            <label>Current password<input type="password" name="current" required autocomplete="off"></label>
            <label>New password<input type="password" name="password" required minlength="8" maxlength="200" autocomplete="new-password"></label>
            <label>New password again<input type="password" name="confirm" required minlength="8" maxlength="200" autocomplete="new-password"></label>
            <div><button class="btn small primary">Change password</button></div></form></details>` : ''}
      </figcaption>
    </figure>`,
    });
  }

  app.get('/media/:id', (req, res) => {
    const f = loadFile(req.params.id);
    if (!f) return res.status(404).send(page(req, { title: 'Not found', body: '<p>That file is gone. <a href="/media">Back</a></p>' }));
    const ok = req.query.ok === 'pw' ? 'Password changed. Anyone who had it open will need to type the new one.' : '';
    res.send(filePage(req, f, f.is_private ? cf.granted(req.user.id, f.id) : null, { ok }));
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
    res.redirect(`/media/${f.id}`);
  });

  app.post('/media/:id/delete', (req, res) => {
    const f = q('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
    if (!f || !canDelete(req, f.user_id)) return res.status(403).send('You can only delete things you uploaded.');
    deleteFileRow(f, req.user.id);
    res.redirect(f.folder_id && getFolder(f.folder_id) ? `/media?folder=${f.folder_id}` : '/media');
  });

  // ---------- admin: who uploaded what, and when ----------
  const ACTIONS = {
    upload: 'Uploaded', file_delete: 'Deleted a file', file_move: 'Moved a file', folder_create: 'Made a folder', folder_rename: 'Renamed a folder',
    folder_delete: 'Deleted a folder', private_unlock: 'Opened a private file', private_unlock_failed: 'Wrong password on a private file',
    private_password_change: 'Changed a private file password', profile_photo: 'Changed profile photo',
    board_add: 'Added a forum board', board_edit: 'Changed a forum board', board_delete: 'Deleted a forum board', board_access: 'Changed who can add boards',
    sms_number_on: 'Turned on texts', sms_number_off: 'Removed phone number', sms_schedule_add: 'Scheduled a text', sms_schedule_edit: 'Changed a scheduled text', sms_schedule_pause: 'Paused a scheduled text',
    sms_schedule_resume: 'Resumed a scheduled text', sms_schedule_delete: 'Deleted a scheduled text', sms_send_now: 'Sent a text now', sms_settings: 'Changed texting settings', sms_block: 'Changed who can schedule texts',
  };
  const parse = (s) => { try { return JSON.parse(s) || {}; } catch { return {}; } };
  function describe(r) {
    const d = parse(r.detail);
    const name = d.name ? `<b>${esc(d.name)}</b>` : 'a file';
    const link = (label) => (r.target_id && q('SELECT 1 FROM files WHERE id = ?').get(r.target_id) ? `<a href="/media/${r.target_id}">${label}</a>` : label);
    switch (r.action) {
      case 'upload': return `${link(name)} (${bytes(d.size || 0)}) to <i>${esc(d.folder || 'Unsorted')}</i>${d.private ? ' 🔒 private' : ''}${d.via && d.via !== 'files' ? ` <span class="muted">via ${esc(d.via)}</span>` : ''}`;
      case 'file_delete': return `${name}${d.folder ? ` from <i>${esc(d.folder)}</i>` : ''}${d.private ? ' 🔒' : ''}`;
      case 'file_move': return `${link(name)}: <i>${esc(d.from)}</i> → <i>${esc(d.to)}</i>`;
      case 'folder_create': return `<i>${esc(d.name)}</i>${d.in && d.in !== 'Unsorted' ? ` inside <i>${esc(d.in)}</i>` : ''}`;
      case 'folder_rename': return `<i>${esc(d.from)}</i> → <i>${esc(d.to)}</i>`;
      case 'folder_delete': return `<i>${esc(d.name)}</i>`;
      case 'private_unlock': case 'private_unlock_failed': case 'private_password_change': return link(name);
      case 'profile_photo': return '';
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

  return { withUpload, withPrivateUpload, withChatUpload, saveFiles, deleteFileRow, fileUrl, privUrl, fileTile, attachmentsHtml, uploadInput, systemFolder, kindOf, folderOptions, getFolder, folderLabel };
}
