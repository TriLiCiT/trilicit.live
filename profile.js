// Your account (picture, name look, status, bio, password) and the Family directory.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { esc, when, bytes, avatar, nameTag, fullTime, shortName } from './views.js';
import { linkify } from './links.js';
import { emojiOk } from './chatapi.js';
import { inspectImage } from './imageinfo.js';
import { SWATCHES, luminance, colorOk, FONTS, EFFECTS, cleanLook, lookOf } from './looks.js';

export { SWATCHES, luminance, colorOk };

const MAX_AVATAR = 4 * 1024 * 1024;       // any picture; animated ones are used exactly as they are
const MAX_STILL = 600 * 1024;             // the still copy of an animated picture
const MAX_ANIMATED_SIDE = 1024;           // an animation can't be shrunk by the page, so it has to arrive small enough
const MAX_STATIC_SIDE = 4096;

// Kept for older callers: the real type from the first bytes.
export function sniffImage(b) { const i = inspectImage(b); return i ? { ext: i.ext, mime: i.mime } : null; }
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

const cleanText = (s, max) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/g, '').trim().slice(0, max);

export function mountProfile(app, ctx, F) {
  const { q, now, page, csrfField, csrfOk, audit, refreshDirectory, DATA_DIR, ONLINE_WINDOW_MS, hashPassword, checkPassword, passwordProblem, endAllSessions, startSession } = ctx;
  const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
  fs.mkdirSync(AVATAR_DIR, { recursive: true });
  const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_AVATAR, files: 2, fields: 30, fieldSize: 4000 } })
    .fields([{ name: 'avatar', maxCount: 1 }, { name: 'avatar_still', maxCount: 1 }]);

  const me = (req) => q('SELECT * FROM users WHERE id = ?').get(req.user.id);

  const swatchRow = (id, hidden, current, label) => `
            <div class="swatches" id="${id}" data-target="${hidden}">
              <button type="button" class="swatch none${current ? '' : ' on'}" data-color="" title="${label === 1 ? 'Default color' : 'Same as the first color'}" aria-label="${label === 1 ? 'Default color' : 'Same as the first color'}">A</button>
              ${SWATCHES.map((c) => `<button type="button" class="swatch${c === current ? ' on' : ''}" data-color="${c}" style="background:${c}" title="${c}" aria-label="Color ${c}"></button>`).join('')}
              <label class="swatch custom" title="Pick any color"><input type="color" class="color-custom" value="${current || '#2ad4ff'}" aria-label="Custom color">+</label>
            </div>`;

  // ----- your account -----
  function accountPage(req, { msg = '', error = '', pwMsg = '', pwError = '', form = null } = {}) {
    const u = me(req);
    const v = form || { name_color: u.name_color, name_color2: u.name_color2, name_font: u.name_font, name_effect: u.name_effect, status_emoji: u.status_emoji, status_text: u.status_text, bio: u.bio };
    const look = lookOf(v);
    const color = look.color; const color2 = look.color2;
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
              <label class="file-pick">📷 Choose a profile picture<input type="file" name="avatar" id="avatar-file" accept="image/png,image/jpeg,image/gif,image/webp"></label>
              <span class="muted small">Animated GIFs, WebP and PNG pictures keep moving (up to 4 MB and 1024 × 1024 px). Other photos are shrunk before they upload.</span>
              <span class="muted small" id="avatar-note" role="status"></span>
              ${u.avatar_file ? `<label class="check"><input type="checkbox" name="remove_avatar" value="1"> Remove my picture</label>` : ''}
            </div>
          </div>
          <div class="preview-line">How you look in chat: <span id="name-preview" class="${look.cls.replace('uname', 'uname-prev uname')}"${look.style ? ` style="${look.style}"` : ''}>${esc(u.display_name)}</span> <span id="status-preview" class="muted">${esc(v.status_emoji)} ${esc(v.status_text)}</span></div>
          <fieldset class="colorset">
            <legend>Name color</legend>
            ${swatchRow('swatches', 'name-color', color, 1)}
            <input type="hidden" name="name_color" id="name-color" value="${esc(color)}">
          </fieldset>
          <div class="grid-2">
            <label>Name font<select name="name_font" id="name-font">${FONTS.map(([id, label]) => `<option value="${id}"${id === look.font ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
            <label>Name effect<select name="name_effect" id="name-effect">${EFFECTS.map(([id, label]) => `<option value="${id}"${id === look.effect ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
          </div>
          <fieldset class="colorset" id="color2-set"${look.effect === 'gradient' || look.effect === 'shimmer' ? '' : ' hidden'}>
            <legend>Second color <span class="muted small">(for the gradient and shimmer)</span></legend>
            ${swatchRow('swatches2', 'name-color2', color2, 2)}
            <input type="hidden" name="name_color2" id="name-color2" value="${esc(color2)}">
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
      <div class="stack">
        ${ctx.profilePageForm ? ctx.profilePageForm(req, u) : ''}
        <section class="card">
          <h2>Alerts</h2>
          <p class="muted">Choose what you hear about, turn on alerts for this phone or browser, set quiet hours, and pause animations.</p>
          <p><a class="btn" href="/notifications/settings">🔔 Notification settings</a></p>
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
    </div>
    <script src="/static/js/emoji-picker.js" defer></script>
    <script src="/static/js/account.js" defer></script>`,
    });
  }
  app.get('/account', (req, res) => res.send(accountPage(req, { msg: req.query.ok === '1' ? 'Saved.' : '' })));

  const removeAvatarFile = (name) => { if (name && /^[\w.-]+$/.test(name)) fs.rmSync(path.join(AVATAR_DIR, name), { force: true }); };

  app.post('/account/profile', (req, res) => {
    avatarUpload(req, res, (err) => {
      if (err) {
        const tooBig = err.code === 'LIMIT_FILE_SIZE';
        return res.status(400).send(accountPage(req, { error: tooBig ? `That picture is bigger than ${bytes(MAX_AVATAR)}. Pick a smaller one.` : 'The picture did not upload. Please try again.' }));
      }
      if (!csrfOk(req)) return res.status(403).send('This form expired. Go back, refresh the page and try again.');
      const u = me(req);
      const b = req.body || {};
      const look = cleanLook(b);
      const form = { ...look, status_emoji: String(b.status_emoji || ''), status_text: cleanText(b.status_text, 60).replace(/\n/g, ' '), bio: cleanText(b.bio, 280) };
      for (const [field, which] of [['name_color', 'color'], ['name_color2', 'second color']]) {
        if (form[field] && !colorOk(form[field])) {
          return res.status(400).send(accountPage(req, { error: /^#[0-9a-f]{6}$/i.test(form[field]) ? `That ${which} is too dark to read on this site. Pick a lighter one.` : `That is not a ${which}.`, form }));
        }
      }
      if (form.status_emoji && !emojiOk(form.status_emoji)) form.status_emoji = '';

      let { avatar_file: file, avatar_ver: ver, avatar_still: still, avatar_anim: anim } = u;
      const pic = req.files?.avatar?.[0];
      const stillPic = req.files?.avatar_still?.[0];
      if (pic && pic.size > 0) {
        const info = inspectImage(pic.buffer);
        const fail = (msg) => res.status(400).send(accountPage(req, { error: msg, form }));
        if (!info) return fail('That file is not a PNG, JPEG, GIF or WebP picture.');
        if (info.animated && (info.width > MAX_ANIMATED_SIDE || info.height > MAX_ANIMATED_SIDE)) return fail(`That animation is ${info.width} × ${info.height} px. Animated pictures can be at most ${MAX_ANIMATED_SIDE} × ${MAX_ANIMATED_SIDE}.`);
        if (info.width > MAX_STATIC_SIDE || info.height > MAX_STATIC_SIDE) return fail(`That picture is ${info.width} × ${info.height} px, which is too large. Pick a smaller one.`);
        const tag = crypto.randomBytes(6).toString('hex');
        const name = `${u.id}-${tag}.${info.ext}`;
        let stillName = null;
        if (info.animated && stillPic && stillPic.size > 0 && stillPic.size <= MAX_STILL) {
          const si = inspectImage(stillPic.buffer);
          if (si && !si.animated && si.width <= MAX_ANIMATED_SIDE && si.height <= MAX_ANIMATED_SIDE) {
            stillName = `${u.id}-${tag}-still.${si.ext}`;
            fs.writeFileSync(path.join(AVATAR_DIR, stillName), stillPic.buffer, { mode: 0o600 });
          }
        }
        fs.writeFileSync(path.join(AVATAR_DIR, name), pic.buffer, { mode: 0o600 });
        removeAvatarFile(file); removeAvatarFile(still);
        file = name; still = stillName; anim = info.animated ? 1 : 0; ver += 1;
        audit(u.id, 'profile_photo', u.id, { name: u.display_name, animated: !!info.animated });
      } else if (b.remove_avatar === '1' && file) {
        removeAvatarFile(file); removeAvatarFile(still); file = null; still = null; anim = 0; ver += 1;
      }
      const statusAt = form.status_emoji !== u.status_emoji || form.status_text !== u.status_text ? now() : u.status_at;
      q(`UPDATE users SET avatar_file = ?, avatar_ver = ?, avatar_still = ?, avatar_anim = ?, name_color = ?, name_color2 = ?, name_font = ?, name_effect = ?,
                          status_emoji = ?, status_text = ?, bio = ?, status_at = ? WHERE id = ?`)
        .run(file, ver, still, anim, form.name_color, form.name_color2, form.name_font, form.name_effect, form.status_emoji, form.status_text, form.bio, statusAt, u.id);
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

  // ----- profile pictures (?still=1 gives the still copy of an animated one) -----
  app.get('/avatar/:id', (req, res) => {
    const u = q('SELECT avatar_file, avatar_still FROM users WHERE id = ?').get(Number(req.params.id));
    const wanted = req.query.still === '1' && u?.avatar_still ? u.avatar_still : u?.avatar_file;
    if (!wanted || !/^[\w.-]+$/.test(wanted)) return res.status(404).end();
    const mime = MIME_BY_EXT[wanted.split('.').pop()];
    res.sendFile(path.join(AVATAR_DIR, wanted), {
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
    <div class="page-head"><h1>Family</h1><span class="row"><span class="muted">${users.length} member${users.length === 1 ? '' : 's'}</span><a class="btn small" href="/family/tree">🌳 Family tree</a><a class="btn small" href="/calendar">📅 Calendar</a></span></div>
    <div class="family-grid">${users.map((u) => `
      <div class="card member-card">
        <a class="member-link" href="/family/${u.id}">
          ${avatar(u.display_name, 'xl')}
          <div class="who"><b>${nameTag(u.display_name)}</b>${u.is_admin ? ' <span class="tag">admin</span>' : ''}${online(u) ? ' <span class="live" title="Here right now">●</span>' : ''}</div>
          ${u.status_emoji || u.status_text ? `<div class="status">${esc(u.status_emoji)} ${esc(u.status_text)}</div>` : ''}
          ${u.bio ? `<p class="muted bio">${esc(u.bio.length > 110 ? `${u.bio.slice(0, 110)}…` : u.bio)}</p>` : '<p class="muted bio">&nbsp;</p>'}
          <div class="muted small">${u.n_files} upload${u.n_files === 1 ? '' : 's'}</div>
        </a>
        ${u.id !== req.user.id ? `<button type="button" class="btn small ping-btn" data-ping="${u.id}" data-name="${esc(u.display_name)}" title="Send ${esc(u.display_name)} a quick alert">👋 Ping</button>` : ''}
      </div>`).join('')}</div>
    <p class="muted small" id="ping-note" role="status">Want yours to look different? <a href="/account">Edit your profile</a>.</p>`,
    }));
  });

  app.get('/family/:id(\\d+)', (req, res) => {
    const u = q('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
    if (!u || (u.disabled && !req.user.is_admin)) return res.status(404).send(page(req, { title: 'Not found', active: 'family', body: '<p>No such member. <a href="/family">Back to the family</a></p>' }));
    const n = {
      files: q('SELECT COUNT(*) AS n FROM files WHERE user_id = ?').get(u.id).n,
      posts: q('SELECT COUNT(*) AS n FROM posts WHERE user_id = ?').get(u.id).n,
      chats: q('SELECT COUNT(*) AS n FROM chat WHERE user_id = ? AND deleted = 0').get(u.id).n,
    };
    const recent = q("SELECT f.*, ? AS uploader FROM files f WHERE f.user_id = ? AND f.is_private = 0 AND f.live_of IS NULL AND f.kind IN ('photo','video') ORDER BY f.created_at DESC, f.id DESC LIMIT 8").all(u.display_name, u.id);
    const first = shortName(u.display_name);
    const P = ctx.profileParts ? ctx.profileParts(req, u) : { wrapClass: 'profile-page', style: '', banner: '', story: '', song: '', top8: '', wall: '' };
    res.send(page(req, {
      title: u.display_name, active: 'family', body: `
    <p><a href="/family" class="muted">← Family</a></p>
    <div class="${P.wrapClass}"${P.style ? ` style="${esc(P.style)}"` : ''}>
    ${P.banner}
    <section class="card profile-head">
      ${avatar(u.display_name, 'xl')}
      <div class="grow">
        <h1>${nameTag(u.display_name)}${u.is_admin ? ' <span class="tag">admin</span>' : ''}${u.disabled ? ' <span class="tag off">blocked</span>' : ''}</h1>
        ${u.status_emoji || u.status_text ? `<p class="status">${esc(u.status_emoji)} ${esc(u.status_text)}</p>` : ''}
        ${online(u) ? '<p><span class="live">●</span> Here right now</p>' : ''}
        ${u.bio ? `<p class="bio-full">${linkify(u.bio).replace(/\n/g, '<br>')}</p>` : '<p class="muted">No bio yet.</p>'}
        <p class="muted small">Joined ${fullTime(u.created_at, 'date')}${u.birthday ? ` · <span class="nowrap">🎂 ${esc(new Date(Date.UTC(2000, Number(u.birthday.slice(-5, -3)) - 1, Number(u.birthday.slice(-2)))).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }))}</span>` : ''}</p>
        <div class="row">${P.story}
        ${u.id === req.user.id ? '<a class="btn small primary" href="/account">Edit my profile</a><a class="btn small" href="/account#page">🎨 Page look, song &amp; Top 8</a>' : ''}
        <button type="button" class="btn small" data-share="/family/${u.id}" data-share-title="${esc(u.display_name)}">🔗 Share link</button></div>
        ${u.id !== req.user.id && !u.disabled ? `
        <form class="row ping-form" data-ping-form="${u.id}" data-name="${esc(u.display_name)}">
          <input name="note" maxlength="80" placeholder="Optional note, e.g. call me when you can" aria-label="Note to send with the ping">
          <button class="btn small primary">👋 Ping ${esc(first)}</button>
          <span class="muted small ping-result" role="status"></span>
        </form>` : ''}
        ${P.song}
      </div>
    </section>
    <div class="profile-cols">
      <div class="profile-side">
        <section class="card"><div class="stats">
          <div><b>${n.files}</b><span class="muted">upload${n.files === 1 ? '' : 's'}</span></div>
          <div><b>${n.posts}</b><span class="muted">forum post${n.posts === 1 ? '' : 's'}</span></div>
          <div><b>${n.chats}</b><span class="muted">chat message${n.chats === 1 ? '' : 's'}</span></div>
        </div></section>
        ${P.top8}
        ${recent.length ? `<section class="card"><div class="card-head"><h2>Recent photos &amp; videos</h2><a class="btn small" href="/media?q=${encodeURIComponent(u.display_name)}&all=1">All</a></div>
          <div class="tiles">${recent.map((f) => F.fileTile(f)).join('')}</div></section>` : ''}
      </div>
      <div class="profile-main">${P.wall}</div>
    </div>
    </div>
    <script src="/static/js/stories.js" defer></script>
    <script src="/static/js/profile-page.js" defer></script>`,
    }));
  });

  return { sniffImage, colorOk };
}
