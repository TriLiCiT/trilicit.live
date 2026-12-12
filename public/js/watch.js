// Watch party page. The server keeps one shared state per party: playing or paused, a position, and the server
// time that position was set. This page polls it about once a second and nudges the local player to match.
// When this person plays, pauses or jumps, the page tells the server, which tells everyone else.
// Anything from other people goes on the page with textContent (never innerHTML).
(() => {
  const root = document.getElementById('watch');
  if (!root) return;
  const ID = root.dataset.id;
  const ME = Number(root.dataset.me);
  const CSRF = window.CSRF || document.querySelector('meta[name=csrf]')?.content || '';
  const ENDED = root.classList.contains('ended');
  const joinBtn = root.querySelector('.watch-join');
  const floats = root.querySelector('.watch-floats');
  const stEl = root.querySelector('.ws-state');
  const whoEl = root.querySelector('.ws-who');
  const chatEl = root.querySelector('.watch-chat');
  const viewersEl = root.querySelector('.wv-list');
  const sayForm = root.querySelector('.watch-say');

  const SHORT_TITLES = /^(aunt|auntie|aunty|tia|tía|uncle|unc|tio|tío|grandma|grandpa|granny|grammy|gramma|grampa|gran|nana|nanna|papa|pop|pops|poppy|mama|momma|mom|mommy|dad|daddy|abuela|abuelo|cousin|cuz|big|lil|little|sister|sis|brother|bro|mr|mrs|ms|miss|dr|baby)\.?$/i;
  const shortName = (n) => { const w = String(n || '').trim().split(/\s+/); return w.length > 1 && SHORT_TITLES.test(w[0]) ? `${w[0]} ${w[1]}` : w[0] || ''; };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const hue = (name) => { let h = 0; for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const initials = (name) => String(name).trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  const clock = (sec) => { const t = Math.max(0, Math.floor(sec || 0)); const h = Math.floor(t / 3600); const m = Math.floor((t % 3600) / 60); const s = String(t % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`; };

  let offset = 0; // server clock minus this device's clock
  let gotClock = false;
  let S = null; // the shared state from the server
  let since = 0; // newest chat line we have
  let joined = false;
  let firstChat = true;
  const seen = new Set();

  const serverNow = () => Date.now() + offset;
  const expected = () => (!S ? 0 : S.playing ? S.pos + (serverNow() - S.at) / 1000 : S.pos);

  // ---------- players: a family video, or YouTube's player driven by messages ----------
  function filePlayer(v) {
    return {
      time: () => v.currentTime || 0,
      paused: () => v.paused,
      play: () => v.play(),
      pause: () => v.pause(),
      seek: (t) => { try { v.currentTime = t; } catch { /* not loaded yet */ } },
      duration: () => (Number.isFinite(v.duration) ? v.duration : 0),
      ready: () => v.readyState >= 1,
      setRate: (r) => { if (v.playbackRate !== r) v.playbackRate = r; },
      unmute: () => { v.muted = false; },
      on: (cb) => {
        v.addEventListener('play', () => cb('play'));
        v.addEventListener('pause', () => cb('pause'));
        v.addEventListener('seeked', () => cb('seek'));
      },
    };
  }

  function ytPlayer(frame) {
    frame.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(frame.dataset.yt)}?enablejsapi=1&playsinline=1&rel=0&modestbranding=1&origin=${encodeURIComponent(location.origin)}`;
    let t = 0; let tAt = Date.now(); let state = -1; let dur = 0; let isReady = false; let cb = null;
    let quietUntil = 0; // right after this page moves the player, its old time can still arrive; don't mistake it for a jump
    const post = (msg) => { try { frame.contentWindow?.postMessage(JSON.stringify(msg), '*'); } catch { /* not loaded */ } };
    const send = (func, args = []) => post({ event: 'command', func, args, id: 1, channel: 'widget' });
    const listen = () => post({ event: 'listening', id: 1, channel: 'widget' });
    frame.addEventListener('load', listen);
    const hello = setInterval(() => { if (isReady) clearInterval(hello); else listen(); }, 400);
    const time = () => t + (state === 1 ? (Date.now() - tAt) / 1000 : 0);
    window.addEventListener('message', (e) => {
      if (e.source !== frame.contentWindow || !/^https:\/\/www\.youtube(-nocookie)?\.com$/.test(e.origin)) return;
      let d; try { d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
      if (!d || typeof d !== 'object') return;
      const info = d.event === 'infoDelivery' || d.event === 'initialDelivery' ? d.info : d.event === 'onStateChange' ? { playerState: d.info } : d.event === 'onReady' ? {} : null;
      if (!info) return;
      if (!isReady) { isReady = true; sync(); }
      if (typeof info.duration === 'number') dur = info.duration;
      if (typeof info.currentTime === 'number') {
        // A jump made in YouTube's own controls: the time moved more than it could have by playing.
        const jumped = isReady && Math.abs(info.currentTime - time()) > 2.5 && Date.now() > quietUntil;
        t = info.currentTime; tAt = Date.now();
        if (jumped && cb) cb('seek');
      }
      if (typeof info.playerState === 'number' && info.playerState !== state) {
        state = info.playerState;
        if (cb && state === 1) cb('play');
        else if (cb && (state === 2 || state === 0)) cb('pause');
      }
    });
    return {
      time,
      paused: () => state !== 1 && state !== 3, // buffering counts as playing
      play: () => { send('playVideo'); quietUntil = Date.now() + 1500; return Promise.resolve(); },
      pause: () => send('pauseVideo'),
      seek: (s) => { send('seekTo', [s, true]); t = s; tAt = Date.now(); quietUntil = Date.now() + 1500; },
      tolerance: 1, // YouTube can't be sped up a touch to catch up, so it jumps sooner
      duration: () => dur,
      ready: () => isReady,
      unmute: () => send('unMute'),
      on: (f) => { cb = f; },
    };
  }

  const video = document.getElementById('watch-video');
  const frame = document.getElementById('watch-yt');
  const P = video ? filePlayer(video) : frame ? ytPlayer(frame) : null;
  if (video) video.addEventListener('loadedmetadata', () => sync());

  // ---------- talking to the server ----------
  async function post(url, body) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf': CSRF }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (r.status === 410) { location.reload(); return null; }
      if (!r.ok) { flash(d.error || 'That did not work. Try again.'); return null; }
      return d;
    } catch { flash('No connection right now.'); return null; }
  }
  let flashTimer = 0;
  function flash(msg) { whoEl.textContent = msg; whoEl.classList.add('warn'); clearTimeout(flashTimer); flashTimer = setTimeout(() => { whoEl.classList.remove('warn'); renderStatus(); }, 4000); }

  function take(d, t0, t1) {
    if (!d || !d.party) return;
    if (t0 && t1 - t0 < 2000) {
      const o = d.now - (t0 + t1) / 2;
      offset = gotClock ? offset * 0.8 + o * 0.2 : o;
      gotClock = true;
    }
    const prev = S;
    S = d.party;
    if (prev && (prev.kind !== S.kind || prev.src !== S.src || prev.yt !== S.yt)) { location.reload(); return; }
    if (S.ended && !ENDED) { location.reload(); return; }
    renderChat(d.chat || []);
    renderViewers(d.viewers || []);
    renderStatus();
    sync();
  }

  let pollTimer = 0;
  async function poll() {
    clearTimeout(pollTimer);
    const t0 = Date.now();
    try {
      const r = await fetch(`/api/watch/${ID}?since=${since}&f=1`, { headers: { accept: 'application/json' } });
      const t1 = Date.now();
      if (r.status === 401) { location.reload(); return; }
      if (r.ok) take(await r.json(), t0, t1);
    } catch { /* try again next time */ }
    if (!ENDED || !S) pollTimer = setTimeout(poll, document.hidden ? 5000 : 1000);
  }

  // ---------- keeping the player in step ----------
  function sync() {
    if (!S || !P || !joined || !P.ready()) return;
    const dur = P.duration();
    let target = expected();
    if (dur && target > dur) target = dur;
    if (S.playing) {
      const diff = target - P.time();
      if (Math.abs(diff) > (P.tolerance || 1.5)) P.seek(target);
      // Small drift is fixed by playing a touch faster or slower instead of jumping.
      if (P.setRate) P.setRate(Math.abs(diff) > 0.3 && Math.abs(diff) <= 1.5 ? (diff > 0 ? 1.07 : 0.93) : 1);
      if (P.paused() && !(dur && target >= dur - 0.3)) {
        const r = P.play();
        if (r && r.catch) r.catch(() => { joined = false; joinBtn.hidden = false; joinBtn.lastChild.textContent = 'Tap to catch up'; });
      }
    } else {
      if (P.setRate) P.setRate(1);
      if (!P.paused()) P.pause();
      if (Math.abs(P.time() - S.pos) > 0.6) P.seek(S.pos);
    }
  }

  // Something happened in this person's player. If it is just the page following the shared state, ignore it;
  // otherwise it is them pressing play, pause or jumping, so tell everyone.
  function onLocal(kind) {
    if (!S || S.ended || ENDED) return;
    if (!joined) {
      if (kind === 'play') { join(); control('play', S.pos); }
      return;
    }
    const t = P.time();
    if (kind === 'play') { if (S.playing && Math.abs(t - expected()) < 2) return; control('play', t); }
    else if (kind === 'pause') { if (!S.playing) return; control('pause', t); }
    else if (kind === 'seek') { if (Math.abs(t - expected()) < 1.5) return; control(S.playing ? 'seek' : 'seek', t); }
  }
  async function control(action, pos) {
    S = { ...S, playing: action === 'play' ? true : action === 'pause' ? false : S.playing, pos, at: serverNow(), by: 'You', byMe: true, action };
    renderStatus();
    const d = await post(`/api/watch/${ID}/control`, { action, pos, since });
    if (d) take(d);
  }
  if (P) P.on(onLocal);

  function join() {
    joined = true;
    joinBtn.hidden = true;
    if (P && P.unmute) P.unmute();
    sync();
  }
  if (joinBtn && P) { joinBtn.hidden = false; joinBtn.addEventListener('click', join); }

  // ---------- what is shown ----------
  const VERBS = { play: 'pressed play', pause: 'paused', seek: 'jumped', video: 'switched the video', start: 'started the party' };
  function renderStatus() {
    if (!S) return;
    if (whoEl.classList.contains('warn')) return;
    const dur = P ? P.duration() : 0;
    stEl.textContent = `${S.ended ? '🏁 Ended' : S.playing ? '▶ Playing' : '⏸ Paused'} · ${clock(expected())}${dur ? ` / ${clock(dur)}` : ''}`;
    whoEl.textContent = S.by ? `${S.byMe ? 'You' : shortName(S.by)} ${VERBS[S.action] || ''}` : '';
  }
  setInterval(renderStatus, 500);
  setInterval(sync, 1000);

  function avatarEl(name) {
    const a = el('span', 'avatar sm', initials(name)); a.style.setProperty('--h', hue(name)); a.title = name; return a;
  }
  function renderViewers(list) {
    viewersEl.replaceChildren(...list.map((v) => { const s = el('span', 'wv'); s.append(avatarEl(v.name), el('span', '', v.id === ME ? 'You' : shortName(v.name))); return s; }));
    if (!list.length) viewersEl.textContent = 'just you so far';
  }

  function nearBottom() { return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 80; }
  function renderChat(list) {
    const stick = firstChat || nearBottom();
    for (const m of list) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      since = Math.max(since, m.id);
      if (m.kind === 'react') {
        // Only fresh reactions float; your own already floated when you tapped.
        if (m.user_id !== ME && serverNow() - m.created_at < 8000) floatUp(m.body, m.name);
        continue;
      }
      if (m.kind === 'system') {
        // A burst of clicks by one person shows as one line.
        const last = chatEl.lastElementChild;
        if (last && last.classList.contains('sys') && Number(last.dataset.user) === m.user_id && m.created_at - Number(last.dataset.at) < 5000) {
          last.textContent = m.body; last.dataset.at = m.created_at; continue;
        }
        const li = el('li', 'sys', m.body); li.dataset.user = m.user_id ?? ''; li.dataset.at = m.created_at;
        chatEl.append(li);
        continue;
      }
      const li = el('li', m.user_id === ME ? 'mine' : '');
      li.append(avatarEl(m.name || '?'));
      const b = el('div', 'wc-bubble');
      const text = el('span'); if (window.SiteLinks) window.SiteLinks.append(text, m.body); else text.textContent = m.body;
      b.append(el('b', '', m.user_id === ME ? 'You' : shortName(m.name || 'Someone')), document.createTextNode(' '), text);
      li.append(b);
      chatEl.append(li);
    }
    while (chatEl.children.length > 300) chatEl.firstElementChild.remove();
    if (stick) chatEl.scrollTop = chatEl.scrollHeight;
    firstChat = false;
  }

  function floatUp(emoji, name) {
    const f = el('span', 'wf');
    f.append(el('span', 'wf-e', emoji));
    if (name) f.append(el('span', 'wf-n', shortName(name)));
    f.style.left = `${8 + Math.random() * 80}%`;
    f.style.setProperty('--drift', `${Math.round(Math.random() * 60 - 30)}px`);
    floats.append(f);
    f.addEventListener('animationend', () => f.remove());
    setTimeout(() => f.remove(), 5000);
  }

  // ---------- chat, reactions, switching video, sharing ----------
  sayForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = sayForm.elements.body;
    const body = input.value.trim();
    if (!body) return;
    input.value = '';
    const d = await post(`/api/watch/${ID}/chat`, { body, since });
    if (d) take(d); else input.value = body;
  });
  root.querySelectorAll('[data-react]').forEach((b) => b.addEventListener('click', () => {
    floatUp(b.dataset.react, '');
    post(`/api/watch/${ID}/react`, { emoji: b.dataset.react });
  }));
  document.querySelector('[data-watch-change]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const d = await post(`/api/watch/${ID}/video`, { file_id: f.elements.file_id.value, youtube: f.elements.youtube.value });
    if (d) location.reload();
  });
  document.querySelector('[data-copy-link]')?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    try { await navigator.clipboard.writeText(location.href); b.textContent = '✓ Copied'; } catch { prompt('Copy this link:', location.href); }
    setTimeout(() => { b.textContent = '🔗 Copy link'; }, 2000);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  poll();
})();
