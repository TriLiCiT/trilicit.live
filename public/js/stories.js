// 24-hour stories: the row of circles on Home, adding to your story, and the full-screen viewer
// (tap right for next, left for back, hold to pause, swipe down or ✕ to close).
(() => {
  // Short friendly name: first word, but "Aunt May" stays "Aunt May" (same rule as views.js shortName).
  const SHORT_TITLES = /^(aunt|auntie|aunty|tia|tía|uncle|unc|tio|tío|grandma|grandpa|granny|grammy|gramma|grampa|gran|nana|nanna|papa|pop|pops|poppy|mama|momma|mom|mommy|dad|daddy|abuela|abuelo|cousin|cuz|big|lil|little|sister|sis|brother|bro|mr|mrs|ms|miss|dr|baby)\.?$/i;
  const shortName = (n) => { const w = String(n || '').trim().split(/\s+/); return w.length > 1 && SHORT_TITLES.test(w[0]) ? `${w[0]} ${w[1]}` : w[0] || ''; };
  const CSRF = window.CSRF || document.querySelector('meta[name=csrf]')?.content || '';
  const PHOTO_MS = 5000;
  let people = [];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hue = (name) => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const initials = (name) => name.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
  const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 60 ? `${Math.max(1, m)}m` : `${Math.round(m / 60)}h`; };

  async function load() {
    try { people = (await (await fetch('/api/stories', { cache: 'no-store' })).json()).people || []; } catch { people = []; }
    const row = document.querySelector('#story-bar .story-people');
    if (row) {
      row.innerHTML = people.map((p) => {
        const seen = p.items.every((i) => i.seen);
        return `<button type="button" class="story-person${seen ? ' seen' : ''}" data-story-user="${p.user_id}"><span class="story-circle" style="--h:${hue(p.name)}">${initials(p.name)}</span><span>${esc(p.mine ? 'You' : shortName(p.name))}</span></button>`;
      }).join('');
      document.getElementById('story-bar').classList.toggle('has-stories', people.length > 0);
    }
  }

  // ---------- the viewer ----------
  let box = null; let pi = 0; let ii = 0; let timer = null; let started = 0; let left = PHOTO_MS; let paused = false;
  function open(userId) {
    pi = people.findIndex((p) => p.user_id === Number(userId));
    if (pi < 0) return;
    const p = people[pi]; ii = Math.max(0, p.items.findIndex((i) => !i.seen)); if (ii < 0) ii = 0;
    box = document.createElement('div'); box.className = 'story-view'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Story');
    box.innerHTML = '<div class="sv-bars"></div><div class="sv-top"><b class="sv-name"></b><span class="sv-ago muted"></span><span class="grow"></span><button type="button" class="sv-btn" data-a="del" hidden>🗑</button><button type="button" class="sv-btn" data-a="close" aria-label="Close">✕</button></div><div class="sv-stage"></div><div class="sv-cap"></div><button type="button" class="sv-views" hidden></button>';
    document.body.appendChild(box); document.body.classList.add('no-scroll');
    const stage = box.querySelector('.sv-stage');
    let downAt = 0; let x0 = 0; let y0 = 0;
    stage.addEventListener('pointerdown', (e) => { downAt = Date.now(); x0 = e.clientX; y0 = e.clientY; pause(true); });
    stage.addEventListener('pointerup', (e) => {
      const held = Date.now() - downAt > 300; const dy = e.clientY - y0;
      if (dy > 90) return close();
      pause(false);
      if (held) return;
      const r = stage.getBoundingClientRect();
      step(e.clientX - r.left < r.width / 3 ? -1 : 1);
    });
    box.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'close') close();
      if (a === 'del' && confirm('Delete this from your story?')) {
        const it = people[pi].items[ii];
        await fetch(`/api/stories/${it.id}/delete`, { method: 'POST', headers: { 'X-CSRF': CSRF } });
        people[pi].items.splice(ii, 1);
        if (!people[pi].items.length) { close(); load(); return; }
        ii = Math.min(ii, people[pi].items.length - 1); show();
      }
      if (e.target.closest('.sv-views')) {
        const it = people[pi].items[ii];
        const v = await (await fetch(`/api/stories/${it.id}/viewers`)).json();
        alert(v.viewers?.length ? `Seen by:\n${v.viewers.map((x) => x.name).join('\n')}` : 'Nobody has seen it yet.');
      }
    });
    document.addEventListener('keydown', keys);
    show();
  }
  const keys = (e) => { if (!box) return; if (e.key === 'Escape') close(); if (e.key === 'ArrowRight') step(1); if (e.key === 'ArrowLeft') step(-1); };
  function close() { clearTimeout(timer); box?.querySelectorAll('video').forEach((v) => v.pause()); box?.remove(); box = null; document.body.classList.remove('no-scroll'); document.removeEventListener('keydown', keys); load(); }
  function step(d) {
    const p = people[pi];
    if (ii + d >= 0 && ii + d < p.items.length) { ii += d; return show(); }
    if (d > 0 && pi + 1 < people.length) { pi++; ii = 0; return show(); }
    if (d < 0 && pi > 0) { pi--; ii = people[pi].items.length - 1; return show(); }
    if (d > 0) close();
  }
  function pause(on) {
    paused = on;
    const v = box?.querySelector('video');
    if (on) { clearTimeout(timer); left -= Date.now() - started; if (v) v.pause(); box?.classList.add('paused'); }
    else { started = Date.now(); if (v) v.play().catch(() => {}); else timer = setTimeout(() => step(1), Math.max(300, left)); box?.classList.remove('paused'); }
  }
  function show() {
    clearTimeout(timer);
    const p = people[pi]; const it = p.items[ii];
    box.querySelector('.sv-bars').innerHTML = p.items.map((x, n) => `<span class="${n < ii ? 'done' : n === ii ? 'now' : ''}"><i></i></span>`).join('');
    box.querySelector('.sv-name').textContent = p.mine ? 'Your story' : p.name;
    box.querySelector('.sv-ago').textContent = ago(it.at);
    box.querySelector('.sv-cap').textContent = it.caption || '';
    box.querySelector('[data-a=del]').hidden = !p.mine;
    const views = box.querySelector('.sv-views'); views.hidden = !p.mine; views.textContent = `👁 ${it.views || 0} seen it`;
    const stage = box.querySelector('.sv-stage'); stage.innerHTML = '';
    const bar = box.querySelector('.sv-bars .now i');
    if (it.kind === 'video') {
      const v = document.createElement('video'); v.src = it.src; v.playsInline = true; v.autoplay = true; v.controls = false;
      v.addEventListener('timeupdate', () => { if (v.duration) bar.style.width = `${(v.currentTime / v.duration) * 100}%`; });
      v.addEventListener('ended', () => step(1));
      stage.appendChild(v);
    } else {
      const img = document.createElement('img'); img.src = it.src; img.alt = it.caption || ''; stage.appendChild(img);
      left = PHOTO_MS; started = Date.now();
      bar.style.transition = 'none'; bar.style.width = '0'; void bar.offsetWidth;
      bar.style.transition = `width ${PHOTO_MS}ms linear`; bar.style.width = '100%';
      timer = setTimeout(() => step(1), PHOTO_MS);
    }
    if (!it.seen) { it.seen = true; fetch(`/api/stories/${it.id}/seen`, { method: 'POST', headers: { 'X-CSRF': CSRF } }).catch(() => {}); }
  }
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-story-user]'); if (b) { e.preventDefault(); if (!people.length) load().then(() => open(b.dataset.storyUser)); else open(b.dataset.storyUser); } });

  // ---------- adding to your story ----------
  document.querySelector('[data-story-file]')?.addEventListener('change', async (e) => {
    const file = e.target.files[0]; if (!file) return;
    const caption = prompt('Add a caption (optional). Your story disappears after 24 hours.', '');
    if (caption === null) { e.target.value = ''; return; }
    const keep = confirm('Also keep this in Photo/Vid & Files after the story ends?\n\nOK = keep it   Cancel = let it disappear');
    const fd = new FormData(); fd.append('caption', caption); if (keep) fd.append('keep', '1'); fd.append('file', file);
    const label = e.target.closest('label'); label.classList.add('busy');
    const r = await fetch('/stories', { method: 'POST', headers: { 'X-CSRF': CSRF, Accept: 'application/json' }, body: fd });
    label.classList.remove('busy'); e.target.value = '';
    if (!r.ok) { alert((await r.text()).slice(0, 200) || 'The story could not be posted.'); return; }
    await load(); open(Number(document.getElementById('story-bar').dataset.me));
  });

  load().then(() => { const s = new URLSearchParams(location.search).get('story'); if (s) open(s); });
})();
