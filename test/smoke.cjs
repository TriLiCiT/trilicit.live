// The startup test. Run it with `npm test`. GitHub runs it on every push to main, and only code that passes is
// copied to the "live" branch that Hostinger deploys (see .github/workflows/test-and-release.yml).
//
// What it checks, in a throwaway data folder:
//   1. Every browser script and server file parses.
//   2. The site starts the way Hostinger starts it: with require() (that is what broke the site on Dec 11, 2026).
//   3. The first account can be made, the main pages open while signed in, the public pages open while signed out.
//   4. A photo upload works end to end (saved, thumbnail made, page opens), and a forum thread can be posted.
// It writes nothing outside a temporary folder and needs no internet.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trilicit-test-'));
const PORT = 3900 + Math.floor(Math.random() * 500);
const base = `http://127.0.0.1:${PORT}`;
const failures = [];
const ok = (msg) => console.log(`  ✓ ${msg}`);
const bad = (msg) => { failures.push(msg); console.log(`  ✗ ${msg}`); };

// Pages a signed-in member must be able to open. Add new pages here as they are built.
const MEMBER_PAGES = [
  '/', '/forum', '/forum/search?q=hi', '/media', '/media?view=list', '/media?kind=fav', '/media?all=1',
  '/albums', '/media/timeline', '/media/map', '/media/potw', '/chat', '/family', '/account', '/notifications',
  '/admin', '/admin/activity', '/admin/boards', '/texts', '/learn', '/calendar', '/recipes', '/family/tree',
  '/watch',
];
const PUBLIC_PAGES = ['/login', '/llms.txt'];

function checkSyntax() {
  console.log('1. Every file parses');
  const files = [
    ...fs.readdirSync(root).filter((f) => f.endsWith('.js')),
    ...fs.readdirSync(path.join(root, 'public', 'js')).filter((f) => f.endsWith('.js')).map((f) => path.join('public', 'js', f)),
  ];
  for (const f of files) {
    try { execFileSync(process.execPath, ['--check', path.join(root, f)], { stdio: 'pipe' }); } catch (e) { bad(`${f} does not parse:\n${String(e.stderr || e.message).slice(0, 600)}`); }
  }
  if (!failures.length) ok(`${files.length} files parse`);
}

