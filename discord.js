// Optional Discord feed: the site can post a short note to one Discord channel when something happens
// (new forum thread, @everyone, new poll, new uploads). It works through a Discord "webhook" address that
// the admin creates in Discord and puts in hPanel as DISCORD_WEBHOOK_URL. The address is a secret: it is
// only ever read from that setting, never saved in the code or the database and never shown on a page.
import { esc, SITE_NAME, SITE_URL } from './views.js';

const HOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,25}\/[\w-]{20,200}$/;
export const FEED_EVENTS = [
  { id: 'forum', label: 'New forum threads', def: true },
  { id: 'everyone', label: '@everyone pings (chat and forum)', def: true },
  { id: 'poll', label: 'New polls', def: true },
  { id: 'files', label: 'New photos & files in the file area', def: true },
];
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createDiscord({ q, now }) {
  const hook = () => { const u = String(process.env.DISCORD_WEBHOOK_URL || '').trim(); return HOOK_RE.test(u) ? u : ''; };
  const hookState = () => (!String(process.env.DISCORD_WEBHOOK_URL || '').trim() ? 'unset' : hook() ? 'ok' : 'invalid');

  const getSetting = (k) => q('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const putSetting = (k, v) => q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
  function settings() {
    let saved = {}; try { saved = JSON.parse(getSetting('discord_feed') || '{}'); } catch { /* use defaults */ }
    const events = {}; for (const e of FEED_EVENTS) events[e.id] = typeof saved.events?.[e.id] === 'boolean' ? saved.events[e.id] : e.def;
    return { events, text: typeof saved.text === 'boolean' ? saved.text : true };
  }
  function saveSettings(s) { putSetting('discord_feed', JSON.stringify({ events: s.events, text: !!s.text })); }

  const log = []; // the last few tries, for the admin page (no addresses, no message text)
  const note = (event, ok, detail) => { log.unshift({ at: now(), event, ok, detail }); log.length = Math.min(log.length, 8); };

  const queue = []; let running = false;
  const PACE_MS = Number(process.env.DISCORD_PACE_MS || 700);

  async function deliver(job) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let r;
      try {
        r = await fetch(`${job.hook}?wait=true`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(job.body), signal: AbortSignal.timeout(10_000) });
      } catch (e) { note(job.event, false, 'could not reach Discord'); return false; }
      if (r.status === 429) {
        const j = await r.json().catch(() => ({}));
        await sleep(Math.min(30_000, Math.max(500, Math.round(Number(j.retry_after || 1) * 1000))));
        continue;
      }
      if (r.ok) { note(job.event, true, `posted (${r.status})`); return true; }
      note(job.event, false, r.status === 404 ? 'Discord says this webhook no longer exists (404)' : `Discord answered ${r.status}`);
      return false;
    }
    note(job.event, false, 'Discord is rate limiting us; gave up');
    return false;
  }
  async function pump() {
    if (running) return;
    running = true;
    try { while (queue.length) { const job = queue.shift(); await deliver(job); if (queue.length) await sleep(PACE_MS); } } finally { running = false; }
  }
  function enqueue(job) { if (queue.length >= 100) queue.shift(); queue.push(job); pump(); }

  // event: 'forum' | 'everyone' | 'poll' | 'files'.   p: { title, text, url, author }
  function post(event, p) {
    const u = hook();
    if (!u) return false;
    const s = settings();
    if (!s.events[event]) return false;
    const embed = {
      title: clip(p.title, 250),
      color: 0xff7a1a,
      timestamp: new Date().toISOString(),
      footer: { text: SITE_NAME },
    };
    if (s.text && p.text) embed.description = clip(p.text, 1500);
    if (p.url) embed.url = `${SITE_URL}${p.url}`;
    if (p.author) embed.author = { name: clip(p.author, 80) };
    enqueue({ hook: u, event, body: { username: SITE_NAME, embeds: [embed], allowed_mentions: { parse: [] } } });
    return true;
  }

  async function test() {
    const u = hook();
    if (!u) return { ok: false, error: hookState() === 'unset' ? 'DISCORD_WEBHOOK_URL is not set yet.' : 'DISCORD_WEBHOOK_URL is set, but it does not look like a Discord webhook address.' };
    const ok = await deliver({ hook: u, event: 'test', body: { username: SITE_NAME, embeds: [{ title: 'Test message', description: `If you can read this, the ${SITE_NAME} feed works.`, color: 0xff7a1a, timestamp: new Date().toISOString() }], allowed_mentions: { parse: [] } } });
    return { ok, error: ok ? '' : (log[0]?.detail || 'The test message was not delivered.') };
  }

  return { post, test, settings, saveSettings, hookState, log: () => log, hasHook: () => !!hook() };
}

