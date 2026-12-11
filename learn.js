// ---------- Learn: public command-line guides, synced from GitHub ----------
// Every branch of each repository in LEARN_PROJECTS becomes a version at /learn/<project>/<branch>/.
// The site asks GitHub for the branch list every few minutes (or right away when the optional webhook fires),
// downloads a branch only when its newest commit changes, and keeps the files in DATA_DIR/learn.
// Push to a branch, or create a new one, and it shows up on /learn by itself.
//
// The guides run sealed off from the members area: they are served with a CSP "sandbox", so the browser treats
// them as a separate, anonymous site that can't read the sign-in cookie or call the member pages.
// (Side effect: progress the guides save in localStorage isn't kept between visits here.)
//
// Without a token the site reads public repositories the way `git ls-remote` and GitHub's "Download ZIP" do
// (github.com and codeload.github.com). Those don't count against the API's limit of 60 requests an hour,
// which a shared host's address often has used up already.
//
// Optional environment variables (set them in Hostinger, never in code or on GitHub):
//   GITHUB_TOKEN           a read-only token: the site then uses the GitHub API instead (needed for private repos)
//   GITHUB_WEBHOOK_SECRET  turns on POST /learn/hook, so a push appears instantly instead of within minutes
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { esc, SITE_NAME, SITE_URL } from './views.js';

// The guides. Add a repository here and all of its branches appear on /learn.
export const LEARN_PROJECTS = [
  {
    slug: 'terminal-options', repo: 'TriLiCiT/Terminal-Options', name: 'Terminal-Options',
    blurb: 'Linux, Arch and WSL terminal commands, with every option explained in depth.',
    // Optional download button. GitHub Actions in that repo rebuilds this file on every push to main.
    app: {
      label: 'Get the Android app',
      url: 'https://github.com/TriLiCiT/Terminal-Options/releases/download/app-main/Command-Galaxy.apk',
      note: 'Command Galaxy for Android 8 or newer. Works offline and saves your progress.',
    },
  },
  {
    slug: 'git-commands', repo: 'TriLiCiT/Git-Commands', name: 'Git-Commands',
    blurb: 'Every Git command, with real-life uses for each one.',
  },
];
// Short addresses for a favourite version. /learn/command-galaxy/ serves Terminal-Options' "command-galaxy" branch
// when there is one, and otherwise the repository's main (default) branch.
export const LEARN_SHORTCUTS = [
  { slug: 'command-galaxy', project: 'terminal-options', branches: ['command-galaxy', '@default'] },
];

