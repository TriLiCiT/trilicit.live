// Smackdown Smiths: a private family website with a forum, shared photos, videos & files, and live chat.
// Every family member has their own login. The admin invites people with one-time links.
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { esc, when, avatar, nameTag, layout, brand, setDirectory, SITE_NAME, SITE_URL, shortName } from './views.js';
import { setSiteHosts, setLinkResolver, createLinkResolver } from './links.js';
import { mountFiles } from './files.js';
import { mountChat, chatSnippet } from './chatapi.js';
import { mountProfile } from './profile.js';
import { createMentions, isReserved } from './mentions.js';
import { createPush } from './push.js';
import { createNotifier, mountNotify, snippet } from './notify.js';
import { createDiscord, mountDiscord } from './discord.js';
import { createPolls, mountPolls } from './polls.js';
import { mountForum } from './forum.js';
import { mountGroups } from './groups.js';
import { createSms } from './sms.js';
import { mountSms } from './sms-pages.js';
import { createBeat, mountBeat } from './beat.js';
import * as cf from './cryptofiles.js';
import { landingPage, ROBOTS_TXT, LLMS_TXT, SITEMAP_XML } from './public-pages.js';
import { mountLearn } from './learn.js';
import { createPhotos, mountPhotos } from './photos.js';
import { mountAlbums, mountGuest } from './albums.js';
import { mountSocial } from './social.js';
import { mountFamily } from './family.js';
import { mountWatch } from './watch.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
// Keep data OUTSIDE the deployed folder so redeploys never wipe it.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(here, '..', 'trilicit-data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const SETUP_CODE = process.env.SETUP_CODE || '';
// Discord server widget from the old trilicit.live home page. Set DISCORD_ID= (empty) to hide it.
const DISCORD_ID = /^\d*$/.test(process.env.DISCORD_ID ?? '1307264735879888936') ? (process.env.DISCORD_ID ?? '1307264735879888936') : '';
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 500);
const SESSION_DAYS = 90;
const INVITE_DAYS = 7;
const ONLINE_WINDOW_MS = 60_000;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const db = openDb(DATA_DIR);
const now = () => Date.now();
const q = (sql) => db.prepare(sql);
let txDepth = 0; // a transaction started inside another one simply joins it
const tx = (fn) => {
  if (txDepth > 0) return fn();
  db.exec('BEGIN'); txDepth += 1;
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } finally { txDepth -= 1; }
};

// Who did what and when. Kept in the database so the admin can look back at it.
const audit = (userId, action, targetId = null, detail = {}) => {
  try { q('INSERT INTO audit_log (at, user_id, action, target_id, detail) VALUES (?,?,?,?,?)').run(now(), userId, action, targetId, JSON.stringify(detail).slice(0, 2000)); }
  catch (e) { console.error('audit failed:', e.message); }
};

// Members' photos and name colors, looked up by display name for every avatar on every page.
let dirCache = { at: 0, map: new Map() };
function userDirectory() {
  if (Date.now() - dirCache.at > 3000) {
    const map = new Map();
    for (const u of q('SELECT id, display_name, avatar_file, avatar_ver, avatar_still, avatar_anim, name_color, name_color2, name_font, name_effect, status_emoji, status_text FROM users').all()) map.set(u.display_name.toLowerCase(), u);
    dirCache = { at: Date.now(), map };
  }
  return dirCache.map;
}
const refreshDirectory = () => { dirCache.at = 0; };
setDirectory(userDirectory);
// Links to this site (in chat, the forum, walls…) show the name of what they point at. See links.js.
setSiteHosts([(() => { try { return new URL(SITE_URL).hostname; } catch { return ''; } })(), ...String(process.env.SITE_HOSTS || '').split(',').map((h) => h.trim())]);
const linkInfo = createLinkResolver({ q });
setLinkResolver(linkInfo);

// Alerts, push, the optional Discord feed, @mentions and polls (each one is its own file).
const ONLINE_MS = ONLINE_WINDOW_MS;
const push = createPush({ q, now });
const notifier = createNotifier({ q, now }, push);
const discord = createDiscord({ q, now });
const mentions = createMentions({ q, now, onlineMs: ONLINE_MS });
const polls = createPolls({ q, now, tx });
// Things that must happen on time (scheduled texts, poll deadlines) run from the heartbeat; see beat.js.
const beat = createBeat({ q });

// ---------- passwords & tokens ----------
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(24).toString('base64url');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [, saltHex, hashHex] = String(stored).split('$');
  if (!saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
}
// Used when a username does not exist, so a wrong username takes as long as a wrong password.
const DUMMY_HASH = hashPassword(crypto.randomBytes(8).toString('hex'));

function passwordProblem(pw, confirm) {
  if (pw.length < 8) return 'Passwords need at least 8 characters.';
  if (pw.length > 200) return 'That password is too long.';
  if (pw !== confirm) return 'The two passwords do not match.';
  return '';
}
const cleanName = (s, max = 40) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, max);
const cleanUsername = (s) => String(s || '').trim().toLowerCase();
const usernameOk = (u) => /^[a-z0-9._-]{3,24}$/.test(u);
// @everyone, @here and @admins are special words, and group names are @words too, so members can't use them.
const usernameTaken = (u) => isReserved(u) || !!q('SELECT 1 FROM groups WHERE slug = ?').get(u);