export function mountDiscord(app, ctx, discord) {
  const { page, csrfField, requireAdmin, audit, when } = ctx;
  const view = (req, { msg = '', error = '' } = {}) => {
    const s = discord.settings(); const state = discord.hookState();
    return page(req, {
      title: 'Discord feed', active: 'admin', body: `
    <p><a href="/admin" class="muted">← Members</a></p>
    <h1>Discord feed</h1>
    <p class="muted">The site can post a short note to one Discord channel when something happens. Anyone who can read that channel will see the notes, so pick a channel you are happy to share them with.</p>
    ${msg ? `<p class="ok">${esc(msg)}</p>` : ''}${error ? `<p class="error">${esc(error)}</p>` : ''}
    <section class="card stack">
      <h2>Connection</h2>
      ${state === 'ok' ? '<p class="ok">✅ A webhook address is set.</p>' : state === 'invalid' ? '<p class="error">⚠️ DISCORD_WEBHOOK_URL is set, but it is not a Discord webhook address. Copy it again from Discord.</p>' : '<p>Not connected yet. To connect it:</p>'}
      <ol class="steps">
        <li>In Discord open the channel's <b>Edit Channel → Integrations → Webhooks → New Webhook</b> (or <b>Server Settings → Integrations → Webhooks</b>).</li>
        <li>Pick the channel, then press <b>Copy Webhook URL</b>.</li>
        <li>In Hostinger hPanel open this site's <b>Node.js app → Environment variables</b>, add <span class="mono">DISCORD_WEBHOOK_URL</span> and paste the address as its value. Do not paste it anywhere else. Save and restart the app.</li>
        <li>Come back here and press <b>Send a test message</b>.</li>
      </ol>
      <form method="post" action="/admin/discord/test">${csrfField(req)}<button class="btn"${state === 'ok' ? '' : ' disabled'}>Send a test message</button></form>
    </section>
    <section class="card">
      <h2>What gets posted</h2>
      <form method="post" action="/admin/discord" class="stack">
        ${csrfField(req)}
        ${FEED_EVENTS.map((e) => `<label class="check"><input type="checkbox" name="ev_${e.id}" value="1"${s.events[e.id] ? ' checked' : ''}> ${esc(e.label)}</label>`).join('')}
        <label class="check"><input type="checkbox" name="text" value="1"${s.text ? ' checked' : ''}> Include a short piece of the text (a message or the start of a thread). Turn this off to post only who did what.</label>
        <div><button class="btn primary">Save</button></div>
      </form>
    </section>
    ${discord.log().length ? `<section class="card"><h2>Latest tries</h2><ul class="list">${discord.log().map((l) => `<li>${l.ok ? '✅' : '⚠️'} <b>${esc(l.event)}</b> <span class="muted">${esc(l.detail)} · ${when(l.at)}</span></li>`).join('')}</ul></section>` : ''}`,
    });
  };
  app.get('/admin/discord', requireAdmin, (req, res) => res.send(view(req)));
  app.post('/admin/discord', requireAdmin, (req, res) => {
    const events = {}; for (const e of FEED_EVENTS) events[e.id] = req.body[`ev_${e.id}`] === '1';
    discord.saveSettings({ events, text: req.body.text === '1' });
    audit(req.user.id, 'discord_settings', null, {});
    res.send(view(req, { msg: 'Saved.' }));
  });
  app.post('/admin/discord/test', requireAdmin, async (req, res) => {
    const r = await discord.test();
    res.send(view(req, r.ok ? { msg: 'Test message sent. Check the Discord channel.' } : { error: r.error }));
  });
}