// The three LEARN_GITHUB_* overrides are only for local testing.
const API = String(process.env.LEARN_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const WEB = String(process.env.LEARN_GITHUB_WEB || 'https://github.com').replace(/\/+$/, '');
const CODELOAD = String(process.env.LEARN_GITHUB_CODELOAD || 'https://codeload.github.com').replace(/\/+$/, '');
const UA = 'trilicit.live-learn';
const TOKEN = process.env.GITHUB_TOKEN || '';
const HOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || '';
const REFRESH_MS = 3 * 60 * 1000;          // how often to ask GitHub for new pushes and branches
const RETRY_FAILED_MS = 30 * 60 * 1000;    // a version that failed to download is retried after this
const MAX_DOWNLOAD = 40 * 1024 * 1024;     // compressed size limit per version
const MAX_UNPACKED = 200 * 1024 * 1024;    // unpacked size limit per version
const MAX_FILES = 8000;

// The guides may load fonts from these two font services; nothing else outside this site.
const APP_CSP = [
  'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads',
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
  "font-src 'self' data: https://cdn.jsdelivr.net https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SHA_RE = /^[0-9a-f]{40}$/;

export function mountLearn(app, { dataDir }) {
  const root = path.join(dataDir, 'learn');
  const stateFile = path.join(root, 'state.json');
  fs.mkdirSync(path.join(root, 'builds'), { recursive: true });

  /* ---------- remembered state (survives restarts, so nothing is downloaded twice) ---------- */
  let state = { projects: {} };
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  if (!state.projects) state.projects = {};
  const ps = (slug) => {
    const s = state.projects[slug] || (state.projects[slug] = {});
    s.etags ||= {}; s.commits ||= {}; s.builds ||= {}; s.failed ||= {};
    return s;
  };
  const buildDir = (p, sha) => path.join(root, 'builds', p.slug, sha);
  for (const p of LEARN_PROJECTS) {            // drop builds whose folder has gone missing
    const s = ps(p.slug);
    for (const sha of Object.keys(s.builds)) if (!SHA_RE.test(sha) || !fs.existsSync(buildDir(p, sha))) delete s.builds[sha];
  }
  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const tmp = `${stateFile}.tmp`;
      fsp.writeFile(tmp, JSON.stringify(state)).then(() => fsp.rename(tmp, stateFile)).catch((e) => console.error('learn: could not save state', e.message));
    }, 300);
  }

  /* ---------- talking to GitHub ---------- */
  function ghHeaders() {
    const h = { Accept: 'application/vnd.github+json', 'User-Agent': UA, 'X-GitHub-Api-Version': '2022-11-28' };
    if (TOKEN) h.Authorization = `Bearer ${TOKEN}`;
    return h;
  }
  const missingError = () => { const e = new Error('not found on GitHub'); e.missing = true; return e; };
  // API (token only). Conditional requests: when nothing changed GitHub answers 304, which doesn't use up the limit.
  async function gh(pathname, s, etagKey) {
    const headers = ghHeaders();
    if (etagKey && s.etags[etagKey]) headers['If-None-Match'] = s.etags[etagKey];
    const res = await fetch(API + pathname, { headers, signal: AbortSignal.timeout(15000) });
    if (res.status === 304) return null;
    if (res.status === 404) throw missingError();
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
      throw new Error('GitHub rate limit reached; trying again in a few minutes');
    }
    if (res.status === 401 || res.status === 403) throw new Error(`GitHub refused the token (${res.status}); check GITHUB_TOKEN`);
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    if (etagKey) s.etags[etagKey] = res.headers.get('etag') || '';
    return res.json();
  }
  // No token: the branch list from the git protocol's ref advertisement (what `git ls-remote` reads).
  // It also names the default branch (symref=HEAD:refs/heads/<name>). Pull-request refs are skipped.
  async function gitRefs(p) {
    const res = await fetch(`${WEB}/${p.repo}.git/info/refs?service=git-upload-pack`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (res.status === 401 || res.status === 404) throw missingError();   // GitHub answers 401 for missing and private repos alike
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return parseRefs(await readLimited(res, 4 * 1024 * 1024));
  }
  // No token: a commit's message, date and author from the branch's public commit feed. Optional: a version
  // works without them, and a miss is simply tried again at the next check.
  async function feedCommit(p, b) {
    const ref = b.name.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`${WEB}/${p.repo}/commits/${ref}.atom`, { headers: { 'User-Agent': UA, Accept: 'application/atom+xml' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`commit feed answered ${res.status}`);
    return commitFromFeed((await readLimited(res, 2 * 1024 * 1024)).toString('utf8'), b.sha);
  }
  async function apiCommit(p, b, s) {
    const c = await gh(`/repos/${p.repo}/commits/${b.sha}`, s, null);
    if (!c || !c.commit) return null;
    return {
      date: (c.commit.committer && c.commit.committer.date) || (c.commit.author && c.commit.author.date) || '',
      message: String(c.commit.message || '').split('\n')[0].slice(0, 160),
      author: (c.author && c.author.login) || (c.commit.author && c.commit.author.name) || '',
    };
  }

  const refreshing = new Map();
  function refresh(p, { force = false } = {}) {
    const s = ps(p.slug);
    if (!force && Date.now() - (s.checkedAt || 0) < REFRESH_MS) return Promise.resolve();
    if (refreshing.has(p.slug)) return refreshing.get(p.slug);
    const job = doRefresh(p, s)
      .catch((e) => {
        s.error = e.missing ? 'missing' : String(e.message || e);
        if (e.missing) { s.branches = []; s.etags = {}; }
        s.checkedAt = Date.now();
        if (!e.missing) console.error(`learn: ${p.repo}: ${s.error}`);
      })
      .finally(() => { refreshing.delete(p.slug); save(); });
    refreshing.set(p.slug, job);
    return job;
  }
  async function doRefresh(p, s) {
    if (TOKEN) {
      const info = await gh(`/repos/${p.repo}`, s, 'info');
      if (info) s.info = { defaultBranch: info.default_branch, url: info.html_url };
      const list = await gh(`/repos/${p.repo}/branches?per_page=100`, s, 'branches');
      if (list) s.branches = list.filter((b) => b && b.commit && SHA_RE.test(b.commit.sha)).map((b) => ({ name: String(b.name), sha: b.commit.sha }));
    } else {
      const refs = await gitRefs(p);
      s.info = { defaultBranch: refs.head || (s.info && s.info.defaultBranch) || '', url: `https://github.com/${p.repo}` };
      s.branches = refs.branches;
      s.etags = {};                      // API answers are stale once the token is gone
    }
    s.branches ||= [];
    for (const b of s.branches) {
      if (s.commits[b.sha]) continue;
      try {
        const c = TOKEN ? await apiCommit(p, b, s) : await feedCommit(p, b);
        if (c) s.commits[b.sha] = c;
      } catch (e) {
        console.error(`learn: ${p.repo} ${b.name}: no commit details yet (${e.message})`);
      }
    }
    const live = new Set(s.branches.map((b) => b.sha));
    for (const sha of Object.keys(s.commits)) if (!live.has(sha)) delete s.commits[sha];
    for (const sha of Object.keys(s.failed)) if (!live.has(sha)) delete s.failed[sha];
    s.error = '';
    s.checkedAt = Date.now();
    await prune(p, s, live);
    queueBuilds(p, s);
  }

  /* ---------- downloading a version ---------- */
  const building = new Map();
  function ensureBuild(p, sha) {
    const s = ps(p.slug);
    if (s.builds[sha]) return Promise.resolve(s.builds[sha]);
    const key = `${p.slug}@${sha}`;
    if (!building.has(key)) {
      building.set(key, build(p, sha)
        .then((b) => { s.builds[sha] = b; delete s.failed[sha]; save(); return b; })
        .catch((e) => { s.failed[sha] = { at: Date.now(), message: String(e.message || e) }; save(); throw e; })
        .finally(() => building.delete(key)));
    }
    return building.get(key);
  }
  function queueBuilds(p, s) {
    // one at a time, newest first, so a burst of new branches never hammers GitHub
    let chain = Promise.resolve();
    for (const b of byNewest(s)) {
      const f = s.failed[b.sha];
      if (s.builds[b.sha] || (f && Date.now() - f.at < RETRY_FAILED_MS)) continue;
      chain = chain.then(() => ensureBuild(p, b.sha)).catch((e) => console.error(`learn: ${p.repo} ${b.name}: ${e.message}`));
    }
  }
  async function readLimited(res, max) {
    const reader = res.body.getReader();
    const parts = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) { await reader.cancel(); throw new Error('this version is too big to download'); }
      parts.push(value);
    }
    return Buffer.concat(parts);
  }
  async function build(p, sha) {
    if (!SHA_RE.test(sha)) throw new Error('bad commit id');
    const url = TOKEN ? `${API}/repos/${p.repo}/tarball/${sha}` : `${CODELOAD}/${p.repo}/tar.gz/${sha}`;
    const res = await fetch(url, { headers: TOKEN ? ghHeaders() : { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw new Error(`download failed (GitHub answered ${res.status})`);
    const tar = zlib.gunzipSync(await readLimited(res, MAX_DOWNLOAD), { maxOutputLength: MAX_UNPACKED });
    const dest = buildDir(p, sha);
    const tmp = `${dest}.tmp-${crypto.randomBytes(4).toString('hex')}`;
    await fsp.mkdir(tmp, { recursive: true });
    try {
      const files = untar(tar, tmp);
      const html = files.filter((f) => /\.html?$/i.test(f) && !/(^|\/)node_modules\//.test(f));
      const entry = pickEntry(html);
      const title = entry ? readTitle(path.join(tmp, ...entry.split('/'))) : '';
      await fsp.rm(dest, { recursive: true, force: true });
      await fsp.rename(tmp, dest);
      return { entry, title, files: files.length, at: Date.now() };
    } catch (e) {
      await fsp.rm(tmp, { recursive: true, force: true });
      throw e;
    }
  }
  // remove versions that are no longer the newest commit of any branch
  async function prune(p, s, live) {
    for (const sha of Object.keys(s.builds)) if (!live.has(sha)) delete s.builds[sha];
    const dir = path.join(root, 'builds', p.slug);
    let names = [];
    try { names = await fsp.readdir(dir); } catch { return; }
    for (const n of names) {
      if (live.has(n) || n.includes('.tmp-')) continue;
      await fsp.rm(path.join(dir, n), { recursive: true, force: true }).catch(() => {});
    }
  }

  /* ---------- serving ---------- */
  const statics = new Map();
  const staticFor = (dir) => {
    if (!statics.has(dir)) {
      if (statics.size > 200) statics.clear();
      statics.set(dir, express.static(dir, { index: ['index.html'], dotfiles: 'ignore', maxAge: 60 * 1000, fallthrough: true }));
    }
    return statics.get(dir);
  };
  const publicHeaders = (res) => { res.setHeader('X-Robots-Tag', 'index, follow'); };
  const appHeaders = (res) => {
    publicHeaders(res);
    res.setHeader('Content-Security-Policy', APP_CSP);
    res.setHeader('Access-Control-Allow-Origin', '*');   // sandboxed pages load their own fonts cross-origin
  };
  const withTimeout = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);

  const router = express.Router();

  // GitHub webhook (optional): Settings > Webhooks > Payload URL https://trilicit.live/learn/hook,
  // content type application/json, the same secret as GITHUB_WEBHOOK_SECRET, "Just the push event".
  router.post('/hook', express.raw({ type: () => true, limit: '2mb' }), (req, res) => {
    if (!HOOK_SECRET) return res.status(404).end();
    const got = Buffer.from(String(req.get('x-hub-signature-256') || ''));
    const want = Buffer.from('sha256=' + crypto.createHmac('sha256', HOOK_SECRET).update(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)).digest('hex'));
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(401).json({ error: 'bad signature' });
    let body = {};
    try { body = JSON.parse(req.body.toString('utf8')); } catch { /* ping events can be form-encoded */ }
    const full = String((body.repository && body.repository.full_name) || '').toLowerCase();
    const p = LEARN_PROJECTS.find((x) => x.repo.toLowerCase() === full);
    if (p) refresh(p, { force: true });
    res.status(202).json({ ok: true, project: p ? p.slug : null });
  });

  router.get('/', async (req, res) => {
    await withTimeout(Promise.all(LEARN_PROJECTS.map((p) => (ps(p.slug).checkedAt ? (refresh(p), null) : refresh(p)))), 8000);
    publicHeaders(res);
    res.setHeader('Cache-Control', 'no-cache');
    res.send(hubPage());
  });

  router.use(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const [pathname, query] = req.url.split('?');
    const qs = query ? `?${query}` : '';
    const raw = pathname.split('/');
    let segs;
    try { segs = raw.map((x) => decodeURIComponent(x)); } catch { return notFound(res); }

    let p, branch, base, restIdx;
    const sc = LEARN_SHORTCUTS.find((x) => x.slug === segs[1]);
    if (sc) {
      p = LEARN_PROJECTS.find((x) => x.slug === sc.project);
      base = `/learn/${sc.slug}/`;
      if (segs.length === 2) return res.redirect(301, base + qs);
      const s = ps(p.slug);
      if (!s.checkedAt) await withTimeout(refresh(p), 8000); else refresh(p);
      branch = shortcutBranch(sc, s);
      if (!branch) return unavailable(res, p, s);
      restIdx = 2;
    } else {
      p = LEARN_PROJECTS.find((x) => x.slug === segs[1]);
      if (!p) return notFound(res);
      if (segs.length === 2) return res.redirect(301, `/learn/${p.slug}/${qs}`);
      const s = ps(p.slug);
      if (!s.checkedAt) await withTimeout(refresh(p), 8000); else refresh(p);
      if (segs.length === 3 && segs[2] === '') {
        const def = (s.info && s.info.defaultBranch) || (s.branches && s.branches[0] && s.branches[0].name);
        if (!def) return unavailable(res, p, s);
        return res.redirect(302, `/learn/${p.slug}/${encodeURIComponent(def)}/${qs}`);
      }
      branch = segs[2];
      base = `/learn/${p.slug}/${encodeURIComponent(branch)}/`;
      if (segs.length === 3) return res.redirect(301, base + qs);
      restIdx = 3;
    }

    const s = ps(p.slug);
    if (!s.checkedAt) await withTimeout(refresh(p), 8000); else refresh(p);
    const b = (s.branches || []).find((x) => x.name === branch);
    if (!b) return s.error ? unavailable(res, p, s) : notFound(res);
    let bd;
    try { bd = await withTimeout(ensureBuild(p, b.sha), 45000); } catch (e) { return unavailable(res, p, s, e.message); }
    if (!bd) return unavailable(res, p, s, 'This version is still downloading. Refresh in a moment.');

    const rest = '/' + raw.slice(restIdx).join('/');
    if (rest === '/' && bd.entry && bd.entry !== 'index.html') return res.redirect(302, base + bd.entry.split('/').map(encodeURIComponent).join('/') + qs);
    appHeaders(res);
    req.url = rest + qs;
    staticFor(buildDir(p, b.sha))(req, res, () => notFound(res));
  });

  app.use('/learn', router);

  // warm up shortly after start, so the first visitor doesn't wait for the downloads
  setTimeout(() => LEARN_PROJECTS.forEach((p) => refresh(p, { force: true })), 5000).unref();

  /* ---------- pages ---------- */
  function byNewest(s) {
    const date = (b) => Date.parse((s.commits[b.sha] || {}).date || '') || 0;
    return [...(s.branches || [])].sort((a, b) => date(b) - date(a) || a.name.localeCompare(b.name));
  }
  // the branch a shortcut points at right now: the first of its candidates that exists
  function shortcutBranch(sc, s) {
    const names = new Set((s.branches || []).map((b) => b.name));
    for (const c of sc.branches) {
      const name = c === '@default' ? s.info && s.info.defaultBranch : c;
      if (name && names.has(name)) return name;
    }
    return '';
  }
  function versionUrl(p, name) {
    const sc = LEARN_SHORTCUTS.find((x) => x.project === p.slug && shortcutBranch(x, ps(p.slug)) === name);
    return sc ? `/learn/${sc.slug}/` : `/learn/${p.slug}/${encodeURIComponent(name)}/`;
  }
  function ago(iso) {
    const t = Date.parse(iso || '');
    if (!t) return '';
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 2) return 'just now';
    if (m < 60) return `${m} minutes ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
    const d = Math.round(h / 24);
    if (d < 30) return `${d} day${d === 1 ? '' : 's'} ago`;
    return new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  }
  function projectCard(p) {
    const s = ps(p.slug);
    const list = byNewest(s);
    const def = s.info && s.info.defaultBranch;
    const repoUrl = (s.info && s.info.url) || `https://github.com/${p.repo}`;
    let body;
    if (!list.length) {
      body = `<p class="learn-empty">${s.error === 'missing'
        ? 'No versions yet: this guide isn\'t on GitHub yet. It will appear here as soon as it is.'
        : s.error ? `GitHub didn't answer just now (${esc(s.error)}). Try again in a few minutes.` : 'Checking GitHub for versions…'}</p>`;
    } else {
      body = `<ol class="learn-versions">${list.map((b, i) => {
        const c = s.commits[b.sha] || {};
        const bd = s.builds[b.sha];
        const fail = s.failed[b.sha];
        const title = (bd && bd.title) || b.name;
        const badges = [
          b.name === def ? '<span class="learn-badge main">Main version</span>' : '',
          i === 0 && list.length > 1 ? '<span class="learn-badge new">Newest</span>' : '',
        ].join('');
        const status = fail && !bd ? '<span class="learn-note">Couldn\'t be downloaded</span>' : !bd ? '<span class="learn-note">Getting ready</span>' : '';
        return `<li class="learn-version">
          <div class="learn-v-main">
            <h3><a href="${esc(versionUrl(p, b.name))}">${esc(title)}</a></h3>
            <p class="learn-v-meta"><code class="learn-branch" title="Git branch">${esc(b.name)}</code>${badges}${status}</p>
            ${c.message ? `<p class="learn-v-commit">${esc(c.message)}<span>${esc(ago(c.date))}${c.author ? ` by ${esc(c.author)}` : ''}</span></p>` : ''}
          </div>
          <a class="btn${b.name === def || list.length === 1 ? ' primary' : ''}" href="${esc(versionUrl(p, b.name))}">Open</a>
        </li>`;
      }).join('')}</ol>`;
    }
    return `<section class="learn-project" id="${esc(p.slug)}">
      <header class="learn-p-head">
        <h2>${esc(p.name)}</h2>
        <a class="learn-gh" href="${esc(repoUrl)}" rel="noopener">View on GitHub</a>
      </header>
      <p class="learn-p-blurb">${esc(p.blurb)}</p>
      ${p.app ? `<div class="learn-app">
        <a class="btn learn-app-btn" href="${esc(p.app.url)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2.5" width="12" height="19" rx="2.6"/><path d="M12 7v6.5M9.2 10.8 12 13.6l2.8-2.8M10.5 18.3h3"/></svg>${esc(p.app.label)}</a>
        <p>${esc(p.app.note)}</p>
      </div>` : ''}
      ${body}
    </section>`;
  }
  function hubPage() {
    const desc = 'Free, interactive guides to Linux, Arch, WSL and Git commands by TriLiCiT: every command and option explained, with real-life uses.';
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Learn the command line · TriLiCiT.Live</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="${SITE_URL}/learn/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="TriLiCiT.Live">
<meta property="og:title" content="Learn the command line · TriLiCiT.Live">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${SITE_URL}/learn/">
<meta property="og:image" content="${SITE_URL}/static/img/trililogo.png">
<meta name="theme-color" content="#040a07">
<link rel="icon" type="image/png" href="/static/img/favicon.png">
<link rel="stylesheet" href="/static/css/style.css">
<link rel="stylesheet" href="/static/css/learn.css">
</head>
<body class="learn">
<header class="learn-top">
  <a class="learn-home" href="/"><img src="/static/img/trililogo.webp" alt="" width="36" height="36"><span>TriLiCiT<b>.</b>LiVe</span></a>
  <a class="btn small" href="/login">Member sign in</a>
</header>
<main class="learn-main">
  <section class="learn-hero">
    <h1>Learn the command line</h1>
    <p>Free, interactive guides to Linux, Arch, WSL and Git commands. Open one, hover any coloured part of a command and see exactly what it does.</p>
    <p class="learn-hero-note">Every version of each guide on GitHub is listed below, newest first, and new versions appear here by themselves.</p>
  </section>
  ${LEARN_PROJECTS.map(projectCard).join('\n')}
</main>
<footer class="site-foot">&copy; ${new Date().getFullYear()} TriLiCiT.Live · ${esc(SITE_NAME)}</footer>
</body>
</html>`;
  }
  function simplePage(res, status, heading, text) {
    publicHeaders(res);
    res.status(status).setHeader('Cache-Control', 'no-cache');
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(heading)} · TriLiCiT.Live</title><link rel="stylesheet" href="/static/css/style.css"><link rel="stylesheet" href="/static/css/learn.css"></head>
<body class="learn"><main class="learn-main learn-msg"><h1>${esc(heading)}</h1><p>${esc(text)}</p><p><a class="btn primary" href="/learn/">All guides</a></p></main></body></html>`);
  }
  function notFound(res) { simplePage(res, 404, 'Not found', 'That guide or version doesn\'t exist (anymore). Pick one from the list of guides.'); }
  function unavailable(res, p, s, why) {
    simplePage(res, 503, `${p.name} isn't ready`, why || (s.error === 'missing' ? 'This guide isn\'t on GitHub yet.' : 'GitHub didn\'t answer just now. Try again in a few minutes.'));
  }
}

