// The site's heartbeat: things that have to happen on time (scheduled texts, poll deadlines) are small jobs run from here.
//
// Hostinger stops a Node app after five minutes without a visit ("lsnode: no request in 300 seconds, exit") and starts
// it again on the next one. A timer inside the app therefore cannot be trusted on its own. So the jobs run from four
// places, and each job is safe to run at any time and as often as you like:
//   1. /cron/tick, opened once a minute by a cron job in hPanel (or any free uptime pinger). This also keeps the app awake.
//   2. A timer inside the app (every 30 seconds, while it is awake).
//   3. When the app starts: it catches up straight away.
//   4. When anyone visits a page.
// /cron/tick needs no password. It takes no input, shows nothing, and only does work that is already due.
export function createBeat({ q }) {
  const jobs = [];
  let running = null;
  const last = { ping: 0, pingSource: '', tick: 0, ranAt: 0 };
  const MIN_MS = process.env.BEAT_MIN_MS != null ? Number(process.env.BEAT_MIN_MS) : 5000;

  const getSetting = (k) => q('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const putSetting = (k, v) => q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
  try { const s = JSON.parse(getSetting('beat_ping') || '{}'); last.ping = Number(s.at) || 0; last.pingSource = String(s.source || ''); } catch { /* none yet */ }
  let saved = 0;
  function remember(source) {
    last.ping = Date.now(); last.pingSource = source;
    if (Date.now() - saved > 30_000) { saved = Date.now(); try { putSetting('beat_ping', JSON.stringify({ at: last.ping, source })); } catch { /* not important */ } }
  }

  const add = (name, fn) => jobs.push({ name, fn });
  function run(source) {
    if (running) return running;
    running = (async () => {
      for (const j of jobs) { try { await j.fn(source); } catch (e) { console.error(`${j.name} failed:`, e.message); } }
      last.tick = Date.now();
    })().finally(() => { running = null; });
    last.ranAt = Date.now();
    return running;
  }
  // From /cron/tick. Answers quickly if it ran a moment ago.
  async function ping(source = 'cron') {
    remember(source);
    if (Date.now() - last.ranAt < MIN_MS) return { throttled: true };
    await run(source);
    return {};
  }
  // From ordinary page visits: start a run in the background if nothing has run lately.
  function poke() {
    if (!running && Date.now() - last.ranAt > 20_000) { last.ranAt = Date.now(); setImmediate(() => run('visit')); }
  }
  function start() {
    const every = Number(process.env.TICK_MS) || 30_000;
    setInterval(() => run('timer'), every).unref();
    setTimeout(() => run('start'), Number(process.env.TICK_START_MS ?? 3000)).unref();
  }
  const status = () => ({ lastPing: last.ping, pingSource: last.pingSource, lastTick: last.tick });
  return { add, run, ping, poke, start, status };
}

export function mountBeat(app, beat) {
  app.get('/cron/tick', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    try { const r = await beat.ping('cron'); res.json({ ok: true, ...(r.throttled ? { throttled: true } : {}) }); } catch { res.status(500).json({ ok: false }); }
  });
}