let cookie = '';
async function get(p, { signedIn = true } = {}) {
  return fetch(base + p, { headers: signedIn && cookie ? { cookie } : {}, redirect: 'manual' });
}
function keepCookie(res) {
  const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  const parts = set.map((c) => c.split(';')[0]).filter(Boolean);
  if (parts.length) cookie = parts.join('; ');
}

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${base}/login`); return true; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  return false;
}

async function main() {
  checkSyntax();

  console.log('2. The site starts the way Hostinger starts it (require)');
  process.env.PORT = String(PORT);
  process.env.DATA_DIR = dataDir;
  process.env.SETUP_CODE = 'smoke-test-setup';
  process.env.DISCORD_ID = '';
  process.env.NODE_ENV = 'test';
  process.env.GITHUB_TOKEN = ''; // the Learn page should not use a real token during the test
  try {
    require(path.join(root, 'server.js'));
  } catch (e) {
    bad(`server.js cannot be loaded with require(): ${e.code || ''} ${e.message}`);
    return;
  }
  if (!(await waitForServer())) { bad('the server did not start within 10 seconds'); return; }
  ok('started');

  console.log('3. Accounts and pages');
  const setup = await fetch(`${base}/setup`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: 'smoke-test-setup', display_name: 'Test Admin', username: 'testadmin', password: 'smoke-test-pass-1', confirm: 'smoke-test-pass-1' }),
  });
  keepCookie(setup);
  if (setup.status !== 302 || !cookie) { bad(`making the first account failed (HTTP ${setup.status})`); return; }
  ok('first account made and signed in');
  for (const p of MEMBER_PAGES) {
    const r = await get(p);
    if (r.status !== 200) bad(`${p} answered ${r.status} for a signed-in member`);
  }
  ok(`${MEMBER_PAGES.length} member pages checked`);
  for (const p of PUBLIC_PAGES) {
    const r = await get(p, { signedIn: false });
    if (r.status !== 200) bad(`${p} answered ${r.status} when signed out`);
  }
  const gate = await get('/media', { signedIn: false });
  if (gate.status !== 302) bad(`/media should send signed-out visitors to sign in, but answered ${gate.status}`);
  ok('public pages open and private pages stay private');

  console.log('4. Uploading a photo and posting');
  const home = await (await get('/media')).text();
  const csrf = /name="csrf" content="([^"]+)"/.exec(home)?.[1];
  if (!csrf) { bad('no CSRF token on the page'); return; }
  let jpeg;
  try {
    jpeg = await require('sharp')({ create: { width: 640, height: 480, channels: 3, background: '#2fd27a' } }).jpeg().toBuffer();
  } catch {
    jpeg = null;
    ok('(sharp is not available here, so the photo upload check is skipped)');
  }
  if (jpeg) {
    const form = new FormData();
    form.append('has_options', '1'); form.append('strip_location', '1'); form.append('new_folder', 'Smoke test');
    form.append('files', new Blob([jpeg], { type: 'image/jpeg' }), 'smoke.jpg');
    const up = await fetch(`${base}/media/upload`, { method: 'POST', body: form, redirect: 'manual', headers: { cookie, 'X-CSRF': csrf } });
    if (up.status !== 302) bad(`photo upload answered ${up.status}`);
    else {
      const list = await (await get('/media?all=1')).text();
      const id = /href="\/media\/(\d+)"/.exec(list)?.[1];
      if (!id) bad('the uploaded photo does not show on Photo/Vid & Files');
      else {
        const page = await get(`/media/${id}`);
        const thumb = await get(`/t/${id}`);
        if (page.status !== 200) bad(`the photo page answered ${page.status}`);
        if (thumb.status !== 200 || !/^image\//.test(thumb.headers.get('content-type') || '')) bad(`the thumbnail answered ${thumb.status} ${thumb.headers.get('content-type')}`);
        else ok('photo uploaded, thumbnail made, photo page opens');
      }
    }
  }
  const thread = new FormData();
  thread.append('board_id', '1'); thread.append('title', 'Smoke test thread'); thread.append('body', 'Hello from the startup test');
  const post = await fetch(`${base}/forum`, { method: 'POST', body: thread, redirect: 'manual', headers: { cookie, 'X-CSRF': csrf } });
  const where = post.headers.get('location') || '';
  if (post.status !== 302 || !/^\/forum\/\d+/.test(where)) bad(`posting a forum thread answered ${post.status}`);
  else if ((await get(where)).status !== 200) bad('the new forum thread does not open');
  else ok('forum thread posted and opened');

  // A watch party with a YouTube video (the title lookup may fail offline; the party still starts).
  const wp = await fetch(`${base}/watch`, { method: 'POST', body: new URLSearchParams({ youtube: 'https://youtu.be/dQw4w9WgXcQ', title: 'Smoke party', _csrf: csrf }), redirect: 'manual', headers: { cookie } });
  const wloc = wp.headers.get('location') || '';
  if (wp.status !== 302 || !/^\/watch\/\d+$/.test(wloc)) bad(`starting a watch party answered ${wp.status}`);
  else {
    const wpage = await get(wloc);
    const api = await get(`/api${wloc}`);
    const state = api.status === 200 ? await api.json() : null;
    const ctl = await fetch(`${base}/api${wloc}/control`, { method: 'POST', body: JSON.stringify({ action: 'play', pos: 5 }), headers: { cookie, 'X-CSRF': csrf, 'content-type': 'application/json' } });
    const after = ctl.status === 200 ? await ctl.json() : null;
    if (wpage.status !== 200) bad(`the watch party page answered ${wpage.status}`);
    else if (!state || state.party.yt !== 'dQw4w9WgXcQ') bad('the watch party state did not load');
    else if (!after || !after.party.playing) bad(`pressing play in a watch party answered ${ctl.status}`);
    else ok('watch party started, opened and played');
  }
}

main().catch((e) => bad(`the test itself crashed: ${e.stack || e.message}`)).finally(() => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp folder */ }
  if (failures.length) { console.log(`\n✗ ${failures.length} problem${failures.length === 1 ? '' : 's'}: do not deploy.`); process.exit(1); }
  console.log('\n✓ All good: safe to deploy.');
  process.exit(0);
});