/* ---------- a small, careful .tar reader (GitHub tarballs: ustar with pax headers) ---------- */
// Git's ref advertisement: pkt-lines of "<4 hex length><sha> <ref>", the first carrying "\0<capabilities>".
export function parseRefs(buf) {
  const out = { head: '', branches: [] };
  let i = 0;
  while (i + 4 <= buf.length) {
    const hex = buf.toString('latin1', i, i + 4);
    if (!/^[0-9a-f]{4}$/i.test(hex)) break;
    const len = parseInt(hex, 16);
    if (len === 0) { i += 4; continue; }                       // flush packet
    if (len < 4 || i + len > buf.length) break;
    let line = buf.toString('utf8', i + 4, i + len).replace(/\n$/, '');
    i += len;
    if (line.startsWith('#')) continue;                         // "# service=git-upload-pack"
    const nul = line.indexOf('\0');
    if (nul !== -1) {
      const m = /(?:^|\s)symref=HEAD:refs\/heads\/(\S+)/.exec(line.slice(nul + 1));
      if (m) out.head = m[1];
      line = line.slice(0, nul);
    }
    const sp = line.indexOf(' ');
    const sha = line.slice(0, sp), ref = line.slice(sp + 1);
    if (SHA_RE.test(sha) && ref.startsWith('refs/heads/') && ref.length > 11 && !ref.endsWith('^{}')) {
      out.branches.push({ name: ref.slice(11), sha });
    }
  }
  return out;
}