// ---------- sessions (random token in a cookie, stored hashed in the database) ----------
function cookieToken(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('sid='));
  return raw ? decodeURIComponent(raw.slice(4)) : '';
}
function setCookie(req, res, value, maxAgeSec) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}
function startSession(req, res, userId) {
  const t = token();
  const csrf = crypto.randomBytes(16).toString('hex');
  q('INSERT INTO sessions (token_hash, user_id, csrf, created_at, expires_at) VALUES (?,?,?,?,?)')
    .run(sha(t), userId, csrf, now(), now() + SESSION_DAYS * 864e5);
  setCookie(req, res, t, SESSION_DAYS * 86400);
  return csrf;
}
const endAllSessions = (userId) => { q('DELETE FROM sessions WHERE user_id = ?').run(userId); cf.revokeUser(userId); };

function csrfOk(req) {
  const given = String(req.get('x-csrf') || req.body?._csrf || '');
  const want = req.csrf || '';
  return want.length > 0 && given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

// 10 wrong tries per address, or per username, locks that out for 15 minutes.
function tooManyTries(...keys) {
  q('DELETE FROM login_attempts WHERE at < ?').run(now() - 15 * 60_000);
  return keys.some((k) => q('SELECT COUNT(*) AS n FROM login_attempts WHERE key = ?').get(k).n >= 10);
}
const recordFail = (...keys) => keys.forEach((k) => q('INSERT INTO login_attempts (key, at) VALUES (?, ?)').run(k, now()));

// ---------- app ----------
const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob: https://*.giphy.com https://media.tenor.com https://c.tenor.com https://tile.openstreetmap.org; media-src 'self' blob:; connect-src 'self' https://api.giphy.com; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; frame-src https://discord.com");
  next();
});

