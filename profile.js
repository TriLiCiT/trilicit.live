// Your account (photo, name color, status, bio, password) and the Family directory.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { esc, when, bytes, avatar, nameTag, fullTime } from './views.js';
import { emojiOk } from './chatapi.js';

const MAX_AVATAR = 3 * 1024 * 1024;
export const SWATCHES = ['#ff4fa3', '#ff7a1a', '#ffd23f', '#9dff3a', '#2ee6a6', '#2ad4ff', '#6aa0ff', '#b48aff', '#ff6b6b', '#ffb3c7', '#e6e6e6', '#c9a66b'];

// Sniffs the real image type from the first bytes, so a renamed file can't sneak in.
export function sniffImage(b) {
  if (b.length > 12 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return { ext: 'png', mime: 'image/png' };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b.length > 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))) return { ext: 'gif', mime: 'image/gif' };
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

// The site has a dark background, so a name color has to be light enough to read on it.
export function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export const colorOk = (hex) => /^#[0-9a-f]{6}$/i.test(hex) && luminance(hex) >= 0.23;

const cleanText = (s, max) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, max);

export function mountProfile(app, ctx, F) {
  const { q, now, page, csrfField, csrfOk, audit, refreshDirectory, DATA_DIR, ONLINE_WINDOW_MS, hashPassword, checkPassword, passwordProblem, endAllSessions, startSession } = ctx;
  const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
  fs.mkdirSync(AVATAR_DIR, { recursive: true });
  const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_AVATAR, files: 1, fields: 20, fieldSize: 4000 } }).single('avatar');

  const me = (req) => q('SELECT * FROM users WHERE id = ?').get(req.user.id);

  // ----- your account -----
  function accountPage(req, { msg = '', error = '', pwMsg = '', pwError = '', form = null } = {}) {
    const u = me(req);
    const v = form || { name_color: u.name_color, status_emoji: u.status_emoji, status_text: u.status_text, bio: u.bio };
    const color = colorOk(v.name_color) ? v.name_color : '';
    return page(req, {
      title: 'Your account', active: 'account', body: `
    <h1>Your account</h1>
    <div class="grid-home">
      <section class="card">
        <h2>Your profile</h2>
        ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}
        <form method="post" action="/account/profile" enctype="multipart/form-data" class="stack" id="profile-form">
          ${csrfField(req)}
          <div class="avatar-edit">
            <span id="avatar-preview">${avatar(u.display_name, 'xl')}</span>
            <div class="stack tight">
              <label class="file-pick">📷 Choose a profile photo<input type="file" name="avatar" id="avatar-file" accept="image/png,image/jpeg,image/gif,image/webp"></label>
              <span class="muted small">Square works best. It is shrunk before it uploads.</span>
              ${u.avatar_file ? '<label class="check"><input type="checkbox" name="remove_avatar" value="1"> Remove my photo</label>' : ''}
            </div>
          </div>
          <div class="preview-line">How you look in chat: <span id="name-preview" class="uname-prev"${color ? ` style="color:${color}"` : ''}>${esc(u.display_name)}</span> <span id="status-preview" class="muted">${esc(v.status_emoji)} ${esc(v.status_text)}</span></div>
          <fieldset class="colorset">
            <legend>Name color</legend>
            <div class="swatches" id="swatches">
              <button type="button" class="swatch none${color ? '' : ' on'}" data-color="" title="Default color" aria-label="Default color">A</button>
              ${SWATCHES.map((c) => `<button type="button" class="swatch${c === color ? ' on' : ''}" data-color="${c}" style="background:${c}" title="${c}" aria-label="Color ${c}"></button>`).join('')}
              <label class="swatch custom" title="Pick any color"><input type="color" id="color-custom" value="${color || '#2ad4ff'}" aria-label="Custom color">+</label>
            </div>
            <input type="hidden" name="name_color" id="name-color" value="${esc(color)}">
          </fieldset>
          <div class="grid-2">
            <label>Status<span class="row nowrap"><button type="button" class="tool" id="status-emoji-btn" title="Pick an emoji" aria-label="Pick a status emoji">${esc(v.status_emoji) || '🙂'}</button>
              <input type="hidden" name="status_emoji" id="status-emoji" value="${esc(v.status_emoji)}"><button type="button" class="link" id="status-clear" title="Remove the emoji" aria-label="Remove the status emoji">✕</button>
              <input name="status_text" id="status-text" maxlength="60" value="${esc(v.status_text)}" placeholder="e.g. At the lake this weekend"></span></label>
          </div>
          <label>About me <span class="muted small">(shown on the Family page)</span><textarea name="bio" rows="3" maxlength="280" placeholder="A line or two about you">${esc(v.bio)}</textarea></label>
          <p class="muted small">Only the admin can change display names, so nobody can pretend to be someone else. You are <b>${esc(u.display_name)}</b>, username <span class="mono">${esc(u.username)}</span>${u.is_admin ? ', admin' : ''}.</p>
          <div><button class="btn primary" id="save-profile">Save profile</button> <a class="btn" href="/family/${u.id}">See my page</a></div>
        </form>
      </section>
      <section class="card">
        <h2>Change password</h2>
        ${pwMsg ? `<p class="ok">${esc(pwMsg)}</p>` : ''}${pwError ? `<p class="error">${esc(pwError)}</p>` : ''}
        <form method="post" action="/account/password" class="stack">
          ${csrfField(req)}
          <label>Current password<input name="current" type="password" required autocomplete="current-password"></label>
          <label>New password<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
          <label>New password again<input name="confirm" type="password" required minlength="8" autocomplete="new-password"></label>
          <div><button class="btn primary">Change password</button></div>
        </form>
        <p class="muted small">Passwords on private files are separate from this one. Changing your sign-in password does not change them.</p>
      </section>
    </div>
    <script src="/static/js/emoji-picker.js" defer></script>
    <script src="/static/js/account.js" defer></script>`,
    });
  }
  app.get('/account', (req, res) => res.send(accountPage(req, { msg: req.query.ok === '1' ? 'Saved.' : '' })));

  const removeAvatarFile = (name) => { if (name && /^[\w.-]+$/.test(name)) fs.rmSync(path.join(AVATAR_DIR, name), { force: true }); };

  app.post('/account/profile', (req, res) => {
    avatarUpload(req, res, (err) => {
      if (err) return res.status(400).send(accountPage(req, { error: err.code === 'LIMIT_FILE_SIZE' ? `That photo is bigger than ${bytes(MAX_AVATAR)}. Pick a smaller one.` : 'The photo did not upload. Please try again.' }));
      if (!csrfOk(req)) return res.status(403).send('This form expired. Go back, refresh the page and try again.');
      const u = me(req);
      const b = req.body || {};
      const form = { name_color: String(b.name_color || ''), status_emoji: String(b.status_emoji || ''), status_text: cleanText(b.status_text, 60).replace(/\n/g, ' '), bio: cleanText(b.bio, 280) };
      if (form.name_color && !colorOk(form.name_color)) {
        return res.status(400).send(accountPage(req, { error: /^#[0-9a-f]{6}$/i.test(form.name_color) ? 'That color is too dark to read on this site. Pick a lighter one.' : 'That is not a color.', form }));
      }
      if (form.status_emoji && !emojiOk(form.status_emoji)) form.status_emoji = '';
      const color = form.name_color.toLowerCase();

      let { avatar_file: file, avatar_ver: ver } = u;
      if (req.file && req.file.size > 0) {
        const kind = sniffImage(req.file.buffer);
        if (!kind) return res.status(400).send(accountPage(req, { error: 'That file is not a PNG, JPEG, GIF or WebP picture.', form }));
        const name = `${u.id}-${crypto.randomBytes(6).toString('hex')}.${kind.ext}`;
        fs.writeFileSync(path.join(AVATAR_DIR, name), req.file.buffer, { mode: 0o600 });
        removeAvatarFile(file);
        file = name; ver += 1;
        audit(u.id, 'profile_photo', u.id, { name: u.display_name });
      } else if (b.remove_avatar === '1' && file) {
        removeAvatarFile(file); file = null; ver += 1;
      }
      q('UPDATE users SET avatar_file = ?, avatar_ver = ?, name_color = ?, status_emoji = ?, status_text = ?, bio = ? WHERE id = ?')
        .run(file, ver, color, form.status_emoji, form.status_text, form.bio, u.id);
      refreshDirectory();
      res.redirect('/account?ok=1');
    });
  });

  app.post('/account/password', (req, res) => {
    const u = q('SELECT pass_hash FROM users WHERE id = ?').get(req.user.id);
    if (!checkPassword(String(req.body.current || ''), u.pass_hash)) return res.status(400).send(accountPage(req, { pwError: 'Your current password is not right.' }));
    const pw = String(req.body.password || '');
    const problem = passwordProblem(pw, String(req.body.confirm || ''));
    if (problem) return res.status(400).send(accountPage(req, { pwError: problem }));
    q('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(pw), req.user.id);
    endAllSessions(req.user.id); // signs out other devices
    req.csrf = startSession(req, res, req.user.id);
    res.send(accountPage(req, { pwMsg: 'Password changed. Your other devices were signed out.' }));
  });

  // ----- profile photos -----
  app.get('/avatar/:id', (req, res) => {
    const u = q('SELECT avatar_file FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u?.avatar_file || !/^[\w.-]+$/.test(u.avatar_file)) return res.status(404).end();
    const mime = MIME_BY_EXT[u.avatar_file.split('.').pop()];
    res.sendFile(path.join(AVATAR_DIR, u.avatar_file), {
      headers: { 'Content-Type': mime || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' },
    }, (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });

  // ----- the Family directory -----
  const online = (u) => u.last_seen > now() - ONLINE_WINDOW_MS;
  app.get('/family', (req, res) => {
    const users = q(`SELECT u.*, (SELECT COUNT(*) FROM files f WHERE f.user_id = u.id) AS n_files
                     FROM users u WHERE u.disabled = 0 ORDER BY u.display_name COLLATE NOCASE`).all();
    res.send(page(req, {
      title: 'Family', active: 'family', body: `
    <div class="page-head"><h1>Family</h1><span class="muted">${users.length} member${users.length === 1 ? '' : 's'}</span></div>
    <div class="family-grid">${users.map((u) => `
      <a class="card member-card" href="/family/${u.id}">
        ${avatar(u.display_name, 'xl')}
        <div class="who"><b>${nameTag(u.display_name)}</b>${u.is_admin ? ' <span class="tag">admin</span>' : ''}${online(u) ? ' <span class="live" title="Here right now">●</span>' : ''}</div>
        ${u.status_emoji || u.status_text ? `<div class="status">${esc(u.status_emoji)} ${esc(u.status_text)}</div>` : ''}
        ${u.bio ? `<p class="muted bio">${esc(u.bio.length > 110 ? `${u.bio.slice(0, 110)}…` : u.bio)}</p>` : '<p class="muted bio">&nbsp;</p>'}
        <div class="muted small">${u.n_files} upload${u.n_files === 1 ? '' : 's'}</div>
      </a>`).join('')}</div>
    <p class="muted small">Want yours to look different? <a href="/account">Edit your profile</a>.</p>`,
    }));
  });

  app.get('/family/:id', (req, res) => {
    const u = q('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u || (u.disabled && !req.user.is_admin)) return res.status(404).send(page(req, { title: 'Not found', active: 'family', body: '<p>No such member. <a href="/family">Back to the family</a></p>' }));
    const n = {
      files: q('SELECT COUNT(*) AS n FROM files WHERE user_id = ?').get(u.id).n,
      posts: q('SELECT COUNT(*) AS n FROM posts WHERE user_id = ?').get(u.id).n,
      chats: q('SELECT COUNT(*) AS n FROM chat WHERE user_id = ? AND deleted = 0').get(u.id).n,
    };
    const recent = q("SELECT f.*, ? AS uploader FROM files f WHERE f.user_id = ? AND f.is_private = 0 AND f.kind IN ('photo','video') ORDER BY f.created_at DESC, f.id DESC LIMIT 8").all(u.display_name, u.id);
    res.send(page(req, {
      title: u.display_name, active: 'family', body: `
    <p><a href="/family" class="muted">← Family</a></p>
    <section class="card profile-head">
      ${avatar(u.display_name, 'xl')}
      <div class="grow">
        <h1>${nameTag(u.display_name)}${u.is_admin ? ' <span class="tag">admin</span>' : ''}${u.disabled ? ' <span class="tag off">blocked</span>' : ''}</h1>
        ${u.status_emoji || u.status_text ? `<p class="status">${esc(u.status_emoji)} ${esc(u.status_text)}</p>` : ''}
        ${online(u) ? '<p><span class="live">●</span> Here right now</p>' : ''}
        ${u.bio ? `<p class="bio-full">${esc(u.bio).replace(/\n/g, '<br>')}</p>` : '<p class="muted">No bio yet.</p>'}
        <p class="muted small">Joined ${fullTime(u.created_at, 'date')}</p>
        ${u.id === req.user.id ? '<p><a class="btn small primary" href="/account">Edit my profile</a></p>' : ''}
      </div>
    </section>
    <section class="card"><div class="stats">
      <div><b>${n.files}</b><span class="muted">upload${n.files === 1 ? '' : 's'}</span></div>
      <div><b>${n.posts}</b><span class="muted">forum post${n.posts === 1 ? '' : 's'}</span></div>
      <div><b>${n.chats}</b><span class="muted">chat message${n.chats === 1 ? '' : 's'}</span></div>
    </div></section>
    ${recent.length ? `<section class="card"><div class="card-head"><h2>Recent photos &amp; videos</h2><a class="btn small" href="/media?q=${encodeURIComponent(u.display_name)}&all=1">All of ${esc(u.display_name.split(' ')[0])}'s uploads</a></div>
      <div class="tiles">${recent.map((f) => F.fileTile(f)).join('')}</div></section>` : ''}`,
    }));
  });

  return { sniffImage, colorOk };
}