// One commit out of a GitHub commits Atom feed, or null when the feed doesn't list it (yet).
export function commitFromFeed(xml, sha) {
  const unxml = (t) => t.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (all, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') { const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
    return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[k];
  });
  for (const entry of xml.split(/<entry>/).slice(1)) {
    const id = /<id>[^<]*\/([0-9a-f]{40})\s*<\/id>/.exec(entry);
    if (!id || id[1] !== sha) continue;
    const pick = (re) => { const m = re.exec(entry); return m ? unxml(m[1]).trim() : ''; };
    return {
      date: pick(/<updated>([^<]*)<\/updated>/),
      message: pick(/<title[^>]*>([\s\S]*?)<\/title>/).split('\n')[0].trim().slice(0, 160),
      author: pick(/<author>\s*<name>([^<]*)<\/name>/),
    };
  }
  return null;
}

function untar(buf, dest) {
  const files = [];
  let off = 0, pax = null, longName = null, total = 0;
  const str = (h, a, b) => { const s = h.subarray(a, b).toString('utf8'); const z = s.indexOf('\0'); return z === -1 ? s : s.slice(0, z); };
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = parseInt(str(h, 124, 136).trim() || '0', 8) || 0;
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'g') continue;                                   // global header (GitHub puts the commit id here)
    if (type === 'x') { pax = parsePax(body); continue; }          // extended header for the next entry
    if (type === 'L') { longName = str(body, 0, body.length); continue; }
    const prefix = str(h, 345, 500);
    const name = (pax && pax.path) || longName || (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100));
    pax = null; longName = null;
    if (type !== '0' && type !== '7') continue;                    // folders are made as needed; links and devices are skipped
    const rel = name.split('/').slice(1).join('/');                 // drop GitHub's "owner-repo-sha/" folder
    if (!rel || rel.endsWith('/')) continue;
    const norm = path.posix.normalize(rel);
    if (norm.startsWith('../') || norm === '..' || path.posix.isAbsolute(norm) || norm.includes('\0')) continue;
    if (norm.split('/').some((seg) => seg === '.git')) continue;
    if (files.length >= MAX_FILES) throw new Error('this version has too many files');
    total += size;
    if (total > MAX_UNPACKED) throw new Error('this version is too big');
    const out = path.join(dest, ...norm.split('/'));
    if (!out.startsWith(dest + path.sep)) continue;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
    files.push(norm);
  }
  return files;
}
function parsePax(body) {
  const out = {};
  let i = 0;
  const s = body.toString('utf8');
  while (i < s.length) {
    const sp = s.indexOf(' ', i);
    if (sp === -1) break;
    const len = parseInt(s.slice(i, sp), 10);
    if (!len) break;
    const rec = s.slice(sp + 1, i + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}
// the page to open: index.html at the top, otherwise the shallowest HTML file
function pickEntry(html) {
  if (html.includes('index.html')) return 'index.html';
  const depth = (f) => f.split('/').length;
  return [...html].sort((a, b) => depth(a) - depth(b) || (/(^|\/)index\.html?$/i.test(b) - /(^|\/)index\.html?$/i.test(a)) || a.localeCompare(b))[0] || '';
}
function readTitle(file) {
  try {
    const m = fs.readFileSync(file, 'utf8').slice(0, 20000).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!m) return '';
    return m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, ' ').trim().slice(0, 90);
  } catch { return ''; }
}