app.use('/static/vendor/leaflet', express.static(path.join(here, 'node_modules', 'leaflet', 'dist'), { maxAge: '7d' }));
app.use('/static', express.static(path.join(here, 'public'), { maxAge: '1h' }));
// Public command-line guides synced from GitHub (learn.js). Mounted before the body parsers and the sign-in gate.
mountLearn(app, { dataDir: DATA_DIR });
app.use(express.urlencoded({ extended: false, limit: '200kb' }));
app.use(express.json({ limit: '50kb' }));
// Crawlers may read only the public front page, llms.txt and the sitemap (see public-pages.js).
app.get('/robots.txt', (req, res) => res.type('text').send(ROBOTS_TXT));
const publicHeaders = (res) => { res.setHeader('X-Robots-Tag', 'index, follow'); res.setHeader('Cache-Control', 'public, max-age=300'); };
app.get('/llms.txt', (req, res) => { publicHeaders(res); res.type('text/plain; charset=utf-8').send(LLMS_TXT); });
app.get('/sitemap.xml', (req, res) => { publicHeaders(res); res.type('application/xml').send(SITEMAP_XML); });
// The service worker receives push alerts; the manifest lets phones add the site to the Home Screen.
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.type('application/javascript; charset=utf-8').sendFile(path.join(here, 'public', 'sw.js'));
});
app.get('/manifest.webmanifest', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('application/manifest+json').send(JSON.stringify({
    name: SITE_NAME, short_name: 'Smiths', description: 'A private family site: forum, photos, videos and files, and chat.',
    start_url: '/', scope: '/', display: 'standalone', orientation: 'any', background_color: '#040a07', theme_color: '#040a07',
    icons: [
      { src: '/static/img/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/static/img/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/static/img/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }));
});

app.use((req, res, next) => {
  const t = cookieToken(req);
  if (t) {
    const row = q(`SELECT u.id, u.username, u.display_name, u.is_admin, s.csrf FROM sessions s JOIN users u ON u.id = s.user_id
                   WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`).get(sha(t), now());
    if (row) { req.user = row; req.csrf = row.csrf; }
  }
  beat.poke();
  next();
});
mountBeat(app, beat);   // /cron/tick: opened once a minute by a cron job (needs no sign-in)

const hasUsers = () => q('SELECT COUNT(*) AS n FROM users').get().n > 0;

function bare(title, inner) {
  return layout({ title, body: `<section class="login card"><img src="/static/img/trililogo.webp" alt="TriLiCiT.Live" class="login-logo"><h1 class="brand big">${brand()}</h1>${inner}</section>` });
}

// ---------- first-time setup: create the admin account ----------
app.get('/setup', (req, res) => {
  if (hasUsers()) return res.redirect('/login');
  res.send(setupPage());
});
function setupPage(error = '', v = {}) {
  return bare('Set up', `
    <p class="muted">First-time setup. Create the admin account (that's you). You'll invite the rest of the family after.</p>
    ${!SETUP_CODE ? '<p class="error">Set SETUP_CODE on the server first, then reload this page.</p>' : ''}
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form method="post" action="/setup" class="stack">
      <label>Setup code<input name="code" type="password" required></label>
      <label>Your name, as the family will see it<input name="display_name" required maxlength="40" value="${esc(v.display_name)}"></label>
      <label>Username (for signing in)<input name="username" required maxlength="24" autocomplete="username" autocapitalize="none" value="${esc(v.username)}" placeholder="letters, numbers, . _ -"></label>
      <label>Password<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
      <label>Password again<input name="confirm" type="password" required minlength="8" autocomplete="new-password"></label>
      <button class="btn primary">Create admin account</button>
    </form>`);
}
app.post('/setup', (req, res) => {
  if (hasUsers()) return res.redirect('/login');
  const ip = `ip:${req.ip}`;
  const v = { display_name: cleanName(req.body.display_name), username: cleanUsername(req.body.username) };
  if (tooManyTries(ip)) return res.status(429).send(setupPage('Too many wrong tries. Wait 15 minutes.', v));
  const code = String(req.body.code || '');
  if (!SETUP_CODE || sha(code) !== sha(SETUP_CODE)) { recordFail(ip); return res.status(401).send(setupPage('Wrong setup code.', v)); }
  if (!v.display_name) return res.status(400).send(setupPage('Please enter your name.', v));
  if (!usernameOk(v.username)) return res.status(400).send(setupPage('Usernames are 3 to 24 letters, numbers, dots, dashes or underscores.', v));
  if (usernameTaken(v.username)) return res.status(400).send(setupPage('That username is reserved. Pick another.', v));
  const problem = passwordProblem(String(req.body.password || ''), String(req.body.confirm || ''));
  if (problem) return res.status(400).send(setupPage(problem, v));
  const id = Number(q('INSERT INTO users (username, display_name, pass_hash, is_admin, created_at) VALUES (?,?,?,1,?)')
    .run(v.username, v.display_name, hashPassword(String(req.body.password)), now()).lastInsertRowid);
  startSession(req, res, id);
  res.redirect('/admin');
});

// ---------- sign in ----------
function loginPage(error = '', username = '') {
  return bare('Sign in', `
    <p class="muted">Thanks for dropping by. If you're here, you clearly know us. Family only: sign in with your own username and password.</p>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form method="post" action="/login" class="stack">
      <label>Username<input name="username" required maxlength="24" autocomplete="username" autocapitalize="none" value="${esc(username)}"></label>
      <label>Password<input name="password" type="password" required autocomplete="current-password"></label>
      <button class="btn primary">Sign in</button>
    </form>
    <p class="muted small">Forgot your password? Ask the site admin for a reset link.</p>`);
}

app.get('/login', (req, res) => {
  if (!hasUsers()) return res.redirect('/setup');
  if (req.user) return res.redirect('/');
  res.send(loginPage());
});

app.post('/login', (req, res) => {
  const username = cleanUsername(req.body.username);
  const ip = `ip:${req.ip}`;
  const uk = `user:${username}`;
  if (tooManyTries(ip, uk)) return res.status(429).send(loginPage('Too many wrong tries. Please wait 15 minutes and try again.', username));
  const u = q('SELECT * FROM users WHERE username = ?').get(username);
  const ok = checkPassword(String(req.body.password || ''), u ? u.pass_hash : DUMMY_HASH) && u && !u.disabled;
  if (!ok) {
    recordFail(ip, uk);
    return res.status(401).send(loginPage('That username and password do not match.', username));
  }
  startSession(req, res, u.id);
  res.redirect('/');
});

app.post('/logout', (req, res) => {
  if (req.user) cf.revokeUser(req.user.id);
  const t = cookieToken(req);
  if (t) q('DELETE FROM sessions WHERE token_hash = ?').run(sha(t));
  setCookie(req, res, '', 0);
  res.redirect('/login');
});

// ---------- invite and reset links (no sign-in needed, the link itself is the key) ----------
function findInvite(t) {
  return q('SELECT * FROM invites WHERE token_hash = ? AND expires_at > ?').get(sha(String(t)), now());
}
function joinPage(inv, t, error = '', username = '') {
  if (inv.kind === 'reset') {
    const u = q('SELECT display_name FROM users WHERE id = ?').get(inv.user_id);
    return bare('New password', `
      <p class="muted">Hi ${esc(u?.display_name)}. Choose a new password.</p>
      ${error ? `<p class="error">${esc(error)}</p>` : ''}
      <form method="post" action="/join/${esc(t)}" class="stack">
        <label>New password<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
        <label>New password again<input name="confirm" type="password" required minlength="8" autocomplete="new-password"></label>
        <button class="btn primary">Save password</button>
      </form>`);
  }
  return bare('Join', `
    <p class="muted">You've been invited as <b class="hl">${esc(inv.display_name)}</b>. Pick a username and password to finish.</p>
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <form method="post" action="/join/${esc(t)}" class="stack">
      <label>Username (for signing in)<input name="username" required maxlength="24" autocomplete="username" autocapitalize="none" value="${esc(username)}" placeholder="letters, numbers, . _ -"></label>
      <label>Password<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
      <label>Password again<input name="confirm" type="password" required minlength="8" autocomplete="new-password"></label>
      <button class="btn primary">Create my account</button>
    </form>`);
}
const deadLink = () => bare('Link expired', '<p class="error">This link has expired or was already used. Ask the site admin for a new one.</p><p><a href="/login">Go to sign in</a></p>');

app.get('/join/:t', (req, res) => {
  const inv = findInvite(req.params.t);
  if (!inv) return res.status(404).send(deadLink());
  res.send(joinPage(inv, req.params.t));
});

app.post('/join/:t', (req, res) => {
  const inv = findInvite(req.params.t);
  if (!inv) return res.status(404).send(deadLink());
  const pw = String(req.body.password || '');
  const problem = passwordProblem(pw, String(req.body.confirm || ''));
  if (inv.kind === 'reset') {
    if (problem) return res.status(400).send(joinPage(inv, req.params.t, problem));
    q('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(pw), inv.user_id);
    q('DELETE FROM invites WHERE token_hash = ?').run(inv.token_hash);
    endAllSessions(inv.user_id);
    startSession(req, res, inv.user_id);
    return res.redirect('/');
  }
  const username = cleanUsername(req.body.username);
  if (!usernameOk(username)) return res.status(400).send(joinPage(inv, req.params.t, 'Usernames are 3 to 24 letters, numbers, dots, dashes or underscores.', username));
  if (q('SELECT 1 FROM users WHERE username = ?').get(username) || usernameTaken(username)) return res.status(400).send(joinPage(inv, req.params.t, 'That username is taken. Try another.', username));
  if (q('SELECT 1 FROM users WHERE display_name = ?').get(inv.display_name)) return res.status(400).send(joinPage(inv, req.params.t, 'Someone already has this name. Ask the admin for a new invite.', username));
  if (problem) return res.status(400).send(joinPage(inv, req.params.t, problem, username));
  const id = Number(q('INSERT INTO users (username, display_name, pass_hash, is_admin, created_at) VALUES (?,?,?,?,?)')
    .run(username, inv.display_name, hashPassword(pw), inv.is_admin, now()).lastInsertRowid);
  q('DELETE FROM invites WHERE token_hash = ?').run(inv.token_hash);
  startSession(req, res, id);
  res.redirect('/');
});

// ---------- public front page for signed-out visitors (members get their dashboard at /) ----------
app.get('/', (req, res, next) => {
  if (req.user) return next();
  publicHeaders(res);
  res.setHeader('Cache-Control', 'no-cache');
  res.send(landingPage({ discordId: DISCORD_ID }));
});

// ---------- guest links (/s/...): one album or folder for someone without an account (albums.js) ----------
// The routes are added further down, once the photo code is ready; this keeps them in front of the sign-in check.
const guestRoutes = express.Router();
app.use(guestRoutes);

// ---------- everything below needs a signed-in member ----------
app.use((req, res, next) => {
  if (req.user) {
    const t = now();
    // A visible page adds ?f=1 to its background requests. Members with a visible page get in-page alerts
    // instead of a push on top of them (see notify.js).
    if (req.query.f === '1' && req.method === 'GET' && req.path.startsWith('/api/')) q('UPDATE users SET last_seen = ?, focus_at = ? WHERE id = ?').run(t, t, req.user.id);
    else q('UPDATE users SET last_seen = ? WHERE id = ?').run(t, req.user.id);
    if (!req.path.startsWith('/api/')) req.user.unread = notifier.unreadCount(req.user.id);
    return next();
  }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'signed out' });
  res.redirect(hasUsers() ? '/login' : '/setup');
});

// CSRF check for every non-multipart POST (multipart routes check after parsing).
app.use((req, res, next) => {
  if (req.method !== 'POST' || req.is('multipart/form-data')) return next();
  if (!csrfOk(req)) return res.status(403).send('This form expired. Go back, refresh the page and try again.');
  next();
});

const page = (req, opts) => layout({ ...opts, user: req.user, csrf: req.csrf });
const csrfField = (req) => `<input type="hidden" name="_csrf" value="${esc(req.csrf)}">`;
const canDelete = (req, ownerId) => ownerId === req.user.id || req.user.is_admin === 1;
const requireAdmin = (req, res, next) => (req.user.is_admin ? next() : res.status(403).send(page(req, { title: 'Admins only', body: '<p>Only the site admin can open this page.</p>' })));

const onlineNames = () => q('SELECT display_name FROM users WHERE last_seen > ? AND disabled = 0 ORDER BY display_name').all(now() - ONLINE_WINDOW_MS).map((r) => r.display_name);

const ctx = {
  db, q, tx, now, when, audit, page, csrfField, csrfOk, canDelete, requireAdmin, onlineNames, refreshDirectory, userDirectory,
  UPLOAD_DIR, DATA_DIR, MAX_UPLOAD_MB, ONLINE_WINDOW_MS, tooManyTries, recordFail, beat,
  hashPassword, checkPassword, passwordProblem, endAllSessions, startSession,
};
// New files in the Photo/Vid & Files area: tell the people who asked to hear about them (never with file names).
ctx.onUploaded = ({ user, count, folder, folderId }) => {
  if (!count) return;
  const others = mentions.users().map((u) => u.id).filter((id) => id !== user.id);
  const url = folderId ? `/media?folder=${folderId}` : '/media';
  notifier.notify({
    to: others, type: 'files', actor: user.id, title: (n) => (n > 1 ? `${n} new uploads in Photo/Vid & Files` : `${user.display_name} added ${count} file${count === 1 ? '' : 's'}`),
    body: `${count} file${count === 1 ? '' : 's'} in ${folder}`, url, ref: 'files', merge: true, pushEvery: 120_000,
  });
  discord.post('files', { title: `🖼️ ${user.display_name} added ${count} file${count === 1 ? '' : 's'} to ${folder}`, url, author: user.display_name });
};
// Opening the files page means the "new files" alerts have been seen.
ctx.onFilesViewed = (user) => { notifier.markRead(user.id, { sql: "type = 'files'" }); };
ctx.mentions = mentions;
// Opening a photo clears the alerts about comments and reactions on it.
ctx.onFileViewed = (user, fileId) => { notifier.markRead(user.id, { sql: 'url = ? OR url LIKE ?', args: [`/media/${fileId}`, `/media/${fileId}#%`] }); };
const fileWord = (f) => (f.kind === 'photo' ? 'photo' : f.kind === 'video' ? 'video' : f.kind === 'audio' ? 'song' : 'file');
// A comment under a photo, video or file: anyone @mentioned hears first, then the uploader and earlier commenters.
// Alerts never carry the file name, the same as upload alerts.
ctx.onFileComment = ({ user, file, body, commentId }) => {
  const url = `/media/${file.id}#c${commentId}`;
  const parsed = mentions.parse(body);
  const got = new Set();
  for (const [id, why] of mentions.targets(parsed, user.id)) {
    for (const uid of notifier.notify({ to: [id], type: 'mention', actor: user.id, title: `${mentions.titleFor(user.display_name, why)} on a ${fileWord(file)}`, body: snippet(body), url, ref: `filec:${commentId}`, urgent: true })) got.add(uid);
  }
  const others = q('SELECT DISTINCT user_id FROM file_comments WHERE file_id = ?').all(file.id).map((r) => r.user_id);
  const to = [file.user_id, ...others].filter((id) => id !== user.id && !got.has(id));
  notifier.notify({
    to, type: 'reply', actor: user.id, url, ref: `file:${file.id}`, merge: true, pushEvery: 60_000,
    title: (n) => (n > 1 ? `${n} new comments on a ${fileWord(file)}` : `${user.display_name} commented on ${file.user_id === user.id ? 'their' : 'a'} ${fileWord(file)}`),
    body: `${user.display_name}: ${snippet(body, 120)}`,
  });
};
// A reaction on your photo: one quiet, merged alert to the uploader (never a push storm).
ctx.onFileReaction = ({ user, file, emoji }) => {
  if (file.user_id === user.id) return;
  notifier.notify({
    to: [file.user_id], type: 'reply', actor: user.id, url: `/media/${file.id}`, ref: `filereact:${file.id}`, merge: true, pushEvery: 30 * 60_000,
    title: (n) => (n > 1 ? `${n} reactions on your ${fileWord(file)}` : `${user.display_name} reacted ${emoji} to your ${fileWord(file)}`), body: '',
  });
};
// A poll closed (by hand or by its deadline): the person who made it and everyone who voted hear the result.
polls.hooks.closed.push((pollId) => {
  try {
    const p = q('SELECT * FROM polls WHERE id = ?').get(pollId); if (!p) return;
    const chatRow = q('SELECT id FROM chat WHERE poll_id = ?').get(pollId);
    const url = p.thread_id ? `/forum/${p.thread_id}#poll` : chatRow ? `/chat?m=${chatRow.id}` : '/chat';
    const voters = q('SELECT DISTINCT user_id FROM poll_votes WHERE poll_id = ?').all(pollId).map((r) => r.user_id);
    notifier.notify({ to: [p.created_by, ...voters].filter(Boolean), type: 'poll', title: `Poll closed: ${snippet(p.question, 80)}`, body: polls.resultText(polls.shape(pollId, 0)), url, ref: `pollclosed:${pollId}` });
  } catch (e) { console.error('poll result alert failed:', e.message); }
});
setInterval(() => { try { polls.closeDue(); } catch (e) { console.error('poll timer failed:', e.message); } }, Number(process.env.POLL_TICK_MS) || 30_000).unref();
// Text messages (Twilio): see sms.js. Each member's number, scheduling and sending all live there.
const sms = createSms({ q, now, tx, audit }, { notifier });
beat.add('polls', () => polls.closeDue());
beat.add('texts', (source) => sms.tick(source));

// ---------- members (admin) ----------
function adminPage(req, { link = '', linkFor = '', error = '' } = {}) {
  const users = q('SELECT u.*, (SELECT COUNT(*) FROM files f WHERE f.user_id = u.id) AS n_files FROM users u ORDER BY u.display_name').all();
  const pending = q(`SELECT i.*, u.display_name AS for_name FROM invites i LEFT JOIN users u ON u.id = i.user_id
                     WHERE i.expires_at > ? ORDER BY i.created_at DESC`).all(now());
  return page(req, {
    title: 'Members', active: 'admin', body: `
    <div class="page-head"><h1>Members</h1><span class="row"><span class="muted">${users.length} account${users.length === 1 ? '' : 's'}</span><a class="btn small" href="/admin/activity">Activity log (who uploaded what)</a><a class="btn small" href="/admin/groups">Ping groups</a><a class="btn small" href="/admin/boards">Forum boards</a><a class="btn small" href="/admin/discord">Discord feed</a><a class="btn small" href="/admin/texts">Texting</a></span></div>
    ${link ? `<section class="card linkbox">
      <h2>Link for ${esc(linkFor)}</h2>
      <p class="muted">Send this to them by text or email. It works once and expires in ${INVITE_DAYS} days. It won't be shown again.</p>
      <div class="copy-row"><input readonly value="${esc(link)}" id="newlink"><button type="button" class="btn" data-copy="#newlink">Copy</button></div>
    </section>` : ''}
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <section class="card">
      <h2>Invite someone</h2>
      <form method="post" action="/admin/invite" class="row invite-form">
        ${csrfField(req)}
        <input name="display_name" required maxlength="40" placeholder="Their name as everyone will see it, e.g. Uncle Ray">
        <label class="check"><input type="checkbox" name="is_admin" value="1"> Also an admin</label>
        <button class="btn primary">Make invite link</button>
      </form>
    </section>
    <section class="card">
      <h2>Family accounts</h2>
      <div class="table-wrap"><table class="members">
        <thead><tr><th>Name</th><th>Username</th><th>Uploads</th><th>Last seen</th><th></th></tr></thead>
        <tbody>${users.map((u) => `
          <tr class="${u.disabled ? 'off' : ''}">
            <td>${avatar(u.display_name, 'sm')} ${nameTag(u.display_name)}${u.is_admin ? ' <span class="tag">admin</span>' : ''}${u.disabled ? ' <span class="tag off">blocked</span>' : ''}</td>
            <td class="mono">${esc(u.username)}</td>
            <td><a href="/admin/activity?user=${u.id}&amp;action=upload">${u.n_files}</a></td>
            <td class="muted">${u.last_seen ? when(u.last_seen) : 'never'}</td>
            <td class="actions">
              <details><summary class="btn small">Manage</summary>
                <div class="menu">
                  <form method="post" action="/admin/user/${u.id}/rename" class="row">${csrfField(req)}<input name="display_name" maxlength="40" aria-label="Display name" value="${esc(u.display_name)}"><button class="btn small">Rename</button></form>
                  <form method="post" action="/admin/user/${u.id}/reset">${csrfField(req)}<button class="btn small">Make password reset link</button></form>
                  ${u.id !== req.user.id ? `
                  <form method="post" action="/admin/user/${u.id}/${u.disabled ? 'enable' : 'disable'}" ${u.disabled ? '' : 'data-confirm="Block this account? They will be signed out and cannot sign in until you unblock them. Their posts stay."'}>${csrfField(req)}<button class="btn small ${u.disabled ? '' : 'danger'}">${u.disabled ? 'Unblock' : 'Block account'}</button></form>
                  <form method="post" action="/admin/user/${u.id}/admin">${csrfField(req)}<button class="btn small">${u.is_admin ? 'Remove admin' : 'Make admin'}</button></form>` : ''}
                </div>
              </details>
            </td>
          </tr>`).join('')}</tbody>
      </table></div>
    </section>
    ${pending.length ? `<section class="card">
      <h2>Open links</h2>
      <ul class="list">${pending.map((i) => `<li class="row between">
        <span>${i.kind === 'reset' ? `Password reset for <b>${esc(i.for_name)}</b>` : `Invite for <b>${esc(i.display_name)}</b>${i.is_admin ? ' (admin)' : ''}`}
        <span class="muted"> · expires ${new Date(i.expires_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span></span>
        <form method="post" action="/admin/link/${i.token_hash}/cancel">${csrfField(req)}<button class="link danger">Cancel</button></form></li>`).join('')}</ul>
    </section>` : ''}`,
  });
}

const linkUrl = (req, t) => `${req.protocol}://${req.get('host')}/join/${t}`;
function makeLink(req, fields) {
  const t = token();
  q('INSERT INTO invites (token_hash, kind, display_name, is_admin, user_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(sha(t), fields.kind, fields.display_name ?? null, fields.is_admin ? 1 : 0, fields.user_id ?? null, req.user.id, now(), now() + INVITE_DAYS * 864e5);
  return linkUrl(req, t);
}
const nameTaken = (name, exceptId = 0) =>
  q('SELECT 1 FROM users WHERE display_name = ? AND id != ?').get(name, exceptId) ||
  q("SELECT 1 FROM invites WHERE kind = 'invite' AND display_name = ? COLLATE NOCASE AND expires_at > ?").get(name, now());

app.get('/admin', requireAdmin, (req, res) => res.send(adminPage(req)));

app.post('/admin/invite', requireAdmin, (req, res) => {
  const name = cleanName(req.body.display_name);
  if (!name) return res.status(400).send(adminPage(req, { error: 'Type their name first.' }));
  if (nameTaken(name)) return res.status(400).send(adminPage(req, { error: `Someone already has the name "${name}", or has an open invite with it.` }));
  const link = makeLink(req, { kind: 'invite', display_name: name, is_admin: req.body.is_admin === '1' });
  res.send(adminPage(req, { link, linkFor: name }));
});

function targetUser(req, res) {
  const u = q('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!u) res.status(404).send(adminPage(req, { error: 'No such member.' }));
  return u;
}
app.post('/admin/user/:id/reset', requireAdmin, (req, res) => {
  const u = targetUser(req, res); if (!u) return;
  q("DELETE FROM invites WHERE kind = 'reset' AND user_id = ?").run(u.id);
  res.send(adminPage(req, { link: makeLink(req, { kind: 'reset', user_id: u.id }), linkFor: `${u.display_name} (password reset)` }));
});
app.post('/admin/user/:id/rename', requireAdmin, (req, res) => {
  const u = targetUser(req, res); if (!u) return;
  const name = cleanName(req.body.display_name);
  if (!name) return res.status(400).send(adminPage(req, { error: 'A name cannot be empty.' }));
  if (nameTaken(name, u.id)) return res.status(400).send(adminPage(req, { error: `Someone already has the name "${name}".` }));
  q('UPDATE users SET display_name = ? WHERE id = ?').run(name, u.id);
  res.redirect('/admin');
});
app.post('/admin/user/:id/:action(disable|enable|admin)', requireAdmin, (req, res) => {
  const u = targetUser(req, res); if (!u) return;
  if (u.id === req.user.id) return res.status(400).send(adminPage(req, { error: "You can't change your own access here." }));
  if (req.params.action === 'disable') { q('UPDATE users SET disabled = 1 WHERE id = ?').run(u.id); endAllSessions(u.id); }
  if (req.params.action === 'enable') q('UPDATE users SET disabled = 0 WHERE id = ?').run(u.id);
  if (req.params.action === 'admin') q('UPDATE users SET is_admin = 1 - is_admin WHERE id = ?').run(u.id);
  res.redirect('/admin');
});
app.post('/admin/link/:hash/cancel', requireAdmin, (req, res) => {
  q('DELETE FROM invites WHERE token_hash = ?').run(String(req.params.hash));
  res.redirect('/admin');
});

// ---------- files, folders and private files (files.js), photo extras (photos.js), albums and guest links (albums.js) ----------
const photos = createPhotos(ctx);
ctx.photos = photos;
const F = mountFiles(app, ctx);
ctx.F = F;
mountPhotos(app, ctx, F, photos);
const albums = mountAlbums(app, ctx, F, photos);
mountGuest(guestRoutes, ctx, photos, albums);
const { withUpload, saveFiles, attachmentsHtml, uploadInput, fileTile, systemFolder } = F;

// ---------- profile walls, songs, Top 8, themes, status board, stories (social.js); calendar, recipes, tree (family.js) ----------
mountSocial(app, ctx, F, { notifier, mentions });
mountFamily(app, ctx, F, { notifier, mentions });
mountWatch(app, ctx, F, { notifier, mentions });
// Chat and watch-party pages build messages in the browser; they ask here what a link to this site points at.
app.get('/api/link-info', (req, res) => {
  const out = {};
  for (const p of [].concat(req.query.p || []).slice(0, 25)) {
    const path = String(p).slice(0, 300);
    if (!path.startsWith('/') || path.startsWith('//')) continue;
    try { out[path] = linkInfo(path); } catch { out[path] = null; }
  }
  res.json({ links: out });
});

// ---------- your account, profiles and the family page (profile.js) ----------
mountProfile(app, ctx, F);

// ---------- home ----------
app.get('/', (req, res) => {
  const threads = q(`SELECT t.*, u.display_name AS author, (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id) - 1 AS replies
                     FROM threads t JOIN users u ON u.id = t.user_id ORDER BY last_activity DESC LIMIT 5`).all();
  const latest = q("SELECT * FROM files WHERE kind IN ('photo','video') AND is_private = 0 AND live_of IS NULL ORDER BY id DESC LIMIT 12").all();
  const recentAlbums = q(`SELECT a.*, (SELECT COUNT(*) FROM album_items ai JOIN files f ON f.id = ai.file_id WHERE ai.album_id = a.id AND f.live_of IS NULL) AS n FROM albums a
                          ORDER BY COALESCE(NULLIF(a.event_date, ''), date(a.created_at / 1000, 'unixepoch')) DESC, a.id DESC LIMIT 4`).all();
  const chat = q('SELECT c.*, u.display_name AS author FROM chat c JOIN users u ON u.id = c.user_id WHERE c.deleted = 0 AND c.thread_root IS NULL ORDER BY c.id DESC LIMIT 4').all().reverse();
  const mentions = q('SELECT COUNT(*) AS n FROM chat_mentions m JOIN chat c ON c.id = m.chat_id WHERE m.user_id = ? AND m.chat_id > ? AND c.deleted = 0').get(req.user.id, q('SELECT mention_read FROM users WHERE id = ?').get(req.user.id).mention_read).n;
  const online = onlineNames().filter((n) => n !== req.user.display_name);
  const first = shortName(req.user.display_name);
  // Photo of the week (and Throwback Thursday) are half-width cards; the albums card fills the gap beside an odd one.
  const photoCards = ctx.photoCards ? ctx.photoCards(req) : '';
  const halfCards = (photoCards.match(/<section class="card(?![^"]*\bwide\b)/g) || []).length;
  res.send(page(req, {
    title: 'Home', active: 'home', body: `
    <section class="hello">
      <h1>Yo, ${esc(first)} <span class="wave">⚡</span></h1>
      <p class="muted">${online.length ? `<span class="live">●</span> Here right now: ${online.map(nameTag).join(', ')}` : 'Nobody else is on right now.'}</p>
    </section>
    ${ctx.watchBanner ? ctx.watchBanner(req) : ''}
    ${ctx.storyBar ? ctx.storyBar(req) : ''}
    ${ctx.todayBanner ? ctx.todayBanner(req) : ''}
    <div class="grid-home">
      ${ctx.statusCard ? ctx.statusCard(req) : ''}
      ${ctx.upcomingCard ? ctx.upcomingCard(req) : ''}
      <section class="card">
        <div class="card-head"><h2>Forum</h2><a href="/forum" class="btn small">New thread</a></div>
        ${threads.length ? `<ul class="list">${threads.map((t) => `
          <li><a href="/forum/${t.id}">${esc(t.title)}</a>
          <span class="muted">${esc(t.author)} · ${t.replies} repl${t.replies === 1 ? 'y' : 'ies'} · ${when(t.last_activity)}</span></li>`).join('')}</ul>`
          : '<p class="muted">No threads yet. Start the first one.</p>'}
      </section>
      <section class="card">
        <div class="card-head"><h2>Chat</h2><a href="/chat" class="btn small">Open chat${mentions ? ` <span class="count-badge">${mentions}</span>` : ''}</a></div>
        ${chat.length ? `<ul class="list chat-mini">${chat.map((m) => `<li>${avatar(m.author, 'sm')}<span>${chatSnippet(m)}</span></li>`).join('')}</ul>`
          : '<p class="muted">Nobody has said anything yet.</p>'}
      </section>
      <section class="card wide">
        <div class="card-head"><h2>Latest photos &amp; videos</h2><a href="/media" class="btn small">Upload</a></div>
        ${latest.length ? `<div class="tiles home-tiles">${latest.map((f) => fileTile(f)).join('')}</div>` : '<p class="muted">No photos yet.</p>'}
      </section>
      ${photoCards}
      ${recentAlbums.length ? `<section class="card${halfCards % 2 ? '' : ' wide'}">
        <div class="card-head"><h2>🎉 Event albums</h2><a href="/albums" class="btn small">All albums</a></div>
        <div class="album-grid small">${recentAlbums.map((a) => { const c = albums.coverOf(a); return `<a class="album-card" href="/albums/${a.id}"><span class="album-cover">${c ? `<img src="${photos.thumbUrl(c)}" alt="" loading="lazy">` : `<span class="album-empty">${esc(a.icon || '🎉')}</span>`}</span><span class="album-info"><b>${esc(a.icon)} ${esc(a.name)}</b><span class="muted small">${a.n} item${a.n === 1 ? '' : 's'}</span></span></a>`; }).join('')}</div>
      </section>` : ''}
      ${DISCORD_ID ? `<section class="card wide">
        <div class="card-head"><h2>Discord</h2><a href="https://discord.com/channels/${DISCORD_ID}" target="_blank" rel="noopener noreferrer" class="btn small">Open Discord</a></div>
        <div class="discord"><iframe src="https://discord.com/widget?id=${DISCORD_ID}&amp;theme=dark" title="Our Discord" loading="lazy" sandbox="allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts"></iframe></div>
      </section>` : ''}
    </div>
    <script src="/static/js/stories.js" defer></script>`,
  }));
});

// ---------- notifications, polls, groups, the optional Discord feed (own files) ----------
mountNotify(app, ctx, notifier, push);
mountPolls(app, ctx, polls);
mountGroups(app, ctx);
mountDiscord(app, ctx, discord);
mountSms(app, ctx, sms);

// ---------- forum: boards, threads, pinned and locked threads (forum.js) ----------
mountForum(app, ctx, F, { mentions, notifier, discord, polls });

// ---------- live chat (chatapi.js) ----------
mountChat(app, ctx, F, { mentions, notifier, discord, polls });

app.use((req, res) => res.status(404).send(page(req, { title: 'Not found', body: '<p>Nothing here. <a href="/">Go home</a></p>' })));

app.listen(PORT, () => {
  beat.start();
  console.log(`Smackdown Smiths running on port ${PORT}. Data folder: ${DATA_DIR}`);
  if (!hasUsers()) console.log(SETUP_CODE ? 'No accounts yet: open /setup to create the admin account.' : 'No accounts yet: set SETUP_CODE, then open /setup.');
});
